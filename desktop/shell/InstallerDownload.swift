// A manual download from the native update panel. No background requests,
// automatic installation, mounting, or modification of the installed app.
import Foundation
import CryptoKit
import Darwin

enum InstallerDownload {
    typealias Progress = @Sendable (Int64, Int64) -> Void
    typealias Reconnect = @Sendable (_ attempt: Int, _ savedBytes: Int64, _ delaySeconds: Int) -> Void

    enum Failure: Error, LocalizedError, Equatable {
        case invalid, unavailable, limited, network, busy, exists, destination, space, changed, mismatch, quarantine

        var explanation: String {
            switch self {
            case .invalid: return "无法核验本机版本、安装包来源或下载响应。请重新检查更新。"
            case .unavailable: return "安装包已不可用。请重新检查更新。"
            case .limited: return "GitHub 暂时拒绝了下载请求。请稍后重试。"
            case .network: return "下载中断。请检查网络，在同一位置重试以继续下载。"
            case .busy: return "此位置正在下载。请先暂停下载或选择其他文件夹。"
            case .exists: return "已有同名文件，未覆盖。请选择其他文件夹，或校验本地 DMG。"
            case .destination: return "请保留安装包原文件名，选择可写且不含链接的本机文件夹。"
            case .space: return "可用磁盘空间不足。请腾出空间再试。"
            case .changed: return "临时下载或保存位置已变化。已保留文件，请检查后另选文件夹重试。"
            case .mismatch: return "安装包的 SHA-256 与发行版不符，未交付文件。请重新检查更新。"
            case .quarantine: return "无法确认 macOS 下载隔离标记，未交付文件。请选择其他本机文件夹。"
            }
        }
        var errorDescription: String? { explanation }

        fileprivate static func disk(_ code: Int32) -> Self {
            switch code {
            case ENOSPC, EDQUOT: return .space
            case EWOULDBLOCK: return .busy
            case EEXIST: return .exists
            default: return .destination
            }
        }
    }

    static func receive(_ release: MacRelease, to destination: URL, progress: @escaping Progress,
                        reconnect: @escaping Reconnect = { _, _, _ in }) async throws {
        try await receive(release, to: destination, configuration: .ephemeral, progress: progress, reconnect: reconnect)
    }

    static func discard(_ release: MacRelease, at destination: URL) async throws {
        try Task.checkCancellation()
        let folder = try InstallerFolder(release, destination)
        guard let partial = try InstallerPartial(folder, create: false) else { return }
        try partial.restore()
        try Task.checkCancellation()
        try partial.remove()
    }

    // Only protocol classes are injectable for the isolated URLProtocol tests.
    static func receive(_ release: MacRelease, to destination: URL, configuration: URLSessionConfiguration,
                        progress: @escaping Progress, reconnect: @escaping Reconnect = { _, _, _ in }) async throws {
        try Task.checkCancellation()
        let folder = try InstallerFolder(release, destination)
        try folder.requireVacant()
        guard let part = try InstallerPartial(folder, create: true) else { throw Failure.destination }
        // URLSession may keep its delegate alive past invalidateAndCancel.
        // Release the lock before the panel can immediately retry or discard.
        defer { part.releaseFile() }
        try part.restore()
        do {
            if !part.complete {
                var url = release.downloadURL
                var fresh = false
                let delays = [1, 3]
                var retries = 0
                while true {
                    try Task.checkCancellation()
                    try part.validateRequest()
                    let transfer = InstallerRequest(part: part, url: url, fresh: fresh, progress: progress)
                    switch try await transfer.run(protocols: configuration.protocolClasses) {
                    case .redirect(let next): url = next; continue
                    case .restart: fresh = true; continue
                    case .interrupted:
                        guard retries < delays.count else { throw Failure.network }
                        let saved = try part.checkpointForReconnect()
                        try Task.checkCancellation()
                        let delay = delays[retries]
                        retries += 1
                        // Signed asset URLs expire. Re-enter via the exact release
                        // endpoint, with the same locked file and operation budget.
                        url = release.downloadURL
                        fresh = false
                        reconnect(retries, saved, delay)
                        try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
                        continue
                    case .finished: break
                    }
                    break
                }
            } else {
                progress(part.count, part.count)
            }
            try Task.checkCancellation()
            try part.publish()
        } catch {
            // Never persist an asset URL, headers or a URLSession error. The
            // saved prefix is re-hashed on the next explicit user request.
            if error as? Failure != .changed && error as? Failure != .quarantine {
                if part.empty || error as? Failure == .mismatch || (part.complete && error as? Failure == .invalid) {
                    try part.remove()
                } else {
                    try part.checkpoint()
                }
            }
            try Task.checkCancellation()
            throw error as? Failure ?? Failure.network
        }
    }
}

