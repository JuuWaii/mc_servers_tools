// Manual and local to the Mac. No backend, web view, bearer token or saved
// preferences are involved. InstallerDownload handles explicit native downloads.
import Foundation
import CryptoKit
import Darwin

struct AppReleaseVersion: Comparable, CustomStringConvertible, Sendable {
    let major: Int
    let minor: Int
    let patch: Int
    var description: String { "\(major).\(minor).\(patch)" }

    init?(_ text: String) {
        // Keep in sync with bundle-version.mjs. Canonical decimal only.
        let fields = text.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 3, text.utf8.count <= 10,
              let a = Int(fields[0]), let b = Int(fields[1]), let c = Int(fields[2]),
              (0...9885).contains(a), (0...99).contains(b), (0...99).contains(c),
              "\(a).\(b).\(c)" == text else { return nil }
        (major, minor, patch) = (a, b, c)
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        (lhs.major, lhs.minor, lhs.patch) < (rhs.major, rhs.minor, rhs.patch)
    }
}

enum MacChip: String, Sendable {
    case apple = "arm64"
    case intel = "x86_64"

    static var native: Self {
        #if arch(arm64)
        .apple
        #elseif arch(x86_64)
        .intel
        #else
        #error("Unsupported Mac architecture")
        #endif
    }

    var title: String { self == .apple ? "Apple 芯片" : "Intel 处理器" }
}

enum UpdateFailure: Error, Equatable {
    case offline, busy, unavailable, invalid, fileAccess, changed, mismatch

    var explanation: String {
        switch self {
        case .offline: return "暂时连不上 GitHub。请检查网络，稍后重试。"
        case .busy: return "GitHub 暂时限制了请求。请稍后再试，或在浏览器查看发行页。"
        case .unavailable: return "目前没有可确认的正式版。请稍后查看发行页。"
        case .invalid: return "无法确认版本或安装包的校验信息。请从发行页核对文件。"
        case .fileAccess: return "无法读取所选磁盘映像。请确认已下载完成，再选择本地的 DMG 文件。"
        case .changed: return "校验期间文件发生变化。请等待下载完成后重新选择。"
        case .mismatch: return "文件与此版本的安装包不一致。请勿打开，请核对版本和芯片后重新下载。"
        }
    }
}

struct MacRelease: Equatable, Sendable {
    static let project = "https://github.com/JuuWaii/mc_servers_tools"
    static let latestPage = URL(string: project + "/releases/latest")!
    static let api = URL(string: "https://api.github.com/repos/JuuWaii/mc_servers_tools/releases/latest")!
    static let responseLimit = 512 * 1024

    let version: AppReleaseVersion
    let fileName: String
    let size: Int64?
    let sha256: String
    let detailsURL: URL
    let downloadURL: URL

    private struct Response: Decodable {
        let draft: Bool
        let prerelease: Bool
        let tag_name: String
        let html_url: String
        let assets: [Asset]
        struct Asset: Decodable {
            let name: String
            let state: String
            let browser_download_url: String
            let size: Int64
            let digest: String?
        }
    }

    static func parse(_ data: Data, chip: MacChip = .native) throws -> Self {
        guard data.count <= responseLimit,
              let item = try? JSONDecoder().decode(Response.self, from: data),
              !item.draft, !item.prerelease, item.tag_name.first == "v",
              let version = AppReleaseVersion(String(item.tag_name.dropFirst())) else { throw UpdateFailure.invalid }
        let file = "BlockIsle-\(version)-macos-\(chip.rawValue).dmg"
        let matches = item.assets.filter { $0.name == file }
        // Never use a remote URL, Markdown, version label or field as UI input.
        let page = project + "/releases/tag/v\(version)"
        let path = project + "/releases/download/v\(version)/\(file)"
        guard item.html_url == page, matches.count == 1, let asset = matches.first,
              asset.state == "uploaded", asset.browser_download_url == path,
              (1_048_576...536_870_912).contains(asset.size),
              let digest = asset.digest, digest.utf8.count == 71, digest.hasPrefix("sha256:"),
              digest.utf8.dropFirst(7).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let details = URL(string: page), let download = URL(string: path) else { throw UpdateFailure.invalid }
        return Self(version: version, fileName: file, size: asset.size, sha256: String(digest.dropFirst(7)),
                    detailsURL: details, downloadURL: download)
    }

