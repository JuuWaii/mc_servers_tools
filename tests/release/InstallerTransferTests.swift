import Foundation

private let here = URL(fileURLWithPath: "/private/tmp/updates", isDirectory: true)
private func release(digest: String = "a", withSize: Bool = true, bytes: Int64 = 8_000_000) -> MacRelease {
    let version = AppReleaseVersion("1.2.3")!
    let file = "BlockIsle-1.2.3-macos-\(MacChip.native.rawValue).dmg"
    return MacRelease(version: version, fileName: file, size: withSize ? bytes : nil,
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
    private var previous: InstallerDownload.Traffic?
    func count() -> Int { calls }

    func write(_ item: MacRelease, _ destination: URL, _ report: @escaping InstallerDownload.Progress,
               _ traffic: @escaping InstallerDownload.Traffic) async throws {
        traffic(0, 0)
        calls += 1
        destinations.append(destination)
        if calls == 1 {
            progress = report
            previous = traffic
            traffic(2_000_000, 0)
            report(2_000_000, 8_000_000)
            try await Task.sleep(nanoseconds: 30_000_000_000)
        } else {
            precondition(calls == 2 && destinations.first == destination)
            progress?(7_000_000, 8_000_000)
            previous?(7_000_000, 0)
            traffic(1_000_000, 0)
            report(3_000_000, 8_000_000)
            try await Task.sleep(nanoseconds: 60_000_000)
        }
    }

    func lateCallback() {
        progress?(7_999_999, 8_000_000)
        previous?(7_999_999, 0)
    }
}

private actor TransferModes {
    private(set) var buffers: [InstallerDownload.PauseBuffer] = []
    private(set) var values: [Bool] = []
    private(set) var rates: [InstallerDownload.Rate] = []
    func append(_ request: InstallerTransfer.Request) {
        buffers.append(request.pauseBuffer)
        values.append(request.parallel)
        rates.append(request.rate)
    }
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

        // A late throttled progress update can be behind the saved checkpoint.
        var reconnecting = InstallerReading()
        reconnecting.record(1_000_000, of: 8_000_000, at: 0)
        reconnecting.record(1_500_000, of: 8_000_000, at: 1)
        precondition(reconnecting.speed == 500_000)
        reconnecting.interrupted(attempt: 1, saved: 1_750_000, delay: 1, at: 2)
        precondition(reconnecting.bytes == 1_750_000 && reconnecting.speed == nil)
        precondition(!reconnecting.waiting(at: 20))
        precondition(reconnecting.reconnect?.title(at: 2).contains("1 秒后") == true)
        precondition(reconnecting.reconnect?.title(at: 3) == "正在重连（第 1 次）…")
        reconnecting.record(1_750_000, of: 8_000_000, at: 20)
        precondition(reconnecting.reconnect == nil && !reconnecting.waiting(at: 21))
        precondition(reconnecting.speed == nil)
        reconnecting.record(1_875_000, of: 8_000_000, at: 21)
        precondition(reconnecting.speed == 125_000)
        reconnecting.interrupted(attempt: 2, saved: 1_875_000, delay: 3, at: 22)
        reconnecting.interrupted(attempt: 1, saved: 0, delay: 1, at: 22.5)
        precondition(reconnecting.reconnectCount == 2 && reconnecting.bytes == 1_875_000)
        precondition(reconnecting.reconnect?.title(at: 23.5) == "网络中断，2 秒后重连（第 2 次）")
        reconnecting.record(0, of: 8_000_000, at: 26)
        precondition(reconnecting.bytes == 0 && reconnecting.reconnect == nil && reconnecting.speed == nil)
        var unknown = InstallerReading()
        unknown.interrupted(attempt: 1, saved: 5_000_000, delay: 1, at: 0)
        precondition(unknown.bytes == 5_000_000 && unknown.total == 0 && !unknown.complete)

        // The on-disk prefix, body traffic and uncommitted later range are
        // different counters. Promoting a buffer is not another download.
        let mib: Int64 = 1_048_576
        // The new attempt counts the held four MiB toward future writes,
        // but not as new network arrivals or as part of the saved prefix.
        var recovered = InstallerReading()
        recovered.recordTraffic(0, buffered: 0, at: 0)
        recovered.record(0, of: 16 * mib, at: 0)
        recovered.recordTraffic(5 * mib, buffered: 4 * mib, at: 1)
        recovered.interrupted(attempt: 1, saved: mib, delay: 1, at: 2)
        recovered.recordTraffic(5 * mib, buffered: 4 * mib, at: 2.1)
        precondition(recovered.bytes == mib && recovered.buffered == 4 * mib)
        precondition(recovered.estimate(at: 2.5, rate: .unlimited) == nil)
        recovered.record(mib, of: 16 * mib, at: 3)
        recovered.recordTraffic(7 * mib, buffered: 4 * mib, at: 5)
        precondition(recovered.estimate(at: 5, rate: .unlimited)?.bytes == 9 * mib)
        recovered.recordTraffic(8 * mib, buffered: 0, at: 6)
        recovered.record(8 * mib, of: 16 * mib, at: 6)
        precondition(recovered.estimate(at: 6, rate: .unlimited)?.bytes == 8 * mib)
        precondition(recovered.received == 8 * mib && recovered.bytes == 8 * mib && recovered.buffered == 0)

        var forecast = InstallerReading()
        forecast.recordTraffic(0, buffered: 0, at: 0)
        forecast.record(4 * mib, of: 16 * mib, at: 1)
        forecast.recordTraffic(2 * mib, buffered: 2 * mib, at: 2)
        precondition(forecast.estimate(at: 2, rate: .two) == nil)
        forecast.recordTraffic(4 * mib, buffered: 4 * mib, at: 3)
        let bounded = forecast.estimate(at: 3, rate: .one)
        precondition(bounded?.bytes == 8 * mib && bounded?.seconds == 8)
        precondition(forecast.estimate(at: 3, rate: .unlimited)?.seconds == 4)
        forecast.recordTraffic(4 * mib, buffered: 0, at: 3.1)
        forecast.record(8 * mib, of: 16 * mib, at: 3.1)
        precondition(forecast.estimate(at: 3.1, rate: .one)?.bytes == 8 * mib)
        precondition(forecast.estimate(at: 7.2, rate: .unlimited) == nil)
        forecast.recordTraffic(5 * mib, buffered: 0, at: 8)
        precondition(forecast.estimate(at: 8, rate: .one) == nil)
        forecast.interrupted(attempt: 1, saved: 9 * mib, delay: 1, at: 9)
        precondition(forecast.estimate(at: 9, rate: .one) == nil)
        forecast.record(9 * mib, of: 16 * mib, at: 10)
        forecast.recordTraffic(7 * mib, buffered: mib, at: 12)
        precondition(forecast.estimate(at: 12, rate: .unlimited)?.seconds == 5)
        forecast.record(0, of: 16 * mib, at: 12.1)
        precondition(forecast.estimate(at: 12.1, rate: .one) == nil)
        forecast.recordTraffic(23 * mib, buffered: 0, at: 15)
        precondition(forecast.estimate(at: 15, rate: .one) == nil)
        var resumed = InstallerReading()
        resumed.recordTraffic(0, buffered: 0, at: 0)
        resumed.recordCarry(4 * mib)
        resumed.recordCarry(4 * mib + 1)
        resumed.record(mib, of: 12 * mib, at: 1)
        resumed.recordTraffic(2 * mib, buffered: 0, at: 3)
        precondition(resumed.carried == 4 * mib && resumed.buffered == 0 && resumed.received == 2 * mib)
        precondition(resumed.speed == mib && resumed.estimate(at: 3, rate: .unlimited)?.bytes == 5 * mib)
        resumed.recordCarry(0)
        precondition(resumed.estimate(at: 3, rate: .unlimited) == nil)
        resumed.record(7 * mib, of: 12 * mib, at: 3)
        resumed.recordTraffic(4 * mib, buffered: 0, at: 5)
        precondition(resumed.speed == mib && resumed.estimate(at: 5, rate: .unlimited)?.bytes == 3 * mib)

        var wire = InstallerReading()
        wire.recordTraffic(0, buffered: 0, at: 0)
        wire.record(4 * mib, of: 16 * mib, at: 1)
        precondition(wire.speed == nil && wire.received == 0)
        wire.recordTraffic(mib, buffered: mib, at: 2)
        precondition(wire.speed == mib && wire.bytes == 4 * mib && wire.buffered == mib)
        wire.recordTraffic(2 * mib, buffered: 2 * mib, at: 6)
        precondition(!wire.waiting(at: 7) && wire.speed == mib / 4)
        precondition(wire.waiting(at: 10.1))
        wire.recordTraffic(2 * mib, buffered: 0, at: 11)
        wire.record(6 * mib, of: 16 * mib, at: 11)
        precondition(wire.received == 2 * mib && wire.buffered == 0 && wire.speed == 0)
        precondition(wire.waiting(at: 11))
        wire.recordTraffic(1, buffered: 0, at: 12)
        wire.recordTraffic(2 * mib, buffered: 2 * mib + 1, at: 12)
        wire.recordTraffic(8 * mib, buffered: 4 * mib + 1, at: 12)
        wire.recordTraffic(3 * mib, buffered: -1, at: 12)
        wire.recordTraffic(3 * mib, buffered: 1, at: 10)
        wire.recordTraffic(3 * mib, buffered: 1, at: .infinity)
        precondition(wire.received == 2 * mib && wire.buffered == 0)
        wire.recordTraffic(6 * mib, buffered: 4 * mib, at: 12)
        wire.interrupted(attempt: 1, saved: 6 * mib, delay: 1, at: 13)
        precondition(wire.received == 6 * mib && wire.buffered == 0 && wire.speed == nil)
        wire.record(6 * mib, of: 16 * mib, at: 14)
        wire.recordTraffic(7 * mib, buffered: 0, at: 15)
        precondition(wire.reconnect == nil && wire.speed == mib)
        wire.record(0, of: 16 * mib, at: 16)
        precondition(wire.received == 7 * mib && wire.speed == nil)
        wire.recordTraffic(8 * mib, buffered: 0, at: 17)
        precondition(wire.speed == mib && wire.bytes == 0)

        let item = release()
        let writer = Writer()
        let transfer = InstallerTransfer(receive: { item, url, request, report, _ in
            precondition(!request.parallel)
            request.reportMethod(.single)
            try await writer.write(item, url, report, request.reportTraffic)
        },
                                         discard: { _, _ in fatalError("discard while active or after save") })
        transfer.start(item, in: URL(string: "https://example.org")!)
        precondition(transfer.phase == .idle)
        transfer.start(item, in: here)
        transfer.start(item, in: here)
        transfer.discardPartial(item)
        try await wait { transfer.reading.bytes == 2_000_000 }
        precondition(transfer.phase == .running && transfer.target?.lastPathComponent == item.fileName)
        precondition(transfer.reading.received == 2_000_000)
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
        precondition(transfer.reading.received == nil)
        try await wait { transfer.phase == .saved }
        await writer.lateCallback()
        try await Task.sleep(nanoseconds: 30_000_000)
        precondition(transfer.reading.bytes == 3_000_000 && transfer.reading.received == 1_000_000)
        transfer.discardPartial(item)
        transfer.retry(item)
        precondition(transfer.phase == .saved)
        let n = await writer.count()
        precondition(n == 2)

        // Preference applies at Start/Retry, never to the identity of the
        // saved data. The signed checksum fallback may omit the file size.
        let small = release(bytes: 8 * 1024 * 1024 - 1)
        let large = release(bytes: 8 * 1024 * 1024)
        precondition(!InstallerTransfer.allowsParallel(small))
        precondition(InstallerTransfer.allowsParallel(large))
        precondition(!InstallerTransfer.allowsParallel(release(withSize: false)))
        // Only Continue and a network Retry in the same panel and mode can
        // share a buffer. InstallerDownload controls what may enter it.
        for step in ["continue", "close", "closing", "quit", "single", "rate", "version", "folder", "discard",
                     "retry", "refused", "corrupt", "retry-close", "retry-rate"] {
            let failure: InstallerDownload.Failure? = step.hasPrefix("retry") ? .network :
                step == "refused" ? .limited : step == "corrupt" ? .mismatch : nil
            let observed = TransferModes()
            let controller = InstallerTransfer(receive: { _, _, request, progress, _ in
                await observed.append(request)
                request.reportTraffic(0, 0)
                request.reportCarry(mib)
                progress(mib, 8 * mib)
                if let failure, await observed.values.count == 1 { throw failure }
                try await Task.sleep(nanoseconds: 30_000_000_000)
            }, discard: { _, _ in })
            controller.start(large, in: here, parallel: true)
            try await wait { controller.reading.carried == mib && controller.reading.bytes == mib }
            if let failure {
                try await wait { controller.phase == .failed(failure) }
            } else {
                if step == "quit" { await controller.prepareToQuit()?.value }
                else if step == "closing" { controller.closePanel() }
                else { controller.pause() }
                try await wait { controller.phase == .paused }
            }
            if step == "close" || step == "retry-close" { controller.closePanel() }
            if step == "discard" {
                controller.discardPartial(large)
                try await wait { controller.phase == .idle }
                controller.start(large, in: here, parallel: true)
            } else if step == "version" {
                controller.start(release(digest: "b", bytes: 8 * mib), in: here, parallel: true)
            } else if step == "folder" {
                controller.start(large, in: here.appendingPathComponent("other"), parallel: true)
            } else {
                controller.retry(large, parallel: step != "single", rate: step.hasSuffix("rate") ? .two : .unlimited)
            }
            try await wait { controller.reading.carried == mib }
            let buffers = await observed.buffers
            precondition(buffers.count == 2 && (buffers[0] === buffers[1]) == (step == "continue" || step == "retry"), step)
            await controller.prepareToQuit()?.value
        }

        let modes = TransferModes()
        let configurable = InstallerTransfer(receive: { _, _, request, _, _ in
            await modes.append(request)
            request.reportMethod(request.parallel ? .segmented : .single)
            throw InstallerDownload.Failure.network
        })
        configurable.start(large, in: here)
        try await wait { configurable.phase == .failed(.network) }
        precondition(configurable.method == .single)
        configurable.retry(large, parallel: true, rate: .two)
        precondition(configurable.method == nil)
        try await wait { configurable.phase == .failed(.network) }
        precondition(configurable.method == .segmented)
        configurable.retry(large, parallel: false, rate: .eight)
        try await wait { configurable.phase == .failed(.network) }
        precondition(configurable.method == .single)
        configurable.retry(release(withSize: false), parallel: true)
        try await wait { configurable.phase == .failed(.network) }
        configurable.start(small, in: here, parallel: true)
        try await wait { configurable.phase == .failed(.network) }
        let requested = await modes.rates
        precondition(requested == [.unlimited, .two, .eight, .unlimited, .unlimited])
        let attempted = await modes.values
        precondition(attempted == [false, true, false, false, false])

        let failed = InstallerTransfer(receive: { _, _, _, _, _ in throw InstallerDownload.Failure.space },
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

        // Closing the window or quitting while waiting must interrupt the
        // delay without throwing away the last confirmed on-disk position.
        let interrupted = InstallerTransfer(receive: { _, _, request, progress, reconnect in
            request.reportMethod(.single)
            progress(1_000_000, 8_000_000)
            reconnect(1, 1_300_000, 1)
            try await Task.sleep(nanoseconds: 30_000_000_000)
        })
        interrupted.start(item, in: here)
        try await wait { interrupted.reading.reconnect != nil }
        precondition(interrupted.phase.active && interrupted.reading.bytes == 1_300_000)
        precondition(interrupted.method == nil)
        interrupted.retry(item)
        interrupted.discardPartial(item)
        let drain = interrupted.prepareToQuit()
        precondition(interrupted.phase == .pausing && drain != nil)
        await drain?.value
        precondition(interrupted.phase == .paused && interrupted.reading.bytes == 1_300_000)
        precondition(interrupted.reading.reconnect == nil)
        interrupted.retry(item)
        precondition(interrupted.reading.reconnectCount == 0 && interrupted.reading.bytes == 0)
        try await wait { interrupted.reading.reconnectCount == 1 }
        interrupted.pause()
        try await wait { interrupted.phase == .paused }

        let rapid = InstallerTransfer(receive: { _, _, request, progress, reconnect in
            request.reportMethod(.segmented)
            request.reportTraffic(0, 0)
            request.reportTraffic(2_050_000, 2_000_000)
            progress(50_000, 8_000_000)
            reconnect(1, 60_000, 1)
            progress(60_000, 8_000_000)
            reconnect(2, 100_000, 3)
            request.reportMethod(.single)
            progress(100_000, 8_000_000)
            request.reportTraffic(10_000_000, 0)
            progress(8_000_000, 8_000_000)
        })
        rapid.start(large, in: here, parallel: true)
        try await wait { rapid.phase == .saved }
        precondition(rapid.method == .single)
        precondition(rapid.reading.received == 10_000_000 && rapid.reading.buffered == 0)
        precondition(rapid.reading.complete && rapid.reading.reconnectCount == 2 && rapid.reading.reconnect == nil)

        let exhausted = InstallerTransfer(receive: { _, _, _, progress, reconnect in
            progress(1_000_000, 8_000_000)
            reconnect(1, 1_000_000, 1)
            reconnect(2, 1_000_000, 3)
            throw InstallerDownload.Failure.network
        })
        exhausted.start(item, in: here)
        try await wait { exhausted.phase == .failed(.network) }
        precondition(exhausted.reading.reconnectCount == 2 && exhausted.reading.reconnect == nil)
        precondition(exhausted.reading.bytes == 1_000_000 && exhausted.prepareToQuit() == nil)
        print("Installer reconnect countdown, ordered checkpoints, pause and exhaustion passed")

        let published = InstallerTransfer(receive: { _, _, _, _, _ in
            // Simulate cancellation after the exclusive rename has committed.
            while !Task.isCancelled { await Task.yield() }
        })
        published.start(item, in: here)
        published.pause()
        try await wait { published.phase == .saved }
        print("Installer progress, pause, single writer, private retry and cleanup passed")
    }
}
