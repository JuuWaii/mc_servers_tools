import Foundation
import CryptoKit
import Darwin

private typealias Failure = InstallerDownload.Failure
private let mib = 1024 * 1024
private let bytes = Data((0..<(3 * mib + 313)).map { UInt8(truncatingIfNeeded: $0 &* 17) })
private let cut = 311_123
private let tag = "\"0x8ABCDEF\""
private let asset = "https://release-assets.githubusercontent.com/github-production-release-asset/1477976427/1c0ffbee-1551-4bed-939e-23ecfaaf2403"
private let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
private let source = release()

private func release(chip: MacChip = .native, size: Int64? = Int64(bytes.count),
                     hash: String = sha, suffix: String = "") -> MacRelease {
    let name = "BlockIsle-0.27.0-macos-\(chip.rawValue).dmg"
    return MacRelease(version: AppReleaseVersion("0.27.0")!, fileName: name, size: size, sha256: hash,
                      detailsURL: URL(string: MacRelease.project + "/releases/tag/v0.27.0")!,
                      downloadURL: URL(string: MacRelease.project + "/releases/download/v0.27.0/" + name + suffix)!)
}

private final class MockGitHub: URLProtocol, @unchecked Sendable {
    // URLProtocol can start two asset tasks on different threads.
    private final class Script: @unchecked Sendable {
        let lock = NSLock()
        var steps: [(MockGitHub) -> Void] = []
    }
    private static let queue = Script()
    static var idle: Bool { queue.lock.withLock { queue.steps.isEmpty } }
    static func script(_ steps: [(MockGitHub) -> Void]) {
        queue.lock.withLock {
            precondition(queue.steps.isEmpty, "missed expected request")
            queue.steps = steps
        }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        precondition(request.httpMethod == "GET" && request.httpBody == nil)
        precondition(request.value(forHTTPHeaderField: "Accept-Encoding") == "identity")
        for key in ["Authorization", "Cookie", "Referer", "Proxy-Authorization"] {
            precondition(request.value(forHTTPHeaderField: key) == nil)
        }
        let step = Self.queue.lock.withLock {
            precondition(!Self.queue.steps.isEmpty, "unexpected request")
            return Self.queue.steps.removeFirst()
        }
        step(self)
    }
    private let stateLock = NSLock()
    private var stopped = false
    var cancelled: Bool { stateLock.withLock { stopped } }
    override func stopLoading() { stateLock.withLock { stopped = true } }

    func fail(_ code: URLError.Code) {
        client!.urlProtocol(self, didFailWithError: URLError(code))
    }

    func reply(_ code: Int, fields: [String: String] = [:], data: Data? = nil, hang: Bool = false,
               failure: Bool = false) {
        let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: fields)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data { client!.urlProtocol(self, didLoad: data) }
        if failure { client!.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)) }
        else if !hang { client!.urlProtocolDidFinishLoading(self) }
    }

    func body(_ data: Data = bytes, status: Int = 200, offset: Int = cut, fields: [String: String] = [:],
              hang: Bool = false, failure: Bool = false) {
        var headers = ["Content-Type": "application/octet-stream", "ETag": tag,
                       "Content-Length": String(status == 200 ? bytes.count : bytes.count - offset)]
        if status == 206 { headers["Content-Range"] = "bytes \(offset)-\(bytes.count - 1)/\(bytes.count)" }
        headers.merge(fields, uniquingKeysWith: { _, new in new })
        reply(status, fields: headers, data: data, hang: hang, failure: failure)
    }

    func expectRange(_ resume: Bool, offset: Int = cut) {
        precondition(request.value(forHTTPHeaderField: "Range") == (resume ? "bytes=\(offset)-" : nil))
        precondition(request.value(forHTTPHeaderField: "If-Range") == (resume ? tag : nil))
    }
}

private func redirect(_ url: String = asset, status: Int = 302) -> (MockGitHub) -> Void {
    { server in
        precondition(server.request.url == source.downloadURL)
        server.expectRange(false)
        server.reply(status, fields: ["Location": url, "Set-Cookie": "credential=must-not-follow"])
    }
}

private final class Progress: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [Int64] = []
    private var changes: [InstallerDownload.Method] = []
    private var samples: [(received: Int64, buffered: Int64)] = []
    private var retained: [Int64] = []
    var carries: [Int64] { lock.withLock { retained } }
    func carry(_ count: Int64) {
        lock.withLock {
            precondition(!ended && (0...Int64(segment)).contains(count))
            retained.append(count)
        }
    }
    private var ended = false
    var sampleCount: Int { lock.withLock { samples.count } }
    func traffic(_ received: Int64, _ buffered: Int64) {
        lock.withLock {
            precondition(!ended && buffered >= 0 && buffered <= segment && buffered <= received)
            if let previous = samples.last {
                precondition(received >= previous.received)
            } else {
                precondition(received == 0 && buffered == 0)
            }
            samples.append((received, buffered))
        }
    }
    func finishTraffic() {
        lock.withLock {
            precondition(!ended && samples.last?.buffered == 0)
            ended = true
        }
    }
    func checkTraffic(_ bytes: Int, buffered: Int = 0) {
        lock.withLock {
            precondition(samples.last?.received == Int64(bytes) && samples.last?.buffered == Int64(buffered))
        }
    }
    func waitForTraffic(_ bytes: Int, buffered: Int) async throws {
        for _ in 0..<400 {
            if lock.withLock({ samples.last?.received == Int64(bytes) && samples.last?.buffered == Int64(buffered) }) {
                return
            }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        fatalError("missing traffic update for \(bytes) received, \(buffered) buffered")
    }
    var methods: [InstallerDownload.Method] { lock.withLock { changes } }
    func method(_ value: InstallerDownload.Method) { lock.withLock { changes.append(value) } }
    private let expected: Int
    init(_ expected: Int = bytes.count) { self.expected = expected }
    var values: [Int64] { lock.lock(); defer { lock.unlock() }; return events }
    func add(_ n: Int64, _ total: Int64) {
        precondition(total == expected && (0...total).contains(n))
        lock.lock()
        events.append(n)
        lock.unlock()
    }
}

private func download(_ file: URL, release: MacRelease = source, log: Progress = Progress(),
                      parallel: Bool = false, rate: InstallerDownload.Rate = .unlimited,
                      pauseBuffer: InstallerDownload.PauseBuffer? = nil,
                      reconnect: @escaping InstallerDownload.Reconnect = { _, _, _ in
                          fatalError("unexpected reconnect")
                      }) async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockGitHub.self]
    config.httpAdditionalHeaders = ["Authorization": "must-not-be-used", "Cookie": "a=b"]
    defer { log.finishTraffic() }
    try await InstallerDownload.receive(release, to: file, configuration: config, parallel: parallel, rate: rate,
                                        pauseBuffer: pauseBuffer, reportCarry: { log.carry($0) },
                                        reportMethod: { log.method($0) }, reportTraffic: { log.traffic($0, $1) },
                                        progress: { log.add($0, $1) }, reconnect: reconnect)
}

private func expect(_ error: Failure, _ fn: @Sendable () async throws -> Void,
                    line: UInt = #line) async {
    do { try await fn(); fatalError("expected failure at \(line)") }
    catch let actual as Failure {
        precondition(actual == error, "expected \(error), got \(actual) at \(line)")
        precondition(!actual.explanation.contains("https:") && !actual.explanation.contains("PRIVATE"))
    } catch { fatalError("unexpected failure at \(line)") }
}

private var fs: FileManager { .default }
private func target() throws -> URL {
    let dir = URL(fileURLWithPath: fs.currentDirectoryPath).appendingPathComponent(UUID().uuidString)
    try fs.createDirectory(at: dir, withIntermediateDirectories: false)
    return dir.appendingPathComponent(source.fileName)
}

private func partial(_ file: URL) throws -> URL {
    let items = try fs.contentsOfDirectory(at: file.deletingLastPathComponent(), includingPropertiesForKeys: nil)
    precondition(items.count == 1 && items[0].pathExtension == "partial")
    return items[0]
}

private func verified(_ file: URL, release: MacRelease = source) async throws {
    try await release.verify(file)
    let info = try file.resourceValues(forKeys: [.quarantinePropertiesKey])
    precondition(info.quarantineProperties?["LSQuarantineAgentName"] as? String == "BlockIsle")
    precondition(getxattr(file.path, "local.blockisle.installer", nil, 0, 0, 0) < 0)
    let names = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
    precondition(names == [source.fileName])
}

private final class ReconnectLog: @unchecked Sendable {
    private let lock = NSLock()
    private var saved: [Int64] = []
    private var due: TimeInterval = 0
    var values: [Int64] { lock.withLock { saved } }

