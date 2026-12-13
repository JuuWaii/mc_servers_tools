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

private func mustFail(_ error: UpdateFailure, _ block: () async throws -> Void) async {
    do { try await block(); fatalError("unexpected success") }
    catch let actual { precondition(actual as? UpdateFailure == error, "expected \(error), got \(actual)") }
}

@main
struct UpdateTests {
    static func main() async throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.first == "--live" {
            let release = try await MacRelease.latest()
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
        print("Update feed, native architecture, version ordering and file verification passed")
    }
}
