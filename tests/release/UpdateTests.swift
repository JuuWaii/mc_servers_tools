import Foundation
import CryptoKit

private let pkg = Data(repeating: 37, count: 1_048_576)
private let validHash = "sha256:" + SHA256.hash(data: pkg).map { String(format: "%02x", $0) }.joined()
private typealias Fields = [String: Any]

private func fixture(_ chip: String = "arm64", fields: Fields = [:], asset: Fields = [:]) -> Data {
    let name = "BlockIsle-0.4.10-macos-\(chip).dmg"
    var entry: Fields = [
        "name": name, "size": pkg.count, "digest": validHash, "state": "uploaded",
        "browser_download_url": MacRelease.project + "/releases/download/v0.4.10/" + name
    ]
    entry.merge(asset) { _, new in new }
    var meta: Fields = ["draft": false, "prerelease": false, "tag_name": "v0.4.10",
                        "html_url": MacRelease.project + "/releases/tag/v0.4.10",
                        "assets": [entry], "body": "[下载](https://example.invalid/)"]
    meta.merge(fields) { _, new in new }
    return try! JSONSerialization.data(withJSONObject: meta)
}

private final class Stub: URLProtocol {
    static var code = 200
    static var value = fixture(MacChip.native.rawValue)
    static var content = "application/json; charset=utf-8"
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        precondition(request.url == MacRelease.api && request.httpMethod == "GET")
        precondition(request.httpBody == nil)
        for field in ["Authorization", "Cookie", "Referer"] {
            precondition(request.value(forHTTPHeaderField: field) == nil)
        }
        let response = HTTPURLResponse(url: MacRelease.api, statusCode: Self.code, httpVersion: nil,
                                       headerFields: ["Content-Type": Self.content])!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Self.value)
        client!.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class SharedQuotaStub: URLProtocol {
    static let base = MacRelease.project + "/releases/download/v0.4.10/SHA256SUMS"
    static let cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/1477976427/1c0ffbee-1551-4bed-939e-23ecfaaf2403?name=SHA256SUMS"
    static let arm = String(validHash.dropFirst(7)) + "  BlockIsle-0.4.10-macos-arm64.dmg\n"
    static let intel = String(repeating: "e", count: 64) + "  BlockIsle-0.4.10-macos-x86_64.dmg\n"
    static let sha = Data((arm + intel).utf8)
    static var calls: [URL] = []
    static var storageCode = 200
    static var payload = sha
    static var content = "application/octet-stream"
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        Self.calls.append(url)
        precondition(request.httpMethod == "GET" && request.httpBody == nil)
        for name in ["Authorization", "Cookie", "Referer"] {
            precondition(request.value(forHTTPHeaderField: name) == nil)
        }
        var headers = [String: String]()
        var code = 302
        var data = Data()
        switch url.absoluteString {
        case MacRelease.api.absoluteString:
            code = 403
            headers["X-RateLimit-Remaining"] = "0"
            headers["X-RateLimit-Reset"] = String(Int(Date().timeIntervalSince1970) + 1200)
        case MacRelease.latestChecksums.absoluteString:
            headers["Location"] = Self.base
        case Self.base:
            headers["Location"] = Self.cdn
        case Self.cdn:
            code = Self.storageCode
            headers["Content-Type"] = Self.content
            data = Self.payload
        default: fatalError("unexpected resource")
        }
        let res = HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: headers)!
        client!.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: data)
        client!.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private func mustFail(_ error: UpdateFailure, _ block: () async throws -> Void) async {
    do { try await block(); fatalError("unexpected success") }
    catch let actual { precondition(actual as? UpdateFailure == error, "expected \(error), got \(actual)") }
}