    // Observe the actual checkpoint *before* the delay begins, not just
    // the progress callback or whatever is flushed on final failure.
    func record(_ file: URL, _ attempt: Int, _ count: Int64, _ seconds: Int, payload: Data = bytes) {
        let path = try! partial(file)
        let raw = try! marker(path)
        let meta = try! JSONSerialization.jsonObject(with: raw) as! [String: Any]
        precondition(meta["length"] as? Int64 == count && meta["inFlight"] as? Bool == false)
        let text = String(decoding: raw, as: UTF8.self)
        precondition(!text.contains("PRIVATE") && !text.contains("https:") && !text.contains(file.path))
        let onDisk = try! Data(contentsOf: path)
        precondition(onDisk.count == count && onDisk == payload.prefix(Int(count)))
        if count > 0 {
            let hash = SHA256.hash(data: onDisk).map { String(format: "%02x", $0) }.joined()
            precondition(meta["digest"] as? String == hash)
        }
        lock.withLock {
            precondition(attempt == saved.count + 1 && attempt <= 2 && seconds == (attempt == 1 ? 1 : 3))
            saved.append(count)
            due = ProcessInfo.processInfo.systemUptime + Double(seconds)
        }
    }

    func checkDelay(_ number: Int) {
        lock.withLock {
            precondition(saved.count == number && ProcessInfo.processInfo.systemUptime >= due - 0.05)
        }
    }
}

private func refuseReconnect(_ server: MockGitHub) {
    precondition(server.request.url == source.downloadURL)
    server.expectRange(false)
    server.reply(503)
}

private func interrupted(_ file: URL, validator: String = tag) async throws {
    MockGitHub.script([redirect(asset + "?token=PRIVATE"), {
        $0.expectRange(false)
        // Deterministic short body. URLProtocol may discard queued bytes if
        // didFailWithError is called before dataTask has consumed them.
        $0.body(bytes.prefix(cut), fields: ["ETag": validator])
    }, refuseReconnect])
    let retries = ReconnectLog()
    await expect(.network) { try await download(file) { retries.record(file, $0, $1, $2) } }
    precondition(retries.values == [Int64(cut)])
    let path = try partial(file)
    let saved = try Data(contentsOf: path)
    precondition(saved == bytes.prefix(cut))
    var marker = [UInt8](repeating: 0, count: 2048)
    let n = getxattr(path.path, "local.blockisle.installer", &marker, marker.count, 0, 0)
    let text = String(decoding: marker.prefix(max(n, 0)), as: UTF8.self)
    precondition(n > 0 && !text.contains("PRIVATE") && !text.contains("https:") && !text.contains(file.path))
}

private func reconnectTests() async throws {
    let file = try target()
    let log = Progress(), retries = ReconnectLog()
    let second = mib + 710
    MockGitHub.script([
        redirect(asset + "?sig=PRIVATE1"),
        { server in
            server.expectRange(false)
            server.body(bytes.prefix(cut), hang: true)
            // Deliver a real URL loading error only *after* the serial
            // delegate has committed the data handed to it.
            _ = Task { @Sendable in
                for _ in 0..<200 where log.values.last != Int64(cut) {
                    try await Task.sleep(nanoseconds: 5_000_000)
                }
                precondition(log.values.last == Int64(cut))
                server.fail(.networkConnectionLost)
            }
        },
        { retries.checkDelay(1); redirect(asset + "?sig=PRIVATE2", status: 307)($0) },
        {
            precondition($0.request.url?.absoluteString == asset + "?sig=PRIVATE2")
            $0.expectRange(true)
            $0.body(bytes[cut..<second], status: 206)
        },
        { retries.checkDelay(2); redirect(asset + "?sig=PRIVATE3")($0) },
        {
            precondition($0.request.url?.absoluteString == asset + "?sig=PRIVATE3")
            $0.expectRange(true, offset: second)
            $0.body(bytes.dropFirst(second), status: 206, offset: second)
        },
    ])
    try await download(file, log: log) {
        log.checkTraffic(Int($1))
        retries.record(file, $0, $1, $2)
    }
    log.checkTraffic(bytes.count)
    precondition(retries.values == [Int64(cut), Int64(second)])
    precondition(log.values.first == 0 && log.values.last == Int64(bytes.count) && log.values == log.values.sorted())
    try await verified(file)

    // The budget is shared across a pre-header timeout and two truncated
    // bodies. Even the last failed attempt must checkpoint its new bytes.
    let stopped = try target()
    let budget = ReconnectLog()
    let last = 2 * cut
    MockGitHub.script([
        { $0.fail(.timedOut) },
        { budget.checkDelay(1); redirect()($0) },
        { $0.expectRange(false); $0.body(bytes.prefix(cut)) },
        { budget.checkDelay(2); redirect()($0) },
        { $0.expectRange(true); $0.body(bytes[cut..<last], status: 206) },
    ])
    await expect(.network) { try await download(stopped) { budget.record(stopped, $0, $1, $2) } }
    precondition(budget.values == [0, Int64(cut)] && MockGitHub.idle)
    let prefix = try Data(contentsOf: partial(stopped))
    precondition(prefix == bytes.prefix(last))

    // A new explicit action gets a new budget, but a changed ETag must
    // still force one full replay instead of splicing two representations.
    let manual = ReconnectLog()
    MockGitHub.script([
        redirect(), { $0.expectRange(true, offset: last); $0.fail(.cannotConnectToHost) },
        { manual.checkDelay(1); redirect(asset + "?sig=rotated")($0) },
        {
            $0.expectRange(true, offset: last)
            $0.body(Data(), status: 206, offset: last, fields: ["ETag": "\"changed\""])
        },
        { $0.expectRange(false); $0.body(fields: ["ETag": "\"changed\""]) },
    ])
    try await download(stopped) { manual.record(stopped, $0, $1, $2) }
    precondition(manual.values == [Int64(last)])
    try await verified(stopped)
}

private func reconnectBoundaries() async throws {
    let file = try target()
    let retries = ReconnectLog()
    MockGitHub.script([redirect(), { $0.body(bytes.prefix(cut)) }])
    let running = Task { try await download(file) { retries.record(file, $0, $1, $2) } }
    for _ in 0..<200 where retries.values.isEmpty {
        try await Task.sleep(nanoseconds: 5_000_000)
    }
    precondition(retries.values == [Int64(cut)])
    await expect(.busy) { try await download(file) }
    await expect(.busy) { try await InstallerDownload.discard(source, at: file) }
    running.cancel()
    do { try await running.value; fatalError("reconnect was not cancelled") } catch is CancellationError {}
    let kept = try Data(contentsOf: partial(file))
    precondition(kept == bytes.prefix(cut))
    MockGitHub.script([redirect(), { $0.expectRange(true); $0.body(bytes.dropFirst(cut), status: 206) }])
    try await download(file)
    try await verified(file)

    // Intervening changes during the wait must be detected *before*
    // another request, even before a request for a new signed URL.
    for replace in [false, true] {
        let target = try target(), events = ReconnectLog()
        MockGitHub.script([redirect(), { $0.body(bytes.prefix(cut)) }])
        await expect(replace ? .exists : .changed) {
            try await download(target) { attempt, count, seconds in
                events.record(target, attempt, count, seconds)
                if replace {
                    try! Data([1]).write(to: target, options: .withoutOverwriting)
                } else {
                    let edit = try! FileHandle(forWritingTo: partial(target))
                    try! edit.write(contentsOf: Data([71]))
                    try! edit.close()
                }
            }
        }
        precondition(events.values == [Int64(cut)])
        let data = try Data(contentsOf: replace ? target : partial(target))
        precondition(data.first == (replace ? 1 : 71))
    }
}

private func pauseTests() async throws {
    let file = try target()
    let progress = Progress()
    MockGitHub.script([redirect(), { $0.body(bytes.prefix(cut), hang: true) }])
    let running = Task { try await download(file, log: progress) }
    for _ in 0..<200 where progress.values.last != Int64(cut) {
        try await Task.sleep(nanoseconds: 10_000_000)
    }
    precondition(progress.values.last == Int64(cut))
    await expect(.busy) { try await download(file) }
    await expect(.busy) { try await InstallerDownload.discard(source, at: file) }
    running.cancel()
    do { try await running.value; fatalError("cancellation ignored") } catch is CancellationError {}
    let saved = try Data(contentsOf: partial(file))
    precondition(saved == bytes.prefix(cut))
    MockGitHub.script([redirect(), { $0.expectRange(true); $0.body(bytes.dropFirst(cut), status: 206) }])
    try await download(file)
    try await verified(file)

    let discard = try target()
    try await interrupted(discard)
    try await InstallerDownload.discard(source, at: discard)
    try await InstallerDownload.discard(source, at: discard)
    let remaining = try fs.contentsOfDirectory(atPath: discard.deletingLastPathComponent().path)
    precondition(remaining.isEmpty)
}

