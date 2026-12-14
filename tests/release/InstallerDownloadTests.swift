import Foundation
import CryptoKit
import Darwin

private typealias Failure = InstallerDownload.Failure
private let bytes = Data((0..<(1_048_576 + 313)).map { UInt8(truncatingIfNeeded: $0 &* 17) })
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

private final class MockGitHub: URLProtocol {
    static var steps: [(MockGitHub) -> Void] = []
    static func script(_ steps: [(MockGitHub) -> Void]) {
        precondition(self.steps.isEmpty, "missed expected request")
        self.steps = steps
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        precondition(request.httpMethod == "GET" && request.httpBody == nil)
        precondition(request.value(forHTTPHeaderField: "Accept-Encoding") == "identity")
        for key in ["Authorization", "Cookie", "Referer", "Proxy-Authorization"] {
            precondition(request.value(forHTTPHeaderField: key) == nil)
        }
        precondition(!Self.steps.isEmpty, "unexpected request")
        Self.steps.removeFirst()(self)
    }
    override func stopLoading() {}

    func reply(_ code: Int, fields: [String: String] = [:], data: Data? = nil, hang: Bool = false,
               failure: Bool = false) {
        let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: fields)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data { client!.urlProtocol(self, didLoad: data) }
        if failure { client!.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)) }
        else if !hang { client!.urlProtocolDidFinishLoading(self) }
    }

    func body(_ data: Data = bytes, status: Int = 200, fields: [String: String] = [:],
              hang: Bool = false, failure: Bool = false) {
        var headers = ["Content-Type": "application/octet-stream", "ETag": tag,
                       "Content-Length": String(status == 200 ? bytes.count : bytes.count - cut)]
        if status == 206 { headers["Content-Range"] = "bytes \(cut)-\(bytes.count - 1)/\(bytes.count)" }
        headers.merge(fields, uniquingKeysWith: { _, new in new })
        reply(status, fields: headers, data: data, hang: hang, failure: failure)
    }

    func expectRange(_ resume: Bool) {
        precondition(request.value(forHTTPHeaderField: "Range") == (resume ? "bytes=\(cut)-" : nil))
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
    var values: [Int64] { lock.lock(); defer { lock.unlock() }; return events }
    func add(_ n: Int64, _ total: Int64) {
        precondition(total == bytes.count && (0...total).contains(n))
        lock.lock()
        events.append(n)
        lock.unlock()
    }
}

private func download(_ file: URL, release: MacRelease = source, log: Progress = Progress()) async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockGitHub.self]
    config.httpAdditionalHeaders = ["Authorization": "must-not-be-used", "Cookie": "a=b"]
    try await InstallerDownload.receive(release, to: file, configuration: config) { log.add($0, $1) }
}

private func expect(_ error: Failure, _ fn: () async throws -> Void,
                    line: UInt = #line) async {
    do { try await fn(); fatalError("expected failure at \(line)") }
    catch let actual as Failure {
        precondition(actual == error, "expected \(error), got \(actual) at \(line)")
        precondition(!actual.explanation.contains("https:") && !actual.explanation.contains("PRIVATE"))
    } catch { fatalError("unexpected failure at \(line)") }
}

private let fs = FileManager.default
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

private func verified(_ file: URL) async throws {
    try await source.verify(file)
    let info = try file.resourceValues(forKeys: [.quarantinePropertiesKey])
    precondition(info.quarantineProperties?["LSQuarantineAgentName"] as? String == "BlockIsle")
    precondition(getxattr(file.path, "local.blockisle.installer", nil, 0, 0, 0) < 0)
    let names = try fs.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
    precondition(names == [source.fileName])
}

private func interrupted(_ file: URL, validator: String = tag) async throws {
    MockGitHub.script([redirect(asset + "?token=PRIVATE"), {
        $0.expectRange(false)
        // Deterministic short body. URLProtocol may discard queued bytes if
        // didFailWithError is called before dataTask has consumed them.
        $0.body(bytes.prefix(cut), fields: ["ETag": validator])
    }])
    await expect(.network) { try await download(file) }
    let path = try partial(file)
    let saved = try Data(contentsOf: path)
    precondition(saved == bytes.prefix(cut))
    var marker = [UInt8](repeating: 0, count: 2048)
    let n = getxattr(path.path, "local.blockisle.installer", &marker, marker.count, 0, 0)
    let text = String(decoding: marker.prefix(max(n, 0)), as: UTF8.self)
    precondition(n > 0 && !text.contains("PRIVATE") && !text.contains("https:") && !text.contains(file.path))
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
    MockGitHub.script([{ $0.body(Data(), failure: true) }])
    await expect(.network) { try await download(file) }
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

@main
private struct InstallerTests {
    static func main() async throws {
        if let stage = CommandLine.arguments.dropFirst().first {
            let file = URL(fileURLWithPath: fs.currentDirectoryPath).appendingPathComponent(source.fileName)
            switch stage {
            case "checkpoint":
                try await interrupted(file)
            case "resume":
                MockGitHub.script([redirect(asset + "?sig=new"), {
                    $0.expectRange(true)
                    $0.body(bytes.dropFirst(cut), status: 206)
                }])
                try await download(file, release: release(size: nil))
                try await verified(file)
            default: fatalError("unexpected step")
            }
            precondition(MockGitHub.steps.isEmpty)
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
        try await verified(resumed)
        print("Verified range resume passed")
        try await pauseTests()
        print("Cancellation, locking and discard passed")
        try await rangeTests()
        print("Response changes and fallback passed")
        try await policyTests()
        print("Source and payload policy passed")
        try await diskTests()
        precondition(MockGitHub.steps.isEmpty)
        print("Installer offline checks passed")
    }
}
