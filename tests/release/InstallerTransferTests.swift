import Foundation

private let here = URL(fileURLWithPath: "/private/tmp/updates", isDirectory: true)
private func release(digest: String = "a", withSize: Bool = true) -> MacRelease {
    let version = AppReleaseVersion("1.2.3")!
    let file = "BlockIsle-1.2.3-macos-\(MacChip.native.rawValue).dmg"
    return MacRelease(version: version, fileName: file, size: withSize ? 8_000_000 : nil,
                      sha256: String(repeating: digest, count: 64),
                      detailsURL: URL(string: MacRelease.project + "/releases/tag/v1.2.3")!,
                      downloadURL: URL(string: MacRelease.project + "/releases/download/v1.2.3/" + file)!)
}

// All network and file operations in these controller tests are injected.
// The real transport has its own tests in InstallerDownloadTests.swift.
private actor Writer {
    private var calls = 0
    private var destinations: [URL] = []
    private var progress: InstallerDownload.Progress?
    func count() -> Int { calls }

    func write(_ item: MacRelease, _ destination: URL, _ report: @escaping InstallerDownload.Progress) async throws {
        calls += 1
        destinations.append(destination)
        if calls == 1 {
            progress = report
            report(2_000_000, 8_000_000)
            try await Task.sleep(nanoseconds: 30_000_000_000)
        } else {
            precondition(calls == 2 && destinations.first == destination)
            progress?(7_000_000, 8_000_000)
            report(3_000_000, 8_000_000)
            try await Task.sleep(nanoseconds: 60_000_000)
        }
    }

    func lateCallback() { progress?(7_999_999, 8_000_000) }
}

@main
struct TransferTests {
    @MainActor
    static func wait(_ predicate: () -> Bool) async throws {
        for _ in 0..<500 {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        fatalError("transfer did not reach the expected state")
    }

    @MainActor
    static func main() async throws {
        var meter = InstallerReading()
        meter.record(4_000_000, of: 8_000_000, at: 0)
        precondition(meter.speed == nil && !meter.complete)
        meter.record(4_500_000, of: 8_000_000, at: 0.4)
        precondition(meter.speed == nil)
        meter.record(5_000_000, of: 8_000_000, at: 1)
        precondition(meter.speed == 1_000_000)
        meter.record(5_000_000, of: 8_000_000, at: 5)
        precondition(meter.waiting(at: 6))
        meter.record(0, of: 8_000_000, at: 7)
        precondition(meter.speed == nil && !meter.waiting(at: 8))
        meter.record(9_000_000, of: 8_000_000, at: 9)
        precondition(meter.bytes == 0)
        meter.record(8_000_000, of: 8_000_000, at: 10)
        precondition(meter.complete && !meter.waiting(at: 18))

        let item = release()
        let writer = Writer()
        let transfer = InstallerTransfer(receive: { try await writer.write($0, $1, $2) },
                                         discard: { _, _ in fatalError("discard while active or after save") })
        transfer.start(item, in: URL(string: "https://example.org")!)
        precondition(transfer.phase == .idle)
        transfer.start(item, in: here)
        transfer.start(item, in: here)
        transfer.discardPartial(item)
        try await wait { transfer.reading.bytes == 2_000_000 }
        precondition(transfer.phase == .running && transfer.target?.lastPathComponent == item.fileName)
        let shutdown = transfer.prepareToQuit()
        precondition(shutdown != nil)
        transfer.pause()
        precondition(transfer.phase == .pausing)
        transfer.retry(item)
        await shutdown?.value
        precondition(transfer.phase == .paused && transfer.prepareToQuit() == nil)
        transfer.retry(release(digest: "b"))
        precondition(transfer.phase == .paused)
        transfer.retry(release(withSize: false))
        try await wait { transfer.phase == .saved }
        await writer.lateCallback()
        try await Task.sleep(nanoseconds: 30_000_000)
        precondition(transfer.reading.bytes == 3_000_000)
        transfer.discardPartial(item)
        transfer.retry(item)
        precondition(transfer.phase == .saved)
        let n = await writer.count()
        precondition(n == 2)

        let failed = InstallerTransfer(receive: { _, _, _ in throw InstallerDownload.Failure.space },
                                       discard: { current, file in
            precondition(current == item && file == here.appendingPathComponent(item.fileName))
        })
        failed.start(item, in: here)
        try await wait { failed.phase == .failed(.space) }
        failed.discardPartial(release(digest: "b"))
        precondition(failed.phase == .failed(.space))
        failed.discardPartial(item)
        precondition(failed.phase == .discarding)
        try await wait { failed.phase == .idle }
        precondition(failed.target == nil && failed.release == nil)

        let published = InstallerTransfer(receive: { _, _, _ in
            // Simulate cancellation after the exclusive rename has committed.
            while !Task.isCancelled { await Task.yield() }
        })
        published.start(item, in: here)
        published.pause()
        try await wait { published.phase == .saved }
        print("Installer progress, pause, single writer, private retry and cleanup passed")
    }
}