private func rangeTests() async throws {
    for mode in ["200", "etag", "416", "object", "weak"] {
        let file = try target()
        try await interrupted(file, validator: mode == "weak" ? "W/" + tag : tag)
        let next = mode == "object" ? asset.replacingOccurrences(of: "1c0ffbee", with: "1c0ffabc") : asset
        var steps = [redirect(next + "?sig=rotated", status: 307)]
        if mode == "etag" {
            steps.append { $0.expectRange(true); $0.body(Data(), status: 206, fields: ["ETag": "\"changed\""]) }
        }
        if mode == "416" { steps.append { $0.expectRange(true); $0.reply(416) } }
        steps.append { $0.expectRange(mode == "200"); $0.body() }
        MockGitHub.script(steps)
        let log = Progress()
        try await download(file, log: log)
        log.checkTraffic(bytes.count)
        precondition(log.values.first == 0 && log.values.last == Int64(bytes.count))
        try await verified(file)
    }
    let file = try target()
    try await interrupted(file)
    for field in ["Content-Range": "bytes 0-99/100", "Content-Length": "88", "Content-Encoding": "gzip"] {
        MockGitHub.script([redirect(), { $0.expectRange(true); $0.body(Data(), status: 206, fields: [field.key: field.value]) }])
        await expect(.invalid) { try await download(file) }
        let prefix = try Data(contentsOf: partial(file))
        precondition(prefix == bytes.prefix(cut))
    }
    MockGitHub.script([redirect(), { $0.body(Data(), status: 206, fields: ["ETag": "\"changed\""]) },
                      { $0.expectRange(false); $0.body(Data(), status: 206) }])
    await expect(.invalid) { try await download(file) }
}

// Make each MiB different so a well-sized reorder or duplicated block cannot
// pass the actual release digest. Only our URLProtocol serves this object.
private let segment = 4 * mib
private let image: Data = {
    var data = Data()
    for i in 0..<9 { data.append(Data(repeating: UInt8(i), count: mib)) }
    data.append(bytes.prefix(313))
    return data
}()
private let imageSHA = SHA256.hash(data: image).map { String(format: "%02x", $0) }.joined()
private let large = release(size: Int64(image.count), hash: imageSHA)

private extension MockGitHub {
    func checkSegment(_ start: Int, signed: String = asset) {
        let end = min(start + segment, image.count)
        precondition(request.url?.absoluteString == signed)
        precondition(request.value(forHTTPHeaderField: "Range") == "bytes=\(start)-\(end - 1)")
        precondition(request.value(forHTTPHeaderField: "If-Range") == (start == 0 ? nil : tag))
    }

    func slice(_ start: Int, count: Int? = nil, fields: [String: String] = [:], hang: Bool = false) {
        let end = min(start + segment, image.count)
        var headers = ["Content-Type": "application/octet-stream", "ETag": tag,
                       "Content-Length": String(end - start), "Content-Encoding": "identity",
                       "Content-Range": "bytes \(start)-\(end - 1)/\(image.count)"]
        headers.merge(fields, uniquingKeysWith: { _, new in new })
        reply(206, fields: headers, data: image[start..<(start + (count ?? end - start))], hang: hang)
    }

    func finish(_ rest: Range<Int>) {
        client!.urlProtocol(self, didLoad: image[rest])
        client!.urlProtocolDidFinishLoading(self)
    }

    func fullImage() {
        reply(200, fields: ["Content-Type": "application/x-apple-diskimage", "ETag": tag,
                            "Content-Length": String(image.count)], data: image)
    }

    func remaining(_ offset: Int, count: Int? = nil) {
        expectRange(true, offset: offset)
        reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                            "Content-Range": "bytes \(offset)-\(image.count - 1)/\(image.count)",
                            "Content-Length": String(image.count - offset)],
              data: image[offset..<(offset + (count ?? image.count - offset))])
    }
}

// Hold a real in-flight URLProtocol task at the test's chosen boundary.
// Waiting for a second task while the first has not finished proves overlap.
private final class PendingAsset: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: MockGitHub?
    func hold(_ server: MockGitHub) {
        lock.withLock { precondition(pending == nil); pending = server }
    }
    var started: Bool { lock.withLock { pending != nil } }
    func request(_ offset: Int, signed: String = asset) async throws -> MockGitHub {
        for _ in 0..<500 {
            if let server = lock.withLock({ pending }) {
                server.checkSegment(offset, signed: signed)
                return server
            }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        fatalError("missing ranged request at \(offset)")
    }
}

private func checkSavedImage(_ file: URL, _ count: Int) throws {
    let path = try partial(file)
    let data = try Data(contentsOf: path)
    let raw = try marker(path)
    let meta = try JSONSerialization.jsonObject(with: raw) as! [String: Any]
    precondition(data == image.prefix(count) && meta["length"] as? Int == count)
    precondition(meta["inFlight"] as? Bool == false && meta["validator"] as? String == tag)
    let text = String(decoding: raw, as: UTF8.self)
    precondition(!text.contains("PRIVATE") && !text.contains("https:"))
}

private func pacedTests() async throws {
    // 8 MiB/s issues no more than one 4 MiB range per half-second,
    // including the second lane while it overtakes a stalled first one.
    let file = try target(), log = Progress(image.count)
    let a = PendingAsset(), b = PendingAsset(), c = PendingAsset()
    MockGitHub.script([redirect(), a.hold, b.hold, c.hold])
    let start = DispatchTime.now()
    let run = Task { try await download(file, release: large, log: log, parallel: true, rate: .eight) }
    let front = try await a.request(0)
    front.slice(0, count: cut, hang: true)
    let ahead = try await b.request(segment)
    precondition(DispatchTime.now() >= start + .milliseconds(500))
    ahead.slice(segment)
    try await log.waitForTraffic(segment + cut, buffered: segment)
    precondition(!c.started)
    front.finish(cut..<segment)
    let last = try await c.request(2 * segment)
    precondition(DispatchTime.now() >= start + .seconds(1))
    last.slice(2 * segment)
    try await run.value
    log.checkTraffic(image.count)
    precondition(log.methods == [.segmented])
    try await verified(file, release: large)

    // A fast first request may complete before the next admission. A pause
    // must then relinquish the file and disarm the old queued callback.
    let stopped = try target(), partialLog = Progress(image.count)
    MockGitHub.script([redirect(), { server in
        precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=0-\(mib - 1)")
        precondition(server.request.value(forHTTPHeaderField: "If-Range") == nil)
        server.reply(206, fields: [
            "Content-Type": "application/octet-stream", "Content-Length": String(mib), "ETag": tag,
            "Content-Range": "bytes 0-\(mib - 1)/\(image.count)",
        ], data: image.prefix(mib))
    }])
    let pause = Task { try await download(stopped, release: large, log: partialLog, rate: .one) }
    try await partialLog.waitForTraffic(mib, buffered: 0)
    try await Task.sleep(nanoseconds: 30_000_000)
    pause.cancel()
    do { try await pause.value; fatalError("pacing ignored pause") } catch is CancellationError {}
    try checkSavedImage(stopped, mib)
    precondition(partialLog.methods == [.single])

    // Resume at the committed offset with a different target rate. Keep
    // validating the entity and the exact interval even on the short tail.
    let resume = Progress(image.count)
    let steps: [(MockGitHub) -> Void] = stride(from: mib, to: image.count, by: 2 * mib).map { offset in
        let end = min(offset + 2 * mib, image.count)
        return { server in
            precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(offset)-\(end - 1)")
            precondition(server.request.value(forHTTPHeaderField: "If-Range") == tag)
            server.reply(206, fields: [
                "Content-Type": "application/octet-stream", "Content-Length": String(end - offset), "ETag": tag,
                "Content-Range": "bytes \(offset)-\(end - 1)/\(image.count)",
            ], data: image[offset..<end])
        }
    }
    MockGitHub.script([redirect()] + steps)
    let began = DispatchTime.now()
    try await download(stopped, release: large, log: resume, rate: .four)
    precondition(DispatchTime.now() >= began + .seconds(2))
    precondition(resume.methods == [.single] && resume.values.first == Int64(mib))
    resume.checkTraffic(image.count - mib)
    try await verified(stopped, release: large)

    // Never silently take the full-speed body when a cap was requested.
    let denied = try target()
    for respond: (MockGitHub) -> Void in [{ $0.fullImage() }, { $0.reply(416) },
                                        { $0.slice(0, fields: ["ETag": "W/" + tag]) }] {
        MockGitHub.script([redirect(), respond])
        await expect(.rangeRequired) {
            try await download(denied, release: large, log: Progress(image.count), parallel: true, rate: .eight)
        }
        let remains = try fs.contentsOfDirectory(atPath: denied.deletingLastPathComponent().path)
        precondition(remains.isEmpty)
    }
    MockGitHub.script([{ $0.body() }])
    await expect(.rangeRequired) { try await download(denied, rate: .two) }
    await expect(.rangeRequired) { try await download(denied, release: release(size: nil), rate: .two) }
    precondition(MockGitHub.idle)
}

