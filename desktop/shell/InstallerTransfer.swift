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
    // All accepted body bytes since this Start/Resume, including retries.
    // buffered is a subset of received. Neither is a durable checkpoint.
    private(set) var received: Int64?
    private(set) var buffered: Int64 = 0
    // Bytes retained during a manual pause were paid for by a prior start.
    private(set) var carried: Int64 = 0

    mutating func recordCarry(_ size: Int64) {
        guard (0...4 * 1024 * 1024).contains(size), size != carried else { return }
        carried = size
        origin = nil
        recent.removeAll(keepingCapacity: true)
    }
    private(set) var reconnect: InstallerReconnect?
    private(set) var reconnectCount = 0
    private var last: (time: TimeInterval, bytes: Int64)?
    private var lastByte: TimeInterval?
    private var origin: (written: Int64, received: Int64)?
    private var recent: [(time: TimeInterval, received: Int64)] = []

    // Count network arrivals once. The second lane may already own bytes
    // that have not reached the contiguous disk prefix shown by the bar.
    func estimate(at now: TimeInterval, rate: InstallerDownload.Rate) -> (bytes: Int64, seconds: Int)? {
        guard now.isFinite, reconnect == nil, !complete, !waiting(at: now),
              let origin, let received, let first = recent.first, let last = recent.last,
              last.time - first.time >= 1.5, last.time <= now, received > first.received else { return nil }
        let remaining = total - origin.written - (received - origin.received)
        guard remaining > 0 else { return nil }
        let measured = Double(received - first.received) / (now - first.time)
        let pace = rate == .unlimited ? measured : min(measured, Double(rate.rawValue) * 1_048_576)
        let seconds = ceil(Double(remaining) / pace)
        guard seconds.isFinite, (1...86_400).contains(seconds) else { return nil }
        return (remaining, Int(seconds))
    }

    private mutating func observe(_ count: Int64, at now: TimeInterval) {
        guard origin != nil, now.isFinite else { return }
        if let previous = recent.last {
            if now - previous.time > 4 { recent.removeAll(keepingCapacity: true) }
            else if now - previous.time < 0.125 { return }
        }
        recent.removeAll { now - $0.time > 6 }
        recent.append((now, count))
    }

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
        buffered = 0
        last = nil
        speed = nil
        lastByte = nil
        origin = nil
        recent.removeAll(keepingCapacity: true)
        reconnectCount = attempt
        reconnect = InstallerReconnect(attempt: attempt, deadline: now + Double(delay))
    }

    mutating func endReconnect() { reconnect = nil }

    mutating func recordTraffic(_ count: Int64, buffered pending: Int64,
                                at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard count >= (received ?? 0), (0...4 * 1024 * 1024).contains(pending),
              pending <= count, now.isFinite, now >= (last?.time ?? 0) else { return }
        if received == nil {
            // Early progress (including a restored prefix) is not a speed sample.
            last = nil
            speed = nil
        }
        if count > (received ?? 0) {
            lastByte = now
            observe(count, at: now)
        }
        received = count
        buffered = pending
        updateSpeed(count, at: now)
    }

    private mutating func updateSpeed(_ count: Int64, at now: TimeInterval) {
        if let last {
            let duration = now - last.time
            guard duration >= 0.65 else { return }
            let rate = Double(count - last.bytes) / duration
            speed = rate >= 0 && rate < Double(Int64.max) ? Int64(rate) : nil
        }
        last = (now, count)
    }

    mutating func record(_ bytes: Int64, of total: Int64,
                         at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard total > 0, total <= 536_870_912, (0...total).contains(bytes) else { return }
        if reconnect != nil {
            endReconnect()
            lastByte = now
        }
        let begins = self.total != total || bytes < self.bytes
        if begins {
            last = nil
            speed = nil
        }
        if begins || (received == nil && bytes != self.bytes) { lastByte = now }
        if let received, begins || origin == nil {
            // A retained segment may predate this reconnect's network samples.
            origin = (bytes + min(total - bytes, buffered + carried), received)
            recent.removeAll(keepingCapacity: true)
            observe(received, at: now)
        }
        self.bytes = bytes
        self.total = total
        if let received {
            // Account for the first response or a restart. Subsequent writes
            // may promote a whole staged segment with zero network traffic.
            if last == nil { last = (now, received) }
        } else {
            // Older progress-only adapters have no separate network signal.
            updateSpeed(bytes, at: now)
        }
    }
}

@MainActor
final class InstallerTransfer: ObservableObject {
    struct Request: Sendable {
        let parallel: Bool
        let rate: InstallerDownload.Rate
        let pauseBuffer: InstallerDownload.PauseBuffer
        let reportCarry: InstallerDownload.Carry
        let reportMethod: InstallerDownload.ReportMethod
        let reportTraffic: InstallerDownload.Traffic
    }

