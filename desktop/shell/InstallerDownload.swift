// A manual download from the native update panel. No background requests,
// automatic installation, mounting, or modification of the installed app.
import Foundation
import CryptoKit
import Darwin

enum InstallerDownload {
    enum Method: Equatable, Sendable { case single, segmented }
    // Reserve a bounded GET before issuing it. Delaying writes or delegate
    // callbacks lets URLSession buffer the download at full network speed.
    enum Rate: Int, CaseIterable, Sendable {
        case unlimited = 0, one = 1, two = 2, four = 4, eight = 8

        var title: String { self == .unlimited ? "不限速" : "\(rawValue) MiB/s" }

        fileprivate var segmentLength: Int64 {
            guard self != .unlimited else { return InstallerDownload.segmentBytes }
            // At most two new requests per second, even with both lanes free.
            return Int64(max(1, rawValue / 2)) * 1024 * 1024
        }

        fileprivate func interval(for bytes: Int64) -> DispatchTimeInterval {
            guard self != .unlimited else { return .nanoseconds(0) }
            let rate = Int64(rawValue) * 1024 * 1024
            return .nanoseconds(Int((bytes * 1_000_000_000 + rate - 1) / rate))
        }
    }

    // One per open update panel. Only hand off a completed second response
    // between two serialized user requests. No URLs or extra files on disk.
    final class PauseBuffer: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: (identity: String, ahead: InstallerDownloadState.Ahead)?

        var byteCount: Int64 { lock.withLock { Int64(stored?.ahead.data.count ?? 0) } }

        fileprivate func take(for part: InstallerPartial) -> InstallerDownloadState.Ahead? {
            lock.withLock {
                defer { stored = nil }
                guard let stored, stored.identity == part.resumeIdentity else { return nil }
                return stored.ahead
            }
        }