private func parallelTests() async throws {
    for fast in [true, false] {
        let file = try target(), log = Progress(image.count)
        let a = PendingAsset(), b = PendingAsset(), c = PendingAsset()
        MockGitHub.script([redirect(), a.hold, b.hold, c.hold])
        let run = Task { try await download(file, release: large, log: log, parallel: true) }
        let first = try await a.request(0)
        first.slice(0, count: cut, hang: true)
        let second = try await b.request(segment)
        second.slice(segment, count: fast ? segment : cut, hang: !fast)
        let ahead = fast ? segment : cut
        try await log.waitForTraffic(cut + ahead, buffered: ahead)
        for _ in 0..<200 where log.values.last != Int64(cut) { try await Task.sleep(nanoseconds: 5_000_000) }
        try await Task.sleep(nanoseconds: 25_000_000)
        let prefix = try Data(contentsOf: partial(file))
        precondition(!c.started && prefix == image.prefix(cut) && log.values.last == Int64(cut))
        first.finish(cut..<segment)
        let last = try await c.request(2 * segment)
        log.checkTraffic(segment + ahead)
        last.slice(2 * segment)
        if !fast { second.finish((segment + cut)..<(2 * segment)) }
        try await run.value
        let events = log.values
        precondition(log.methods == [.segmented])
        log.checkTraffic(image.count)
        precondition(events.first == 0 && events.last == Int64(image.count) && events == events.sorted())
        try await verified(file, release: large)
    }

    for mode in ["default", "unknown", "ignored", "weak", "unsupported"] {
        let file = try target()
        let build = mode == "unknown" ? release(size: nil, hash: imageSHA) : large
        var steps = [redirect()]
        if mode == "weak" || mode == "unsupported" {
            steps.append {
                $0.checkSegment(0)
                if mode == "weak" { $0.slice(0, count: 0, fields: ["ETag": "W/" + tag]) }
                else { $0.reply(416) }
            }
        }
        steps.append {
            if mode == "ignored" { $0.checkSegment(0) }
            else { $0.expectRange(false) }
            $0.fullImage()
        }
        MockGitHub.script(steps)
        let log = Progress(image.count)
        try await download(file, release: build, log: log, parallel: mode != "default")
        precondition(log.methods == [.single])
        log.checkTraffic(image.count)
        try await verified(file, release: large)
    }
    let small = try target()
    MockGitHub.script([redirect(), { $0.expectRange(false); $0.body() }])
    try await download(small, parallel: true)
    try await verified(small)
}

private func trafficTests() async throws {
    // Only the second lane delivers bytes at first. A short burst must
    // remain visible even when no further network or disk event follows it.
    let file = try target(), log = Progress(image.count), retry = ReconnectLog()
    let a = PendingAsset(), b = PendingAsset()
    let ahead = cut + 64 * 4096
    MockGitHub.script([
        redirect(), a.hold, b.hold,
        { retry.checkDelay(1); redirect(asset + "?sig=PRIVATE")($0) },
        { $0.remaining(cut) },
    ])
    let job = Task {
        try await download(file, release: large, log: log, parallel: true) {
            // Discarding look-ahead on downgrade resets only the buffer.
            log.checkTraffic(cut + ahead)
            retry.record(file, $0, $1, $2, payload: image)
        }
    }
    let first = try await a.request(0)
    first.slice(0, count: 0, hang: true)
    let second = try await b.request(segment)
    second.slice(segment, count: cut, hang: true)
    try await log.waitForTraffic(cut, buffered: cut)
    let before = log.sampleCount
    for offset in stride(from: segment + cut, to: segment + ahead, by: 4096) {
        second.client!.urlProtocol(second, didLoad: image[offset..<(offset + 4096)])
    }
    try await log.waitForTraffic(ahead, buffered: ahead)
    precondition(log.sampleCount - before < 64 && log.values.first == 0 && log.values.allSatisfy { $0 == 0 })
    first.client!.urlProtocol(first, didLoad: image.prefix(cut))
    try await log.waitForTraffic(cut + ahead, buffered: ahead)
    second.fail(.timedOut)
    try await job.value
    precondition(log.methods == [.segmented, .single] && retry.values == [Int64(cut)])
    precondition(log.values.last == Int64(image.count))
    log.checkTraffic(image.count + ahead)
    try await verified(file, release: large)

    // Even a nonempty body on an explicit refusal is not installer traffic.
    let denied = try target(), blocked = Progress()
    MockGitHub.script([redirect(), { $0.reply(429, data: bytes.prefix(cut)) }])
    await expect(.limited) { try await download(denied, log: blocked) }
    blocked.checkTraffic(0)
    precondition(blocked.values.isEmpty)
}

private func parallelPolicyTests() async throws {
    let cases: [(Failure, (MockGitHub) -> Void)] = [
        (.limited, { $0.reply(403) }), (.limited, { $0.reply(429) }), (.network, { $0.reply(503) }),
        (.invalid, { $0.reply(302, fields: ["Location": asset]) }),
        (.invalid, { $0.reply(416) }),
        (.invalid, { $0.reply(200, fields: ["Content-Length": String(image.count), "Content-Type": "application/octet-stream"]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["Content-Range": "bytes 0-4194303/\(image.count)"]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["Content-Range": "bytes 4194304-8388607/9999999"]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["Content-Length": "123"]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["Content-Encoding": "gzip"]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["ETag": "\"different\""]) }),
        (.invalid, { $0.slice(segment, count: 0, fields: ["ETag": "W/" + tag]) }),
        (.invalid, { $0.slice(segment, count: segment + 1) }),
    ]
    for (failure, action) in cases {
        let file = try target(), log = Progress(image.count), pending = PendingAsset()
        MockGitHub.script([redirect(), { $0.checkSegment(0); $0.slice(0, count: cut, hang: true) }, pending.hold])
        let job = Task { try await download(file, release: large, log: log, parallel: true) }
        let second = try await pending.request(segment)
        for _ in 0..<200 where log.values.last != Int64(cut) { try await Task.sleep(nanoseconds: 5_000_000) }
        precondition(log.values.last == Int64(cut))
        action(second)
        await expect(failure) { try await job.value }
        try checkSavedImage(file, cut)
        try await InstallerDownload.discard(large, at: file)
    }
    let file = try target()
    let serve: (MockGitHub) -> Void = { server in
        // Either task can reach the protocol first once the window rolls.
        let range = server.request.value(forHTTPHeaderField: "Range")!
        let start = range.hasPrefix("bytes=\(segment)-") ? segment : 2 * segment
        server.checkSegment(start)
        server.slice(start)
    }
    MockGitHub.script([redirect(), { $0.checkSegment(0); $0.slice(0) }, serve, serve])
    await expect(.mismatch) {
        try await download(file, release: release(size: Int64(image.count), hash: sha), log: Progress(image.count), parallel: true)
    }
    let remaining = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
    precondition(remaining.isEmpty)
}

// Without a panel buffer, a completed out-of-order response belongs to
// one Start only. Only the contiguous prefix belongs on disk.
private func retainedSegmentTests() async throws {
    for mode in ["rejoin", "new-path", "ignored", "changed", "busy", "damaged", "stop"] {
        let file = try target(), log = Progress(image.count), retries = ReconnectLog()
        let a = PendingAsset(), b = PendingAsset()
        let targetAsset = mode == "new-path" ? asset.replacingOccurrences(of: "1c0ffbee", with: "2c0ffbee") : asset
        let signed = targetAsset + "?sig=rotated"
        var steps = [redirect(), a.hold, b.hold]
        if mode != "stop" {
            steps.append { retries.checkDelay(1); redirect(signed)($0) }
            steps.append { server in
                precondition(server.request.url?.absoluteString == signed)
                if mode == "new-path" {
                    server.expectRange(false)
                    server.fullImage()
                    return
                }
                precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(cut)-\(segment - 1)")
                precondition(server.request.value(forHTTPHeaderField: "If-Range") == tag)
                if mode == "ignored" { server.fullImage(); return }
                if mode == "busy" { server.reply(429); return }
                let currentTag = mode == "changed" ? "\"other\"" : tag
                server.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": currentTag,
                    "Content-Length": String(segment - cut),
                    "Content-Range": "bytes \(cut)-\(segment - 1)/\(image.count)"], data: image[cut..<segment])
            }
            if mode == "rejoin" || mode == "damaged" {
                steps.append {
                    precondition($0.request.url?.absoluteString == signed)
                    $0.remaining(2 * segment)
                }
            }
        }
        MockGitHub.script(steps)
        let job = Task {
            try await download(file, release: large, log: log, parallel: true) {
                retries.record(file, $0, $1, $2, payload: image)
            }
        }
        let first = try await a.request(0)
        first.slice(0, count: cut, hang: true)
        let second = try await b.request(segment)
        if mode == "damaged" {
            var damaged = Data(image[segment..<(2 * segment)])
            damaged[0] ^= 1
            second.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                "Content-Length": String(segment),
                "Content-Range": "bytes \(segment)-\(2 * segment - 1)/\(image.count)"], data: damaged)
        } else {
            second.slice(segment)
        }
        try await log.waitForTraffic(cut + segment, buffered: segment)
        first.fail(.networkConnectionLost)
        if mode == "stop" {
            for _ in 0..<100 where retries.values.isEmpty { try await Task.sleep(nanoseconds: 5_000_000) }
            log.checkTraffic(cut + segment, buffered: segment)
            job.cancel()
            do { try await job.value; fatalError("cancelled retry continued") } catch is CancellationError {}
            log.checkTraffic(cut + segment)
            try checkSavedImage(file, cut)
            MockGitHub.script([redirect(), { $0.remaining(cut) }])
            try await download(file, release: large, log: Progress(image.count))
            try await verified(file, release: large)
        } else if mode == "changed" || mode == "busy" {
            await expect(mode == "busy" ? .limited : .invalid) { try await job.value }
            log.checkTraffic(cut + segment)
            try checkSavedImage(file, cut)
            try await InstallerDownload.discard(large, at: file)
        } else if mode == "damaged" {
            await expect(.mismatch) { try await job.value }
            log.checkTraffic(image.count)
            let entries = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
            precondition(entries.isEmpty)
        } else {
            try await job.value
            log.checkTraffic(image.count + (mode == "rejoin" ? 0 : cut + segment))
            if mode == "rejoin" { precondition(log.values == log.values.sorted()) }
            try await verified(file, release: large)
        }
        precondition(retries.values == [Int64(cut)] && MockGitHub.idle)
    }
}