@main
struct UpdateTests {
    private static func inspectBundle() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent("BlockIslePackage-" + UUID().uuidString)
        defer { try? files.removeItem(at: root) }
        func issue() -> MacInstallationIssue? {
            MacInstallationIssue.inspect(bundlePath: root.path, host: .executable, executable: .executable)
        }
        func file(_ relative: String) throws -> URL {
            let url = root.appendingPathComponent("Contents/" + relative)
            try files.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            return url
        }
        let node = try file("Resources/runtime/node")
        let helper = try file("MacOS/mc001-generation-rename")
        let backend = try file("Resources/backend/server/main.js")
        let frontend = try file("Resources/frontend/dist/index.html")
        let executable = Bundle.main.executableURL!
        precondition(issue() == .runtime)
        try files.createSymbolicLink(at: node, withDestinationURL: executable)
        precondition(issue() == .runtime)
        try files.removeItem(at: node)
        try files.copyItem(at: executable, to: node)
        precondition(issue() == .helper)
        try Data("not an executable".utf8).write(to: helper)
        try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: helper.path)
        precondition(issue() == .helper)
        try files.removeItem(at: helper)
        try files.copyItem(at: executable, to: helper)
        precondition(issue() == .resources)
        try Data("source".utf8).write(to: backend)
        try Data().write(to: frontend)
        precondition(issue() == .resources)
        try Data("index".utf8).write(to: frontend)
        precondition(issue() == nil)
        let identity = MacRuntimeFile(frontend.path)
        precondition(identity != nil && identity == MacRuntimeFile(frontend.path))
        try Data("index".utf8).write(to: frontend, options: .atomic)
        precondition(identity != MacRuntimeFile(frontend.path))
        let newer = MacRuntimeFile(frontend.path)
        try Data("updated".utf8).write(to: frontend)
        precondition(newer != MacRuntimeFile(frontend.path))
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: helper.path)
        precondition(issue() == .helper)
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: node.path)
        precondition(issue() == .runtime)
    }

    static func main() async throws {
        // The update target follows the machine, not the architecture of a
        // process opened under Rosetta. Ambiguous host probes must fail closed.
        precondition(MacChip.hardware(for: .apple, translated: nil, failure: EIO) == .apple)
        precondition(MacChip.hardware(for: .intel, translated: 0) == .intel)
        precondition(MacChip.hardware(for: .intel, translated: 1) == .apple)
        precondition(MacChip.hardware(for: .intel, translated: nil, failure: ENOENT) == .intel)
        precondition(MacChip.hardware(for: .intel, translated: nil, failure: EIO) == nil)
        precondition(MacChip.hardware(for: .intel, translated: 42) == nil)
        precondition(MacInstallationIssue.inspect(bundlePath: "", host: .apple, executable: .intel) == .translated)
        precondition(MacInstallationIssue.inspect(bundlePath: "", host: nil, executable: .intel) == .unknownChip)
        try inspectBundle()
        let args = Array(CommandLine.arguments.dropFirst())
        if args.first == "--live" || args.first == "--checksums" {
            let release: MacRelease
            do {
                if args.first == "--checksums" { release = try await MacRelease.fromChecksums() }
                else { release = try await MacUpdateFeed.shared.current() }
            } catch {
                print("Live request failed:", (error as? UpdateFailure)?.explanation ?? "transport", (error as NSError).code)
                exit(2)
            }
            precondition(args.count == 3 && release.version.description == args[1])
            try await release.verify(URL(fileURLWithPath: args[2]))
            print("Live AppKit update metadata and local SHA-256 passed for", release.fileName)
            return
        }
        for bad in ["1.2", "v1.2.3", "-1.2.3", "01.02.03", "0.1.2b", "1.00.2", "1.2.3\n",
                    "9886.1.1", "1.100.1", "1.2.100", "0..4", "1e1.2.0", "1.1.1/"] {
            precondition(AppReleaseVersion(bad) == nil)
        }
        precondition(AppReleaseVersion("0.4.10")! > AppReleaseVersion("0.4.9")!)
        precondition(AppReleaseVersion("0.99.99")! < AppReleaseVersion("1.0.0")!)
        precondition(AppReleaseVersion("9885.99.99")!.description == "9885.99.99")
        let arm = try MacRelease.parse(fixture(), chip: .apple)
        let intel = try MacRelease.parse(fixture("x86_64"), chip: .intel)
        precondition(arm.fileName == "BlockIsle-0.4.10-macos-arm64.dmg")
        precondition(intel.downloadURL.lastPathComponent == "BlockIsle-0.4.10-macos-x86_64.dmg")
        let first = try JSONSerialization.jsonObject(with: fixture()) as! Fields
        let assets = first["assets"] as! [Fields]
        let second = try JSONSerialization.jsonObject(with: fixture("x86_64")) as! Fields
        let utilities: [Fields] = ["BlockIsle-Check.html", "BlockIsle-Mods.html", "SHA256SUMS"].map { name in
            ["name": name, "size": 3072, "digest": validHash, "state": "uploaded",
             "browser_download_url": MacRelease.project + "/releases/download/v0.4.10/" + name]
        }
        let five = fixture(fields: ["assets": utilities + assets + (second["assets"] as! [Fields])])
        let selectedARM = try MacRelease.parse(five, chip: .apple)
        let selectedIntel = try MacRelease.parse(five, chip: .intel)
        precondition(selectedARM.downloadURL == arm.downloadURL && selectedARM.sha256 == arm.sha256)
        precondition(selectedIntel.downloadURL == intel.downloadURL && selectedIntel.sha256 == intel.sha256)
        await mustFail(.invalid) { _ = try MacRelease.parse(fixture(fields: ["assets": utilities]), chip: .apple) }
        for data in [
            Data(), Data(repeating: 32, count: MacRelease.responseLimit + 1),
            fixture("x86_64"), fixture(fields: ["draft": true]), fixture(fields: ["prerelease": true]),
            fixture(fields: ["html_url": "https://example.invalid/"]), fixture(fields: ["tag_name": "v0.4.010"]),
            fixture(fields: ["assets": assets + assets]), fixture(fields: ["assets": []]),
            fixture(asset: ["state": "open"]), fixture(asset: ["name": "BlockIsle-arm64.dmg"]),
            fixture(asset: ["size": -1]), fixture(asset: ["size": 536_870_913]),
            fixture(asset: ["digest": NSNull()]), fixture(asset: ["digest": validHash + "\n"]),
            fixture(asset: ["digest": "sha256:" + String(repeating: "ß", count: 32)]),
            fixture(asset: ["browser_download_url": arm.downloadURL.absoluteString + "?redirect=other"]),
            fixture(asset: ["browser_download_url": "https://github.com.example.invalid/"]),
            fixture(asset: ["browser_download_url": intel.downloadURL.absoluteString]),
        ] {
            await mustFail(.invalid) { _ = try MacRelease.parse(data, chip: .apple) }
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let local = directory.appendingPathComponent("本机备份 (1).dmg")
        let link = directory.appendingPathComponent("linked.dmg")
        try pkg.write(to: local)
        try await arm.verify(local)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: local)
        await mustFail(.fileAccess) { try await arm.verify(link) }
        await mustFail(.fileAccess) { try await arm.verify(arm.downloadURL) }
        try pkg.dropFirst().write(to: local)
        await mustFail(.mismatch) { try await arm.verify(local) }
        try Data(repeating: 0, count: pkg.count).write(to: local)
        await mustFail(.mismatch) { try await arm.verify(local) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let item = try await MacRelease.latest(configuration: config)
        precondition(item == (MacChip.native == .apple ? arm : intel))
        for (code, error) in [(403, UpdateFailure.busy), (404, .unavailable), (429, .busy),
                              (503, .offline), (302, .invalid), (206, .invalid)] {
            Stub.code = code
            await mustFail(error) { _ = try await MacRelease.latest(configuration: config) }
        }
        Stub.code = 200
        Stub.content = "text/html"
        await mustFail(.invalid) { _ = try await MacRelease.latest(configuration: config) }
        Stub.content = "application/json"
        Stub.value = Data(repeating: 32, count: 512 * 1024 + 1)
        await mustFail(.invalid) { _ = try await MacRelease.latest(configuration: config) }
        let tagged = try MacRelease.checksumTag(SharedQuotaStub.base)
        let a = try MacRelease.checksums(SharedQuotaStub.sha, version: tagged.1, chip: .apple)
        let b = try MacRelease.checksums(SharedQuotaStub.sha, version: tagged.1, chip: .intel)
        precondition(a.downloadURL == arm.downloadURL && a.size == nil && a.sha256 == arm.sha256)
        precondition(b.downloadURL == intel.downloadURL && b.sha256 == String(repeating: "e", count: 64))
        let storage = SharedQuotaStub.cdn
        for invalid in [storage + "#file", storage.replacingOccurrences(of: "https://", with: "http://"),
                        storage.replacingOccurrences(of: "1477976427", with: "123"),
                        storage.replacingOccurrences(of: "githubusercontent.com", with: "githubusercontent.com.invalid"),
                        storage.replacingOccurrences(of: "/1c0f", with: "/%2E%2E/1c0f"), MacRelease.api.absoluteString] {
            await mustFail(.invalid) { _ = try MacRelease.storageLocation(invalid) }
        }
        for invalid in [SharedQuotaStub.base + "?download", storage,
                        SharedQuotaStub.base.replacingOccurrences(of: "v0.4.10", with: "nightly"),
                        SharedQuotaStub.base.replacingOccurrences(of: "/JuuWaii/", with: "/unknown/")] {
            await mustFail(.invalid) { _ = try MacRelease.checksumTag(invalid) }
        }
        for invalid in [SharedQuotaStub.arm, SharedQuotaStub.intel + SharedQuotaStub.intel,
                        SharedQuotaStub.arm + SharedQuotaStub.intel + "\n",
                        SharedQuotaStub.arm + SharedQuotaStub.intel.replacingOccurrences(of: "0.4.10", with: "0.4.11"),
                        SharedQuotaStub.arm + SharedQuotaStub.intel.replacingOccurrences(of: "ee", with: "gg")] {
            await mustFail(.invalid) { _ = try MacRelease.checksums(Data(invalid.utf8), version: tagged.1) }
        }
        try pkg.write(to: local)
        try await a.verify(local)
        await mustFail(.mismatch) { try await b.verify(local) }
        try pkg.dropLast().write(to: local)
        await mustFail(.mismatch) { try await a.verify(local) }
        let busy = URLSessionConfiguration.ephemeral
        busy.protocolClasses = [SharedQuotaStub.self]
        let feed = MacUpdateFeed()
        let firstFallback = try await feed.current(configuration: busy)
        let secondFallback = try await feed.current(configuration: busy)
        precondition(firstFallback == (MacChip.native == .apple ? a : b))
        precondition(secondFallback == firstFallback)
        let sequence = [MacRelease.latestChecksums, tagged.0, URL(string: storage)!]
        precondition(SharedQuotaStub.calls == [MacRelease.api] + sequence + sequence)
        SharedQuotaStub.storageCode = 302
        await mustFail(.invalid) { _ = try await feed.current(configuration: busy) }
        SharedQuotaStub.storageCode = 200
        SharedQuotaStub.content = "text/html"
        await mustFail(.invalid) { _ = try await feed.current(configuration: busy) }
        SharedQuotaStub.content = "text/plain"
        SharedQuotaStub.payload = Data(repeating: 100, count: MacRelease.summaryLimit + 1)
        await mustFail(.invalid) { _ = try await feed.current(configuration: busy) }
        print("Update feed, native architecture, version ordering and file verification passed")
    }
}