        fileprivate func keep(_ ahead: InstallerDownloadState.Ahead, for part: InstallerPartial) {
            guard let identity = part.resumeIdentity, part.count < ahead.range.lowerBound,
                  part.total == ahead.total, part.validator(for: ahead.origin) == ahead.validator,
                  ahead.data.count == ahead.range.count, (1...Int(segmentBytes)).contains(ahead.data.count) else { return }
            lock.withLock { stored = (identity, ahead) }
        }
    }

    typealias Carry = @Sendable (_ retained: Int64) -> Void
    typealias ReportMethod = @Sendable (Method) -> Void
    typealias Traffic = @Sendable (_ received: Int64, _ buffered: Int64) -> Void
    fileprivate static let segmentBytes: Int64 = 4 * 1024 * 1024
    static let minimumParallelSize = segmentBytes * 2

    typealias Progress = @Sendable (Int64, Int64) -> Void
    typealias Reconnect = @Sendable (_ attempt: Int, _ savedBytes: Int64, _ delaySeconds: Int) -> Void

    enum Failure: Error, LocalizedError, Equatable {
        case invalid, unavailable, limited, rangeRequired, network, busy, exists, destination, space, changed, mismatch, quarantine

        var explanation: String {
            switch self {
            case .invalid: return "无法核验本机版本、安装包来源或下载响应。请重新检查更新。"
            case .unavailable: return "安装包已不可用。请重新检查更新。"
            case .limited: return "GitHub 暂时拒绝了下载请求。请稍后重试。"
            case .rangeRequired: return "来源未提供限速所需的分段响应。可选择不限速后重试，或在浏览器下载。"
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

    static func receive(_ release: MacRelease, to destination: URL, parallel: Bool = false, rate: Rate = .unlimited,
                        pauseBuffer: PauseBuffer? = nil, reportCarry: @escaping Carry = { _ in },
                        reportMethod: @escaping ReportMethod = { _ in },
                        reportTraffic: @escaping Traffic = { _, _ in }, progress: @escaping Progress,
                        reconnect: @escaping Reconnect = { _, _, _ in }) async throws {
        try await receive(release, to: destination, configuration: .ephemeral, parallel: parallel, rate: rate,
                          pauseBuffer: pauseBuffer, reportCarry: reportCarry, reportMethod: reportMethod,
                          reportTraffic: reportTraffic, progress: progress, reconnect: reconnect)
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
                        parallel: Bool = false, rate: Rate = .unlimited,
                        pauseBuffer: PauseBuffer? = nil, reportCarry: @escaping Carry = { _ in },
                        reportMethod: @escaping ReportMethod = { _ in },
                        reportTraffic: @escaping Traffic = { _, _ in }, progress: @escaping Progress,
                        reconnect: @escaping Reconnect = { _, _, _ in }) async throws {
        let traffic = InstallerDownloadState(reportTraffic, reportCarry)
        defer { traffic.releaseAhead() }
        try Task.checkCancellation()
        if rate != .unlimited && release.size == nil { throw Failure.rangeRequired }
        let folder = try InstallerFolder(release, destination)
        try folder.requireVacant()
        guard let part = try InstallerPartial(folder, create: true) else { throw Failure.destination }
        // URLSession may keep its delegate alive past invalidateAndCancel.
        // Release the lock before the panel can immediately retry or discard.
        defer { part.releaseFile() }
        try part.restore()
        var exhausted = false
        do {
            if let carried = pauseBuffer?.take(for: part), parallel, rate == .unlimited {
                traffic.restore(carried)
            }
            if !part.complete {
                var url = release.downloadURL
                var fresh = false
                var allowParallel = parallel
                let delays = [1, 3]
                var retries = 0
                while true {
                    try Task.checkCancellation()
                    try part.validateRequest()
                    let transfer = InstallerRequest(part: part, url: url, fresh: fresh, traffic: traffic,
                                                    parallel: allowParallel && traffic.ahead == nil, rate: rate,
                                                    reportMethod: reportMethod, progress: progress)
                    switch try await transfer.run(protocols: configuration.protocolClasses) {
                    case .redirect(let next): url = next; continue
                    case .continued: continue
                    case .restart:
                        traffic.releaseAhead()
                        guard rate == .unlimited else { throw Failure.rangeRequired }
                        fresh = true
                        allowParallel = false
                        continue
                    case .interrupted:
                        guard retries < delays.count else {
                            // Only a drained, transient interruption may hand a
                            // completed segment to a later manual Retry. HTTP
                            // refusals, invalid ranges and disk errors cannot.
                            exhausted = true
                            throw Failure.network
                        }
                        let saved = try part.checkpointForReconnect()
                        try Task.checkCancellation()
                        let delay = delays[retries]
                        retries += 1
                        // Once an asset request drops, do not spend another
                        // retry on a stalled look-ahead lane. Keep If-Range
                        // for the contiguous prefix. Paced ranges still use one lane.
                        if url != release.downloadURL { allowParallel = false }
                        // Signed asset URLs expire. Re-enter via the exact release
                        // endpoint, with the same locked file and operation budget.
                        url = release.downloadURL
                        fresh = false
                        reconnect(retries, saved, delay)
                        traffic.reportAhead()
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
                    if Task.isCancelled || exhausted {
                        try part.reportSavedProgress(progress)
                        if (error is CancellationError || exhausted), let ahead = traffic.ahead {
                            pauseBuffer?.keep(ahead, for: part)
                        }
                    }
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
        guard MacChip.detected != nil, release.fileName == name, release.downloadURL.absoluteString == source,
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

    // Binding covers the release digest, directory, inode, prefix hash,
    // origin, strong ETag and total. Reuse only after rehashing a closed
    // receipt. In-flight bytes from a crashed writer are never sufficient.
    var resumeIdentity: String? {
        guard record.inFlight == false, count > 0, count < total,
              record.length == count, observed.st_size == count,
              record.total == folder.release.size, record.binding == record.stamp(scope) else { return nil }
        return record.binding
    }

    func validator(for origin: String) -> String? {
        count > 0 && record.origin == origin ? Self.strong(record.validator) : nil
    }

    func validateRequest() throws {
        try validate()
        try folder.requireVacant()
    }

    // The last progress callback may have been throttled. Only report
    // durable bytes, never the replay cursor or a queued second segment.
    func reportSavedProgress(_ report: InstallerDownload.Progress) throws {
        guard record.length > 0 else { return }
        try validate()
        report(record.length, record.total)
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

// One counter per explicit receive, shared across redirects and retries. Only
// the current request's serial delegate queue updates it, before resuming the
// caller. A disk prefix is not traffic, but receiving it again is.
private final class InstallerDownloadState {
    // A completed response may outlive this receive() only through the
    // update panel's PauseBuffer. It is never part of the durable prefix.
    struct Ahead {
        let origin, validator: String
        let total: Int64
        let range: Range<Int64>
        let data: Data
    }
    var ahead: Ahead?
    private let reportCarry: InstallerDownload.Carry
    private var carried = false

    func restore(_ previous: Ahead) {
        ahead = previous
        carried = true
        reportCarry(Int64(previous.data.count))
    }

    func releaseAhead() {
        guard ahead != nil else { return }
        ahead = nil
        if carried {
            carried = false
            reportCarry(0)
        }
        emit(buffered: 0)
    }

    func reportAhead() {
        // Interrupted resets the panel's counters to the disk checkpoint.
        if let ahead, !carried { report(received, Int64(ahead.data.count)) }
    }

    private let report: InstallerDownload.Traffic
    var received: Int64 = 0
    private var last: (Int64, Int64) = (0, 0)

    init(_ report: @escaping InstallerDownload.Traffic, _ reportCarry: @escaping InstallerDownload.Carry) {
        self.report = report
        self.reportCarry = reportCarry
        report(0, 0)
    }

    func emit(buffered: Int) {
        let sample = (received, carried ? 0 : Int64(buffered))
        guard sample != last else { return }
        last = sample
        report(sample.0, sample.1)
    }
}

// One serial URLSession delegate queue per origin. Only the first lane may
// write. A completed second lane keeps its slot until the gap closes, bounding
// the out-of-order buffer to one segment even if the first request stalls.
private final class InstallerRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum Result { case redirect(URL), restart, interrupted, continued, finished }

    private final class Lane {
        let task: URLSessionDataTask
        var range: Range<Int64>?
        var received: Int64 = 0
        var buffered = Data()
        var accepted = false
        var completeResponse = false
        var done = false

        init(_ task: URLSessionDataTask, range: Range<Int64>?) {
            self.task = task
            self.range = range
        }
    }

    private let part: InstallerPartial
    private let url: URL
    private let origin: String
    private var validator: String?
    private let rate: InstallerDownload.Rate
    private let laneLimit: Int
    private var nextStart = DispatchTime.now()
    private var scheduled = false
    private var splitTotal: Int64?
    private let traffic: InstallerDownloadState
    private var nextSample = DispatchTime.now()
    private var samplePending = false
    private let reportMethod: InstallerDownload.ReportMethod
    private let progress: InstallerDownload.Progress
    private let lock = NSLock()
    private var cancelled = false
    private var lanes: [Lane] = []
    private var continuation: CheckedContinuation<Result, Error>?
    private var outcome: Swift.Result<Result, Failure>?
    private var lastProgress: TimeInterval = 0
    private var bodyStart: Int64?

    init(part: InstallerPartial, url: URL, fresh: Bool, traffic: InstallerDownloadState, parallel: Bool,
         rate: InstallerDownload.Rate,
         reportMethod: @escaping InstallerDownload.ReportMethod, progress: @escaping InstallerDownload.Progress) {
        self.part = part
        self.url = url
        self.traffic = traffic
        // Release asset signatures expire. Only the fixed object identity
        // and a strong entity tag can authorize a range on the new request.
        let origin = fingerprint(String(url.absoluteString.prefix(while: { $0 != "?" })))
        self.origin = origin
        self.validator = fresh ? nil : part.validator(for: origin)
        self.reportMethod = reportMethod
        self.progress = progress
        // Resolve the signed asset through the normal release GET. Never
        // probe an unknown size or try to splice a prefix of another object.
        let release = part.folder.release
        self.rate = rate
        let dual = parallel && (release.size ?? 0) - part.count >= InstallerDownload.minimumParallelSize
        laneLimit = dual ? 2 : 1
        // Re-enter via the stable release URL. A rotated query is fine, but
        // never bridge a path, size or validator change, or a fresh replay.
        if let held = traffic.ahead, url != release.downloadURL {
            guard !fresh, !parallel, rate == .unlimited, held.origin == origin,
                  held.validator == validator, release.size == held.total,
                  part.count > 0, part.count < held.range.lowerBound else {
                traffic.releaseAhead()
                return
            }
            splitTotal = held.total
        }
        if dual || rate != .unlimited, !fresh, url != release.downloadURL,
           let size = release.size, part.empty || self.validator != nil {
            splitTotal = size
        }
    }

    func run(protocols: [AnyClass]?) async throws -> Result {
        // A known prefix without a usable validator must not be spliced
        // into another response. Let the user opt out of pacing explicitly.
        if rate != .unlimited && url != part.folder.release.downloadURL && splitTotal == nil {
            throw Failure.rangeRequired
        }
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
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { reply in
                lock.lock()
                defer { lock.unlock() }
                guard !cancelled else { reply.resume(throwing: CancellationError()); return }
                continuation = reply
                start(session, at: part.count)
            }
        } onCancel: {
            self.lock.withLock { self.cancelled = true }
            // Task creation, buffering and completion all live on the same
            // serial delegate queue after the initial request above.
            session.delegateQueue.addOperation { self.finishIfDrained() }
        }
    }

    private func start(_ session: URLSession, at offset: Int64) {
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue("BlockIsle-macOS", forHTTPHeaderField: "User-Agent")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let range = splitTotal.map { total in
            offset..<min(traffic.ahead?.range.lowerBound ?? total, offset + rate.segmentLength)
        }
        if let range {
            request.setValue("bytes=\(offset)-\(range.upperBound - 1)", forHTTPHeaderField: "Range")
        } else if validator != nil {
            request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
        }
        if let validator { request.setValue(validator, forHTTPHeaderField: "If-Range") }
        let lane = Lane(session.dataTask(with: request), range: range)
        lanes.append(lane)
        if let range, rate != .unlimited { nextStart = .now() + rate.interval(for: range.upperBound - range.lowerBound) }
        lane.task.resume()
    }

    private func fill(_ session: URLSession) throws {
        guard !scheduled, let total = splitTotal, validator != nil else { return }
        while lanes.count < laneLimit {
            let offset = lanes.last?.range?.upperBound ?? part.count
            guard offset < total else { return }
            if rate != .unlimited && DispatchTime.now() < nextStart {
                scheduleNextRange(session)
                return
            }
            try part.validateRequest()
            lock.lock()
            defer { lock.unlock() }
            guard !cancelled else { return }
            start(session, at: offset)
        }
    }

    // One clock is shared by both lanes. A slow response does not earn
    // credit for a later burst. Cancellation can drain an empty queue now,
    // without waiting for this timer or retaining the open file.
    private func scheduleNextRange(_ session: URLSession) {
        scheduled = true
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: nextStart) { [weak self, weak session] in
            session?.delegateQueue.addOperation { [weak self, weak session] in
                guard let self, let session, self.continuation != nil else { return }
                self.scheduled = false
                if !self.stopped && self.outcome == nil {
                    do { try self.fill(session) }
                    catch { self.outcome = .failure(error as? Failure ?? .network) }
                }
                self.finishIfDrained()
            }
        }
    }

    private func cancelPending() {
        for lane in lanes where !lane.done { lane.task.cancel() }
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

    private static func refusal(_ response: URLResponse?) -> Failure? {
        guard let http = response as? HTTPURLResponse else { return nil }
        switch http.statusCode {
        case 403, 429: return .limited
        case 404: return .unavailable
        case 500...599: return .network
        default: return nil
        }
    }

    private func accept(_ response: URLResponse, lane: Lane) throws -> Result? {
        guard let http = response as? HTTPURLResponse, http.url?.absoluteString == url.absoluteString else {
            throw Failure.invalid
        }
        func header(_ field: String) -> String? { http.value(forHTTPHeaderField: field) }
        if let failure = Self.refusal(http) { throw failure }
        switch http.statusCode {
        case 302, 307:
            guard url == part.folder.release.downloadURL, let location = header("Location"),
                  let asset = try? MacRelease.storageLocation(location),
                  asset.absoluteString == location else { throw Failure.invalid }
            return .redirect(asset)
        case 416 where bodyStart == nil && (validator != nil || lane.range != nil): return .restart
        case 200, 206: break
        default: throw Failure.invalid
        }
        guard ["application/octet-stream", "application/x-apple-diskimage"].contains(http.mimeType),
              (header("Content-Encoding")?.lowercased() ?? "identity") == "identity",
              header("Transfer-Encoding") == nil, let field = header("Content-Length"),
              let length = Int64(field), length > 0, String(length) == field else { throw Failure.invalid }
        if rate != .unlimited && (lane.range == nil || http.statusCode != 206) { throw Failure.rangeRequired }
        let tag = header("ETag")
        if http.statusCode == 206 {
            if let range = lane.range, let total = splitTotal {
                guard length == range.upperBound - range.lowerBound,
                      header("Content-Range") == "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(total)" else {
                    throw Failure.invalid
                }
                // The first bounded GET on an empty file establishes identity.
                // After that even a 200 or a missing ETag must fail closed.
                guard let strong = InstallerPartial.strong(tag) else {
                    if bodyStart == nil { return .restart }
                    throw Failure.invalid
                }
                guard validator == nil || validator == strong else { throw Failure.invalid }
                if bodyStart != nil { return nil }
                validator = strong
                try part.begin(total: total, origin: origin, tag: strong, fresh: false)
            } else {
                guard let validator, length == part.total - part.count,
                      header("Content-Range") == "bytes \(part.count)-\(part.total - 1)/\(part.total)" else {
                    throw Failure.invalid
                }
                if validator != tag { return .restart }
                try part.begin(total: part.total, origin: origin, tag: tag, fresh: false)
            }
        } else {
            guard bodyStart == nil, header("Content-Range") == nil, sizeLimit.contains(length),
                  part.folder.release.size.map({ $0 == length }) ?? true else { throw Failure.invalid }
            // Range ignored on the initial request: stream this same body.
            traffic.releaseAhead()
            splitTotal = nil
            lane.range = nil
            try part.begin(total: length, origin: origin, tag: tag, fresh: true)
        }
        bodyStart = part.count
        // Announce what the source actually accepted, including a full
        // response to a Range request or a single-lane recovery.
        reportMethod(lane.range != nil && laneLimit == 2 ? .segmented : .single)
        progress(part.count, part.total)
        return nil
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        // An explicit refusal from a sibling outranks a transport error,
        // even if its headers were queued while cancellation was in flight.
        if case .success(.interrupted) = outcome, let failure = Self.refusal(response) {
            outcome = .failure(failure)
        }
        guard !stopped, outcome == nil,
              let lane = lanes.first(where: { $0.task === dataTask && !$0.done }) else {
            completionHandler(.cancel)
            return
        }
        do {
            guard !lane.accepted else { throw Failure.invalid }
            if let result = try accept(response, lane: lane) {
                outcome = .success(result)
            } else {
                lane.accepted = true
                try fill(session)
            }
        } catch { outcome = .failure(error as? Failure ?? .invalid) }
        if outcome == nil && !stopped { completionHandler(.allow) }
        else {
            completionHandler(.cancel)
            cancelPending()
        }
    }

    private func emitTraffic() {
        // Only the look-ahead lane can hold out-of-order data.
        traffic.emit(buffered: traffic.ahead?.data.count ?? lanes.last?.buffered.count ?? 0)
        nextSample = .now() + .milliseconds(100)
    }

    private func received(_ bytes: Int, on session: URLSession, flush: Bool) {
        guard bytes > 0 else { return }
        traffic.received += Int64(bytes)
        if flush || DispatchTime.now() >= nextSample {
            emitTraffic()
            return
        }
        // Deliver the trailing sample even if both lanes subsequently stall.
        // This weak wake-up cannot retain the session or files. Once the
        // request drains, the delegate queue ignores any late wake-up.
        guard !samplePending else { return }
        samplePending = true
        let queue = session.delegateQueue
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: nextSample) { [weak self, weak queue] in
            queue?.addOperation { [weak self] in
                guard let self, self.continuation != nil, self.outcome == nil, !self.stopped else { return }
                self.samplePending = false
                self.emitTraffic()
            }
        }
    }

    private func reportProgress() {
        let now = ProcessInfo.processInfo.systemUptime
        if !stopped && (part.complete || now - lastProgress >= 0.1) {
            lastProgress = now
            progress(part.count, part.total)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !stopped, outcome == nil else { return }
        do {
            guard let lane = lanes.first(where: { $0.task === dataTask && $0.accepted && !$0.done }) else {
                throw Failure.invalid
            }
            if let range = lane.range {
                let offset = range.lowerBound + lane.received
                guard data.count <= range.upperBound - offset else { throw Failure.invalid }
                lane.received += Int64(data.count)
                if lane !== lanes.first {
                    let firstChunk = lane.buffered.isEmpty
                    lane.buffered.append(data)
                    received(data.count, on: session, flush: firstChunk || lane.received == range.count)
                    return
                }
                guard offset == part.count else { throw Failure.invalid }
            }
            guard data.count <= part.total - part.count else { throw Failure.invalid }
            received(data.count, on: session, flush: data.count == part.total - part.count)
            try part.append(data)
            reportProgress()
        } catch {
            outcome = .failure(error as? Failure ?? .destination)
            cancelPending()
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

    private func advance(_ session: URLSession, lane: Lane, error: Error?) throws {
        if let error {
            guard !part.complete, Self.transient(error) else { throw Failure.network }
            outcome = .success(.interrupted)
            return
        }
        guard lane.accepted, let bodyStart else { throw Failure.network }
        // Only a real short body qualifies for reconnect on clean EOF.
        if let range = lane.range {
            if lane.received != range.upperBound - range.lowerBound {
                guard lane.received > 0 else { throw Failure.network }
                outcome = .success(.interrupted)
                return
            }
        } else if !part.complete {
            guard part.count > bodyStart else { throw Failure.network }
            outcome = .success(.interrupted)
            return
        }

        lane.completeResponse = true
        if let held = traffic.ahead {
            // Only the exact, successful 206 completing the missing prefix may
            // promote this segment. It already counted as network traffic.
            guard lanes.count == 1, lane.range?.upperBound == held.range.lowerBound,
                  origin == held.origin, validator == held.validator,
                  part.count == held.range.lowerBound, part.total == held.total,
                  held.data.count == held.range.count, !stopped else { throw Failure.invalid }
            try part.validateRequest()
            try part.append(held.data)
            try part.checkpoint()
            traffic.releaseAhead()
            reportProgress()
            outcome = .success(part.complete ? .finished : .continued)
            return
        }

        // Promote buffered bytes only after the preceding response completed
        // successfully. The next callback can then stream straight to disk.
        while let first = lanes.first, !stopped {
            if !first.buffered.isEmpty {
                guard first.range?.lowerBound == part.count else { throw Failure.invalid }
                try part.validateRequest()
                try part.append(first.buffered)
                first.buffered = Data()
                emitTraffic()
                reportProgress()
            }
            guard first.done else { break }
            lanes.removeFirst()
        }
        try fill(session)
        if lanes.isEmpty && part.complete { outcome = .success(.finished) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let lane = lanes.first(where: { $0.task === task && !$0.done }) else { return }
        lane.done = true
        if outcome == nil && !stopped {
            do { try advance(session, lane: lane, error: error) }
            catch { outcome = .failure(error as? Failure ?? .network) }
        }
        finishIfDrained()
    }

    private var interrupted: Bool {
        if case .success(.interrupted) = outcome { return true }
        return false
    }

    private func finishIfDrained() {
        // Do not give the file back to the caller (or a reconnect) until
        // every task has drained, including a slower or cancelled sibling.
        if outcome != nil || stopped { cancelPending() }
        else if scheduled { return }
        guard lanes.allSatisfy(\.done), let reply = continuation else { return }
        continuation = nil
        if stopped || interrupted,
           let failure = lanes.lazy.compactMap({ Self.refusal($0.task.response) }).first {
            outcome = .failure(failure)
        }
        if stopped, outcome != nil && !interrupted { traffic.releaseAhead() }
        if interrupted || (stopped && outcome == nil),
           rate == .unlimited, lanes.count == 2, let validator, let total = splitTotal,
           let tail = lanes.last, tail.completeResponse, let range = tail.range,
           lanes.first?.range?.upperBound == range.lowerBound,
           tail.buffered.count == range.count, !tail.buffered.isEmpty,
           part.count > 0, part.count < range.lowerBound {
            traffic.ahead = .init(origin: origin, validator: validator, total: total,
                                  range: range, data: tail.buffered)
        }
        lanes.removeAll()
        emitTraffic()
        if stopped { reply.resume(throwing: CancellationError()) }
        else if let outcome { reply.resume(with: outcome) }
        else { reply.resume(throwing: Failure.network) }
    }
}