// The last retry can fail after the missing prefix has advanced. Only an
// exhausted transient error may retain the completed response for Retry.
private func exhaustedSegmentTests() async throws {
    for refused in [false, true] {
        let file = try target(), log = Progress(image.count), retries = ReconnectLog()
        let a = PendingAsset(), b = PendingAsset(), buffer = InstallerDownload.PauseBuffer()
        let saved = cut * 2
        func checkGap(_ server: MockGitHub, _ start: Int) {
            precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(start)-\(segment - 1)")
            precondition(server.request.value(forHTTPHeaderField: "If-Range") == tag)
        }
        func gap(_ server: MockGitHub, _ start: Int, _ end: Int) {
            checkGap(server, start)
            server.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                "Content-Length": String(segment - start),
                "Content-Range": "bytes \(start)-\(segment - 1)/\(image.count)"], data: image[start..<end])
        }
        MockGitHub.script([
            redirect(), a.hold, b.hold,
            { retries.checkDelay(1); redirect(asset + "?sig=retry1")($0) },
            { gap($0, cut, saved) }, // short 206, checkpoint the new part of the prefix
            { retries.checkDelay(2); redirect(asset + "?sig=retry2")($0) },
            { server in
                checkGap(server, saved)
                if refused { server.reply(503) } else { server.fail(.timedOut) }
            },
        ])
        let job = Task {
            try await download(file, release: large, log: log, parallel: true, pauseBuffer: buffer) {
                retries.record(file, $0, $1, $2, payload: image)
            }
        }
        let first = try await a.request(0)
        first.slice(0, count: cut - 1, hang: true)
        let second = try await b.request(segment)
        second.slice(segment)
        try await log.waitForTraffic(cut - 1 + segment, buffered: segment)
        first.client!.urlProtocol(first, didLoad: image[(cut - 1)..<cut])
        try await log.waitForTraffic(cut + segment, buffered: segment)
        first.fail(.networkConnectionLost)
        await expect(.network) { try await job.value }
        precondition(MockGitHub.idle && retries.values == [Int64(cut), Int64(saved)])
        log.checkTraffic(saved + segment)
        try checkSavedImage(file, saved)
        if refused {
            precondition(buffer.byteCount == 0)
            try await InstallerDownload.discard(large, at: file)
            continue
        }
        precondition(buffer.byteCount == segment && log.values.last == Int64(saved))
        let next = Progress(image.count)
        MockGitHub.script([redirect(asset + "?sig=manual"), { gap($0, saved, segment) }, { $0.remaining(2 * segment) }])
        try await download(file, release: large, log: next, parallel: true, pauseBuffer: buffer)
        next.checkTraffic(image.count - saved - segment)
        precondition(MockGitHub.idle && buffer.byteCount == 0 && next.carries == [Int64(segment), 0])
        try await verified(file, release: large)
    }
}

// A pause can carry one complete tail across explicit Continue clicks.
// Keep the test fixture separate from reconnect, whose budget is per click.
private func pausedSegmentTests() async throws {
    for mode in ["resume", "again", "during-reconnect", "partial", "no-eof", "single", "other-file",
                 "new-path", "ignored", "changed", "busy", "damaged"] {
        let file = try target(), log = Progress(image.count), retries = ReconnectLog()
        let a = PendingAsset(), b = PendingAsset(), buffer = InstallerDownload.PauseBuffer()
        MockGitHub.script([redirect(), a.hold, b.hold])
        let job = Task {
            try await download(file, release: large, log: log, parallel: true, pauseBuffer: buffer) {
                retries.record(file, $0, $1, $2, payload: image)
            }
        }
        let first = try await a.request(0)
        first.slice(0, count: cut - 1, hang: true)
        let second = try await b.request(segment)
        let size = mode == "partial" ? cut : segment
        if mode == "damaged" {
            var data = Data(image[segment..<(2 * segment)])
            data[0] ^= 1
            second.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                "Content-Length": String(segment),
                "Content-Range": "bytes \(segment)-\(2 * segment - 1)/\(image.count)"], data: data)
        } else {
            second.slice(segment, count: size, hang: mode == "partial" || mode == "no-eof")
        }
        try await log.waitForTraffic(cut - 1 + size, buffered: size)
        // Observe a later delegate callback rather than racing response completion.
        first.client!.urlProtocol(first, didLoad: image[(cut - 1)..<cut])
        try await log.waitForTraffic(cut + size, buffered: size)
        if mode == "during-reconnect" {
            first.fail(.networkConnectionLost)
            for _ in 0..<100 where retries.values.isEmpty { try await Task.sleep(nanoseconds: 5_000_000) }
            precondition(!retries.values.isEmpty)
        }
        job.cancel()
        do { try await job.value; fatalError("pause ignored") } catch is CancellationError {}
        log.checkTraffic(cut + size)
        try checkSavedImage(file, cut)
        let incomplete = mode == "partial" || mode == "no-eof"
        precondition(buffer.byteCount == (incomplete ? 0 : Int64(segment)), mode)
        if mode == "other-file" {
            // Identical release and prefix in a second directory are insufficient.
            let other = try target(), unrelated = Progress(image.count)
            let seed = Progress(image.count)
            MockGitHub.script([redirect(), { server in
                server.reply(200, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                    "Content-Length": String(image.count)], data: image.prefix(cut), hang: true)
            }])
            let otherJob = Task { try await download(other, release: large, log: seed) }
            try await seed.waitForTraffic(cut, buffered: 0)
            otherJob.cancel()
            do { try await otherJob.value; fatalError("seed pause ignored") } catch is CancellationError {}
            try checkSavedImage(other, cut)
            MockGitHub.script([redirect(), { $0.checkSegment(cut); $0.fullImage() }])
            try await download(other, release: large, log: unrelated, parallel: true, pauseBuffer: buffer)
            precondition(unrelated.carries.isEmpty && buffer.byteCount == 0)
            try await verified(other, release: large)
            try await InstallerDownload.discard(large, at: file)
            continue
        }
        if incomplete || mode == "single" {
            MockGitHub.script([redirect(), { $0.remaining(cut) }])
            let single = Progress(image.count)
            try await download(file, release: large, log: single, pauseBuffer: buffer)
            single.checkTraffic(image.count - cut)
            precondition(single.carries.isEmpty && buffer.byteCount == 0)
            try await verified(file, release: large)
            continue
        }
        if mode == "again" {
            let middle = Progress(image.count)
            MockGitHub.script([redirect(), { server in
                precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(cut)-\(segment - 1)")
                server.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                    "Content-Length": String(segment - cut),
                    "Content-Range": "bytes \(cut)-\(segment - 1)/\(image.count)"], data: image[cut..<(2 * cut)], hang: true)
            }])
            let next = Task { try await download(file, release: large, log: middle, parallel: true, pauseBuffer: buffer) }
            try await middle.waitForTraffic(cut, buffered: 0)
            next.cancel()
            do { try await next.value; fatalError("second pause ignored") } catch is CancellationError {}
            precondition(middle.carries == [Int64(segment), 0] && buffer.byteCount == segment)
            try checkSavedImage(file, 2 * cut)
        }
        let start = mode == "again" ? 2 * cut : cut
        let path = mode == "new-path" ? asset.replacingOccurrences(of: "1c0ffbee", with: "2c0ffbee") : asset
        let signed = path + "?sig=rotated", next = Progress(image.count)
        var steps = [redirect(signed)]
        steps.append { server in
            precondition(server.request.url?.absoluteString == signed)
            if mode == "new-path" { server.expectRange(false); server.fullImage(); return }
            precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(start)-\(segment - 1)")
            precondition(server.request.value(forHTTPHeaderField: "If-Range") == tag)
            if mode == "ignored" { server.fullImage(); return }
            if mode == "busy" { server.reply(429); return }
            let currentTag = mode == "changed" ? "\"other\"" : tag
            server.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": currentTag,
                "Content-Length": String(segment - start),
                "Content-Range": "bytes \(start)-\(segment - 1)/\(image.count)"], data: image[start..<segment])
        }
        if ["resume", "again", "during-reconnect", "damaged"].contains(mode) {
            steps.append { $0.remaining(2 * segment) }
        }
        MockGitHub.script(steps)
        let resume = Task { try await download(file, release: large, log: next, parallel: true, pauseBuffer: buffer) }
        if mode == "changed" || mode == "busy" {
            await expect(mode == "busy" ? .limited : .invalid) { try await resume.value }
            try checkSavedImage(file, start)
            try await InstallerDownload.discard(large, at: file)
        } else if mode == "damaged" {
            await expect(.mismatch) { try await resume.value }
            let entries = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
            precondition(entries.isEmpty)
        } else {
            try await resume.value
            try await verified(file, release: large)
            next.checkTraffic(mode == "ignored" || mode == "new-path" ? image.count : image.count - start - segment)
        }
        precondition(next.carries == [Int64(segment), 0] && buffer.byteCount == 0)
    }
}