private typealias Failure = InstallerDownload.Failure
private let sizeLimit: ClosedRange<Int64> = 1_048_576...536_870_912

private func hex(_ hasher: SHA256) -> String {
    hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

private func fingerprint(_ value: String) -> String {
    var hash = SHA256()
    hash.update(data: Data(value.utf8))
    return hex(hash)
}

private final class InstallerFolder {
    let release: MacRelease
    let parent: String
    let fd: Int32
    let partialName: String

    init(_ release: MacRelease, _ destination: URL) throws {
        let name = "BlockIsle-\(release.version)-macos-\(MacChip.native.rawValue).dmg"
        let page = MacRelease.project + "/releases/tag/v\(release.version)"
        let source = MacRelease.project + "/releases/download/v\(release.version)/" + name
        guard release.fileName == name, release.downloadURL.absoluteString == source,
              release.detailsURL.absoluteString == page, release.size.map(sizeLimit.contains) ?? true,
              release.sha256.utf8.count == 64,
              release.sha256.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            throw Failure.invalid
        }
        let selected = destination.deletingLastPathComponent().path
        // Foundation can present the system's /private aliases even after
        // resolvingSymlinksInPath(). Never resolve links below those roots.
        let systemAlias = ["/tmp", "/var"].contains { selected == $0 || selected.hasPrefix($0 + "/") }
        let parent = systemAlias ? "/private" + selected : selected
        guard destination.isFileURL, !destination.hasDirectoryPath, destination.lastPathComponent == name,
              destination.host?.isEmpty ?? true, destination.query == nil, destination.fragment == nil,
              destination.user == nil, destination.password == nil, destination.port == nil,
              parent.hasPrefix("/"), !parent.utf8.contains(0),
              !parent.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else {
            throw Failure.destination
        }
        let dir = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard dir >= 0 else { throw Failure.destination }
        self.fd = dir
        self.parent = parent
        self.release = release
        self.partialName = ".blockisle-" + fingerprint(name + ":" + release.sha256) + ".partial"
    }
    deinit { close(fd) }

    func validate() throws {
        let dir = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard dir >= 0 else { throw Failure.changed }
        defer { close(dir) }
        var current = stat(), held = stat()
        guard fstat(dir, &current) == 0, fstat(fd, &held) == 0,
              current.st_dev == held.st_dev, current.st_ino == held.st_ino else { throw Failure.changed }
    }

    func requireVacant() throws {
        var st = stat()
        if fstatat(fd, release.fileName, &st, AT_SYMLINK_NOFOLLOW) == 0 { throw Failure.exists }
        guard errno == ENOENT else { throw Failure.destination }
    }
}

private final class InstallerPartial {
    private static let marker = "local.blockisle.installer"
    private static let quarantine = "com.apple.quarantine"
    private static let interval: Int64 = 1024 * 1024

    // An inode-bound record on the private partial itself. File length alone
    // is never accepted as evidence of a resumable prefix.
    private struct Record: Codable, Equatable {
        var binding: String
        let quarantine: String
        var origin = ""
        var validator = ""
        var total: Int64 = 0
        var length: Int64 = 0
        var digest = ""
        // Only an interrupted write may leave a bounded unconfirmed suffix.
        // An older closed record must still have exactly its original length.
        var inFlight: Bool?

        func stamp(_ scope: String) -> String {
            fingerprint([scope, quarantine, origin, validator, String(total), String(length),
                         digest, inFlight == true ? "active" : "closed"].joined(separator: "|"))
        }
    }
    let folder: InstallerFolder
    private let scope: String
    private var fd: Int32
    private var record: Record
    private var hasher = SHA256()
    private lazy var replayBuffer = [UInt8](repeating: 0, count: 64 * 1024)
    private var response: (total: Int64, origin: String, validator: String)?
    private var observed = stat()
    private var lastCheckpoint = ProcessInfo.processInfo.systemUptime
    private(set) var count: Int64 = 0
    var total: Int64 { response?.total ?? record.total }
    var empty: Bool { observed.st_size == 0 }
    var complete: Bool { count > 0 && count == total }

