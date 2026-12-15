// Native update window state. One explicit request at a time. Cancelling the
// window does not race a new request against the old writer's final checkpoint.
import Foundation
import Combine

struct InstallerReconnect: Equatable {
    let attempt: Int
    let deadline: TimeInterval

    func title(at now: TimeInterval) -> String {
        let seconds = Int(ceil(max(0, deadline - now)))
        return seconds > 0 ? "网络中断，\(seconds) 秒后重连（第 \(attempt) 次）"
                           : "正在重连（第 \(attempt) 次）…"
    }
}

struct InstallerReading {
    private(set) var bytes: Int64 = 0
    private(set) var total: Int64 = 0
    private(set) var speed: Int64?
    private(set) var reconnect: InstallerReconnect?
    private(set) var reconnectCount = 0
    private var last: (time: TimeInterval, bytes: Int64)?
    private var lastByte: TimeInterval?

    func waiting(at now: TimeInterval) -> Bool {
        !complete && (lastByte.map { now - $0 > 4 } ?? false)
    }

    var complete: Bool { total > 0 && bytes == total }

    // A disconnect can occur before the next throttled progress update or
    // before we know this release's length. Use the checkpoint, not an estimate.
    mutating func interrupted(attempt: Int, saved: Int64, delay: Int,
                              at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard attempt > reconnectCount, saved >= 0, saved <= 536_870_912, delay >= 0 else { return }
        if saved > total { total = 0 }
        bytes = saved
        last = nil
        speed = nil
        lastByte = nil
        reconnectCount = attempt
        reconnect = InstallerReconnect(attempt: attempt, deadline: now + Double(delay))
    }

    mutating func endReconnect() { reconnect = nil }

    mutating func record(_ bytes: Int64, of total: Int64,
                         at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard total > 0, total <= 536_870_912, (0...total).contains(bytes) else { return }
        if reconnect != nil {
            endReconnect()
            lastByte = now
        }
        if self.total != total || bytes < self.bytes {
            last = nil
            speed = nil
        }
        if bytes != self.bytes || total != self.total { lastByte = now }
        self.bytes = bytes
        self.total = total
        // A resumed prefix is on disk. It contributes to the fraction but
        // never to bytes received per second.
        if let last {
            guard now - last.time >= 0.65 else { return }
            speed = Int64(Double(bytes - last.bytes) / (now - last.time))
        }
        last = (now, bytes)
    }
}

@MainActor
final class InstallerTransfer: ObservableObject {
    struct Request: Sendable {
        let parallel: Bool
        let reportMethod: InstallerDownload.ReportMethod
    }

    typealias Receive = @Sendable (MacRelease, URL, Request, @escaping InstallerDownload.Progress,
                                   @escaping InstallerDownload.Reconnect) async throws -> Void
    private enum Update: Sendable {
        case method(InstallerDownload.Method)
        case progress(Int64, Int64, TimeInterval)
        case interrupted(Int, Int64, Int, TimeInterval)
    }
    typealias Discard = @Sendable (MacRelease, URL) async throws -> Void
    enum Phase: Equatable {
        case idle, running, pausing, paused, discarding, saved
        case failed(InstallerDownload.Failure)

        var active: Bool {
            switch self {
            case .running, .pausing, .discarding: return true
            case .idle, .paused, .saved, .failed: return false
            }
        }
    }

    @Published private(set) var phase = Phase.idle
    @Published private(set) var reading = InstallerReading()
    @Published private(set) var method: InstallerDownload.Method?
    private(set) var release: MacRelease?
    private(set) var target: URL?
    private var task: Task<Void, Never>?
    private var session: UUID?
    private let receive: Receive
    private let discard: Discard

    init(receive: @escaping Receive = { release, file, request, progress, reconnect in
        try await InstallerDownload.receive(release, to: file, parallel: request.parallel,
                                            reportMethod: request.reportMethod, progress: progress, reconnect: reconnect)
    },
         discard: @escaping Discard = { try await InstallerDownload.discard($0, at: $1) }) {
        self.receive = receive
        self.discard = discard
    }

    func matches(_ item: MacRelease) -> Bool {
        // The checksum fallback may not have a size. Bind a resume to the
        // actual release identity, not the way its hash was obtained.
        guard let release else { return false }
        return release.downloadURL == item.downloadURL && release.sha256 == item.sha256
            && release.fileName == item.fileName && release.version == item.version
    }

    static func allowsParallel(_ item: MacRelease) -> Bool {
        (item.size ?? 0) >= InstallerDownload.minimumParallelSize
    }

    func start(_ item: MacRelease, in folder: URL, parallel: Bool = false) {
        guard !phase.active, folder.isFileURL else { return }
        let tryParallel = parallel && Self.allowsParallel(item)
        let file = folder.appendingPathComponent(item.fileName, isDirectory: false)
        let id = UUID()
        release = item
        target = file
        reading = InstallerReading()
        method = nil
        phase = .running
        session = id
        task = Task { [weak self, receive] in
            // A checkpoint may immediately follow the last progress sample.
            // Deliver both callbacks in order and close the old stream before
            // a manual retry can start. Late callbacks have no live receiver.
            let (events, sink) = AsyncStream<Update>.makeStream()
            let reader = Task { @MainActor [weak self] in
                for await event in events {
                    guard let self, self.session == id else { return }
                    switch event {
                    case let .method(selected):
                        self.method = selected
                    case let .progress(bytes, total, now):
                        self.reading.record(bytes, of: total, at: now)
                    case let .interrupted(attempt, saved, delay, now):
                        self.method = nil
                        self.reading.interrupted(attempt: attempt, saved: saved, delay: delay, at: now)
                    }
                }
            }
            let result: Phase
            do {
                let request = Request(parallel: tryParallel) { method in sink.yield(.method(method)) }
                try await receive(item, file, request, { bytes, total in
                    sink.yield(.progress(bytes, total, ProcessInfo.processInfo.systemUptime))
                }, { attempt, saved, delay in
                    sink.yield(.interrupted(attempt, saved, delay, ProcessInfo.processInfo.systemUptime))
                })
                // Publication may have finished just before the pause request.
                // Report the committed file even in that narrow window.
                result = .saved
            } catch is CancellationError {
                result = .paused
            } catch {
                result = .failed(error as? InstallerDownload.Failure ?? .network)
            }
            sink.finish()
            await reader.value
            self?.finish(id, result)
        }
    }

    func retry(_ item: MacRelease, parallel: Bool = false) {
        guard matches(item), let target, phase != .saved else { return }
        start(item, in: target.deletingLastPathComponent(), parallel: parallel)
    }

    func pause() {
        guard phase == .running else { return }
        phase = .pausing
        task?.cancel()
    }

    // Normal app termination waits for the same final checkpoint as Pause.
    // A previously requested discard must also finish before the process exits.
    func prepareToQuit() -> Task<Void, Never>? {
        pause()
        return task
    }

    func discardPartial(_ item: MacRelease) {
        guard matches(item), let target, !phase.active, phase != .saved else { return }
        let id = UUID()
        phase = .discarding
        session = id
        task = Task { [weak self, discard] in
            let result: Phase
            do {
                try await discard(item, target)
                result = .idle
            } catch {
                result = .failed(error as? InstallerDownload.Failure ?? .destination)
            }
            self?.finish(id, result)
        }
    }

    private func finish(_ id: UUID, _ next: Phase) {
        guard session == id else { return }
        task = nil
        session = nil
        if reading.reconnect != nil { reading.endReconnect() }
        if next == .idle {
            target = nil
            release = nil
            method = nil
            reading = InstallerReading()
        }
        phase = next
    }
}