// A short final range can arrive before the middle. Both automatic
// attempts must share the same budget and never fetch that suffix again.
private func retainedEndTests() async throws {
    let file = try target(), log = Progress(image.count), retry = ReconnectLog()
    let a = PendingAsset(), b = PendingAsset(), c = PendingAsset()
    let after = segment + cut, later = after + cut, end = 2 * segment
    func gap(_ start: Int, limit: Int) -> (MockGitHub) -> Void {
        { server in
            precondition(server.request.value(forHTTPHeaderField: "Range") == "bytes=\(start)-\(end - 1)")
            precondition(server.request.value(forHTTPHeaderField: "If-Range") == tag)
            server.reply(206, fields: ["Content-Type": "application/octet-stream", "ETag": tag,
                "Content-Length": String(end - start),
                "Content-Range": "bytes \(start)-\(end - 1)/\(image.count)"], data: image[start..<limit])
        }
    }
    MockGitHub.script([redirect(), a.hold, b.hold, c.hold,
        { retry.checkDelay(1); redirect()($0) }, gap(after, limit: later),
        { retry.checkDelay(2); redirect()($0) }, gap(later, limit: end)])
    let job = Task {
        try await download(file, release: large, log: log, parallel: true) {
            retry.record(file, $0, $1, $2, payload: image)
        }
    }
    let first = try await a.request(0)
    first.slice(0, count: cut, hang: true)
    let middle = try await b.request(segment)
    middle.slice(segment, count: cut, hang: true)
    try await log.waitForTraffic(cut * 2, buffered: cut)
    first.finish(cut..<segment)
    let last = try await c.request(end)
    last.slice(end)
    let suffix = image.count - end
    try await log.waitForTraffic(after + suffix, buffered: suffix)
    middle.fail(.timedOut)
    try await job.value
    log.checkTraffic(image.count)
    precondition(retry.values == [Int64(after), Int64(later)])
    precondition(log.values.last == Int64(image.count) && log.values == log.values.sorted())
    precondition(MockGitHub.idle)
    try await verified(file, release: large)
}

private func parallelRecoveryTests() async throws {
    let file = try target(), log = Progress(image.count)
    let a = PendingAsset(), b = PendingAsset()
    MockGitHub.script([redirect(), a.hold, b.hold])
    let run = Task { try await download(file, release: large, log: log, parallel: true) }
    let first = try await a.request(0)
    first.slice(0, count: cut, hang: true)
    let second = try await b.request(segment)
    second.slice(segment, count: cut, hang: true)
    try await log.waitForTraffic(2 * cut, buffered: cut)
    for _ in 0..<200 where log.values.last != Int64(cut) { try await Task.sleep(nanoseconds: 5_000_000) }
    precondition(log.values.last == Int64(cut))
    await expect(.busy) { try await InstallerDownload.discard(large, at: file) }
    await expect(.busy) { try await download(file, release: large, parallel: true) }
    run.cancel()
    do { try await run.value; fatalError("parallel pause was ignored") } catch is CancellationError {}
    for _ in 0..<200 where !first.cancelled || !second.cancelled { try await Task.sleep(nanoseconds: 5_000_000) }
    precondition(first.cancelled && second.cancelled)
    log.checkTraffic(2 * cut)
    try checkSavedImage(file, cut)

    // An inexact resume may not borrow a second lane or overwrite the old prefix.
    MockGitHub.script([redirect(), {
        $0.checkSegment(cut)
        $0.slice(cut, count: 0, fields: ["ETag": "\"different\""])
    }])
    let rejected = Progress(image.count)
    await expect(.invalid) { try await download(file, release: large, log: rejected, parallel: true) }
    rejected.checkTraffic(0)
    try checkSavedImage(file, cut)

    // One budget across both lanes. First the look-ahead lane drops, then
    // the single-stream retry gets a clean short EOF. Each retry needs a
    // new redirect, and neither may re-open the second lane.
    let retries = ReconnectLog(), events = Progress(image.count)
    let x = PendingAsset()
    let protectedAsset = asset + "?sig=PRIVATE"
    let rotated = asset + "?sig=rotated"
    let start2 = cut * 2, start3 = cut * 3
    MockGitHub.script([
        redirect(protectedAsset), {
            $0.checkSegment(cut, signed: protectedAsset)
            $0.slice(cut, count: cut, hang: true)
        }, x.hold,
        { retries.checkDelay(1); redirect(rotated)($0) },
        { precondition($0.request.url?.absoluteString == rotated); $0.remaining(start2, count: cut) },
        { retries.checkDelay(2); redirect()($0) },
        { $0.expectRange(true, offset: start3); $0.fail(.timedOut) },
    ])
    let reconnecting = Task {
        try await download(file, release: large, log: events, parallel: true) {
            events.checkTraffic(Int($1) - cut)
            retries.record(file, $0, $1, $2, payload: image)
        }
    }
    let lookahead = try await x.request(cut + segment, signed: protectedAsset)
    for _ in 0..<200 where events.values.last != Int64(start2) { try await Task.sleep(nanoseconds: 5_000_000) }
    precondition(events.values.last == Int64(start2))
    lookahead.fail(.networkConnectionLost)
    await expect(.network) { try await reconnecting.value }
    events.checkTraffic(start3 - cut)
    precondition(retries.values == [Int64(start2), Int64(start3)] && MockGitHub.idle)
    try checkSavedImage(file, start3)

    // Crossing below 8 MiB remaining switches to a normal open-ended
    // conditional resume, even though the original image is large enough.
    let last = image.count - 8 * mib + 1
    let next = PendingAsset(), waiting = PendingAsset()
    let resumed = Progress(image.count)
    MockGitHub.script([redirect(), next.hold, waiting.hold])
    let pause = Task { try await download(file, release: large, log: resumed, parallel: true) }
    let live = try await next.request(start3)
    live.slice(start3, count: last - start3, hang: true)
    _ = try await waiting.request(start3 + segment)
    for _ in 0..<200 where resumed.values.last != Int64(last) { try await Task.sleep(nanoseconds: 5_000_000) }

    // One more write may land within the 100 ms progress throttle. A pause
    // must report the committed checkpoint, even if the next tick never fires.
    let settled = last + 2047
    live.client!.urlProtocol(live, didLoad: image[last..<settled])
    let temporary = try partial(file)
    for _ in 0..<200 {
        if try temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize == settled { break }
        try await Task.sleep(nanoseconds: 5_000_000)
    }
    pause.cancel()
    do { try await pause.value; fatalError("pause ignored") } catch is CancellationError {}
    try checkSavedImage(file, settled)
    precondition(resumed.values.last == Int64(settled), "paused meter must equal the saved receipt")
    resumed.checkTraffic(settled - start3)
    MockGitHub.script([redirect(), { $0.remaining(settled) }])
    try await download(file, release: large, log: Progress(image.count), parallel: true)
    try await verified(file, release: large)

    // A progressing head and an idle second request. More than 8 MiB
    // still remain, so only an explicit downgrade will request the suffix.
    let slow = try target(), head = PendingAsset(), tail = PendingAsset()
    let history = Progress(image.count), retry = ReconnectLog()
    MockGitHub.script([
        redirect(), head.hold, tail.hold,
        { retry.checkDelay(1); redirect(rotated)($0) },
        { precondition($0.request.url?.absoluteString == rotated); $0.remaining(start2) },
    ])
    let recovering = Task {
        try await download(slow, release: large, log: history, parallel: true) {
            retry.record(slow, $0, $1, $2, payload: image)
        }
    }
    let active = try await head.request(0)
    active.slice(0, count: cut, hang: true)
    let stalled = try await tail.request(segment)
    stalled.slice(segment, count: 0, hang: true)
    for _ in 0..<200 where history.values.last != Int64(cut) { try await Task.sleep(nanoseconds: 5_000_000) }
    try await Task.sleep(nanoseconds: 110_000_000)
    active.client!.urlProtocol(active, didLoad: image[cut..<start2])
    for _ in 0..<200 where history.values.last != Int64(start2) { try await Task.sleep(nanoseconds: 5_000_000) }
    precondition(history.values.last == Int64(start2))
    stalled.fail(.timedOut)
    try await recovering.value
    precondition(history.methods == [.segmented, .single])
    history.checkTraffic(image.count)
    precondition(retry.values == [Int64(start2)] && history.values == history.values.sorted())
    try await verified(slow, release: large)
}