    typealias Receive = @Sendable (MacRelease, URL, Request, @escaping InstallerDownload.Progress,
                                   @escaping InstallerDownload.Reconnect) async throws -> Void
    private enum Update: Sendable {
        case method(InstallerDownload.Method)
        case traffic(Int64, Int64, TimeInterval)
        case carry(Int64)
        case progress(Int64, Int64, TimeInterval)
        case interrupted(Int, Int64, Int, TimeInterval)
    }
    typealias Discard = @Sendable (MacRelease, URL) async throws -> Void
    enum Phase: Equatable {
        case idle, running, pausing, paused, discarding, saved
        case failed(InstallerDownload.Failure)

        // The downloader puts a segment here only after an explicit pause or
        // two unsuccessful automatic reconnects, once the prefix is durable.
        var mayResumeSegment: Bool { self == .paused || self == .failed(.network) }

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
    private var pauseBuffer = InstallerDownload.PauseBuffer()
    var pausedBytes: Int64 { phase.mayResumeSegment ? pauseBuffer.byteCount : 0 }
    private let receive: Receive
    private let discard: Discard

    init(receive: @escaping Receive = { release, file, request, progress, reconnect in
        try await InstallerDownload.receive(release, to: file, parallel: request.parallel, rate: request.rate,
                                            pauseBuffer: request.pauseBuffer, reportCarry: request.reportCarry,
                                            reportMethod: request.reportMethod, reportTraffic: request.reportTraffic,
                                            progress: progress, reconnect: reconnect)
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

    func start(_ item: MacRelease, in folder: URL, parallel: Bool = false, rate: InstallerDownload.Rate = .unlimited) {
        guard !phase.active, folder.isFileURL else { return }
        let tryParallel = parallel && Self.allowsParallel(item)
        let file = folder.appendingPathComponent(item.fileName, isDirectory: false)
        let id = UUID()
        if !phase.mayResumeSegment || !matches(item) || target != file || !tryParallel || rate != .unlimited {
            pauseBuffer = InstallerDownload.PauseBuffer()
        }
        release = item
        target = file
        reading = InstallerReading()
        method = nil
        phase = .running
        session = id
        task = Task { [weak self, receive, pauseBuffer] in
            // A checkpoint may immediately follow the last progress sample.
            // Deliver all callbacks in order and close the old stream before
            // a manual retry can start. Late callbacks have no live receiver.
            let (events, sink) = AsyncStream<Update>.makeStream()
            let reader = Task { @MainActor [weak self] in
                for await event in events {
                    guard let self, self.session == id else { return }
                    switch event {
                    case let .method(selected):
                        self.method = selected
                    case let .carry(size):
                        self.reading.recordCarry(size)
                    case let .traffic(received, buffered, now):
                        self.reading.recordTraffic(received, buffered: buffered, at: now)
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
                let request = Request(parallel: tryParallel, rate: rate, pauseBuffer: pauseBuffer, reportCarry: { size in
                    sink.yield(.carry(size))
                }, reportMethod: { method in
                    sink.yield(.method(method))
                }, reportTraffic: { received, buffered in
                    sink.yield(.traffic(received, buffered, ProcessInfo.processInfo.systemUptime))
                })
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

    func retry(_ item: MacRelease, parallel: Bool = false, rate: InstallerDownload.Rate = .unlimited) {
        guard matches(item), let target, phase != .saved else { return }
        start(item, in: target.deletingLastPathComponent(), parallel: parallel, rate: rate)
    }

    func pause() {
        guard phase == .running else { return }
        phase = .pausing
        task?.cancel()
    }

    // Normal app termination waits for the same final checkpoint as Pause.
    // A previously requested discard must also finish before the process exits.
    func prepareToQuit() -> Task<Void, Never>? {
        closePanel()
        return task
    }

    func closePanel() {
        pause()
        // A finishing task may still place a segment into its captured
        // buffer. Once detached it cannot reach a reopened panel.
        pauseBuffer = InstallerDownload.PauseBuffer()
    }

    func discardPartial(_ item: MacRelease) {
        guard matches(item), let target, !phase.active, phase != .saved else { return }
        let id = UUID()
        pauseBuffer = InstallerDownload.PauseBuffer()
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
        if !next.mayResumeSegment { pauseBuffer = InstallerDownload.PauseBuffer() }
        if next == .idle {
            target = nil
            release = nil
            method = nil
            reading = InstallerReading()
        }
        phase = next
    }
}