    private static func safe(_ st: stat) -> Bool {
        (st.st_mode & S_IFMT) == S_IFREG && (st.st_mode & 0o7777) == 0o600 &&
            st.st_uid == geteuid() && st.st_nlink == 1 && (0...sizeLimit.upperBound).contains(st.st_size)
    }

    private static func check(_ folder: InstallerFolder, _ fd: Int32) throws -> stat {
        var held = stat(), named = stat()
        guard fstat(fd, &held) == 0, safe(held),
              fstatat(folder.fd, folder.partialName, &named, AT_SYMLINK_NOFOLLOW) == 0,
              held.st_dev == named.st_dev, held.st_ino == named.st_ino else { throw Failure.changed }
        return held
    }

    private static func attribute(_ fd: Int32, _ key: String) -> Data? {
        var bytes = [UInt8](repeating: 0, count: 2048)
        let n = fgetxattr(fd, key, &bytes, bytes.count, 0, 0)
        return n > 0 ? Data(bytes.prefix(n)) : nil
    }

    private static func save(_ fd: Int32, _ record: Record, create: Bool) throws {
        guard let data = try? JSONEncoder().encode(record), data.count <= 2048 else { throw Failure.changed }
        let result = data.withUnsafeBytes {
            fsetxattr(fd, marker, $0.baseAddress, $0.count, 0, create ? XATTR_CREATE : XATTR_REPLACE)
        }
        guard result == 0 else { throw Failure.disk(errno) }
    }

    init?(_ folder: InstallerFolder, create: Bool) throws {
        let name = folder.partialName
        var prior = stat()
        let existing = fstatat(folder.fd, name, &prior, AT_SYMLINK_NOFOLLOW) == 0
        if existing {
            guard Self.safe(prior) else { throw Failure.changed }
        } else {
            guard errno == ENOENT else { throw Failure.destination }
            if !create { return nil }
        }
        // Acquire the advisory lock in openat itself, including on creation.
        // Even a writer ignoring the advisory lock cannot make our next
        // write overwrite an unexpected suffix between stat and write.
        let flags = O_RDWR | O_APPEND | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK
        let file = openat(folder.fd, name, existing ? flags : flags | O_CREAT | O_EXCL, 0o600)
        guard file >= 0 else { throw errno == EEXIST ? Failure.busy : Failure.disk(errno) }
        do {
            let st = try Self.check(folder, file)
            let born = st.st_birthtimespec
            let binding = fingerprint("\(name):\(st.st_dev):\(st.st_ino):\(born.tv_sec):\(born.tv_nsec)")
            var dir = stat()
            guard fstat(folder.fd, &dir) == 0 else { throw Failure.destination }
            scope = fingerprint("\(binding):\(dir.st_dev):\(dir.st_ino):\(folder.parent)")
            if existing {
                guard st.st_dev == prior.st_dev, st.st_ino == prior.st_ino,
                      let data = Self.attribute(file, Self.marker),
                      let saved = try? JSONDecoder().decode(Record.self, from: data),
                      saved.binding == (saved.inFlight == nil ? binding : saved.stamp(scope)) else { throw Failure.changed }
                record = saved
            } else {
                // Mark even the unfinished bytes as downloaded. Set the
                // quarantine on our open inode, never through a mutable path.
                let stamp = String(Int(Date().timeIntervalSince1970), radix: 16)
                let mark = "0081;\(stamp);BlockIsle;\(UUID().uuidString)"
                let data = Data(mark.utf8)
                let result = data.withUnsafeBytes {
                    fsetxattr(file, Self.quarantine, $0.baseAddress, $0.count, 0, XATTR_CREATE)
                }
                guard result == 0, Self.attribute(file, Self.quarantine) == data else { throw Failure.quarantine }
                var initial = Record(binding: "", quarantine: mark, inFlight: false)
                initial.binding = initial.stamp(scope)
                try Self.save(file, initial, create: true)
                record = initial
            }
        } catch {
            if !existing, (try? Self.check(folder, file)) != nil { unlinkat(folder.fd, name, 0) }
            close(file)
            throw error
        }
        self.folder = folder
        self.fd = file
    }
    func releaseFile() {
        if fd >= 0 { close(fd); fd = -1 }
    }
    deinit { releaseFile() }