private func policyTests() async throws {
    let file = try target()
    for bad in [release(chip: MacChip.native == .apple ? .intel : .apple), release(hash: ""), release(hash: sha.uppercased()),
                release(suffix: "?token=PRIVATE"), release(size: 512 * 1024 * 1024 + 1), release(size: 1)] {
        await expect(.invalid) { try await download(file, release: bad) }
    }
    for bad in [file.deletingLastPathComponent().appendingPathComponent("other.dmg"), source.downloadURL] {
        await expect(.destination) { try await download(bad) }
    }
    for next in [source.downloadURL.absoluteString, asset + "#identity", asset + "/extra",
                 asset.replacingOccurrences(of: "https:", with: "http:"),
                 asset.replacingOccurrences(of: ".com/", with: ".com.invalid/"),
                 asset.replacingOccurrences(of: ".com/", with: ".com:443/"),
                 asset.replacingOccurrences(of: "1477976427", with: "9999999999"),
                 asset.replacingOccurrences(of: "/1c0f", with: "/%2e%2e/1c0f")] {
        MockGitHub.script([redirect(next)])
        await expect(.invalid) { try await download(file) }
    }
    MockGitHub.script([redirect(), { $0.reply(302, fields: ["Location": asset]) }])
    await expect(.invalid) { try await download(file) }
    for (code, failure) in [(403, Failure.limited), (404, .unavailable), (429, .limited), (503, .network),
                            (301, .invalid), (206, .invalid)] {
        MockGitHub.script([{ $0.reply(code) }])
        await expect(failure) { try await download(file) }
    }
    for fields in [["Content-Length": "536870913"], ["Content-Length": "1"], ["Content-Length": "0"],
                   ["Content-Type": "text/html"], ["Content-Encoding": "gzip"], ["Content-Range": "bytes 0-1/2"]] {
        MockGitHub.script([{ $0.body(Data(), fields: fields) }])
        await expect(.invalid) { try await download(file, release: release(size: nil)) }
    }
    for error in [URLError.Code.secureConnectionFailed, .cancelled, .badServerResponse] {
        MockGitHub.script([{ $0.fail(error) }])
        await expect(.network) { try await download(file) }
    }
    MockGitHub.script([{ $0.body(Data(), failure: true) }, refuseReconnect])
    let retries = ReconnectLog()
    await expect(.network) { try await download(file) { retries.record(file, $0, $1, $2) } }
    precondition(retries.values == [0])
    MockGitHub.script([{ $0.body(bytes + Data([1])) }])
    await expect(.invalid) { try await download(file) }
    MockGitHub.script([{ $0.body(Data(repeating: 0, count: bytes.count)) }])
    await expect(.mismatch) { try await download(file) }
    let remaining = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
    precondition(remaining.isEmpty)
}

private func diskTests() async throws {
    let file = try target()
    let victim = file.deletingLastPathComponent().appendingPathComponent("unrelated")
    let original = Data("not an installer".utf8)
    try original.write(to: victim)
    try fs.createSymbolicLink(at: file, withDestinationURL: victim)
    await expect(.exists) { try await download(file) }
    let alias = file.deletingLastPathComponent().appendingPathComponent("alias")
    try fs.createSymbolicLink(at: alias, withDestinationURL: file.deletingLastPathComponent())
    await expect(.destination) { try await download(alias.appendingPathComponent(source.fileName)) }

    let path = try target()
    try await interrupted(path)
    let tmp = try partial(path)
    try fs.linkItem(at: tmp, to: tmp.appendingPathExtension("link"))
    await expect(.changed) { try await download(path) }
    await expect(.changed) { try await InstallerDownload.discard(source, at: path) }
    try fs.removeItem(at: tmp.appendingPathExtension("link"))
    let handle = try FileHandle(forWritingTo: tmp)
    try handle.write(contentsOf: Data([7]))
    try handle.close()
    await expect(.changed) { try await download(path) }
    try fs.removeItem(at: tmp)
    try fs.createSymbolicLink(at: tmp, withDestinationURL: victim)
    await expect(.changed) { try await download(path) }
    await expect(.changed) { try await InstallerDownload.discard(source, at: path) }
    try fs.removeItem(at: tmp)
    try original.write(to: tmp)
    try fs.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
    await expect(.changed) { try await download(path) }
    await expect(.changed) { try await InstallerDownload.discard(source, at: path) }
    for url in [tmp, victim] {
        let data = try Data(contentsOf: url)
        precondition(data == original)
    }

    for mode in ["target", "rename", "quarantine", "mutate", "swap"] {
        let target = try target()
        MockGitHub.script([{ $0.body() }])
        let failure: Failure = mode == "target" ? .exists : mode == "quarantine" ? .quarantine : .changed
        await expect(failure) {
            let config = URLSessionConfiguration.ephemeral
            config.protocolClasses = [MockGitHub.self]
            try await InstallerDownload.receive(source, to: target, configuration: config) { n, total in
                if n != total { return }
                let stage = try! partial(target)
                if mode == "target" {
                    try! original.write(to: target)
                } else if mode == "rename" {
                    let dir = target.deletingLastPathComponent()
                    try! fs.moveItem(at: dir, to: dir.appendingPathExtension("moved"))
                    try! fs.createDirectory(at: dir, withIntermediateDirectories: false)
                } else if mode == "quarantine" {
                    // Simulate a filesystem losing the attribute on this synthetic, unmounted fixture.
                    precondition(removexattr(stage.path, "com.apple.quarantine", 0) == 0)
                } else if mode == "swap" {
                    try! fs.moveItem(at: stage, to: stage.appendingPathExtension("moved"))
                    try! original.write(to: stage)
                } else {
                    let edit = try! FileHandle(forWritingTo: stage)
                    try! edit.write(contentsOf: Data([71]))
                    try! edit.close()
                }
            }
        }
        if mode == "target" {
            let data = try Data(contentsOf: target)
            precondition(data == original)
        } else {
            precondition(!fs.fileExists(atPath: target.path))
            if mode == "swap" {
                let dir = target.deletingLastPathComponent()
                let items = try fs.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
                let kept = try Data(contentsOf: items.first { $0.pathExtension == "partial" }!)
                precondition(kept == original)
            }
        }
    }
}

private func marker(_ file: URL) throws -> Data {
    var data = [UInt8](repeating: 0, count: 2048)
    let n = getxattr(file.path, "local.blockisle.installer", &data, data.count, 0, 0)
    guard n > 0 else { throw Failure.changed }
    return Data(data.prefix(n))
}

private func replaceMarker(_ path: URL, _ fields: [String: Any]) throws {
    let raw = try JSONSerialization.data(withJSONObject: fields)
    let rc = raw.withUnsafeBytes {
        setxattr(path.path, "local.blockisle.installer", $0.baseAddress, $0.count, 0, XATTR_REPLACE)
    }
    precondition(rc == 0)
}

private func closedTests() async throws {
    // A clean stop has an exact length, including records from the previous
    // installer. Never treat bytes appended later as an interrupted write.
    for legacy in [false, true] {
        let file = try target()
        try await interrupted(file)
        let path = try partial(file)
        if legacy {
            var meta = try JSONSerialization.jsonObject(with: marker(path)) as! [String: Any]
            var st = stat()
            precondition(lstat(path.path, &st) == 0)
            let born = st.st_birthtimespec
            let id = "\(path.lastPathComponent):\(st.st_dev):\(st.st_ino):\(born.tv_sec):\(born.tv_nsec)"
            meta["inFlight"] = nil
            meta["binding"] = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
            try replaceMarker(path, meta)
        }
        let edit = try FileHandle(forWritingTo: path)
        try edit.seekToEnd()
        try edit.write(contentsOf: bytes[cut..<(cut + 1)])
        await expect(.changed) { try await download(file) }
        await expect(.changed) { try await InstallerDownload.discard(source, at: file) }
        let kept = try Data(contentsOf: path)
        precondition(kept == bytes.prefix(cut + 1))
        try edit.truncate(atOffset: UInt64(cut))
        try edit.close()
        MockGitHub.script([redirect(), { $0.expectRange(true); $0.body(bytes.dropFirst(cut), status: 206) }])
        try await download(file)
        try await verified(file)
    }
}