    private static func privateSession(_ configuration: URLSessionConfiguration) -> URLSession {
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        return URLSession(configuration: configuration, delegate: UpdateNoRedirect(), delegateQueue: nil)
    }

    static func latest(configuration: URLSessionConfiguration = .ephemeral) async throws -> Self {
        let session = privateSession(configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: api)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("BlockIsle-macOS", forHTTPHeaderField: "User-Agent")
        request.setValue("2026-03-10", forHTTPHeaderField: "X-GitHub-Api-Version")
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.url == api else { throw UpdateFailure.invalid }
        switch http.statusCode {
        case 200: break
        case 403 where http.value(forHTTPHeaderField: "X-RateLimit-Remaining") == "0":
            let reset = TimeInterval(http.value(forHTTPHeaderField: "X-RateLimit-Reset") ?? "")
            throw UpdateQuota(until: reset.flatMap { $0.isFinite ? Date(timeIntervalSince1970: $0) : nil }
                              ?? Date().addingTimeInterval(3600))
        case 403, 429: throw UpdateFailure.busy
        case 404: throw UpdateFailure.unavailable
        case 500...599: throw UpdateFailure.offline
        default: throw UpdateFailure.invalid
        }
        guard http.mimeType == "application/json", http.expectedContentLength <= responseLimit else {
            throw UpdateFailure.invalid
        }
        var data = Data()
        for try await byte in stream {
            guard data.count < responseLimit else { throw UpdateFailure.invalid }
            data.append(byte)
        }
        try Task.checkCancellation()
        return try parse(data)
    }

    // Read only a file explicitly chosen in NSOpenPanel. No GUI work runs on
    // this executor. Verification never mounts, launches or replaces anything.
    func verify(_ url: URL) async throws {
        try Task.checkCancellation()
        guard url.isFileURL, url.pathExtension.lowercased() == "dmg" else { throw UpdateFailure.fileAccess }
        let fd = open(url.path, O_CLOEXEC | O_NOFOLLOW | O_RDONLY | O_NONBLOCK)
        guard fd >= 0 else { throw UpdateFailure.fileAccess }
        defer { close(fd) }
        var before = stat()
        guard fstat(fd, &before) == 0, (before.st_mode & S_IFMT) == S_IFREG else { throw UpdateFailure.fileAccess }
        let size = before.st_size
        guard (1_048_576...536_870_912).contains(size), self.size.map({ $0 == size }) ?? true else {
            throw UpdateFailure.mismatch
        }
        var hash = SHA256()
        var left = size
        var chunk = [UInt8](repeating: 0, count: 256 * 1024)
        while left > 0 {
            try Task.checkCancellation()
            let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, min(Int(left), $0.count)) }
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { throw UpdateFailure.fileAccess }
            chunk.withUnsafeBytes { hash.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[..<n])) }
            left -= Int64(n)
        }
        let hex = hash.finalize().map { String(format: "%02x", $0) }.joined()
        var after = stat()
        guard lstat(url.path, &after) == 0, after.st_dev == before.st_dev, after.st_ino == before.st_ino,
              after.st_size == size, after.st_mtimespec.tv_sec == before.st_mtimespec.tv_sec,
              after.st_mtimespec.tv_nsec == before.st_mtimespec.tv_nsec,
              after.st_ctimespec.tv_sec == before.st_ctimespec.tv_sec,
              after.st_ctimespec.tv_nsec == before.st_ctimespec.tv_nsec else { throw UpdateFailure.changed }
        guard hex == sha256 else { throw UpdateFailure.mismatch }
    }
}

// A shared network can exhaust GitHub's anonymous REST quota. While it is
// exhausted, use GitHub's documented latest-release asset path exclusively.
// Both sources are public, and neither needs account credentials.
actor MacUpdateFeed {
    static let shared = MacUpdateFeed()
    private var blockedUntil = Date.distantPast

    func current(configuration: URLSessionConfiguration = .ephemeral) async throws -> MacRelease {
        if Date() >= blockedUntil {
            do { return try await MacRelease.latest(configuration: configuration) }
            catch let limit as UpdateQuota {
                blockedUntil = max(Date().addingTimeInterval(60), limit.until)
            }
        }
        try Task.checkCancellation()
        return try await MacRelease.fromChecksums(configuration: configuration)
    }
}

private struct UpdateQuota: Error {
    let until: Date
}