    private func validateQuarantine() throws {
        let mark = record.quarantine
        guard mark.range(of: #"^0081;[a-f0-9]{8,16};BlockIsle;[A-F0-9-]{36}$"#, options: .regularExpression) != nil,
              Self.attribute(fd, Self.quarantine) == Data(mark.utf8) else { throw Failure.quarantine }
    }

    private func unchanged(_ before: stat, _ after: stat) -> Bool {
        before.st_size == after.st_size &&
            before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec &&
            before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec &&
            before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec &&
            before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec
    }

    private func diskHash(_ length: Int64, fileSize: Int64) throws -> (hasher: SHA256, stamp: stat) {
        let before = try Self.check(folder, fd)
        guard before.st_size == fileSize, length >= 0, length <= fileSize else { throw Failure.changed }
        var hash = SHA256(), offset: Int64 = 0
        var bytes = [UInt8](repeating: 0, count: 256 * 1024)
        while offset < length {
            try Task.checkCancellation()
            let n = bytes.withUnsafeMutableBytes {
                pread(fd, $0.baseAddress, min($0.count, Int(length - offset)), offset)
            }
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { throw Failure.changed }
            bytes.withUnsafeBytes { hash.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[..<n])) }
            offset += Int64(n)
        }
        let after = try Self.check(folder, fd)
        guard unchanged(before, after) else { throw Failure.changed }
        return (hash, after)
    }

    func restore() throws {
        observed = try Self.check(folder, fd)
        try validate()
        if record.total == 0 {
            guard empty, record.length == 0, record.origin.isEmpty, record.validator.isEmpty,
                  record.digest.isEmpty, record.inFlight != true else { throw Failure.changed }
            return
        }
        guard sizeLimit.contains(total), folder.release.size.map({ $0 == total }) ?? true,
              record.origin.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil,
              record.validator.isEmpty || Self.strong(record.validator) != nil,
              (0...total).contains(record.length), observed.st_size <= total,
              observed.st_size == record.length ||
              (record.inFlight == true && observed.st_size > record.length &&
               observed.st_size - record.length <= Self.interval) else { throw Failure.changed }
        hasher = try diskHash(record.length, fileSize: observed.st_size).hasher
        guard hex(hasher) == record.digest else { throw Failure.changed }
        try validate()
        count = record.length
    }

    private func validate() throws {
        try folder.validate()
        try validateQuarantine()
        guard let data = Self.attribute(fd, Self.marker),
              (try? JSONDecoder().decode(Record.self, from: data)) == record,
              try unchanged(observed, Self.check(folder, fd)) else { throw Failure.changed }
    }

    static func strong(_ tag: String?) -> String? {
        guard let tag, (3...130).contains(tag.utf8.count), tag.first == "\"", tag.last == "\"",
              tag.utf8.dropFirst().dropLast().allSatisfy({
                  (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 46, 95].contains($0)
              }) else { return nil }
        return tag
    }

    func validator(for origin: String) -> String? {
        count > 0 && record.origin == origin ? Self.strong(record.validator) : nil
    }

    func validateRequest() throws {
        try validate()
        try folder.requireVacant()
    }

    func checkpointForReconnect() throws -> Int64 {
        // A fresh body can still be comparing an older prefix or an
        // unconfirmed crash suffix. Don't promote that replay cursor or
        // pair it with a validator belonging to the previous response.
        guard response == nil || count == observed.st_size else { throw Failure.network }
        try checkpoint()
        try validateRequest()
        guard record.length == count else { throw Failure.changed }
        return record.length
    }

    func begin(total: Int64, origin: String, tag: String?, fresh: Bool) throws {
        try validateRequest()
        guard total >= observed.st_size else { throw Failure.changed }
        // A different object, weak validator or ignored Range starts at zero.
        // Keep the old bytes and receipt until their replacements match.
        if fresh {
            count = 0
            hasher = SHA256()
        }
        response = (total, origin, Self.strong(tag) ?? "")
        if count == observed.st_size { try checkpoint(inFlight: true) }
    }

    // A crash can interrupt a write or the checkpoint that follows it.
    // The extra bytes are NOT a resume offset. Replay from the checked prefix,
    // comparing the response against them without truncating or overwriting.
    private func replay(_ bytes: UnsafeRawBufferPointer) throws -> Int {
        let length = min(bytes.count, Int(observed.st_size - count))
        guard length > 0 else { return 0 }
        try replayBuffer.withUnsafeMutableBytes { scratch in
            var offset = 0
            while offset < length {
                let n = pread(fd, scratch.baseAddress, min(length - offset, scratch.count), count + Int64(offset))
                if n < 0 && errno == EINTR { continue }
                guard n > 0, memcmp(scratch.baseAddress!, bytes.baseAddress!.advanced(by: offset), n) == 0 else {
                    throw Failure.changed
                }
                offset += n
            }
        }
        hasher.update(bufferPointer: UnsafeRawBufferPointer(rebasing: bytes[..<length]))
        count += Int64(length)
        if count == observed.st_size { try checkpoint(inFlight: true) }
        return length
    }

    func append(_ data: Data) throws {
        guard data.count <= total - count else { throw Failure.invalid }
        guard try unchanged(observed, Self.check(folder, fd)) else { throw Failure.changed }
        try data.withUnsafeBytes { bytes in
            var written = try replay(bytes)
            while written < bytes.count {
                let start = bytes.baseAddress!.advanced(by: written)
                let budget = Int(Self.interval - (count - record.length))
                let n = Darwin.write(fd, start, min(budget, bytes.count - written))
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw Failure.disk(errno) }
                hasher.update(bufferPointer: UnsafeRawBufferPointer(start: start, count: n))
                count += Int64(n)
                written += n
                observed = try Self.check(folder, fd)
                guard observed.st_size == count else { throw Failure.changed }
                if !complete && (count - record.length == Self.interval ||
                    ProcessInfo.processInfo.systemUptime - lastCheckpoint >= 5) {
                    try checkpoint(inFlight: true)
                }
            }
        }
    }

    func checkpoint(inFlight: Bool = false) throws {
        // Do not replace a previous receipt if a retry failed during replay.
        guard let response, count == observed.st_size else { return }
        try validate()
        var next = Record(binding: "", quarantine: record.quarantine, origin: response.origin,
                          validator: response.validator, total: response.total,
                          length: count, digest: hex(hasher), inFlight: inFlight)
        next.binding = next.stamp(scope)
        if next == record { return }
        try Self.save(fd, next, create: false)
        record = next
        observed = try Self.check(folder, fd)
        guard observed.st_size == count else { throw Failure.changed }
        guard fsync(fd) == 0 else { throw Failure.disk(errno) }
        lastCheckpoint = ProcessInfo.processInfo.systemUptime
    }

    func remove() throws {
        try validate()
        guard count == observed.st_size else { throw Failure.changed }
        guard unlinkat(folder.fd, folder.partialName, 0) == 0 else { throw Failure.disk(errno) }
    }

    func publish() throws {
        guard complete, hex(hasher) == folder.release.sha256 else { throw Failure.mismatch }
        guard fsync(fd) == 0 else { throw Failure.disk(errno) }
        let checked = try diskHash(total, fileSize: total)
        guard hex(checked.hasher) == folder.release.sha256 else { throw Failure.changed }
        try validate()
        try folder.requireVacant()
        guard try unchanged(checked.stamp, Self.check(folder, fd)) else { throw Failure.changed }
        try Task.checkCancellation()
        guard renameatx_np(folder.fd, folder.partialName, folder.fd, folder.release.fileName, UInt32(RENAME_EXCL)) == 0 else {
            throw Failure.disk(errno)
        }
        // The commit point is the exclusive rename. Only drop our private
        // checkpoint, never the system quarantine or an existing destination.
        _ = fremovexattr(fd, Self.marker, 0)
        _ = fsync(folder.fd)
    }
}