// Run only in a child of installer-download.test.mjs. Keep the response
// open and kill this process after the observed bytes reach disk. There is
// no cancellation handler, successful HTTP completion or defer cleanup.
private func crash(_ file: URL, point: String) async throws {
    let length: Int
    switch point {
    case "headers": length = 0
    case "early": length = cut
    case "timer": length = cut + 73
    case "boundary": length = 2 * mib
    case "tail": length = 2 * mib + cut
    case "end": length = bytes.count
    default: fatalError("unknown crash point")
    }
    let progress = Progress()
    MockGitHub.script([redirect(asset + "?sig=PRIVATE"), { server in
        server.body(bytes.prefix(point == "timer" ? cut : length), hang: true)
        if point == "timer" {
            _ = Task { @Sendable in
                while progress.values.last != Int64(cut) { try await Task.sleep(nanoseconds: 10_000_000) }
                try await Task.sleep(nanoseconds: 5_100_000_000)
                server.client?.urlProtocol(server, didLoad: bytes[cut..<length])
            }
        }
    }])
    let job = Task { try await download(file, log: progress) }
    let committed = point == "timer" ? length : min(length, bytes.count - 1) / mib * mib
    for _ in 0..<(point == "timer" ? 1600 : 500) {
        try await Task.sleep(nanoseconds: 5_000_000)
        let items = try fs.contentsOfDirectory(at: file.deletingLastPathComponent(), includingPropertiesForKeys: nil)
        guard let tmp = items.first(where: { $0.pathExtension == "partial" }),
              (try tmp.resourceValues(forKeys: [.fileSizeKey])).fileSize == length,
              let raw = try? marker(tmp), let meta = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
              meta["inFlight"] as? Bool == true, meta["length"] as? Int == committed else { continue }
        precondition(!String(decoding: raw, as: UTF8.self).contains("PRIVATE"))
        kill(getpid(), SIGKILL)
    }
    job.cancel()
    fatalError("missing durable checkpoint")
}

private func recover(_ file: URL, mode: String) async throws {
    let path = try partial(file)
    let checkpoint: Int
    switch mode {
    case "headers", "early": checkpoint = 0
    case "timer": checkpoint = cut + 73
    case "end": checkpoint = 3 * mib
    default: checkpoint = 2 * mib
    }
    let raw = try marker(path)
    let meta = try JSONSerialization.jsonObject(with: raw) as! [String: Any]
    let prefix = SHA256.hash(data: bytes.prefix(checkpoint)).map { String(format: "%02x", $0) }.joined()
    precondition(meta["length"] as? Int == checkpoint && meta["digest"] as? String == prefix)
    let old = try Data(contentsOf: path)
    precondition(old == bytes.prefix(old.count))
    let moved = asset.replacingOccurrences(of: "1c0ffbee", with: "1c0ffabc")
    let continuation: (MockGitHub) -> Void = { server in
        server.expectRange(checkpoint > 0, offset: checkpoint)
        server.body(bytes.dropFirst(checkpoint), status: checkpoint == 0 ? 200 : 206, offset: checkpoint)
    }
    if ["wrongPrefix", "wrongTail", "moved", "metadata", "oversize", "quarantine", "conflict"].contains(mode) {
        let location = mode == "moved" ? try target() : file
        if mode == "moved" {
            try fs.moveItem(at: path, to: location.deletingLastPathComponent().appendingPathComponent(path.lastPathComponent))
        } else if mode == "metadata" {
            var edited = meta
            edited["origin"] = String(repeating: "0", count: 64)
            try replaceMarker(path, edited)
        } else if mode == "quarantine" {
            precondition(removexattr(path.path, "com.apple.quarantine", 0) == 0)
        } else if mode != "conflict" {
            let edit = try FileHandle(forWritingTo: path)
            if mode == "oversize" {
                try edit.truncate(atOffset: UInt64(checkpoint + mib + 1))
            } else {
                try edit.seek(toOffset: UInt64(mode == "wrongPrefix" ? 0 : checkpoint + 5))
                try edit.write(contentsOf: Data([17]))
            }
            try edit.close()
        }
        let item = location.deletingLastPathComponent().appendingPathComponent(path.lastPathComponent)
        let content = try Data(contentsOf: item)
        let stamp = try marker(item)
        if mode == "wrongTail" { MockGitHub.script([redirect(), continuation]) }
        if mode == "conflict" {
            MockGitHub.script([redirect(moved), { server in
                server.expectRange(false)
                var different = bytes
                different[checkpoint - 1] ^= 1
                server.body(different)
            }])
        }
        let error: Failure = mode == "quarantine" ? .quarantine : .changed
        await expect(error) { try await download(location) }
        await expect(error) { try await InstallerDownload.discard(source, at: location) }
        let retained = try Data(contentsOf: item)
        let retainedStamp = try marker(item)
        precondition(retained == content && retainedStamp == stamp && !fs.fileExists(atPath: location.path))
        return
    }
    if mode == "interruptedReplay" {
        // A new object gets no Range. A failed full replay and a short
        // 206 both leave the original prefix and the unconfirmed tail alone.
        MockGitHub.script([redirect(moved), { $0.expectRange(false); $0.body(bytes.prefix(cut)) }])
        await expect(.network) { try await download(file) }
        MockGitHub.script([redirect(), {
            $0.expectRange(true, offset: checkpoint)
            $0.body(bytes[checkpoint..<(checkpoint + 42)], status: 206, offset: checkpoint)
        }])
        await expect(.network) { try await download(file) }
        let retained = try Data(contentsOf: path)
        let receipt = try marker(path)
        precondition(retained == old && receipt == raw)
    }
    let log = Progress()
    if mode == "newSource" {
        MockGitHub.script([redirect(moved), { $0.expectRange(false); $0.body() }])
    } else {
        MockGitHub.script([redirect(asset + "?sig=new"), continuation])
    }
    try await download(file, log: log)
    precondition(log.values.first == Int64(mode == "newSource" ? 0 : checkpoint))
    log.checkTraffic(bytes.count - (mode == "newSource" ? 0 : checkpoint))
    precondition(log.values.last == Int64(bytes.count))
    try await verified(file)
}

@main
private struct InstallerTests {
    static func main() async throws {
        if let stage = CommandLine.arguments.dropFirst().first {
            let file = URL(fileURLWithPath: fs.currentDirectoryPath).appendingPathComponent(source.fileName)
            switch stage {
            case "parallel":
                try await parallelTests()
                try await trafficTests()
            case "paced": try await pacedTests()
            case "parallel-policy": try await parallelPolicyTests()
            case "pause-buffer": try await pausedSegmentTests()
            case "exhausted-buffer": try await exhaustedSegmentTests()
            case "retained-end": try await retainedEndTests()
            case "retained-segment": try await retainedSegmentTests()
            case "parallel-recovery": try await parallelRecoveryTests()
            case "reconnect": try await reconnectTests()
            case "reconnect-boundaries": try await reconnectBoundaries()
            case "ranges": try await rangeTests()
            case "checkpoint":
                try await interrupted(file)
            case "resume":
                MockGitHub.script([redirect(asset + "?sig=new"), {
                    $0.expectRange(true)
                    $0.body(bytes.dropFirst(cut), status: 206)
                }])
                try await download(file, release: release(size: nil))
                try await verified(file)
            default:
                if stage.hasPrefix("kill-") { try await crash(file, point: String(stage.dropFirst(5))) }
                else if stage.hasPrefix("recover-") { try await recover(file, mode: String(stage.dropFirst(8))) }
                else { fatalError("unexpected step") }
            }
            precondition(MockGitHub.idle)
            return
        }
        let file = try target()
        MockGitHub.script([redirect(asset + "?sig=one"), {
            precondition($0.request.url?.absoluteString == asset + "?sig=one")
            $0.expectRange(false)
            $0.body()
        }])
        let log = Progress()
        try await download(file, release: release(size: nil), log: log)
        precondition(log.values.first == 0 && log.values.last == Int64(bytes.count))
        try await verified(file)
        await expect(.exists) { try await download(file) }
        try await InstallerDownload.discard(source, at: file)
        try await verified(file)
        print("Fresh download and quarantine passed")

        let resumed = try target()
        try await interrupted(resumed)
        MockGitHub.script([redirect(asset + "?sig=fresh"), {
            $0.expectRange(true)
            $0.body(bytes.dropFirst(cut), status: 206)
        }])
        let continued = Progress()
        try await download(resumed, log: continued)
        precondition(continued.values.first == Int64(cut) && continued.values.last == Int64(bytes.count))
        continued.checkTraffic(bytes.count - cut)
        try await verified(resumed)
        print("Verified range resume passed")
        try await pauseTests()
        print("Cancellation, locking and discard passed")
        try await policyTests()
        print("Source and payload policy passed")
        try await diskTests()
        try await closedTests()
        precondition(MockGitHub.idle)
        print("Installer offline checks passed")
    }
}