extension MacRelease {
    static let latestChecksums = URL(string: project + "/releases/latest/download/SHA256SUMS")!
    static let summaryLimit = 1024

    static func checksumTag(_ location: String) throws -> (URL, AppReleaseVersion) {
        let prefix = project + "/releases/download/v"
        let suffix = "/SHA256SUMS"
        guard location.hasPrefix(prefix), location.hasSuffix(suffix),
              let version = AppReleaseVersion(String(location.dropFirst(prefix.count).dropLast(suffix.count))),
              let url = URL(string: prefix + version.description + suffix),
              location == url.absoluteString else { throw UpdateFailure.invalid }
        return (url, version)
    }

    static func storageLocation(_ location: String) throws -> URL {
        let prefix = "https://release-assets.githubusercontent.com/github-production-release-asset/1477976427/"
        guard location.utf8.count <= 8192, location.hasPrefix(prefix),
              let url = URL(string: location), url.host == "release-assets.githubusercontent.com",
              url.port == nil, url.user == nil, url.password == nil, url.fragment == nil,
              let file = location.dropFirst(prefix.count).split(separator: "?", maxSplits: 1,
                                                               omittingEmptySubsequences: false).first,
              UUID(uuidString: String(file)) != nil, file.utf8.count == 36 else { throw UpdateFailure.invalid }
        return url
    }

    static func checksums(_ data: Data, version: AppReleaseVersion, chip: MacChip = .native) throws -> Self {
        guard data.count <= summaryLimit, let text = String(data: data, encoding: .ascii),
              text.hasSuffix("\n") else { throw UpdateFailure.invalid }
        let lines = text.dropLast().split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count == 2 else { throw UpdateFailure.invalid }
        func name(_ arch: MacChip) -> String { "BlockIsle-\(version)-macos-\(arch.rawValue).dmg" }
        func digest(_ arch: MacChip) throws -> String {
            let suffix = "  " + name(arch)
            guard let line = lines.first(where: { $0.hasSuffix(suffix) }),
                  line.utf8.count == suffix.utf8.count + 64,
                  line.utf8.prefix(64).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
                throw UpdateFailure.invalid
            }
            return String(line.prefix(64))
        }
        let apple = try digest(.apple), intel = try digest(.intel)
        let file = name(chip)
        guard let details = URL(string: project + "/releases/tag/v\(version)"),
              let download = URL(string: project + "/releases/download/v\(version)/\(file)") else {
            throw UpdateFailure.invalid
        }
        return Self(version: version, fileName: file, size: nil, sha256: chip == .apple ? apple : intel,
                    detailsURL: details, downloadURL: download)
    }

    static func fromChecksums(configuration: URLSessionConfiguration = .ephemeral) async throws -> Self {
        let session = privateSession(configuration)
        defer { session.invalidateAndCancel() }

        // Handle both redirects explicitly. Never follow an arbitrary server URL,
        // keep the temporary signed URL in memory and discard the entire session.
        func fetch(_ url: URL) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
            try Task.checkCancellation()
            var request = URLRequest(url: url)
            request.setValue("BlockIsle-macOS", forHTTPHeaderField: "User-Agent")
            let (stream, reply) = try await session.bytes(for: request)
            guard let http = reply as? HTTPURLResponse, http.url == url else { throw UpdateFailure.invalid }
            switch http.statusCode {
            case 403, 429: throw UpdateFailure.busy
            case 404: throw UpdateFailure.unavailable
            case 500...599: throw UpdateFailure.offline
            default: return (stream, http)
            }
        }
        func destination(_ url: URL) async throws -> String {
            let (stream, response) = try await fetch(url)
            defer { stream.task.cancel() }
            guard [302, 307].contains(response.statusCode),
                  let next = response.value(forHTTPHeaderField: "Location") else { throw UpdateFailure.invalid }
            return next
        }
        let (tagged, version) = try checksumTag(await destination(latestChecksums))
        let asset = try storageLocation(await destination(tagged))
        let (bytes, http) = try await fetch(asset)
        guard http.statusCode == 200, http.expectedContentLength <= summaryLimit,
              ["application/octet-stream", "text/plain"].contains(http.mimeType) else { throw UpdateFailure.invalid }
        var data = Data()
        for try await byte in bytes {
            guard data.count < summaryLimit else { throw UpdateFailure.invalid }
            data.append(byte)
        }
        try Task.checkCancellation()
        return try checksums(data, version: version)
    }
}

private final class UpdateNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
