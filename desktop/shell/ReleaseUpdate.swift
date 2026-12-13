// Manual and local to the Mac. No backend, web view, bearer token or saved
// preferences are involved. The browser owns the download and its quarantine.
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
    let size: Int64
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

    static func latest(configuration: URLSessionConfiguration = .ephemeral) async throws -> Self {
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration, delegate: UpdateNoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: api)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("BlockIsle-macOS", forHTTPHeaderField: "User-Agent")
        request.setValue("2026-03-10", forHTTPHeaderField: "X-GitHub-Api-Version")
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.url == api else { throw UpdateFailure.invalid }
        switch http.statusCode {
        case 200: break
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
        guard before.st_size == size else { throw UpdateFailure.mismatch }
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

private final class UpdateNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