// One request, one serial URLSession delegate queue. The delegate owns the
// file until didCompleteWithError; cancellation waits for all writes to drain.
private final class InstallerRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum Result { case redirect(URL), restart, interrupted, finished }

    private let part: InstallerPartial
    private let url: URL
    private let origin: String
    private let validator: String?
    private let progress: InstallerDownload.Progress
    private let lock = NSLock()
    private var cancelled = false
    private var task: URLSessionDataTask?
    private var continuation: CheckedContinuation<Result, Error>?
    private var decision: Result?
    private var failure: Failure?
    private var lastProgress: TimeInterval = 0
    private var bodyStart: Int64 = 0

    init(part: InstallerPartial, url: URL, fresh: Bool, progress: @escaping InstallerDownload.Progress) {
        self.part = part
        self.url = url
        // Release asset signatures expire. Only the fixed object identity
        // and a strong entity tag can authorize a range on the new request.
        let origin = fingerprint(String(url.absoluteString.prefix(while: { $0 != "?" })))
        self.origin = origin
        self.validator = fresh ? nil : part.validator(for: origin)
        self.progress = progress
    }

    func run(protocols: [AnyClass]?) async throws -> Result {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = protocols
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 6 * 3600
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue("BlockIsle-macOS", forHTTPHeaderField: "User-Agent")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if let validator {
            request.setValue("bytes=\(part.count)-", forHTTPHeaderField: "Range")
            request.setValue(validator, forHTTPHeaderField: "If-Range")
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { reply in
                lock.lock()
                defer { lock.unlock() }
                guard !cancelled else { reply.resume(throwing: CancellationError()); return }
                continuation = reply
                task = session.dataTask(with: request)
                task?.resume()
            }
        } onCancel: {
            self.lock.lock()
            self.cancelled = true
            let running = self.task
            self.lock.unlock()
            running?.cancel()
        }
    }

    private var stopped: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil) // Read the original response; construct a fresh GET ourselves.
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
                          ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }

    private func accept(_ response: URLResponse) throws -> Result {
        guard let http = response as? HTTPURLResponse, http.url?.absoluteString == url.absoluteString else {
            throw Failure.invalid
        }
        func header(_ field: String) -> String? { http.value(forHTTPHeaderField: field) }
        switch http.statusCode {
        case 302, 307:
            guard url == part.folder.release.downloadURL, let location = header("Location"),
                  let asset = try? MacRelease.storageLocation(location),
                  asset.absoluteString == location else { throw Failure.invalid }
            return .redirect(asset)
        case 403, 429: throw Failure.limited
        case 404: throw Failure.unavailable
        case 500...599: throw Failure.network
        case 416 where validator != nil: return .restart
        case 200, 206: break
        default: throw Failure.invalid
        }
        guard ["application/octet-stream", "application/x-apple-diskimage"].contains(http.mimeType),
              (header("Content-Encoding")?.lowercased() ?? "identity") == "identity",
              header("Transfer-Encoding") == nil, let field = header("Content-Length"),
              let length = Int64(field), length > 0, String(length) == field else { throw Failure.invalid }
        let tag = header("ETag")
        if http.statusCode == 206 {
            guard let validator, length == part.total - part.count,
                  header("Content-Range") == "bytes \(part.count)-\(part.total - 1)/\(part.total)" else {
                throw Failure.invalid
            }
            if validator != tag { return .restart }
            try part.begin(total: part.total, origin: origin, tag: tag, fresh: false)
        } else {
            guard header("Content-Range") == nil, sizeLimit.contains(length),
                  part.folder.release.size.map({ $0 == length }) ?? true else { throw Failure.invalid }
            try part.begin(total: length, origin: origin, tag: tag, fresh: true)
        }
        bodyStart = part.count
        progress(part.count, part.total)
        return .finished
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard !stopped, decision == nil, failure == nil else { completionHandler(.cancel); return }
        do { decision = try accept(response) }
        catch { failure = error as? Failure ?? .invalid }
        if case .finished = decision { completionHandler(.allow) }
        else { completionHandler(.cancel) }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard case .finished = decision, failure == nil, !stopped else { return }
        do {
            try part.append(data)
            let now = ProcessInfo.processInfo.systemUptime
            if part.complete || now - lastProgress >= 0.1 {
                lastProgress = now
                progress(part.count, part.total)
            }
        } catch {
            failure = error as? Failure ?? .destination
            dataTask.cancel()
        }
    }

    // HTTP errors (including 5xx) and policy failures never enter this
    // allowlist, even if their public explanation is also "network".
    private static func transient(_ error: Error) -> Bool {
        guard let error = error as? URLError else { return false }
        switch error.code {
        case .networkConnectionLost, .timedOut, .cannotConnectToHost, .notConnectedToInternet,
             .cannotFindHost, .dnsLookupFailed: return true
        default: return false
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let reply = continuation
        continuation = nil
        self.task = nil
        let aborted = cancelled
        lock.unlock()
        if aborted { reply?.resume(throwing: CancellationError()) }
        else if let failure { reply?.resume(throwing: failure) }
        else if case .redirect(let next) = decision { reply?.resume(returning: .redirect(next)) }
        else if case .restart = decision { reply?.resume(returning: .restart) }
        else if let error {
            if !part.complete && Self.transient(error) { reply?.resume(returning: .interrupted) }
            else { reply?.resume(throwing: Failure.network) }
        } else if case .finished = decision, part.complete {
            reply?.resume(returning: .finished)
        } else if case .finished = decision, part.count > bodyStart {
            // A valid, length-delimited 200/206 can hit EOF without an
            // NSError. Only a real, short prefix qualifies for reconnect.
            reply?.resume(returning: .interrupted)
        } else { reply?.resume(throwing: Failure.network) }
    }
}
