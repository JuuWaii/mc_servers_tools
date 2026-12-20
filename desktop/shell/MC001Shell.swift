// 方屿 BlockIsle · AppKit + WKWebView. Keep the MC001 data and protocol identifiers stable.
// 职责（ADR-0003）：启动/守护 Node 守护进程、选高位 loopback 端口、读取 0600 会话令牌、
// 只对后端同源请求注入 Authorization、加载后端同源 /app；关闭窗口不停止 daemon/JVM。
// Smoke mode uses an isolated data root for reproducible native checks.
import AppKit
import WebKit
import Darwin
import CryptoKit
import zlib
import UniformTypeIdentifiers

let env = ProcessInfo.processInfo.environment
let isSmoke = env["MC001_SHELL_SMOKE"] == "1"
let dataDir = env["MC001_DATA_DIR"] ?? (NSHomeDirectory() + "/Library/Application Support/MC001")
let bundledBackendDir = Bundle.main.bundlePath + "/Contents/Resources/backend"
let backendDir = env["MC001_BACKEND_DIR"] ?? bundledBackendDir
let smokeHoldMs = Int(env["MC001_SHELL_SMOKE_HOLD_MS"] ?? "") ?? 0
let smokeKeepDaemon = env["MC001_SHELL_KEEP_DAEMON"] == "1"
let smokeIdleClose = isSmoke && env["MC001_SHELL_SMOKE_IDLE_CLOSE"] == "1"
let smokeReopen = isSmoke && env["MC001_SHELL_SMOKE_REOPEN"] == "1"
let smokeStopAndQuit = isSmoke && env["MC001_SHELL_SMOKE_STOP_AND_QUIT"] == "1"
// Smoke-only safety watchdog: normal app must never auto-exit. Budget includes
// worst-case daemon identity/health waits + webview + hold; harness timeout is 90s.
let smokeWatchdogMs = max(30_000, min(300_000, Int(env["MC001_SHELL_SMOKE_WATCHDOG_MS"] ?? "") ?? 75_000))
let daemonJsonPath = dataDir + "/daemon.json"
let daemonNonce = UUID().uuidString
var daemonPort = 0
let runtimeDir = dataDir + "/runtime"
let statePath = runtimeDir + "/shell-state.json"
let daemonLogPath = runtimeDir + "/shell-daemon.log"
let bundledRuntimeDir = Bundle.main.bundlePath + "/Contents/Resources/runtime"
let bundledNodePath = bundledRuntimeDir + "/node"
let bundledNodeHashPath = bundledRuntimeDir + "/node.sha256"

func emit(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

// A page may select the current instance and a previously displayed version.
// The shell supplies all paths, headers and filenames. Only the macOS save
// panel can supply a destination. No URL or filesystem path comes from JS.
private struct ArchiveExport {
    enum Kind {
        case world(UUID)
        case client(String?, kit: Bool)
    }
    let instanceId: UUID
    let kind: Kind
    private(set) var reference: ClientVersionReference?
    private(set) var includesModsTool = false

    init?(action: String, body: Any) {
        guard let ids = body as? [String: String],
              let instance = ids["instanceId"], let uuid = UUID(uuidString: instance) else { return nil }
        instanceId = uuid
        switch action {
        case "saveBackupArchive":
            guard Set(ids.keys) == ["instanceId", "backupId"], let backup = ids["backupId"],
                  let identifier = UUID(uuidString: backup) else { return nil }
            kind = .world(identifier)
        case "saveClientPack", "saveClientKit":
            guard Set(ids.keys).isSubset(of: ["instanceId", "versionId", "referenceVersions", "downloadPage"]) else { return nil }
            let version = ids["versionId"]
            if let version, !Self.isDigest(version) { return nil }
            if let page = ids["downloadPage"] {
                guard action == "saveClientKit", page == "mods", version != nil else { return nil }
                includesModsTool = true
            }
            if let value = ids["referenceVersions"] {
                guard version != nil, let checked = ClientVersionReference(value) else { return nil }
                reference = checked
            }
            kind = .client(version, kit: action == "saveClientKit")
        default: return nil
        }
    }

    static func isDigest(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    var isClient: Bool { if case .client = kind { return true }; return false }
    var isKit: Bool { if case .client(_, true) = kind { return true }; return false }
    var displayName: String { isKit ? "玩家套件" : isClient ? "客户端包" : "世界备份" }
    var instance: String { instanceId.uuidString.lowercased() }
    var filename: String {
        switch kind {
        case .world(let id): return "mc001-backup-\(id.uuidString.lowercased()).tar.gz"
        case .client: return isKit ? "blockisle-kit-\(instance).zip" : "blockisle-\(instance).mrpack"
        }
    }
    var endpoint: String {
        let root = "/api/v1/instances/\(instance)"
        switch kind {
        case .world(let id): return "\(root)/backups/\(id.uuidString.lowercased())/download"
        case .client:
            let route = root + "/client-pack" + (reference != nil ? "/reference" : "")
            if includesModsTool { return route + "/kit-mods" }
            return route + (isKit ? "/kit" : "/download")
        }
    }
    var mimeType: String { isClient ? "application/zip" : "application/gzip" }
    var maxBytes: Int64 { isClient ? (isKit ? 8 : 4) * 1024 * 1024 : 2_147_483_648 }
    var etag: String? {
        if case .client(let version?, _) = kind { return "\"\(version)\"" }
        return nil
    }

    func validate(_ response: HTTPURLResponse) throws -> String? {
        if isClient && [409, 412].contains(response.statusCode) { throw ExportError.changed }
        guard response.statusCode == 200 else { throw ExportError.unavailable }
        guard response.value(forHTTPHeaderField: "Content-Type") == mimeType,
              response.value(forHTTPHeaderField: "Content-Disposition") == "attachment; filename=\"\(filename)\"",
              [nil, "identity"].contains(response.value(forHTTPHeaderField: "Content-Encoding")) else {
            throw ExportError.invalidResponse
        }
        guard isClient else { return nil }
        let receivedTag = response.value(forHTTPHeaderField: "ETag")
        if let etag, receivedTag != etag { throw ExportError.changed }
        if isKit {
            guard let receivedTag, receivedTag.first == "\"", receivedTag.last == "\"",
                  Self.isDigest(String(receivedTag.dropFirst().dropLast())) else { throw ExportError.invalidResponse }
        }
        guard (30...maxBytes).contains(response.expectedContentLength),
              let digest = response.value(forHTTPHeaderField: "X-BlockIsle-SHA256"), Self.isDigest(digest) else {
            throw ExportError.invalidResponse
        }
        return digest
    }
}

private enum ExportError: String, Error, LocalizedError {
    case changed = "CLIENT_PACK_CHANGED"
    case daemonUnavailable = "BACKUP_DAEMON_UNAVAILABLE"
    case cancelled = "BACKUP_SAVE_CANCELLED"
    case destinationExists = "BACKUP_DESTINATION_EXISTS"
    case destinationUnavailable = "BACKUP_DESTINATION_UNAVAILABLE"
    case insufficientSpace = "BACKUP_SAVE_INSUFFICIENT_SPACE"
    case unavailable = "BACKUP_UNAVAILABLE"
    case invalidResponse = "BACKUP_RESPONSE_INVALID"
    case transferFailed = "BACKUP_TRANSFER_FAILED"

    var errorDescription: String? {
        switch self {
        case .destinationExists: return "该位置已有同名文件，请选择新文件名。"
        default: return "无法保存文件。"
        }
    }

    static func diskError(_ code: Int32) -> Self {
        switch code {
        case EEXIST: return .destinationExists
        case ENOSPC, EDQUOT: return .insufficientSpace
        default: return .destinationUnavailable
        }
    }
}

/// Keep the selected directory open through the transfer. Publish an already
/// synced file with a no-replace rename in that same directory.
private final class ExportDestination {
    private let parent: URL
    private let folder: Int32
    private let name: String

    init(_ url: URL) throws {
        let parent = url.deletingLastPathComponent()
        let name = url.lastPathComponent
        guard url.isFileURL, !name.isEmpty, name != ".", name != "..", !name.contains("/") else {
            throw ExportError.destinationUnavailable
        }
        let folder = open(parent.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard folder >= 0 else { throw ExportError.diskError(errno) }
        do { try Self.requireAbsent(folder, name) }
        catch { close(folder); throw error }
        self.parent = parent
        self.folder = folder
        self.name = name
    }

    deinit { close(folder) }

    private static func requireAbsent(_ folder: Int32, _ name: String) throws {
        var item = stat()
        if fstatat(folder, name, &item, AT_SYMLINK_NOFOLLOW) == 0 { throw ExportError.destinationExists }
        guard errno == ENOENT else { throw ExportError.diskError(errno) }
    }

    func save(_ downloaded: URL, length: Int64, clientDigest: String? = nil, kit: Bool = false,
              cancelled: () -> Bool, writing: (_ copied: Int64, _ received: Int64) -> Void = { _, _ in },
              commit: (() throws -> Void) throws -> Void) throws {
        let source = open(downloaded.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard source >= 0 else { throw ExportError.transferFailed }
        defer { close(source) }
        try save(source: source, length: length, clientDigest: clientDigest, kit: kit,
                 cancelled: cancelled, writing: writing, commit: commit)
    }

    func save(source: Int32, length: Int64, clientDigest: String? = nil, kit: Bool = false,
              cancelled: () -> Bool, writing: (_ copied: Int64, _ received: Int64) -> Void,
              commit: (() throws -> Void) throws -> Void) throws {
        var st = stat()
        // World backups may be chunked. A client pack must be length-delimited,
        // bounded, a ZIP and exactly the bytes hashed by the authenticated service.
        let client = clientDigest != nil
        let magic: [UInt8] = client ? [0x50, 0x4b, 3, 4] : [0x1f, 0x8b, 8]
        guard fstat(source, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG,
              st.st_size >= (client ? 30 : 18), st.st_size <= (client ? (kit ? 8_388_608 : 4_194_304) : 2_147_483_648),
              (length < 0 && !client) || length == st.st_size else { throw ExportError.invalidResponse }
        writing(0, st.st_size)
        if cancelled() { throw ExportError.cancelled }
        var header = [UInt8](repeating: 0, count: magic.count)
        guard pread(source, &header, header.count, 0) == header.count, header == magic else {
            throw ExportError.invalidResponse
        }

        var digest = SHA256()
        let scratch = ".blockisle-export-" + UUID().uuidString + ".partial"
        let fd = openat(folder, scratch, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw ExportError.diskError(errno) }
        func ownsScratch() -> Bool {
            var opened = stat()
            var named = stat()
            return fstat(fd, &opened) == 0 && fstatat(folder, scratch, &named, AT_SYMLINK_NOFOLLOW) == 0 &&
                opened.st_dev == named.st_dev && opened.st_ino == named.st_ino && named.st_nlink == 1
        }
        defer {
            if ownsScratch() { unlinkat(folder, scratch, 0) }
            close(fd)
        }
        var bytes = [UInt8](repeating: 0, count: 256 * 1024)
        var copied: Int64 = 0
        while true {
            if cancelled() { throw ExportError.cancelled }
            let count = pread(source, &bytes, bytes.count, copied)
            if count < 0 && errno == EINTR { continue }
            guard count >= 0 else { throw ExportError.transferFailed }
            if count == 0 { break }
            copied += Int64(count)
            guard copied <= st.st_size else { throw ExportError.invalidResponse }
            try bytes.withUnsafeBytes { buffer in
                guard let base = buffer.baseAddress else { throw ExportError.transferFailed }
                if client { digest.update(bufferPointer: UnsafeRawBufferPointer(start: base, count: count)) }
                var written = 0
                while written < count {
                    let amount = write(fd, base.advanced(by: written), count - written)
                    if amount < 0 && errno == EINTR { continue }
                    guard amount > 0 else { throw ExportError.diskError(errno) }
                    written += amount
                }
            }
            writing(copied, st.st_size)
        }
        guard copied == st.st_size else { throw ExportError.invalidResponse }
        if let clientDigest, digest.finalize().map({ String(format: "%02x", $0) }).joined() != clientDigest {
            throw ExportError.invalidResponse
        }
        guard fsync(fd) == 0 else { throw ExportError.diskError(errno) }
        var held = stat()
        var current = stat()
        guard fstat(folder, &held) == 0, lstat(parent.path, &current) == 0,
              held.st_dev == current.st_dev, held.st_ino == current.st_ino, ownsScratch() else {
            throw ExportError.destinationUnavailable
        }
        try commit {
            guard renameatx_np(folder, scratch, folder, name, UInt32(RENAME_EXCL)) == 0 else {
                throw ExportError.diskError(errno)
            }
        }
        // Publication has succeeded. A directory sync error must not be
        // reported as a failed save or trigger removal of the user's file.
        _ = fsync(folder)
    }
}

private final class ExportPanelDelegate: NSObject, NSOpenSavePanelDelegate {
    func panel(_ sender: Any, validate url: URL) throws {
        _ = try ExportDestination(url)
    }
}

// Foundation can finish a chunked transfer without an error after a TCP
// close. Check the gzip trailer and CRC independently before publishing.
// The inflater continues across retries and never keeps decompressed files.
private final class ArchiveGzip {
    private let stream: UnsafeMutablePointer<z_stream>
    private var scratch = [UInt8](repeating: 0, count: 64 * 1024)
    private(set) var complete = false

    init() throws {
        let pointer = UnsafeMutablePointer<z_stream>.allocate(capacity: 1)
        pointer.initialize(to: z_stream())
        guard inflateInit2_(pointer, MAX_WBITS + 16, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
            pointer.deinitialize(count: 1)
            pointer.deallocate()
            throw ExportError.transferFailed
        }
        stream = pointer
    }

    deinit {
        inflateEnd(stream)
        stream.deinitialize(count: 1)
        stream.deallocate()
    }

    func consume(_ data: Data) throws {
        if data.isEmpty { return }
        guard !complete else { throw ExportError.invalidResponse }
        try data.withUnsafeBytes { raw in
            guard let input = raw.bindMemory(to: Bytef.self).baseAddress else { throw ExportError.invalidResponse }
            stream.pointee.next_in = UnsafeMutablePointer(mutating: input)
            stream.pointee.avail_in = uInt(raw.count)
            defer { stream.pointee.next_in = nil; stream.pointee.next_out = nil }
            try scratch.withUnsafeMutableBytes { destination in
                repeat {
                    stream.pointee.next_out = destination.bindMemory(to: Bytef.self).baseAddress
                    stream.pointee.avail_out = uInt(destination.count)
                    let code = inflate(stream, Z_NO_FLUSH)
                    // Same decompressed tar limit as the import route.
                    guard stream.pointee.total_out <= 8_724_152_320 else { throw ExportError.invalidResponse }
                    if code == Z_STREAM_END {
                        guard stream.pointee.avail_in == 0 else { throw ExportError.invalidResponse }
                        complete = true
                        break
                    }
                    if code == Z_BUF_ERROR && stream.pointee.avail_in == 0 { break }
                    guard code == Z_OK else { throw ExportError.invalidResponse }
                } while stream.pointee.avail_in > 0 || stream.pointee.avail_out == 0
            }
        }
    }
}

// URLSession does not expose the prefix of a failed chunked download. Keep
// world data in an anonymous private file owned by this one export. There is
// no resumable file on disk after quitting and no second archive in memory.
private final class WorldArchiveStream {
    static let header = "X-BlockIsle-Backup-Resume"
    private let file: UnsafeMutablePointer<FILE>
    let gzip: ArchiveGzip
    let fd: Int32
    private(set) var count: Int64 = 0
    private(set) var total: Int64?
    private(set) var resumable = false
    private let maximum: Int64
    var attempts = 0

    init(maximum: Int64) throws {
        gzip = try ArchiveGzip()
        guard let file = tmpfile() else { throw ExportError.diskError(errno) }
        let fd = fileno(file)
        var info = stat()
        guard fd >= 0, fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              fstat(fd, &info) == 0, info.st_nlink == 0, (info.st_mode & S_IFMT) == S_IFREG,
              (info.st_mode & 0o077) == 0 else {
            fclose(file)
            throw ExportError.destinationUnavailable
        }
        self.file = file
        self.fd = fd
        self.maximum = maximum
    }

    deinit { fclose(file) }

    func accept(_ response: HTTPURLResponse, expected: String?) throws {
        func field(_ key: String) -> String? { response.value(forHTTPHeaderField: key) }
        let ack = field(Self.header)
        guard field("Content-Range") == nil,
              expected.map({ ack == $0 }) ?? (count == 0 && (ack == nil || ack == "v1")) else {
            throw ExportError.invalidResponse
        }
        if ack != nil {
            let cache = field("Cache-Control")?.lowercased().split(separator: ",")
            guard cache?.contains(where: { $0.trimmingCharacters(in: .whitespaces) == "no-store" }) == true else {
                throw ExportError.invalidResponse
            }
        }
        if let text = field("Content-Length") {
            guard field("Transfer-Encoding") == nil, let length = Int64(text), text == String(length),
                  length >= 0, length <= maximum - count, count + length >= 18,
                  total == nil || total == count + length else { throw ExportError.invalidResponse }
            total = count + length
        } else if !["identity", "chunked"].contains(field("Transfer-Encoding")?.lowercased() ?? "") {
            // Foundation may present a de-chunked response as Identity.
            // It still owns HTTP framing and reports interrupted chunks.
            throw ExportError.invalidResponse
        }
        resumable = ack != nil
    }

    func append(_ data: Data) throws {
        guard data.count <= (total ?? maximum) - count else { throw ExportError.invalidResponse }
        try gzip.consume(data)
        try data.withUnsafeBytes { raw in
            guard let start = raw.baseAddress else { return }
            var cursor = 0
            while cursor < raw.count {
                let n = write(fd, start.advanced(by: cursor), raw.count - cursor)
                if n == -1 && errno == EINTR { continue }
                guard n > 0 else { throw ExportError.diskError(errno) }
                cursor += n
            }
        }
        count += Int64(data.count)
    }

    // Read exactly the committed compressed prefix on an interrupt. Do no
    // extra disk reads on successful uninterrupted downloads. pread keeps
    // the append position intact, including after a second interruption.
    static func checkpoint(fd: Int32, count: Int64) throws -> String {
        let size = 1024 * 1024
        var block = [UInt8](repeating: 0, count: size)
        var position: Int64 = 0
        var result = SHA256()
        while position < count {
            try Task.checkCancellation()
            let length = min(size, Int(count - position))
            try block.withUnsafeMutableBytes { raw in
                guard let start = raw.baseAddress else { throw ExportError.transferFailed }
                var read = 0
                while read < length {
                    let n = pread(fd, start.advanced(by: read), length - read, position + Int64(read))
                    if n < 0 && errno == EINTR { continue }
                    guard n > 0 else { throw ExportError.transferFailed }
                    read += n
                }
                var hash = SHA256()
                hash.update(bufferPointer: UnsafeRawBufferPointer(start: start, count: length))
                hash.finalize().withUnsafeBytes { result.update(bufferPointer: $0) }
            }
            position += Int64(length)
        }
        let hex = result.finalize().map { String(format: "%02x", $0) }.joined()
        return "v1 \(count) " + hex
    }
}

private struct ArchiveProgress: Equatable {
    enum Phase { case receiving, pausing, paused, writing, publishing, cancelling, finished }
    var phase: Phase = .receiving
    var received: Int64 = 0
    var total: Int64?
    var written: Int64 = 0
    var reconnecting: String?
    var resumedFrom: Int64 = 0

    var resumable = false
    var rateLabel: String?
    var canCancel: Bool { phase == .receiving || phase == .pausing || phase == .paused || phase == .writing }
    var canPause: Bool {
        phase == .receiving && resumable && reconnecting == nil && received > resumedFrom &&
            (total.map { received < $0 } ?? true)
    }
    var fraction: Double? {
        guard canCancel, reconnecting == nil, let total, total > 0 else { return nil }
        return Double(phase == .writing ? written : received) / Double(total)
    }
    var detail: String {
        func size(_ bytes: Int64) -> String {
            bytes == 0 ? "0 字节" : ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
        }
        let amount = (resumedFrom > 0 && phase == .receiving ? "续传中，已接收 " : "已接收 ") + size(received)
        switch phase {
        case .receiving:
            if let reconnecting { return reconnecting + "  ·  " + amount }
            if received == 0 { return "正在等待数据…" }
            let pace = rateLabel.map { "  ·  " + $0 } ?? ""
            if let total, let fraction { return "\(amount) / \(size(total))  ·  \(Int(fraction * 100))%" + pace }
            return amount + pace
        case .pausing: return "正在暂停…  ·  " + amount
        case .paused: return "已暂停  ·  " + amount
        case .writing: return "正在校验并写入  ·  \(amount)  ·  已写入 \(size(written))"
        case .publishing: return "正在完成保存  ·  " + amount
        case .cancelling: return "正在取消保存…"
        case .finished: return ""
        }
    }
}

// Limit the window to five seconds of samples from the current response.
// Use the observer's monotonic clock rather than timing delegate callbacks.
// A restored prefix, a paused minute, and local disk copying never count.
private struct ArchiveRate {
    private var samples: [(at: TimeInterval, bytes: Int64)] = []
    private var resumedFrom: Int64 = 0
    private var changed: TimeInterval = 0

    mutating func sample(_ progress: ArchiveProgress, now: TimeInterval) -> String? {
        let count = progress.received
        guard progress.phase == .receiving, progress.reconnecting == nil,
              count > progress.resumedFrom, progress.total.map({ count < $0 }) ?? true else {
            samples.removeAll(keepingCapacity: true)
            return nil
        }
        guard resumedFrom == progress.resumedFrom, let last = samples.last,
              count >= last.bytes, now >= last.at, now - last.at <= 5 else {
            resumedFrom = progress.resumedFrom
            samples = [(now, count)]
            changed = now
            return nil
        }
        if count != last.bytes { changed = now }
        samples.append((now, count))
        while samples.count > 1 && now - samples[1].at >= 5 { samples.removeFirst() }
        if now - changed >= 5 { return "等待新数据…" }
        guard let first = samples.first, now - first.at >= 1, count > first.bytes else { return nil }
        let elapsed = now - first.at
        let speed = Double(count - first.bytes) / elapsed
        let label = ByteCountFormatter.string(fromByteCount: max(1, Int64(speed.rounded())), countStyle: .file) + "/s"
        guard elapsed >= 2, let total = progress.total else { return label }
        let seconds = Int(ceil(Double(total - count) / speed))
        let remaining: String
        switch seconds {
        case ..<60: remaining = "\(seconds) 秒"
        case ..<3600: remaining = "\((seconds + 59) / 60) 分钟"
        case ..<86400:
            let minutes = (seconds + 59) / 60
            remaining = "\(minutes / 60) 小时" + (minutes % 60 == 0 ? "" : " \(minutes % 60) 分")
        default: remaining = "一天以上"
        }
        return label + "  ·  约剩 " + remaining
    }
}

/// Client packs use a system download task. The chunked world stream keeps
/// a private prefix for in-flight recovery. Both publish through the same
/// exclusive, cancellable destination after the response completes.
private final class NativeArchiveDownload: NSObject, URLSessionDownloadDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private let request: URLRequest
    private let archive: ArchiveExport
    private let destination: ExportDestination
    private let completion: @Sendable ([String: String]) -> Void
    private let guardLock = NSLock()
    private var reading = ArchiveProgress()
    private let mayResume: @MainActor @Sendable () -> Bool
    private var task: URLSessionTask?
    private var retry: Task<Void, Never>?
    // While paused the session stays valid, with no outstanding task.
    private var pausedSession: URLSession?
    // Only the serial URLSession delegate queue touches these fields.
    private var world: WorldArchiveStream?
    private var checkedHeaders = false
    private var outcome: [String: String]?

    init(request: URLRequest, archive: ArchiveExport, destination: ExportDestination,
         mayResume: @escaping @MainActor @Sendable () -> Bool = { false },
         completion: @escaping @Sendable ([String: String]) -> Void) {
        self.request = request
        self.archive = archive
        self.mayResume = mayResume
        self.destination = destination
        self.completion = completion
    }

    func start() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        configuration.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
                                                   "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0]
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = archive.isClient ? 120 : 60 * 60
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .userInitiated
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
        let task: URLSessionTask = archive.isClient ? session.downloadTask(with: request) : session.dataTask(with: request)
        guardLock.withLock { self.task = task }
        task.resume()
    }

    var progress: ArchiveProgress { guardLock.withLock { reading } }

    // Sample a single snapshot, never enqueue a UI block per network or disk chunk.
    @MainActor
    func observeProgress(_ show: (ArchiveProgress) -> Void) async {
        try? await Task.sleep(nanoseconds: 600_000_000)
        var previous: ArchiveProgress?
        var meter = ArchiveRate()
        while !Task.isCancelled {
            var value = progress
            guard value.phase != .finished else { return }
            value.rateLabel = meter.sample(value, now: ProcessInfo.processInfo.systemUptime)
            if value != previous {
                show(value)
                previous = value
            }
            try? await Task.sleep(nanoseconds: 150_000_000)
        }
    }

    // Break the stream instead of suspending the socket. The daemon can
    // release its snapshot lease even if the user stays paused indefinitely.
    func pause() {
        let pending: URLSessionTask? = guardLock.withLock {
            guard !archive.isClient, reading.canPause, let task else { return nil }
            reading.phase = .pausing
            return task
        }
        pending?.cancel()
    }

    func continueSaving() {
        let session: URLSession? = guardLock.withLock {
            guard reading.phase == .paused, let session = pausedSession else { return nil }
            pausedSession = nil
            reading.phase = .receiving
            reading.reconnecting = "核对备份中"
            return session
        }
        guard let session else { return }
        session.delegateQueue.addOperation { [self] in
            guard let world, beginResume(session, world: world, attempt: nil) else {
                finish(session)
                return
            }
        }
    }

    func cancel() {
        var parked: URLSession?
        let pending: URLSessionTask? = guardLock.withLock {
            guard reading.canCancel else { return nil }
            // During local copying, the delegate owns the temporary file.
            // It checks cancellation between blocks and again before rename.
            retry?.cancel()
            parked = pausedSession
            pausedSession = nil
            let pending = reading.phase == .receiving || reading.phase == .pausing ? task : nil
            reading.phase = .cancelling
            return pending
        }
        pending?.cancel()
        if let parked { parked.delegateQueue.addOperation { [self] in finish(parked) } }
    }

    private func isCancelled() -> Bool { progress.phase == .cancelling }

    private func writing(_ copied: Int64, _ received: Int64) {
        guardLock.withLock {
            guard reading.canCancel else { return }
            reading.phase = .writing
            reading.received = received
            reading.written = copied
        }
    }

    private func commit(_ publish: () throws -> Void) throws {
        // One decision immediately before the exclusive rename. Never block
        // the main thread on a slow volume or accept a late cancellation.
        try guardLock.withLock {
            guard reading.phase == .writing else { throw ExportError.cancelled }
            reading.phase = .publishing
        }
        try publish()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    private func validated(_ download: URLSessionDownloadTask) throws -> (HTTPURLResponse, String?) {
        guard let response = download.response as? HTTPURLResponse, response.url == request.url else {
            throw ExportError.invalidResponse
        }
        return (response, try archive.validate(response))
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard outcome == nil else { return }
        if totalBytesWritten > archive.maxBytes || totalBytesExpectedToWrite > archive.maxBytes {
            outcome = ["state": "error", "reason": ExportError.invalidResponse.rawValue]
            downloadTask.cancel()
            return
        }
        if !checkedHeaders {
            // No estimated world size, compressed/uncompressed conversion,
            // or progress derived from a server error body.
            let response: HTTPURLResponse
            do { response = try validated(downloadTask).0 }
            catch {
                outcome = ["state": "error", "reason": ((error as? ExportError) ?? .invalidResponse).rawValue]
                downloadTask.cancel()
                return
            }
            checkedHeaders = true
            if totalBytesExpectedToWrite > 0, totalBytesExpectedToWrite == response.expectedContentLength,
               response.value(forHTTPHeaderField: "Content-Length") == String(totalBytesExpectedToWrite),
               response.value(forHTTPHeaderField: "Transfer-Encoding") == nil {
                guardLock.withLock { reading.total = totalBytesExpectedToWrite }
            }
        }
        guardLock.withLock {
            guard reading.phase == .receiving else { return }
            reading.received = totalBytesWritten
            if let total = reading.total, totalBytesWritten > total { reading.total = nil }
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard outcome == nil else { return }
        do {
            let (response, digest) = try validated(downloadTask)
            try destination.save(location, length: response.expectedContentLength, clientDigest: digest, kit: archive.isKit,
                                 cancelled: isCancelled, writing: writing, commit: commit)
            outcome = ["state": "saved"]
        } catch let error as ExportError {
            outcome = error == .cancelled ? ["state": "cancelled"] : ["state": "error", "reason": error.rawValue]
        } catch {
            outcome = ["state": "error", "reason": ExportError.transferFailed.rawValue]
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        do {
            guard !archive.isClient, !checkedHeaders, !isCancelled(),
                  let http = response as? HTTPURLResponse, http.url == request.url else {
                throw ExportError.invalidResponse
            }
            _ = try archive.validate(http)
            let stream = try world ?? WorldArchiveStream(maximum: archive.maxBytes)
            let expected = dataTask.originalRequest?.value(forHTTPHeaderField: WorldArchiveStream.header)
            guard (stream.count > 0) == (expected != nil) else { throw ExportError.invalidResponse }
            try stream.accept(http, expected: expected)
            world = stream
            checkedHeaders = true
            guardLock.withLock {
                reading.total = stream.total
                reading.reconnecting = nil
                reading.resumedFrom = stream.count
                reading.resumable = false
            }
            completionHandler(.allow)
        } catch {
            failed(error)
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard outcome == nil, !isCancelled() else { return }
        do {
            guard checkedHeaders, let world else { throw ExportError.invalidResponse }
            try world.append(data)
            guardLock.withLock {
                reading.received = world.count
                reading.resumable = world.resumable && !world.gzip.complete
            }
        } catch {
            failed(error)
            dataTask.cancel()
        }
    }

    private func failed(_ error: Error) {
        let reason = (error as? ExportError) ?? .transferFailed
        outcome = ["state": "error", "reason": reason.rawValue]
    }

    // Only retry an interrupted body, never an HTTP refusal, failed header
    // check, credential change or disk failure. At most one task owns the
    // file descriptor. While waiting, the only owner is the checkpoint task.
    private func scheduleRetry(_ session: URLSession, error: Error) -> Bool {
        guard let code = (error as? URLError)?.code,
              [.networkConnectionLost, .timedOut, .notConnectedToInternet].contains(code),
              checkedHeaders, let world, world.resumable, world.count > 0, world.attempts < 2 else { return false }
        world.attempts += 1
        return beginResume(session, world: world, attempt: world.attempts)
    }

    // A user-initiated resume reuses the same prefix and ownership checks,
    // without consuming or refreshing the two automatic recovery attempts.
    private func beginResume(_ session: URLSession, world: WorldArchiveStream, attempt: Int?) -> Bool {
        let fd = world.fd, saved = world.count
        let delay = attempt == 1 ? 1 : 3
        return guardLock.withLock {
            guard reading.phase == .receiving else { return false }
            if let attempt { reading.reconnecting = "连接中断，\(delay) 秒后重连（\(attempt)/2）" }
            task = nil
            retry = Task.detached(priority: .userInitiated) { [self] in
                do {
                    if let attempt {
                        try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
                        guardLock.withLock { reading.reconnecting = "核对备份中（\(attempt)/2）" }
                    }
                    try Task.checkCancellation()
                    let header = try WorldArchiveStream.checkpoint(fd: fd, count: saved)
                    try Task.checkCancellation()
                    guard await mayResume() else { throw ExportError.daemonUnavailable }
                    try Task.checkCancellation()
                    session.delegateQueue.addOperation { [self] in
                        resumeWorld(session, header: header)
                    }
                } catch {
                    session.delegateQueue.addOperation { [self] in
                        failed(error)
                        finish(session)
                    }
                }
            }
            return true
        }
    }

    private func resumeWorld(_ session: URLSession, header: String) {
        var next = request
        // Replaying a large compressed prefix can precede any response bytes.
        next.timeoutInterval = 600
        next.setValue(header, forHTTPHeaderField: WorldArchiveStream.header)
        checkedHeaders = false
        let started = guardLock.withLock {
            retry = nil
            guard reading.phase == .receiving else { return false }
            let nextTask = session.dataTask(with: next)
            task = nextTask
            nextTask.resume()
            return true
        }
        if !started { finish(session) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if !archive.isClient {
            // Resolve the race with the last body callback before copying.
            // Only a validated body can be parked. A disk or gzip failure wins.
            let parked = guardLock.withLock {
                reading.resumable = false
                guard reading.phase == .pausing, self.task === task, outcome == nil,
                      checkedHeaders, let world, world.resumable, world.count > 0 else { return false }
                if let error {
                    guard let code = (error as? URLError)?.code,
                          [.cancelled, .networkConnectionLost, .timedOut, .notConnectedToInternet].contains(code)
                    else { return false }
                }
                reading.phase = .paused
                self.task = nil
                pausedSession = session
                return true
            }
            if parked { return }
        }
        if !archive.isClient, outcome == nil, !isCancelled() {
            let earlyEOF = world?.gzip.complete == false && checkedHeaders
            if let error = error ?? (earlyEOF ? URLError(.networkConnectionLost) : nil) {
                if scheduleRetry(session, error: error) { return }
                failed(error)
            } else {
                do {
                    guard checkedHeaders, let world, world.gzip.complete else { throw ExportError.invalidResponse }
                    try destination.save(source: world.fd, length: world.total ?? -1,
                                         cancelled: isCancelled, writing: writing, commit: commit)
                    outcome = ["state": "saved"]
                    let reused = progress.resumedFrom
                    if reused > 0 {
                        outcome?["resumedBytes"] = String(reused)
                        outcome?["savedBytes"] = String(world.count)
                    }
                } catch { failed(error) }
            }
        }
        finish(session)
    }

    private func finish(_ session: URLSession) {
        world = nil
        let result = guardLock.withLock {
            let cancelled = reading.phase == .cancelling
            reading.phase = .finished
            reading.resumable = false
            pausedSession = nil
            self.task = nil
            self.retry = nil
            return cancelled ? ["state": "cancelled"] :
                (outcome ?? ["state": "error", "reason": ExportError.transferFailed.rawValue])
        }
        session.finishTasksAndInvalidate()
        completion(result)
    }
}

/// A strip owned by the existing window. It neither takes focus nor creates a
/// second window whose close button could be mistaken for a successful save.
@MainActor
private final class ArchiveProgressAccessory: NSTitlebarAccessoryViewController {
    private let label = NSTextField(labelWithString: "")
    private let indicator = NSProgressIndicator()
    private let cancelButton = NSButton(title: "取消保存", target: nil, action: nil)
    private let pauseButton = NSButton(title: "暂停", target: nil, action: nil)
    private var showsResume = false
    private var pauseLimit: NSLayoutConstraint?
    private var cancelLimit: NSLayoutConstraint?
    private weak var download: NativeArchiveDownload?
    private var name = ""

    override func loadView() {
        let strip = NSView(frame: NSRect(x: 0, y: 0, width: 540, height: 50))
        label.lineBreakMode = .byTruncatingTail
        label.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        indicator.style = .bar
        indicator.controlSize = .small
        indicator.isIndeterminate = false
        indicator.maxValue = 1
        cancelButton.bezelStyle = .rounded
        cancelButton.target = self
        cancelButton.action = #selector(cancelSave)
        pauseButton.bezelStyle = .rounded
        pauseButton.target = self
        pauseButton.action = #selector(togglePause)
        pauseButton.isHidden = true
        for element in [label, indicator, cancelButton, pauseButton] {
            element.translatesAutoresizingMaskIntoConstraints = false
            strip.addSubview(element)
        }
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: strip.leadingAnchor, constant: 16),
            label.topAnchor.constraint(equalTo: strip.topAnchor, constant: 6),
            pauseButton.centerYAnchor.constraint(equalTo: cancelButton.centerYAnchor),
            // AppKit constrains the alignment rect. Older rounded buttons
            // draw their bezel outside it, using up the gap between frames.
            pauseButton.trailingAnchor.constraint(equalTo: cancelButton.leadingAnchor,
                constant: -(8 + max(0, pauseButton.alignmentRectInsets.right)
                    + max(0, cancelButton.alignmentRectInsets.left))),
            indicator.leadingAnchor.constraint(equalTo: label.leadingAnchor),
            indicator.trailingAnchor.constraint(equalTo: label.trailingAnchor),
            indicator.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 5),
            cancelButton.trailingAnchor.constraint(equalTo: strip.trailingAnchor, constant: -14),
            cancelButton.centerYAnchor.constraint(equalTo: strip.centerYAnchor),
        ])
        func textLimit(_ button: NSButton) -> NSLayoutConstraint {
            label.trailingAnchor.constraint(equalTo: button.leadingAnchor,
                constant: -(12 + max(0, label.alignmentRectInsets.right) + max(0, button.alignmentRectInsets.left)))
        }
        pauseLimit = textLimit(pauseButton)
        cancelLimit = textLimit(cancelButton)
        cancelLimit?.isActive = true
        view = strip
    }

    func attach(to window: NSWindow, name: String, download: NativeArchiveDownload) {
        self.name = name
        self.download = download
        layoutAttribute = .bottom
        automaticallyAdjustsSize = false
        fullScreenMinHeight = 50
        cancelButton.setAccessibilityLabel("取消保存" + name)
        window.addTitlebarAccessoryViewController(self)
    }

    func render(_ progress: ArchiveProgress) {
        guard progress.phase != .finished else { return }
        label.stringValue = name + "  ·  " + progress.detail
        label.toolTip = label.stringValue
        cancelButton.isEnabled = progress.canCancel
        let paused = progress.phase == .paused
        let pausing = progress.phase == .pausing
        let showPause = progress.canPause || pausing || paused
        if pauseButton.isHidden == showPause {
            (showPause ? cancelLimit : pauseLimit)?.isActive = false
            (showPause ? pauseLimit : cancelLimit)?.isActive = true
            pauseButton.isHidden = !showPause
        }
        showsResume = paused
        pauseButton.isEnabled = paused || progress.canPause
        pauseButton.title = paused ? "继续" : (pausing ? "暂停中" : "暂停")
        pauseButton.setAccessibilityLabel((paused ? "继续保存" : "暂停保存") + name)
        indicator.setAccessibilityLabel(name + (progress.phase == .writing ? "写入进度" : "保存进度"))
        let fraction = progress.fraction
        let wake = indicator.isHidden
        indicator.isHidden = paused && fraction == nil
        if let fraction {
            if indicator.isIndeterminate { indicator.stopAnimation(nil) }
            indicator.isIndeterminate = false
            indicator.doubleValue = fraction
        } else if paused {
            indicator.stopAnimation(nil)
        } else if !indicator.isIndeterminate || wake {
            indicator.isIndeterminate = true
            indicator.startAnimation(nil)
        }
    }

    @objc private func togglePause() {
        guard let download else { return }
        if showsResume { download.continueSaving() } else { download.pause() }
        render(download.progress)
    }

    @objc private func cancelSave() {
        guard let download else { return }
        download.cancel()
        render(download.progress)
    }

    func detach(from window: NSWindow?) {
        download = nil
        indicator.stopAnimation(nil)
        if let window, let index = window.titlebarAccessoryViewControllers.firstIndex(where: { $0 === self }) {
            window.removeTitlebarAccessoryViewController(at: index)
        }
    }
}

private struct DaemonIdentity: Equatable {
    let pid: pid_t
    let nonce: String
    let start: String
}

// BEGIN ConsoleRecoveryPolicy (also exercised by the offline tests)
struct ConsoleRecoveryPolicy {
    enum Phase: Equatable { case ready, waiting, checking(UUID), loading(UUID), failed }
    private(set) var phase = Phase.ready
    private var usedAutomaticAttempt = false
    private var navigationIssued = false

    mutating func contentLost() {
        phase = usedAutomaticAttempt ? .failed : .waiting
    }

    mutating func begin(visible: Bool, manual: Bool) -> UUID? {
        guard visible, manual ? phase == .failed : phase == .waiting && !usedAutomaticAttempt else { return nil }
        usedAutomaticAttempt = true
        let attempt = UUID()
        phase = .checking(attempt)
        return attempt
    }

    mutating func verified(_ attempt: UUID) -> Bool {
        guard phase == .checking(attempt) else { return false }
        phase = .loading(attempt)
        navigationIssued = false
        return true
    }

    mutating func completed(_ attempt: UUID) {
        if phase == .loading(attempt) { phase = .ready }
    }

    mutating func failed(_ attempt: UUID) {
        if phase == .checking(attempt) || phase == .loading(attempt) { phase = .failed }
    }

    mutating func suspend() {
        switch phase {
        case .checking, .loading: phase = .failed
        default: break
        }
    }

    static func url(port: Int, path: String = "/app/") -> URL? {
        guard (1...65535).contains(port) else { return nil }
        return URL(string: "http://127.0.0.1:\(port)\(path)")
    }

    mutating func authorize(_ request: URLRequest, port: Int, mainFrame: Bool) -> Bool {
        guard case .loading = phase, !navigationIssued, mainFrame, request.httpMethod == "GET",
              request.url == Self.url(port: port) else { return false }
        navigationIssued = true
        return true
    }

    static func accepts(_ response: URLResponse, port: Int) -> Bool {
        (response as? HTTPURLResponse)?.statusCode == 200 && response.url == url(port: port)
    }
    static func acceptsHealth(_ response: URLResponse?, data: Data?, port: Int, nonce: String) -> Bool {
        guard let http = response as? HTTPURLResponse, http.url == url(port: port, path: "/health"),
              http.statusCode == 200, let data, data.count <= 16384,
              let health = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return !nonce.isEmpty && health["app"] as? String == "mc001-backend" && health["nonce"] as? String == nonce
    }
}

final class ConsolePageLifetime: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    var isCurrent: Bool { lock.withLock { !cancelled } }
    func invalidate() { lock.withLock { cancelled = true } }
}

// END ConsoleRecoveryPolicy

private final class RecoveryHealthSession: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private enum ArchiveSaveSmokeChoice {
    case cancel
    case save(URL)
}

private enum InstanceMenuAction: String, CaseIterable {
    case overview, players, logs, tasks, returnTask, core, java, properties

    var title: String {
        switch self {
        case .overview: return "返回概览"
        case .players: return "查看玩家"
        case .logs: return "查看日志"
        case .tasks: return "查看任务"
        case .returnTask: return "返回任务详情"
        case .core: return "核心安装"
        case .java: return "Java 绑定"
        case .properties: return "打开服务器属性"
        }
    }
}

private struct InstanceMenuContext {
    let instanceId: String
    let name: String
    let actions: Set<InstanceMenuAction>
}

private final class ConsoleOpenValidator: NSObject, NSOpenSavePanelDelegate {
    let purpose: ConsoleFilePurpose
    init(_ purpose: ConsoleFilePurpose) { self.purpose = purpose }
    func panel(_ sender: Any, validate url: URL) throws {
        try purpose.validate(url)
    }
}

final class Shell: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply, NSMenuDelegate, NSMenuItemValidation, NSWindowDelegate {
    private var daemon: Process?
    private var daemonOwned = false
    private var verifiedDaemon: DaemonIdentity?
    private var attachedVersionLabel: String?
    private var stopInProgress = false
    private var eulaInProgress = false
    private var directoryPickerInProgress = false
    private var directoryPickerSmokeChoice: URL?
    private var archiveSaveInProgress = false
    private var archiveDownload: NativeArchiveDownload?
    private var archiveObserver: Task<Void, Never>?
    private var archiveAccessory: ArchiveProgressAccessory?
    private var archiveQuitPending = false
    private var installerQuitPending = false
    private var archiveSaveSmokeChoice: ArchiveSaveSmokeChoice?
    private var lockFD: Int32 = -1
    private var window: NSWindow?
    private var webView: WKWebView?
    private var token: String = ""
    private var pageLifetime = ConsolePageLifetime()
    private var windowClosed = false
    private var quitting = false
    private var recovery = ConsoleRecoveryPolicy()
    private var recoveryNavigation: WKNavigation?
    private var recoveryCommitted = false
    private var finished = false
    private var watchdogItem: DispatchWorkItem?
    private var reopenSmokeStarted = false
    private var instanceMenuContext: InstanceMenuContext?

    // Explicit glance switches retire the page. Minimize and normal close
    // preserve it, except for an opted-in, clean home closed for 30 seconds.
    private var glanceView: GlanceView?
    private var glanceRefresh: Timer?
    private var glanceRequest: UUID?
    private var consoleFrame: NSRect?
    private var awaitingWindow = false
    private var openingFrom: LaunchView?
    private var openingDestination: IslandDestination?
    private var glanceSmokePending = false
    private var observedGlance = false

    private var supportsGlance: Bool {
        guard let window, !windowClosed, !quitting, !finished, !stopInProgress,
              !eulaInProgress, !directoryPickerInProgress, !archiveSaveInProgress,
              window.attachedSheet == nil, window.isVisible, !window.isMiniaturized,
              !window.styleMask.contains(.fullScreen), verifiedDaemon != nil,
              attachedVersionLabel == nil else { return false }
        return glanceView != nil || (recovery.phase == .ready && webView != nil && !token.isEmpty)
    }

    @objc func toggleGlance(_ sender: NSMenuItem) {
        guard supportsGlance else { return }
        if glanceView != nil {
            openConsoleFromGlance()
            return
        }
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "切换到轻量看板？"
        alert.informativeText = "将关闭控制台页面，未保存的编辑会丢失。服务器和后台任务继续运行。如需保留当前页面，请取消并最小化窗口。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "切换到看板")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertSecondButtonReturn, let self else { return }
            DispatchQueue.main.async {
                guard self.supportsGlance, self.glanceView == nil else { return }
                self.openGlance()
            }
        }
    }

    private func openGlance() {
        guard let window, glanceView == nil else { return }
        consoleFrame = window.frame
        invalidatePageOperations()
        retireWebView()
        let panel = GlanceView()
        panel.onConsole = { [weak self] in self?.openConsoleFromGlance() }
        panel.onVisit = { [weak self] target in self?.visitFromIsland(target) }
        panel.onLaunchChoice = { [weak self] in self?.selectLaunchView($0) }
        glanceView = panel
        observedGlance = false
        window.styleMask.remove(.resizable)
        window.contentView = panel
        window.title = "方屿 BlockIsle · 轻量看板"
        window.setContentSize(panel.fittingSizeForWindow)
        window.center()
        emit(["stage": "glance-opened"])
        refreshGlance()
        scheduleGlance()
    }

    // This command is deliberately separate from close/minimize, which keep
    // the page (including unsaved fields) alive. The launch preference stays put.
    @objc func foldIntoMenu(_ sender: NSMenuItem) {
        guard supportsGlance, let window else { return }
        if glanceView != nil {
            leaveWindowForMenu()
            return
        }
        let lifetime = pageLifetime
        let alert = NSAlert()
        alert.messageText = "收起到菜单栏？"
        alert.informativeText = "控制台页面将关闭，未保存的编辑会丢失。服务器和后台下载会继续运行。\n\n点菜单栏里的方屿图标或程序坞图标可以重新打开控制台。要保留页面，请取消并最小化窗口。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "收起到菜单栏")
        alert.beginSheetModal(for: window) { [weak self, weak window] answer in
            guard answer == .alertSecondButtonReturn else { return }
            DispatchQueue.main.async {
                guard let self, let window, window === self.window, self.pageLifetime === lifetime,
                      lifetime.isCurrent, self.glanceView == nil else { return }
                self.leaveWindowForMenu()
            }
        }
    }

    // A normal close preserves the whole WebView session. With explicit
    // opt-in, check just once after the grace period. A later close, reopen
    // or settings change invalidates even a pending JavaScript reply.
    private var idleTicket: UUID?
    private var idleReleaseEnabled: Bool {
        isSmoke ? smokeIdleClose : UserDefaults.standard.bool(forKey: LaunchView.releaseIdle)
    }

    @objc func toggleIdleRelease(_ sender: NSMenuItem) {
        guard !isSmoke, !finished, !quitting, !stopInProgress else { return }
        idleTicket = nil
        UserDefaults.standard.set(!idleReleaseEnabled, forKey: LaunchView.releaseIdle)
    }

    private func idleCandidate(_ host: NSWindow, _ web: WKWebView) -> Bool {
        guard idleReleaseEnabled, host === window, web === webView, host.contentView === web,
              !quitting, !finished, !stopInProgress, !eulaInProgress,
              !archiveSaveInProgress, !directoryPickerInProgress, host.attachedSheet == nil,
              !host.isMiniaturized, !host.styleMask.contains(.fullScreen),
              verifiedDaemon != nil, attachedVersionLabel == nil, !token.isEmpty,
              !web.isLoading, recovery.phase == .ready, let url = web.url else { return false }
        return LaunchView.isInstanceHome(url, port: daemonPort)
    }

    private func scheduleIdleRelease(_ host: NSWindow, _ web: WKWebView) {
        let ticket = UUID()
        idleTicket = ticket
        let delay = LaunchView.idleDelay
        if smokeIdleClose { emit(["stage": "idle-scheduled", "seconds": delay]) }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self, weak host, weak web] in
            guard let self, let host, let web, self.idleTicket == ticket,
                  self.windowClosed, !host.isVisible, self.idleCandidate(host, web) else { return }
            self.checkIdleHome(web) { [weak self, weak host, weak web] ready in
                guard let self, let host, let web, self.idleTicket == ticket else { return }
                self.idleTicket = nil
                guard ready, self.windowClosed, !host.isVisible, self.idleCandidate(host, web) else { return }
                self.retireWindowForMenu(host)
            }
        }
    }

    private func checkIdleHome(_ web: WKWebView, completion: @escaping (Bool) -> Void) {
        // Isolated main frame. Read only the home markers, never field
        // contents or storage values. A suspended or failed read cannot fold.
        web.evaluateJavaScript("""
            document.readyState === "complete" &&
            sessionStorage.length === 0 &&
            !!document.querySelector('[data-idle-home="ready"] [data-idle-list="ready"]') &&
            !document.querySelector('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open],form,input,textarea,[contenteditable="true"]')
            """, in: nil, in: .defaultClient) { result in
            completion((try? result.get() as? Bool) == true)
        }
    }

    private func leaveWindowForMenu() {
        guard supportsGlance, let window else { return }
        retireWindowForMenu(window)
    }

    private func retireWindowForMenu(_ window: NSWindow) {
        installStatusMenu()
        if glanceView == nil { consoleFrame = window.frame }
        cancelGlanceRefresh()
        glanceView?.onConsole = nil
        glanceView?.onVisit = nil
        glanceView?.onLaunchChoice = nil
        glanceView = nil
        invalidatePageOperations()
        retireWebView()
        // Keep the verified daemon session for native status reads. A new
        // console always revalidates and rereads the token before use.
        window.delegate = nil
        window.orderOut(nil)
        window.contentView = nil
        if !windowClosed { window.close() }
        windowClosed = false
        self.window = nil
        awaitingWindow = true
        emit(["stage": "menu-folded"])
    }

    private func restoreConsoleFrame(_ window: NSWindow) {
        if let frame = consoleFrame {
            window.setFrame(window.constrainFrameRect(frame, to: window.screen), display: true)
            consoleFrame = nil
        }
    }

    private func cancelGlanceRefresh() {
        glanceRefresh?.invalidate()
        glanceRefresh = nil
        glanceRequest = nil
    }

    private func scheduleGlance() {
        glanceRefresh?.invalidate()
        glanceRefresh = nil
        guard let window, glanceView != nil, !windowClosed, !window.isMiniaturized,
              window.occlusionState.contains(.visible), !NSApp.isHidden else { return }
        let timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            DispatchQueue.main.async { self?.refreshGlance() }
        }
        timer.tolerance = 1
        glanceRefresh = timer
    }

    private lazy var statusMenu: IslandStatusMenu = {
        let menu = IslandStatusMenu()
        menu.read = { [weak self] done in
            guard let self else { done(nil); return }
            self.readGlance(done)
        }
        menu.readDownloads = { [weak self] done in
            guard let self else { done(nil); return }
            self.readDesktopSummary("desktop.downloads") { result in
                done(result.flatMap { GlanceSnapshot.Downloads.decode($0) })
            }
        }
        menu.mayShowRate = { [weak self] in self?.canShowRate == true }
        menu.toggleRate = { [weak self] in self?.toggleDownloadRate() }
        menu.restore = { [weak self] in self?.restoreMainWindow(NSApp) }
        menu.visit = { [weak self] target in self?.visitFromIsland(target) }
        menu.remove = { [weak self] in self?.setStatusMenu(false) }
        return menu
    }()

    private var canShowRate: Bool {
        !isSmoke && !finished && !quitting && !stopInProgress && attachedVersionLabel == nil
            && verifiedDaemon != nil && !token.isEmpty
    }

    private func installStatusMenu() {
        statusMenu.install(hidden: isSmoke)
        statusMenu.displayRate(canShowRate && UserDefaults.standard.bool(forKey: LaunchView.downloadRate))
    }

    @objc func toggleDownloadRate() {
        guard !isSmoke, !finished, !quitting, !stopInProgress, statusMenu.showsRate || canShowRate else { return }
        LaunchView.setDownloadRate(!statusMenu.showsRate)
        installStatusMenu()
    }

    private func setStatusMenu(_ enabled: Bool) {
        guard !isSmoke, !finished, !quitting, !stopInProgress else { return }
        LaunchView.setMenuVisible(enabled)
        if enabled {
            installStatusMenu()
        } else {
            statusMenu.uninstall()
            // Removing the only entry point must leave an accessible window.
            if awaitingWindow { restoreMainWindow(NSApp) }
        }
    }

    private func selectLaunchView(_ choice: LaunchView) {
        guard !isSmoke, !finished, !quitting, !stopInProgress else { return }
        choice.select()
        if choice == .menu { installStatusMenu() }
        glanceView?.reflectLaunchChoice()
    }

    @objc func chooseLaunchView(_ sender: NSMenuItem) {
        if let choice = LaunchView(rawValue: sender.tag) { selectLaunchView(choice) }
    }

    @objc func toggleStatusMenu(_ sender: NSMenuItem) {
        setStatusMenu(!statusMenu.installed)
    }

    private func readGlance(_ reply: @escaping (GlanceSnapshot?) -> Void) {
        readDesktopSummary("desktop.navigation") { [weak self] result in
            if let self, result?["reason"] as? String == "invalid-request" {
                // The legacy read remains informational and never guesses an ID.
                self.readDesktopSummary("desktop.glance") { data in reply(data.flatMap { GlanceSnapshot.decode($0) }) }
                return
            }
            reply(result.flatMap { GlanceSnapshot.decode($0) })
        }
    }

    private func readDesktopSummary(_ action: String, _ reply: @escaping ([String: Any]?) -> Void) {
        guard !quitting, !finished, !stopInProgress, attachedVersionLabel == nil,
              let owner = verifiedDaemon, !token.isEmpty else { reply(nil); return }
        let session = token
        DispatchQueue.global(qos: .utility).async {
            let data = self.sendDesktopRequest(["action": action, "sessionToken": session],
                                               identity: owner, receiveSeconds: 3)
            // AppKit runs its own event loop while the menu is tracking.
            RunLoop.main.perform(inModes: [.common, .eventTracking]) {
                guard !self.quitting, !self.finished, !self.stopInProgress,
                      self.attachedVersionLabel == nil, self.verifiedDaemon == owner,
                      self.token == session else { reply(nil); return }
                reply(data)
            }
        }
    }

    private func refreshGlance() {
        guard glanceView != nil, !windowClosed, !quitting, !finished,
              !stopInProgress, glanceRequest == nil else { return }
        let attempt = UUID()
        glanceRequest = attempt
        readGlance { [weak self] snapshot in
            guard let self, let panel = self.glanceView, self.glanceRequest == attempt else { return }
            self.glanceRequest = nil
            guard !self.windowClosed, !self.quitting, !self.finished, !self.stopInProgress else { return }
            panel.display(snapshot, animate: false)
            if snapshot != nil && !self.observedGlance {
                self.observedGlance = true
                emit(["stage": "glance-ready"])
            }
            if self.glanceSmokePending {
                self.glanceSmokePending = false
                guard snapshot != nil, self.webView == nil else { self.finish(code: 15); return }
                emit(["stage": "glance-confirmed", "appKitOnly": true])
                self.statusMenu.exercise { ok in
                    guard ok, self.webView == nil else { self.finish(code: 15); return }
                    emit(["stage": "status-menu-confirmed", "cleared": true, "downloads": true])
                    if let expected = env["MC001_SHELL_SMOKE_SHORTCUT"] {
                        guard let target = snapshot?.destination(at: 0),
                              case let .instance(id) = target, id.uuidString.lowercased() == expected else {
                            self.finish(code: 18); return
                        }
                        self.visitFromIsland(target)
                    } else {
                        self.openConsoleFromGlance()
                    }
                }
            }
        }
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        guard glanceView != nil else { return }
        let wasPolling = glanceRefresh != nil
        scheduleGlance()
        if !wasPolling, glanceRefresh != nil { refreshGlance() }
    }

    /// A windowless launch and the native board have no edits to discard.
    /// Cold shortcuts wait for regular daemon and navigation verification.
    /// A retained web page is brought forward first and always asks before
    /// changing pages. The default button preserves the current editor.
    private func visitFromIsland(_ destination: IslandDestination) {
        guard !finished, !quitting, !stopInProgress, !eulaInProgress, !directoryPickerInProgress,
              !archiveSaveInProgress, verifiedDaemon != nil, attachedVersionLabel == nil,
              !token.isEmpty, openingFrom == nil else { return }
        if awaitingWindow {
            openingDestination = destination
            restoreMainWindow(NSApp)
            return
        }
        guard let window, window.attachedSheet == nil else { return }
        if !isSmoke || windowClosed || window.isMiniaturized { restoreMainWindow(NSApp) }
        if glanceView != nil {
            openConsoleFromGlance(destination)
            return
        }
        guard let web = webView, recovery.phase == .ready, let url = web.url,
              destination.accepts(page: url, port: daemonPort),
              url.fragment != String(destination.fragment.dropFirst()) else { return }
        let lifetime = pageLifetime
        let alert = NSAlert()
        alert.messageText = "前往\(destination.title)？"
        alert.informativeText = "切换页面可能丢失未保存的编辑。可以留在当前页，保存后再切换。"
        alert.addButton(withTitle: "留在当前页")
        alert.addButton(withTitle: "前往" + destination.title)
        alert.beginSheetModal(for: window) { [weak self, weak window, weak web] response in
            guard response == .alertSecondButtonReturn else { return }
            DispatchQueue.main.async {
                guard let self, let window, let web, self.window === window, self.webView === web,
                      lifetime === self.pageLifetime, lifetime.isCurrent, web.url == url else { return }
                self.navigateToIslandDestination(destination, in: web)
            }
        }
    }

    private func navigateToIslandDestination(_ destination: IslandDestination, in web: WKWebView) {
        guard web === webView, recovery.phase == .ready, pageLifetime.isCurrent,
              !windowClosed, !quitting, !finished, !stopInProgress, !eulaInProgress,
              !directoryPickerInProgress, !archiveSaveInProgress, window?.attachedSheet == nil,
              verifiedDaemon != nil, attachedVersionLabel == nil, !token.isEmpty,
              let url = web.url, destination.accepts(page: url, port: daemonPort) else { return }
        // A same-document fragment keeps the verified origin, session and history.
        // Never evaluate a server string or reload the controller on navigation.
        web.callAsyncJavaScript("""
            if (location.href !== expected) return false;
            location.hash = target;
            return location.hash === target;
            """, arguments: ["expected": url.absoluteString, "target": destination.fragment],
            in: nil, in: .page) { result in
                guard isSmoke else { return }
                emit(["stage": "island-shortcut", "ok": (try? result.get() as? Bool) == true])
            }
    }

    private func openConsoleFromGlance(_ destination: IslandDestination? = nil) {
        guard let window, glanceView != nil, !windowClosed, !stopInProgress, !quitting,
              !window.isMiniaturized, window.isVisible else { return }
        cancelGlanceRefresh()
        glanceView?.onConsole = nil
        glanceView?.onVisit = nil
        glanceView = nil
        window.title = "方屿 BlockIsle"
        window.styleMask.insert(.resizable)
        restoreConsoleFrame(window)
        openingDestination = destination
        openVerifiedConsole(from: .glance)
    }

    private func openVerifiedConsole(from origin: LaunchView) {
        token = ""
        // Reverify the exact daemon and re-read its session before attaching a
        // fresh web view. This transition isn't a WebContent process crash.
        recovery = ConsoleRecoveryPolicy()
        recovery.contentLost()
        openingFrom = origin
        beginRecovery()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        emit(["stage": "shell-start", "dataDir": dataDir, "smoke": isSmoke])
        guard acquireSingleInstanceLock() else {
            emit(["stage": "single-instance", "ok": false, "reason": "another shell owns this data dir"])
            if !isSmoke {
                let alert = NSAlert()
                alert.messageText = "方屿已在运行"
                alert.informativeText = "请使用已打开的控制台。如需切换版本，请在原窗口选择「停止服务并退出」，等服务正常退出后再打开。"
                alert.runModal()
            }
            exit(7)
        }
        emit(["stage": "single-instance", "ok": true])
        if isSmoke {
            // Smoke-only watchdog; normal app has no auto-exit timer.
            let item = DispatchWorkItem {
                emit(["stage": "watchdog", "ok": false, "budgetMs": smokeWatchdogMs])
                exit(6)
            }
            watchdogItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(smokeWatchdogMs) / 1000.0, execute: item)
        }
        defer { preparedRuntime = nil }
        if attachExistingDaemon() { return }
        startDaemon()
        guard let spawnedPid = daemon?.processIdentifier else {
            emit(["stage": "daemon-spawn", "ok": false, "reason": "no process"])
            finish(code: 2)
            return
        }
        // Strictly match the PID/nonce/address of the daemon we just spawned via
        // daemon.json (not append-only log; stale "listening" lines are ignored).
        waitForSpawnedDaemonIdentity(pid: spawnedPid, expectedNonce: daemonNonce, budgetSeconds: 25) { found in
            guard found else {
                emit(["stage": "daemon-port", "ok": false, "reason": "spawned daemon identity timeout"])
                self.finish(code: 2)
                return
            }
            self.waitForHealth(port: daemonPort, expectedNonce: daemonNonce, budgetSeconds: 20) { ok, identity in
                guard ok else {
                    emit(["stage": "daemon-health", "ok": false, "port": daemonPort])
                    self.finish(code: 2)
                    return
                }
                if let saved = self.readDaemonIdentity(),
                   saved["pid"] as? Int == Int(spawnedPid), saved["nonce"] as? String == daemonNonce,
                   let start = saved["lstart"] as? String, !start.isEmpty {
                    self.verifiedDaemon = DaemonIdentity(pid: spawnedPid, nonce: daemonNonce, start: start)
                }
                self.writeState(identity: identity)
                self.readToken(budgetSeconds: 5) { tokenOk in
                    guard tokenOk else {
                        emit(["stage": "token-read", "ok": false])
                        self.finish(code: 3)
                        return
                    }
                    emit(["stage": "daemon-health", "ok": true, "tokenLoaded": true, "port": daemonPort, "identity": self.healthSummary(identity)])
                    self.loadUI()
                }
            }
        }
    }

    private func acquireSingleInstanceLock() -> Bool {
        let runtimeDir = dataDir + "/runtime"
        try? FileManager.default.createDirectory(atPath: runtimeDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let lockPath = runtimeDir + "/shell.lock"
        let fd = open(lockPath, O_CREAT | O_RDWR, 0o600)
        if fd < 0 { return false }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            close(fd)
            return false
        }
        lockFD = fd
        return true
    }

    func requestStopAndQuit() {
        guard !stopInProgress, !eulaInProgress, verifiedDaemon != nil else { return }
        let alert = NSAlert()
        alert.messageText = "停止服务并退出？"
        alert.informativeText = "先收尾后台任务，再向此应用管理的服务器发送保存停服指令。确认后台退出后关闭界面。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "停止并退出")
        if alert.runModal() == .alertSecondButtonReturn { stopAndQuit() }
    }

    private func stopAndQuit() {
        guard !stopInProgress else { return }
        stopInProgress = true
        suspendRecovery()
        let identity = verifiedDaemon
        DispatchQueue.global(qos: .userInitiated).async {
            var result = self.sendDesktopRequest(["action": "shutdown"], identity: identity)
            if result["ok"] as? Bool == true, let identity {
                let deadline = DispatchTime.now() + .seconds(5)
                while DispatchTime.now() < deadline && !self.daemonExited(identity) {
                    Thread.sleep(forTimeInterval: 0.05)
                }
                let exited = self.daemonExited(identity)
                result["daemonExited"] = exited
                if !exited {
                    result["ok"] = false
                    result["reason"] = "daemon-exit-unconfirmed"
                }
            }
            let report = result
            DispatchQueue.main.async {
                self.stopInProgress = false
                let ok = report["ok"] as? Bool == true
                emit(["stage": "stop-daemon", "channel": "desktop-ipc", "ok": ok, "report": report])
                if smokeStopAndQuit {
                    self.finish(code: ok ? 0 : 9)
                    return
                }
                let alert = NSAlert()
                alert.messageText = ok ? "服务已停止" : "停止尚未完成"
                alert.informativeText = self.shutdownSummary(report)
                alert.runModal()
                if ok { NSApp.terminate(nil) }
                else { self.beginRecovery() }
            }
        }
    }

    private func shutdownSummary(_ report: [String: Any]) -> String {
        let reasons = [
            "desktop-ownership-unverified": "无法确认此后台具备桌面控制权限。",
            "desktop-ipc-unavailable": "无法连接此后台的桌面控制通道。",
            "shutdown-in-progress": "后台正在处理另一个停止请求。",
            "tasks-still-running": "后台任务仍在收尾，请等待任务结束后重试。",
            "process-exit-unconfirmed": "仍有进程未退出或无法确认归属。界面保持打开。",
            "daemon-exit-unconfirmed": "后台未在确认时间内退出。界面保持打开。",
        ]
        let success = report["ok"] as? Bool == true
        let reason = report["reason"] as? String ?? ""
        var lines = [success ? "后台进程已退出。" : (reasons[reason] ?? "无法确认停止结果。界面保持打开。")]
        for server in report["servers"] as? [[String: Any]] ?? [] {
            let name = server["name"] as? String ?? "服务器"
            let pid = server["pid"] as? Int ?? 0
            let ownership = server["ownership"] as? String == "owned" ? "由应用管理" : "归属未确认"
            let exit = server["stopped"] as? Bool == true ? "已退出" : "未确认退出"
            let saved = server["save"] as? String == "confirmed" ? "已确认保存" : "保存未确认"
            lines.append("\(name)（PID \(pid)，\(ownership)）\(exit)，\(saved)")
        }
        for child in report["unverified"] as? [[String: Any]] ?? [] {
            if let pid = child["pid"] as? Int { lines.append("PID \(pid) 的归属未确认，请检查实例状态。") }
            else { lines.append("有启动记录无法核实，请检查实例状态。") }
        }
        for task in report["taskProcesses"] as? [[String: Any]] ?? [] {
            let kind = task["kind"] as? String ?? "任务进程"
            let pid = task["pid"] as? Int ?? 0
            let exit = task["exited"] as? Bool == true ? "已退出" : "仍在运行"
            lines.append("\(kind)（PID \(pid)，由应用管理）\(exit)")
        }
        let stateNames = ["cancelled": "已取消", "succeeded": "已完成", "failed": "失败", "running": "运行中", "queued": "等待中"]
        for task in report["tasks"] as? [[String: Any]] ?? [] {
            let kind = task["kind"] as? String ?? "后台任务"
            let state = task["state"] as? String ?? ""
            lines.append("\(kind) \(stateNames[state] ?? state)")
        }
        return lines.joined(separator: "\n")
    }

    private func daemonExited(_ identity: DaemonIdentity) -> Bool {
        if kill(identity.pid, 0) != 0 { return errno == ESRCH }
        guard let start = try? runPS(["ps", "-p", String(identity.pid), "-o", "lstart="])
            .trimmingCharacters(in: .whitespacesAndNewlines), !start.isEmpty else { return false }
        return start != identity.start
    }

    private func sendDesktopRequest(_ payload: [String: Any], identity: DaemonIdentity?, receiveSeconds: Int = 65) -> [String: Any] {
        let unverified: [String: Any] = ["ok": false, "reason": "desktop-ownership-unverified"]
        let unavailable: [String: Any] = ["ok": false, "reason": "desktop-ipc-unavailable"]
        guard let identity, let current = readDaemonIdentity(), current["pid"] as? Int == Int(identity.pid),
              current["lstart"] as? String == identity.start, current["nonce"] as? String == identity.nonce,
              kill(identity.pid, 0) == 0,
              let start = try? runPS(["ps", "-p", String(identity.pid), "-o", "lstart="])
                  .trimmingCharacters(in: .whitespacesAndNewlines), start == identity.start,
              let record = readPrivateJSON(runtimeDir + "/desktop-control.json") as? [String: Any],
              record["pid"] as? Int == Int(identity.pid), record["nonce"] as? String == identity.nonce,
              let endpoint = record["endpoint"] as? String, endpoint.hasPrefix("/"),
              let key = record["token"] as? String, key.count == 64 else { return unverified }

        var node = stat()
        let parent = URL(fileURLWithPath: endpoint).deletingLastPathComponent().path
        guard lstat(parent, &node) == 0, (node.st_mode & S_IFMT) == S_IFDIR,
              node.st_uid == geteuid(), (node.st_mode & 0o777) == 0o700,
              lstat(endpoint, &node) == 0, (node.st_mode & S_IFMT) == S_IFSOCK,
              node.st_uid == geteuid(), (node.st_mode & 0o777) == 0o600 else { return unverified }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return unavailable }
        defer { close(fd) }
        var enabled: Int32 = 1
        var receiveTimeout = timeval(tv_sec: receiveSeconds, tv_usec: 0)
        var sendTimeout = timeval(tv_sec: 3, tv_usec: 0)
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout.size(ofValue: enabled))) == 0,
              setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &receiveTimeout, socklen_t(MemoryLayout.size(ofValue: receiveTimeout))) == 0,
              setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout.size(ofValue: sendTimeout))) == 0 else { return unavailable }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(endpoint.utf8CString).map { UInt8(bitPattern: $0) }
        guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { return unavailable }
        withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: bytes) }
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
            }
        }
        guard connected else { return unavailable }
        var peerUid: uid_t = 0
        var peerGid: gid_t = 0
        var peerPid: pid_t = 0
        var peerSize = socklen_t(MemoryLayout.size(ofValue: peerPid))
        guard getpeereid(fd, &peerUid, &peerGid) == 0, peerUid == geteuid(),
              getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peerPid, &peerSize) == 0, peerPid == identity.pid else {
            return unverified
        }
        var message = payload
        message["token"] = key
        guard var request = try? JSONSerialization.data(withJSONObject: message) else { return unavailable }
        request.append(10)
        let sent = request.withUnsafeBytes { bytes -> Bool in
            guard let base = bytes.baseAddress else { return false }
            var offset = 0
            while offset < bytes.count {
                let count = write(fd, base.advanced(by: offset), bytes.count - offset)
                if count < 0 && errno == EINTR { continue }
                if count <= 0 { return false }
                offset += count
            }
            return true
        }
        guard sent else { return unavailable }
        var response = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while response.count < 1_048_576 {
            let n = read(fd, &buffer, buffer.count)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { break }
            response.append(buffer, count: n)
            if let newline = response.firstIndex(of: 10) {
                guard let result = (try? JSONSerialization.jsonObject(with: response.prefix(upTo: newline))) as? [String: Any],
                      result["ok"] as? Bool != true || result["daemonPid"] as? Int == Int(identity.pid) else { return unavailable }
                return result
            }
        }
        return unavailable
    }

    // A damaged release or translated app opens only the installer panel.
    // Check before acquiring the lock, connecting to an existing daemon or
    // opening a web view. Source launches and smoke keep their explicit paths.
    private var preparedRuntime: (verified: (String, String), node: MacRuntimeFile, receipt: MacRuntimeFile)?

    func prepareBundledLaunch() -> MacInstallationIssue? {
        preparedRuntime = nil
        guard !isSmoke, Bundle.main.bundleIdentifier == "com.mc001.console.shell" else { return nil }
        if let issue = MacInstallationIssue.inspect(bundlePath: Bundle.main.bundlePath) { return issue }
        guard let node = MacRuntimeFile(bundledNodePath), let receipt = MacRuntimeFile(bundledNodeHashPath),
              let verified = resolveNode(), verified.0 == bundledNodePath,
              node == MacRuntimeFile(bundledNodePath), receipt == MacRuntimeFile(bundledNodeHashPath)
        else { return .integrity }
        preparedRuntime = (verified, node, receipt)
        return nil
    }

    private func isNative(_ path: String) -> Bool {
        guard let chip = MacChip.detected, chip == .executable else { return false }
        return chip.canRun(path)
    }

    private func checkNativeRuntime(_ nodePath: String) -> Bool {
        let helper = Bundle.main.bundlePath + "/Contents/MacOS/mc001-generation-rename"
        guard isNative(nodePath), nodePath != bundledNodePath || isNative(helper) else {
            emit(["stage": "native-preflight", "ok": false, "reason": "native component unavailable"])
            if !isSmoke {
                let alert = NSAlert()
                alert.messageText = "应用组件与这台 Mac 不匹配"
                alert.informativeText = "请下载完整的方屿安装包。M 系列芯片请选择 arm64，Intel 处理器请选择 x86_64。实例和存档会保留。"
                alert.addButton(withTitle: "退出")
                alert.addButton(withTitle: "查看安装包…")
                if alert.runModal() == .alertSecondButtonReturn,
                   let url = URL(string: "https://github.com/JuuWaii/mc_servers_tools/releases/latest") {
                    NSWorkspace.shared.open(url)
                }
            }
            return false
        }
        emit(["stage": "native-preflight", "ok": true])
        return true
    }

    private func resolveNode() -> (String, String)? {
        func absent(_ path: String) -> Bool {
            var st = stat()
            return lstat(path, &st) != 0 && errno == ENOENT
        }
        // A broken or incomplete bundle must not fall back to an environment override.
        if !absent(bundledNodePath) || !absent(bundledNodeHashPath) {
            var digest = [UInt8]()
            guard readRuntimeFile(bundledNodeHashPath, maxBytes: 128, consume: { digest.append(contentsOf: $0) }),
                  let expected = String(bytes: digest, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let actual = sha256File(bundledNodePath), actual == expected else {
                emit(["stage": "node-verify", "ok": false, "reason": "bundled node hash mismatch"])
                return nil
            }
            return (bundledNodePath, actual)
        }
        if let nodePath = env["MC001_NODE_BIN"], nodePath.hasPrefix("/"), let expected = env["MC001_NODE_SHA256"],
           let actual = sha256File(nodePath), actual == expected {
            emit(["stage": "node-verify", "ok": true, "source": "env"])
            return (nodePath, actual)
        }
        emit(["stage": "node-verify", "ok": false, "reason": "no verified bundled node"])
        return nil
    }

    private func startDaemon() {
        guard let (nodePath, nodeHash) = preparedRuntime?.verified ?? resolveNode() else {
            finish(code: 8)
            return
        }
        guard checkNativeRuntime(nodePath) else {
            finish(code: 14)
            return
        }
        try? FileManager.default.createDirectory(atPath: runtimeDir, withIntermediateDirectories: true)
        // 0600 滚动日志，避免 Pipe 不 drain 阻塞 daemon；daemon 不依赖本壳退出存活。
        if let attrs = try? FileManager.default.attributesOfItem(atPath: daemonLogPath),
           let size = attrs[.size] as? Int, size > 5 * 1024 * 1024 {
            try? FileManager.default.removeItem(atPath: daemonLogPath)
        }
        if !FileManager.default.fileExists(atPath: daemonLogPath) {
            FileManager.default.createFile(atPath: daemonLogPath, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        guard let logHandle = FileHandle(forWritingAtPath: daemonLogPath) else {
            emit(["stage": "daemon-log", "ok": false])
            finish(code: 9)
            return
        }
        logHandle.seekToEndOfFile()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        // Prefer a smaller V8 heap in this Node process only.
        process.arguments = ["--max-semi-space-size=4", "--optimize-for-size", backendDir + "/server/main.js"]
        var minimalEnv: [String: String] = [
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": env["HOME"] ?? NSHomeDirectory(),
            "TMPDIR": NSTemporaryDirectory(),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "MC001_DATA_DIR": dataDir,
            "MC001_PORT": "0",
            "MC001_SHELL_NONCE": daemonNonce,
        ]
        for name in ["MC001_BACKUPS_ENABLED", "MC001_ALLOW_HOT_BACKUPS", "MC001_JAVA_ROOTS", "MC001_JDK_ARCHIVE_ROOTS"] {
            if let value = env[name], !value.isEmpty {
                minimalEnv[name] = value
            }
        }
        process.environment = minimalEnv
        process.standardOutput = logHandle
        process.standardError = logHandle
        if let preparedRuntime, preparedRuntime.node != MacRuntimeFile(nodePath) ||
            preparedRuntime.receipt != MacRuntimeFile(bundledNodeHashPath) {
            emit(["stage": "node-verify", "ok": false, "reason": "runtime changed during startup"])
            finish(code: 8)
            return
        }
        do {
            try process.run()
            daemon = process
            daemonOwned = true
            emit(["stage": "daemon-spawn", "ok": true, "pid": process.processIdentifier, "node": nodePath, "nodeSha256": nodeHash])
        } catch {
            emit(["stage": "daemon-spawn", "ok": false, "error": error.localizedDescription])
            finish(code: 2)
        }
    }

    /// Read a private bounded JSON file exactly: O_NOFOLLOW fd + fstat regular/owner/0600/single-link,
    /// 1..65536 bytes, then JSON. Nil means missing/unsafe/corrupt (callers must fail closed if a lock owns it).
    private func readPrivateJSON(_ path: String) -> Any? {
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG,
              st.st_uid == geteuid(), (st.st_mode & 0o777) == 0o600, st.st_nlink == 1,
              st.st_size > 0, st.st_size <= 65536 else { return nil }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while data.count < Int(st.st_size) {
            let n = read(fd, &buffer, min(buffer.count, Int(st.st_size) - data.count))
            if n <= 0 { return nil }
            data.append(buffer, count: n)
        }
        return try? JSONSerialization.jsonObject(with: data)
    }

    private func readDaemonIdentity() -> [String: Any]? {
        return readPrivateJSON(daemonJsonPath) as? [String: Any]
    }

    private func daemonLockMatches(_ pid: pid_t) -> Bool {
        guard let marker = readPrivateJSON(runtimeDir + "/daemon.lock") as? [String: Any] else { return false }
        return marker["pid"] as? Int == Int(pid)
    }

    /// A corrupt/unreadable daemon.lock that exists is treated as owning the dataDir;
    /// only a strictly readable lock with a dead PID permits spawning a new daemon.
    private func daemonLockOwnsLiveProcess() -> Bool {
        let lockPath = runtimeDir + "/daemon.lock"
        var st = stat()
        if lstat(lockPath, &st) != 0 { return errno != ENOENT }
        guard let obj = readPrivateJSON(lockPath) as? [String: Any], let pid = obj["pid"] as? Int, (1...Int(Int32.max)).contains(pid) else {
            return true
        }
        let r = kill(pid_t(pid), 0)
        return r == 0 || errno != ESRCH
    }

    private func waitForSpawnedDaemonIdentity(pid: pid_t, expectedNonce: String, budgetSeconds: Int, completion: @escaping (Bool) -> Void) {
        DispatchQueue.global().async {
            let start = DispatchTime.now().uptimeNanoseconds
            let budget = UInt64(max(1, budgetSeconds)) * 1_000_000_000
            while DispatchTime.now().uptimeNanoseconds - start < budget {
                if let identity = self.readDaemonIdentity(),
                   let savedPid = identity["pid"] as? Int, savedPid == Int(pid),
                   let savedPort = identity["port"] as? Int, savedPort > 0, savedPort <= 65535,
                   let savedNonce = identity["nonce"] as? String, savedNonce == expectedNonce {
                    daemonPort = savedPort
                    DispatchQueue.main.async { completion(true) }
                    return
                }
                Thread.sleep(forTimeInterval: 0.2)
            }
            DispatchQueue.main.async { completion(false) }
        }
    }

    private func waitForHealth(port: Int, expectedNonce: String?, budgetSeconds: Int, completion: @escaping (Bool, [String: Any]) -> Void) {
        DispatchQueue.global().async {
            let start = DispatchTime.now().uptimeNanoseconds
            let budget = UInt64(max(1, budgetSeconds)) * 1_000_000_000
            while DispatchTime.now().uptimeNanoseconds - start < budget {
                if let identity = self.healthIdentity(port: port, expectedNonce: expectedNonce) {
                    DispatchQueue.main.async { completion(true, identity) }
                    return
                }
                Thread.sleep(forTimeInterval: 0.2)
            }
            DispatchQueue.main.async { completion(false, [:]) }
        }
    }

    /// 必须 200 + JSON app 身份；非 2xx/HTML 不当作健康（避免端口碰撞连错服务）。
    private func healthIdentity(port: Int, expectedNonce: String? = nil) -> [String: Any]? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/health") else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let semaphore = DispatchSemaphore(value: 0)
        var result: [String: Any]? = nil
        URLSession.shared.dataTask(with: request) { data, response, _ in
            defer { semaphore.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, let data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["app"] as? String == "mc001-backend" else { return }
            if let expectedNonce, json["nonce"] as? String != expectedNonce { return }
            result = json
        }.resume()
        _ = semaphore.wait(timeout: .now() + 2.5)
        return result
    }

    private func readToken(budgetSeconds: Int, completion: @escaping (Bool) -> Void) {
        let tokenPath = runtimeDir + "/session-token"
        DispatchQueue.global().async {
            let start = DispatchTime.now().uptimeNanoseconds
            let budget = UInt64(max(1, budgetSeconds)) * 1_000_000_000
            while DispatchTime.now().uptimeNanoseconds - start < budget {
                if let text = self.readTokenStrict(path: tokenPath) {
                    DispatchQueue.main.async {
                        self.token = text
                        completion(true)
                    }
                    return
                }
                Thread.sleep(forTimeInterval: 0.1)
            }
            DispatchQueue.main.async { completion(false) }
        }
    }

    /// 令牌文件必须：普通文件、当前用户所有、mode 0600、非 symlink、单硬链接；用 O_NOFOLLOW 打开。
    private func readTokenStrict(path: String) -> String? {
        var st = stat()
        guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == geteuid(),
              (st.st_mode & 0o777) == 0o600, st.st_nlink == 1 else {
            emit(["stage": "token-check", "ok": false, "reason": "lstat/owner/mode/link check failed"])
            return nil
        }
        let fd = open(path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var buffer = [UInt8](repeating: 0, count: 512)
        let count = read(fd, &buffer, buffer.count)
        guard count > 0 else { return nil }
        let text = String(bytes: buffer[0..<count], encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let text, text.count >= 32 else { return nil }
        return text
    }

    // Reuse one buffer. No file-sized Data or per-chunk autoreleased objects
    // survive the main-thread launch callback.
    private func readRuntimeFile(_ path: String, maxBytes: off_t = .max,
                                 consume: (UnsafeRawBufferPointer) -> Void) -> Bool {
        let fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var before = stat()
        guard fstat(fd, &before) == 0, (before.st_mode & S_IFMT) == S_IFREG,
              before.st_size > 0, before.st_size <= maxBytes else { return false }
        let buffer = UnsafeMutableRawBufferPointer.allocate(byteCount: min(64 * 1024, Int(before.st_size)), alignment: 16)
        defer { buffer.deallocate() }
        var remaining = before.st_size
        while true {
            let count = read(fd, buffer.baseAddress, buffer.count)
            if count < 0 && errno == EINTR { continue }
            guard count >= 0, count <= remaining else { return false }
            if count == 0 { break }
            consume(UnsafeRawBufferPointer(start: buffer.baseAddress, count: count))
            remaining -= off_t(count)
        }
        var after = stat()
        return remaining == 0 && lstat(path, &after) == 0 &&
            after.st_dev == before.st_dev && after.st_ino == before.st_ino && after.st_size == before.st_size &&
            after.st_ctimespec.tv_sec == before.st_ctimespec.tv_sec && after.st_ctimespec.tv_nsec == before.st_ctimespec.tv_nsec
    }

    private func sha256File(_ path: String) -> String? {
        var hash = SHA256()
        guard readRuntimeFile(path, consume: { hash.update(bufferPointer: $0) }) else { return nil }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// stdout-safe health summary: never emit nonce or the full /health identity.
    private func healthSummary(_ identity: [String: Any]) -> [String: Any] {
        var summary: [String: Any] = ["verified": true]
        if let app = identity["app"] as? String { summary["app"] = app }
        if let version = identity["version"] as? String { summary["version"] = version }
        return summary
    }

    private func writeState(identity: [String: Any]) {
        let lstart = (try? runPS(["ps", "-p", String(daemon?.processIdentifier ?? 0), "-o", "lstart="]))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // shell-state.json is 0600. No nonce/token/path is needed by any current
        // reader; keep only local IPC identity fields (pid/port/lstart/timing).
        let state: [String: Any] = [
            "pid": daemon?.processIdentifier ?? 0,
            "port": daemonPort,
            "lstart": lstart,
            "startedAtMs": Int(Date().timeIntervalSince1970 * 1000),
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: statePath), options: [.atomic])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: statePath)
        }
    }

    /// 若已存在受验证 daemon（同 dataDir），直接附着：daemon.json(0600) + pid/lstart + health nonce。
    private func attachExistingDaemon() -> Bool {
        guard let identity = readDaemonIdentity() else {
            if daemonLockOwnsLiveProcess() {
                emit(["stage": "attach", "ok": false, "reason": "daemon identity unreadable/corrupt while daemon.lock owns dataDir"])
                finish(code: 8)
                return true
            }
            return false
        }
        guard let pid = identity["pid"] as? Int, let savedPort = identity["port"] as? Int,
              (1...Int(Int32.max)).contains(pid), (1...65535).contains(savedPort),
              let savedNonce = identity["nonce"] as? String, !savedNonce.isEmpty,
              let savedLstart = identity["lstart"] as? String, !savedLstart.isEmpty else {
            emit(["stage": "attach", "ok": false, "reason": "malformed daemon identity"])
            finish(code: 8)
            return true
        }
        let alive = kill(pid_t(pid), 0)
        if alive != 0 && errno == ESRCH {
            if daemonLockOwnsLiveProcess() {
                emit(["stage": "attach", "ok": false, "reason": "daemon.json pid dead but daemon.lock owns dataDir"])
                finish(code: 8)
                return true
            }
            return false
        }
        if alive != 0 && errno == EPERM {
            emit(["stage": "attach", "ok": false, "reason": "live pid not inspectable (EPERM)"])
            finish(code: 8)
            return true
        }
        guard alive == 0 else {
            emit(["stage": "attach", "ok": false, "reason": "live pid check failed"])
            finish(code: 8)
            return true
        }
        let currentLstart = (try? runPS(["ps", "-p", String(pid), "-o", "lstart="]))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard currentLstart.count > 0 else {
            emit(["stage": "attach", "ok": false, "reason": "unable to read live pid lstart"])
            finish(code: 8)
            return true
        }
        guard currentLstart == savedLstart else {
            emit(["stage": "attach", "ok": false, "reason": "live pid lstart mismatch; refusing to spawn duplicate"])
            finish(code: 8)
            return true
        }
        guard daemonLockMatches(pid_t(pid)) else {
            emit(["stage": "attach", "ok": false, "reason": "daemon lock does not confirm live owner"])
            finish(code: 8)
            return true
        }
        // Identity is live (pid/lstart). Do not spawn a second daemon while health is
        // temporarily unavailable: bounded total deadline, then fail closed.
        waitForHealth(port: savedPort, expectedNonce: savedNonce, budgetSeconds: 10) { ok, health in
            guard ok else {
                emit(["stage": "attach", "ok": false, "reason": "existing daemon identity live but health/nonce unavailable", "pid": pid, "port": savedPort])
                self.finish(code: 8)
                return
            }
            daemonPort = savedPort
            self.daemonOwned = false
            let owner = DaemonIdentity(pid: pid_t(pid), nonce: savedNonce, start: savedLstart)
            self.reviewAttachment(owner, health: health)
        }
        return true
    }

    private func reviewAttachment(_ owner: DaemonIdentity, health: [String: Any]) {
        let versionPattern = #"^[0-9]{1,4}\.[0-9]{1,3}\.[0-9]{1,3}$"#
        guard let bundled = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              let running = health["version"] as? String,
              [bundled, running].allSatisfy({ $0.range(of: versionPattern, options: .regularExpression) != nil }) else {
            emit(["stage": "attach", "ok": false, "reason": "version unavailable"])
            finish(code: 8)
            return
        }
        var requestStop = false
        if running != bundled {
            let alert = NSAlert()
            alert.messageText = "后台仍在运行旧版本 \(running)"
            alert.informativeText = """
                当前打开的应用是 \(bundled)。继续使用会连接到 \(running) 的界面，正在运行的服务器会继续运行。

                要切换到 \(bundled)，请先通知玩家离线，再选择「停止服务并退出」。确认保存和停服完成后，重新打开这个应用。
                """
            alert.addButton(withTitle: "继续使用 \(running)")
            alert.addButton(withTitle: "停止服务并退出…")
            alert.addButton(withTitle: "退出界面")
            emit(["stage": "version-mismatch", "bundled": bundled, "running": running])
            // The noninteractive smoke exercises only the default, non-destructive choice.
            let choice = isSmoke ? NSApplication.ModalResponse.alertFirstButtonReturn : alert.runModal()
            switch choice {
            case .alertFirstButtonReturn: break
            case .alertSecondButtonReturn: requestStop = true
            default:
                finish(code: 0)
                return
            }
            attachedVersionLabel = "正在使用 \(running) · 应用 \(bundled)"
        }

        // The owner can change while the native choice is open. Re-check before
        // supplying a session to WebKit or enabling any desktop action.
        let confirmStop = requestStop
        readToken(budgetSeconds: 5) { tokenOk in
            guard tokenOk else { self.finish(code: 3); return }
            self.waitForHealth(port: daemonPort, expectedNonce: owner.nonce, budgetSeconds: 3) { ok, current in
                guard ok, current["version"] as? String == running, self.daemonLockMatches(owner.pid),
                      let saved = self.readDaemonIdentity(),
                      saved["port"] as? Int == daemonPort, saved["pid"] as? Int == Int(owner.pid),
                      saved["nonce"] as? String == owner.nonce, saved["lstart"] as? String == owner.start,
                      let start = try? self.runPS(["ps", "-p", String(owner.pid), "-o", "lstart="])
                        .trimmingCharacters(in: .whitespacesAndNewlines), start == owner.start else {
                    emit(["stage": "attach", "ok": false, "reason": "daemon changed before attachment"])
                    self.finish(code: 8)
                    return
                }
                self.verifiedDaemon = owner
                emit(["stage": "attach", "ok": true, "pid": owner.pid, "port": daemonPort, "identity": self.healthSummary(current)])
                emit(["stage": "daemon-health", "ok": true, "attached": true, "port": daemonPort, "identity": self.healthSummary(current)])
                self.loadUI()
                if confirmStop { self.requestStopAndQuit() }
            }
        }
    }

    private func runPS(_ args: [String]) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/ps")
        process.arguments = Array(args.dropFirst())
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        process.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        return String(data: data, encoding: .utf8) ?? ""
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler complete: @escaping (Any?, String?) -> Void) {
        let lifetime = pageLifetime
        let replyHandler: (Any?, String?) -> Void = { value, error in
            if lifetime.isCurrent { complete(value, error) }
            else { complete(["state": "cancelled"], nil) }
        }
        func respond(_ state: String, reason: String? = nil) {
            var reply = ["state": state]
            if let reason { reply["reason"] = reason }
            replyHandler(reply, nil)
        }
        let origin = message.frameInfo.securityOrigin
        let page = message.frameInfo.request.url?.path ?? ""
        guard message.webView != nil, message.webView === webView, message.frameInfo.isMainFrame,
              !windowClosed, !quitting, recovery.phase == .ready || recoveryCommitted,
              origin.protocol == "http", origin.host == "127.0.0.1", origin.port == daemonPort,
              page == "/app" || page.hasPrefix("/app/"), let identity = verifiedDaemon else {
            respond("error", reason: "FORBIDDEN")
            return
        }
        if message.name == "chooseImportDirectory" {
            guard message.body is NSNull else { respond("error", reason: "FORBIDDEN"); return }
            chooseImportDirectory(identity, replyHandler: replyHandler)
            return
        }
        if message.name == "setInstanceMenuContext" {
            updateInstanceMenuContext(message.body)
            replyHandler(true, nil)
            return
        }
        if ["saveBackupArchive", "saveClientPack", "saveClientKit"].contains(message.name) {
            guard let archive = ArchiveExport(action: message.name, body: message.body) else {
                respond("error", reason: "FORBIDDEN")
                return
            }
            saveArchive(archive, identity: identity) { value, error in
                // A window can close between the exclusive rename and delivery
                // of the original promise. Never turn a committed file into a
                // cancellation. Only this fixed acknowledgement survives close.
                if (value as? [String: String])?["state"] == "saved" {
                    complete(["state": "saved"], nil)
                    return
                }
                guard archive.isClient, var result = value as? [String: String],
                      let reason = result["reason"], reason.hasPrefix("BACKUP_") else {
                    replyHandler(value, error)
                    return
                }
                result["reason"] = "CLIENT_PACK_" + reason.dropFirst("BACKUP_".count)
                replyHandler(result, error)
            }
            return
        }
        if message.name == "revealDownloadResource" {
            guard let resource = message.body as? [String: String], let kind = resource["kind"], let id = resource["id"],
                  ["runtime", "core-cache", "core", "component", "archive", "installer", "imported-mod", "inbox-file"].contains(kind),
                  id.count <= 224, Set(resource.keys).isSubset(of: ["kind", "id", "instanceId"]),
                  (resource["instanceId"]?.count ?? 0) <= 36, window?.isVisible == true, !stopInProgress else {
                respond("error", reason: "FORBIDDEN")
                return
            }
            let request: [String: Any] = ["action": "downloads.reveal", "resource": resource, "sessionToken": token]
            DispatchQueue.global(qos: .userInitiated).async {
                let result = self.sendDesktopRequest(request, identity: identity)
                DispatchQueue.main.async {
                    guard lifetime.isCurrent else { respond("cancelled"); return }
                    guard result["ok"] as? Bool == true, let file = result["file"] as? String,
                          file.hasPrefix("/"), let dev = result["device"] as? NSNumber, let ino = result["inode"] as? NSNumber else {
                        respond("error", reason: "DOWNLOAD_LOCATION_UNAVAILABLE")
                        return
                    }
                    var info = stat()
                    var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
                    guard file.withCString({ realpath($0, &resolved) != nil }), String(cString: resolved) == file,
                          lstat(file, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1,
                          info.st_dev == dev.int32Value, info.st_ino == ino.uint64Value,
                          self.window?.isVisible == true else {
                        respond("error", reason: "DOWNLOAD_LOCATION_UNAVAILABLE")
                        return
                    }
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: file)])
                    respond("revealed")
                }
            }
            return
        }
        guard message.name == "confirmInstanceEula",
              let instanceId = message.body as? String, UUID(uuidString: instanceId) != nil,
              let hostWindow = window, hostWindow.isVisible else {
            respond("error", reason: "FORBIDDEN")
            return
        }
        guard !eulaInProgress, !stopInProgress else {
            respond("error", reason: "INSTANCE_BUSY")
            return
        }
        eulaInProgress = true
        let session = token
        DispatchQueue.global(qos: .userInitiated).async {
            let request = ["instanceId": instanceId, "sessionToken": session]
            let prepared = self.sendDesktopRequest(request.merging(["action": "eula.prepare"]) { _, new in new }, identity: identity)
            DispatchQueue.main.async {
                guard prepared["ok"] as? Bool == true, prepared["instanceId"] as? String == instanceId else {
                    self.eulaInProgress = false
                    respond("error", reason: prepared["reason"] as? String)
                    return
                }
                if prepared["state"] as? String == "accepted" {
                    self.eulaInProgress = false
                    respond("accepted")
                    return
                }
                guard let challenge = prepared["challenge"] as? String else {
                    self.eulaInProgress = false
                    respond("error", reason: "EULA_CONFIRMATION_EXPIRED")
                    return
                }
                guard lifetime.isCurrent, let name = prepared["name"] as? String, hostWindow.isVisible else {
                    DispatchQueue.global(qos: .userInitiated).async {
                        let payload = request.merging(["action": "eula.cancel", "challenge": challenge]) { _, new in new }
                        _ = self.sendDesktopRequest(payload, identity: identity)
                    }
                    self.eulaInProgress = false
                    respond("error", reason: "EULA_CONFIRMATION_EXPIRED")
                    return
                }
                let alert = NSAlert()
                alert.messageText = "同意 Minecraft EULA？"
                alert.informativeText = "实例：\(name)\n\(instanceId)\n\n请阅读 Minecraft 官方协议。仅在你同意协议时，点击「我同意」。"
                alert.addButton(withTitle: "取消")
                alert.addButton(withTitle: "我同意")
                alert.addButton(withTitle: "查看官方协议")
                alert.beginSheetModal(for: hostWindow) { choice in
                    let accepted = lifetime.isCurrent && choice == .alertSecondButtonReturn
                    if lifetime.isCurrent, choice == .alertThirdButtonReturn,
                       let official = URL(string: "https://www.minecraft.net/en-us/eula") {
                        NSWorkspace.shared.open(official)
                    }
                    DispatchQueue.global(qos: .userInitiated).async {
                        let accepted = accepted && lifetime.isCurrent
                        let payload = request.merging(["action": accepted ? "eula.confirm" : "eula.cancel", "challenge": challenge]) { _, new in new }
                        let result = self.sendDesktopRequest(payload, identity: identity)
                        DispatchQueue.main.async {
                            self.eulaInProgress = false
                            if !accepted { respond("cancelled") }
                            else if result["ok"] as? Bool == true, result["state"] as? String == "accepted",
                                    result["instanceId"] as? String == instanceId { respond("accepted") }
                            else { respond("error", reason: result["reason"] as? String) }
                        }
                    }
                }
            }
        }
    }

    private func saveArchive(_ archive: ArchiveExport, identity: DaemonIdentity,
                             replyHandler: @escaping (Any?, String?) -> Void) {
        guard let window, window.isVisible, window.isKeyWindow, window.attachedSheet == nil,
              !archiveSaveInProgress, !directoryPickerInProgress, !eulaInProgress, !stopInProgress else {
            replyHandler(["state": "error", "reason": "BACKUP_SAVE_BUSY"], nil)
            return
        }
        archiveSaveInProgress = true
        let lifetime = pageLifetime
        let filename = archive.filename
        let panel = NSSavePanel()
        let validator = ExportPanelDelegate()
        panel.delegate = validator
        panel.allowsOtherFileTypes = false
        switch archive.kind {
        case .client(let version, let kit):
            panel.title = kit ? "导出玩家套件" : "导出玩家客户端"
            panel.prompt = kit ? "保存套件" : "保存客户端包"
            panel.allowedContentTypes = kit ? [.zip] : [UTType(filenameExtension: "mrpack") ?? .data]
            // The sheet suggests a public version prefix, never an internal ID.
            let name = archive.includesModsTool ? "BlockIsle-kit-mods" : (kit ? "BlockIsle-kit" : "BlockIsle-client")
            let suffix = version.map { "-\($0.prefix(12))" } ?? ""
            panel.nameFieldStringValue = name + suffix + (kit ? ".zip" : ".mrpack")
        case .world:
            panel.title = "保存世界备份"
            panel.prompt = "保存备份"
            panel.allowedContentTypes = [.gzip]
            panel.nameFieldStringValue = filename
        }
        panel.canCreateDirectories = true
        let smokeChoice = isSmoke ? archiveSaveSmokeChoice : nil
        if case let .save(url) = smokeChoice {
            panel.directoryURL = url.deletingLastPathComponent()
            panel.nameFieldStringValue = url.lastPathComponent
        }

        panel.beginSheetModal(for: window) { [self, window] response in
            defer { withExtendedLifetime(validator) {} }
            // In smoke mode only, the synthetic selection supplies the
            // fixture URL. NSSavePanel.ok(_:) is unimplemented by macOS.
            let selected: URL?
            if response == .OK { selected = panel.url }
            else if case let .save(url) = smokeChoice { selected = url }
            else { selected = nil }
            guard lifetime.isCurrent, let destinationURL = selected else {
                self.finishArchiveSave(["state": "cancelled"], replyHandler)
                return
            }
            guard !archive.isClient || destinationURL.pathExtension.lowercased() == (archive.isKit ? "zip" : "mrpack") else {
                self.finishArchiveSave(["state": "error", "reason": "CLIENT_PACK_EXTENSION"], replyHandler)
                return
            }
            guard !self.stopInProgress, !self.token.isEmpty, let current = self.readDaemonIdentity(),
                  current["pid"] as? Int == Int(identity.pid), current["nonce"] as? String == identity.nonce,
                  current["port"] as? Int == daemonPort, (1...65535).contains(daemonPort),
                  let start = try? self.runPS(["ps", "-p", String(identity.pid), "-o", "lstart="])
                    .trimmingCharacters(in: .whitespacesAndNewlines), start == identity.start,
                  let url = URL(string: "http://127.0.0.1:\(daemonPort)\(archive.endpoint)") else {
                self.finishArchiveSave(["state": "error", "reason": "BACKUP_DAEMON_UNAVAILABLE"], replyHandler)
                return
            }
            do {
                let destination = try ExportDestination(destinationURL)
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
                request.setValue("Bearer " + self.token, forHTTPHeaderField: "Authorization")
                request.setValue(archive.mimeType, forHTTPHeaderField: "Accept")
                if let tag = archive.etag { request.setValue(tag, forHTTPHeaderField: "If-Match") }
                archive.reference?.apply(to: &request)
                request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
                let ownerPort = daemonPort
                let originalToken = self.token
                let download = NativeArchiveDownload(request: request, archive: archive, destination: destination,
                    mayResume: { [weak self] in
                        guard let self, lifetime.isCurrent, !self.quitting, !self.stopInProgress,
                              self.token == originalToken, daemonPort == ownerPort else { return false }
                        return self.recoveryOwnerMatches(identity, port: ownerPort)
                    }) { result in
                    DispatchQueue.main.async {
                        self.finishArchiveSave(result, replyHandler)
                    }
                }
                self.archiveDownload = download
                download.start()
                self.archiveObserver = Task { @MainActor [weak self, weak window] in
                    await download.observeProgress { progress in
                        guard let self, let window, self.window === window, lifetime.isCurrent,
                              self.archiveDownload === download, !self.quitting, !self.windowClosed else { return }
                        if self.archiveAccessory == nil {
                            let accessory = ArchiveProgressAccessory()
                            accessory.attach(to: window, name: archive.displayName, download: download)
                            self.archiveAccessory = accessory
                        }
                        self.archiveAccessory?.render(progress)
                    }
                }
            } catch let error as ExportError {
                self.finishArchiveSave(["state": "error", "reason": error.rawValue], replyHandler)
            } catch {
                self.finishArchiveSave(["state": "error", "reason": ExportError.destinationUnavailable.rawValue], replyHandler)
            }
        }
        if smokeChoice != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                panel.cancel(nil)
            }
        }
    }

    private func dismissArchiveProgress() {
        archiveObserver?.cancel()
        archiveObserver = nil
        archiveAccessory?.detach(from: window)
        archiveAccessory = nil
    }

    private func finishArchiveSave(_ result: [String: String], _ reply: (Any?, String?) -> Void) {
        dismissArchiveProgress()
        archiveDownload = nil
        archiveSaveInProgress = false
        reply(result, nil)
        if archiveQuitPending {
            archiveQuitPending = false
            if !installerQuitPending { NSApp.reply(toApplicationShouldTerminate: true) }
        }
    }

    func finishTransferBeforeQuitting(installer: Task<Void, Never>?) -> NSApplication.TerminateReply {
        guard !quitting else { return archiveQuitPending || installerQuitPending ? .terminateLater : .terminateNow }
        quitting = true
        suspendRecovery()
        archiveQuitPending = archiveDownload != nil
        installerQuitPending = installer != nil
        invalidatePageOperations()
        if let installer {
            Task { @MainActor in
                await installer.value
                self.installerQuitPending = false
                if !self.archiveQuitPending { NSApp.reply(toApplicationShouldTerminate: true) }
            }
        }
        return archiveQuitPending || installerQuitPending ? .terminateLater : .terminateNow
    }

    private func chooseImportDirectory(_ identity: DaemonIdentity, replyHandler: @escaping (Any?, String?) -> Void) {
        guard let window, window.isVisible, window.isKeyWindow, window.attachedSheet == nil,
              !directoryPickerInProgress, !eulaInProgress, !stopInProgress else {
            replyHandler(["state": "error", "reason": "DIRECTORY_PICKER_BUSY"], nil)
            return
        }
        directoryPickerInProgress = true
        let lifetime = pageLifetime
        let panel = NSOpenPanel()
        panel.title = "选择整合包目录"
        panel.prompt = "选择目录"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.resolvesAliases = false
        let smokeChoice = isSmoke && env["MC001_SHELL_SMOKE_IMPORT_ROOT"] != nil ? directoryPickerSmokeChoice : nil
        if let smokeChoice { panel.directoryURL = smokeChoice }

        panel.beginSheetModal(for: window) { response in
            let selected = response == .OK ? panel.url : smokeChoice
            guard lifetime.isCurrent, let url = selected else {
                self.directoryPickerInProgress = false
                replyHandler(["state": "cancelled"], nil)
                return
            }
            let session = self.token
            DispatchQueue.global(qos: .userInitiated).async {
                let result: [String: Any]
                if let id = try? stageImportDirectory(url, cancelled: { !lifetime.isCurrent }) {
                    if lifetime.isCurrent {
                        result = self.sendDesktopRequest(["action": "imports.inspect-directory", "stageId": id,
                            "sessionToken": session], identity: identity)
                    } else {
                        result = ["ok": false, "reason": "IMPORT_SELECTION_EXPIRED"]
                    }
                    // Only a validated IPC response transfers ownership to the daemon.
                    if result["ok"] as? Bool != true {
                        try? FileManager.default.removeItem(at: URL(fileURLWithPath: runtimeDir)
                            .appendingPathComponent("desktop-imports").appendingPathComponent(id))
                    }
                } else {
                    result = ["ok": false, "reason": "DIRECTORY_UNREADABLE_OR_UNSAFE"]
                }
                DispatchQueue.main.async {
                    self.directoryPickerInProgress = false
                    if result["ok"] as? Bool == true, let inspected = result["inspection"] {
                        replyHandler(["state": "inspected", "inspection": inspected], nil)
                    } else {
                        replyHandler(["state": "error", "reason": result["reason"] as? String ?? "IMPORT_INSPECT_FAILED"], nil)
                    }
                }
            }
        }
        if isSmoke && env["MC001_SHELL_SMOKE_IMPORT_ROOT"] != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                emit(["stage": "directory-picker-panel", "attached": window.attachedSheet === panel,
                      "directoriesOnly": panel.canChooseDirectories && !panel.canChooseFiles,
                      "scenario": smokeChoice == nil ? "cancel" : "fixture-selection"])
                // AppKit's remote file panel does not implement programmatic ok:.
                // For smoke only, close the real sheet then hand in the fixture URL.
                panel.cancel(nil)
            }
        }
    }

    private func updateInstanceMenuContext(_ body: Any) {
        instanceMenuContext = nil
        guard let payload = body as? [String: Any],
              let id = payload["instanceId"] as? String, UUID(uuidString: id) != nil,
              let name = payload["name"] as? String,
              let keys = payload["actions"] as? [String], keys.count <= InstanceMenuAction.allCases.count else { return }
        let actions = keys.compactMap(InstanceMenuAction.init(rawValue:))
        guard actions.count == keys.count else { return }
        instanceMenuContext = InstanceMenuContext(instanceId: id, name: String(name.prefix(80)), actions: Set(actions))
    }

    func makeInstanceMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "实例", action: nil, keyEquivalent: "")
        let menu = NSMenu(title: item.title)
        menu.delegate = self
        menu.addItem(withTitle: "未选择实例", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        for action in InstanceMenuAction.allCases {
            let command = menu.addItem(withTitle: action.title, action: #selector(performInstanceMenuAction(_:)), keyEquivalent: "")
            command.target = self
            command.representedObject = action.rawValue
        }
        item.submenu = menu
        return item
    }

    private var activeInstanceMenuContext: InstanceMenuContext? {
        guard recovery.phase == .ready, !windowClosed, !quitting, let window, window.isVisible, !window.isMiniaturized, window.isKeyWindow, NSApp.isActive,
              window.attachedSheet == nil, !eulaInProgress, !stopInProgress else { return nil }
        return instanceMenuContext
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.items.first?.title = activeInstanceMenuContext?.name ?? "未选择实例"
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(chooseLaunchView(_:)) {
            menuItem.state = LaunchView.current().rawValue == menuItem.tag ? .on : .off
            return !isSmoke && !quitting && !finished && !stopInProgress && (window != nil || awaitingWindow)
        }
        if menuItem.action == #selector(toggleIdleRelease(_:)) {
            menuItem.state = idleReleaseEnabled ? .on : .off
            return !isSmoke && !quitting && !finished && !stopInProgress && (window != nil || awaitingWindow)
        }
        if menuItem.action == #selector(toggleDownloadRate) {
            menuItem.state = statusMenu.showsRate ? .on : .off
            return !isSmoke && !quitting && !finished && !stopInProgress && (statusMenu.showsRate || canShowRate)
        }
        if menuItem.action == #selector(toggleStatusMenu(_:)) {
            menuItem.state = statusMenu.installed ? .on : .off
            return !isSmoke && !quitting && !finished && !stopInProgress && (window != nil || awaitingWindow)
        }
        if menuItem.action == #selector(foldIntoMenu(_:)) {
            menuItem.title = glanceView == nil ? "收起到菜单栏…" : "收起到菜单栏"
            return supportsGlance
        }
        if menuItem.action == #selector(toggleGlance(_:)) {
            menuItem.title = glanceView == nil ? "切换到轻量看板…" : "打开控制台"
            return supportsGlance
        }
        guard let key = menuItem.representedObject as? String, let action = InstanceMenuAction(rawValue: key) else { return false }
        return activeInstanceMenuContext?.actions.contains(action) == true
    }

    @objc private func performInstanceMenuAction(_ item: NSMenuItem) {
        guard validateMenuItem(item), let key = item.representedObject as? String, let context = activeInstanceMenuContext else { return }
        webView?.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent('mc001-instance-menu-action', { detail }));",
            arguments: ["detail": ["instanceId": context.instanceId, "action": key]],
            in: nil, in: .page, completionHandler: nil
        )
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        instanceMenuContext = nil
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard webView === self.webView, navigation === recoveryNavigation,
              case .loading(let attempt) = recovery.phase else { return }
        guard webView.url == ConsoleRecoveryPolicy.url(port: daemonPort) else {
            failRecovery(attempt)
            return
        }
        recoveryCommitted = true
    }

    private func recoveryNavigationFailed(_ webView: WKWebView, _ navigation: WKNavigation?) {
        guard webView === self.webView, navigation === recoveryNavigation,
              case .loading(let attempt) = recovery.phase else { return }
        failRecovery(attempt)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        recoveryNavigationFailed(webView, navigation)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        recoveryNavigationFailed(webView, navigation)
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        recoveryNavigationFailed(webView, navigation)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard webView === self.webView, !quitting else { decisionHandler(.cancel); return }
        if case .loading(let attempt) = recovery.phase, navigationResponse.isForMainFrame,
           !ConsoleRecoveryPolicy.accepts(navigationResponse.response, port: daemonPort) {
            decisionHandler(.cancel)
            failRecovery(attempt)
            return
        }
        decisionHandler(.allow)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView, !quitting else { return }
        emit(["stage": "webview-content-terminated"])
        retireWebView()
        token = ""
        recovery.contentLost()
        window?.subtitle = "页面已中断，未保存的表单可能丢失"
        invalidatePageOperations()
        showRecoveryPanel()
        beginRecovery()
    }

    private func invalidatePageOperations() {
        openingDestination = nil
        pageLifetime.invalidate()
        instanceMenuContext = nil
        archiveDownload?.cancel()
        dismissArchiveProgress()
        if let sheet = window?.attachedSheet {
            if let panel = sheet as? NSSavePanel { panel.cancel(nil) }
            else { window?.endSheet(sheet, returnCode: .cancel) }
        }
    }

    private func retireWebView() {
        idleTicket = nil
        let old = webView
        webView = nil
        recoveryNavigation = nil
        recoveryCommitted = false
        old?.navigationDelegate = nil
        old?.uiDelegate = nil
        old?.configuration.userContentController.removeAllScriptMessageHandlers()
        old?.configuration.userContentController.removeAllUserScripts()
        old?.stopLoading()
    }

    private func showRecoveryPanel() {
        guard let window else { return }
        let failed = recovery.phase == .failed
        let opening = openingFrom != nil
        let headline = opening ? (failed ? "无法连接原后台" : "正在打开控制台") : (failed ? "控制台未能恢复" : "正在恢复控制台")
        let title = NSTextField(labelWithString: headline)
        title.font = .boldSystemFont(ofSize: 20)
        var detail = """
            未保存的表单可能丢失。请核对已提交操作的结果，再决定是否重做。
            恢复只重新打开本机控制台。游戏服务和后台按原状态运行。
            """
        if opening { detail = "正在核对原后台的身份和会话。打开控制台不会重启游戏服务。" }
        if failed {
            if opening { detail = "无法确认原后台的身份或会话，已停止加载控制台。" }
            detail += "\n可以重试，或从应用菜单退出界面。"
        }
        let hint = NSTextField(wrappingLabelWithString: detail)
        let stack = NSStackView(views: [title, hint])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        if failed {
            let retry = NSButton(title: "重试连接原后台", target: self, action: #selector(retryRecovery))
            stack.addArrangedSubview(retry)
        }
        let panel = NSView(frame: window.contentView?.bounds ?? .zero)
        stack.translatesAutoresizingMaskIntoConstraints = false
        panel.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: panel.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: panel.centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: panel.leadingAnchor, constant: 24),
            hint.widthAnchor.constraint(lessThanOrEqualToConstant: 430),
        ])
        window.contentView = panel
    }

    @objc private func retryRecovery() { beginRecovery(manual: true) }

    private func beginRecovery(manual: Bool = false) {
        guard !quitting, !finished, !stopInProgress, !windowClosed, let window,
              let attempt = recovery.begin(visible: window.isVisible && !window.isMiniaturized, manual: manual) else { return }
        showRecoveryPanel()
        let port = daemonPort
        guard let owner = verifiedDaemon, let url = ConsoleRecoveryPolicy.url(port: port, path: "/health") else {
            failRecovery(attempt)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in self?.failRecovery(attempt) }
        DispatchQueue.global(qos: .userInitiated).async {
            guard self.recoveryOwnerMatches(owner, port: port) else {
                DispatchQueue.main.async { self.failRecovery(attempt) }
                return
            }
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.httpShouldSetCookies = false
            config.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
                                                "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0]
            config.timeoutIntervalForResource = 3
            let session = URLSession(configuration: config, delegate: RecoveryHealthSession(), delegateQueue: nil)
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            session.dataTask(with: request) { data, response, error in
                defer { session.finishTasksAndInvalidate() }
                guard error == nil, ConsoleRecoveryPolicy.acceptsHealth(response, data: data, port: port, nonce: owner.nonce),
                      let sessionToken = self.readTokenStrict(path: runtimeDir + "/session-token"),
                      self.recoveryOwnerMatches(owner, port: port) else {
                    DispatchQueue.main.async { self.failRecovery(attempt) }
                    return
                }
                DispatchQueue.main.async {
                    guard !self.windowClosed, !self.quitting, !self.stopInProgress,
                          self.recovery.verified(attempt) else { return }
                    self.token = sessionToken
                    let web = self.makeWebView()
                    window.contentView = web
                    self.recoveryNavigation = self.loadConsole(web)
                    if self.recoveryNavigation == nil { self.failRecovery(attempt) }
                }
            }.resume()
        }
    }

    private func recoveryOwnerMatches(_ owner: DaemonIdentity, port: Int) -> Bool {
        guard let saved = readDaemonIdentity(), saved["pid"] as? Int == Int(owner.pid),
              saved["port"] as? Int == port, saved["nonce"] as? String == owner.nonce,
              saved["lstart"] as? String == owner.start, daemonLockMatches(owner.pid), kill(owner.pid, 0) == 0,
              let start = try? runPS(["ps", "-p", String(owner.pid), "-o", "lstart="])
                .trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return start == owner.start
    }

    private func failRecovery(_ attempt: UUID) {
        guard recovery.phase == .checking(attempt) || recovery.phase == .loading(attempt) else { return }
        recovery.failed(attempt)
        retireWebView()
        invalidatePageOperations()
        token = ""
        emit(["stage": "webview-recovery-unavailable"])
        showRecoveryPanel()
    }

    private func suspendRecovery() {
        let previous = recovery.phase
        recovery.suspend()
        if previous != recovery.phase {
            retireWebView()
            invalidatePageOperations()
            token = ""
            showRecoveryPanel()
        }
    }

    func windowWillClose(_ notification: Notification) {
        guard let host = notification.object as? NSWindow, host === window else { return }
        idleTicket = nil
        if let web = webView, idleCandidate(host, web) { scheduleIdleRelease(host, web) }
        windowClosed = true
        cancelGlanceRefresh()
        suspendRecovery()
        invalidatePageOperations()
    }

    func windowDidMiniaturize(_ notification: Notification) { cancelGlanceRefresh() }

    func windowDidDeminiaturize(_ notification: Notification) {
        if glanceView != nil { refreshGlance(); scheduleGlance() }
        else { beginRecovery() }
    }

    private func makeWebView() -> WKWebView {
        pageLifetime = ConsolePageLifetime()
        let config = WKWebViewConfiguration()
        if verifiedDaemon != nil {
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "confirmInstanceEula")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "chooseImportDirectory")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "setInstanceMenuContext")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "revealDownloadResource")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "saveBackupArchive")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "saveClientPack")
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "saveClientKit")
        }
        config.userContentController.addUserScript(
            WKUserScript(source: authInjectionJS(token: token, port: daemonPort), injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800), configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        webView = web
        return web
    }

    private func loadUI() {
        let testMenu = isSmoke && env["MC001_SHELL_SMOKE_START_IN_MENU"] == "1"
        let smokeGlance = isSmoke && env["MC001_SHELL_SMOKE_GLANCE"] == "1"
        let local = attachedVersionLabel == nil && verifiedDaemon != nil && !token.isEmpty
        let choice: LaunchView = isSmoke ? (testMenu ? .menu : smokeGlance ? .glance : .console) : LaunchView.current()
        if local && choice == .menu {
            installStatusMenu()
            awaitingWindow = true
            emit(["stage": "menu-only-ready", "windowless": window == nil && webView == nil])
            if testMenu {
                statusMenu.exercise { [weak self] ok in
                    guard let self else { return }
                    guard ok, self.window == nil, self.webView == nil else { self.finish(code: 16); return }
                    emit(["stage": "menu-only-read"])
                    if env["MC001_SHELL_SMOKE_SHORTCUT"] == "downloads" {
                        self.visitFromIsland(.downloads)
                    } else {
                        self.restoreMainWindow(NSApp)
                    }
                }
            }
            return
        }
        if !isSmoke && UserDefaults.standard.bool(forKey: LaunchView.menuVisible) { installStatusMenu() }
        glanceSmokePending = smokeGlance
        presentWindow(glance: local && choice == .glance)
    }

    private func presentWindow(glance startInGlance: Bool, fromMenu: Bool = false) {
        guard window == nil, !quitting, !finished, !stopInProgress else { return }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = attachedVersionLabel.map { "方屿 BlockIsle · \($0)" } ?? "方屿 BlockIsle"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        self.window = window
        if fromMenu {
            restoreConsoleFrame(window)
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: !isSmoke)
            openVerifiedConsole(from: .menu)
            return
        }
        if startInGlance { openGlance() }
        else { window.contentView = makeWebView() }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: !isSmoke)
        if let webView { _ = loadConsole(webView) }
        else { scheduleGlance() }
    }

    private func loadConsole(_ web: WKWebView) -> WKNavigation? {
        guard let url = ConsoleRecoveryPolicy.url(port: daemonPort) else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "GET"
        emit(["stage": "webview-load", "url": url.absoluteString])
        return web.load(request)
    }

    func restoreMainWindow(_ app: NSApplication) {
        idleTicket = nil
        if awaitingWindow {
            guard !finished, !quitting, !stopInProgress else { return }
            awaitingWindow = false
            // A temporary item should not turn into a permanent preference.
            if isSmoke || !UserDefaults.standard.bool(forKey: LaunchView.menuVisible) {
                statusMenu.uninstall()
            }
            presentWindow(glance: false, fromMenu: true)
            return
        }
        // AppKit counts minimized windows as visible in the reopen callback.
        // Use the retained window's actual state and keep its WebView session.
        guard let window, !quitting else { return }
        if smokeReopen && reopenSmokeStarted {
            emit(["stage": "system-reopen", "miniaturized": window.isMiniaturized, "visible": window.isVisible])
        }
        if windowClosed {
            windowClosed = false
            pageLifetime = ConsolePageLifetime()
        }
        app.activate(ignoringOtherApps: true)
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        if glanceView != nil { refreshGlance(); scheduleGlance() }
        else { beginRecovery() }
    }

    @MainActor
    private func smokeInstanceMenu(_ web: WKWebView) async throws {
        enum Check: Error { case failed(String) }
        func require(_ value: Bool, _ label: String) throws {
            guard value else { throw Check.failed(label) }
            emit(["stage": "instance-menu-check", "check": label, "ok": true])
        }
        func until(_ label: String, _ condition: () async throws -> Bool) async throws {
            for _ in 0..<60 {
                if try await condition() { return }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            throw Check.failed(label)
        }
        func evaluate(_ code: String, arguments: [String: Any] = [:]) async throws -> Any? {
            try await withCheckedThrowingContinuation { continuation in
                web.callAsyncJavaScript(code, arguments: arguments, in: nil, in: .page) { result in
                    continuation.resume(with: result)
                }
            }
        }

        guard let menu = NSApp.mainMenu?.item(withTitle: "实例")?.submenu, let window else {
            throw Check.failed("native menu exists")
        }
        let commands = Dictionary(uniqueKeysWithValues: menu.items.compactMap { item -> (String, NSMenuItem)? in
            guard let key = item.representedObject as? String else { return nil }
            return (key, item)
        })
        try require(commands.count == InstanceMenuAction.allCases.count, "native menu items registered")
        restoreMainWindow(NSApp)
        menu.update()
        try require(menu.items.first?.title == "未选择实例" && commands.values.allSatisfy { !$0.isEnabled }, "no instance disables all commands")

        let seeded = try await evaluate("""
            const instances = [];
            for (const name of ['菜单测试 A', '菜单测试 B']) {
              const response = await fetch('/api/v1/instances', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ name, mcVersion: '1.21.4', core: 'paper', port: null })
              });
              if (response.status !== 201) throw Error('create fixture ' + response.status);
              instances.push((await response.json()).instance.id);
            }
            return instances;
            """) as? [String]
        guard let seeded, seeded.count == 2 else { throw Check.failed("two isolated instances") }
        func select(_ index: Int, _ name: String) async throws {
            _ = try await evaluate("location.hash = '#/instance/' + id + '/overview'; return true;", arguments: ["id": seeded[index]])
            try await until("instance menu is scoped to " + name) {
                menuNeedsUpdate(menu)
                menu.update()
                return menu.items.first?.title == name && commands["core"]?.isEnabled == true
            }
            try require(true, "context follows " + name)
        }
        func invoke(_ key: String, _ index: Int, _ suffix: String) async throws {
            menu.update()
            guard let item = commands[key], item.isEnabled, let action = item.action else {
                throw Check.failed("enabled " + key)
            }
            try require(NSApp.sendAction(action, to: item.target, from: item), "native action " + key)
            try await until("route " + suffix) {
                try await evaluate("return location.hash === expected && !document.querySelector('nav.instance-section-links');",
                    arguments: ["expected": "#/instance/\(seeded[index])/\(suffix)"]) as? Bool == true
            }
        }
        try await select(0, "菜单测试 A")
        try await invoke("players", 0, "console/players")
        try await invoke("tasks", 0, "tasks")
        let task = try await evaluate("""
            const result = await fetch('/api/v1/instances/' + id + '/backups', {
              method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'
            });
            if (result.status !== 202) throw Error('create task fixture ' + result.status);
            return (await result.json()).operation.id;
            """, arguments: ["id": seeded[0]]) as? String
        guard let task else { throw Check.failed("create task fixture") }
        _ = try await evaluate("location.hash = route; return true;",
            arguments: ["route": "#/instance/\(seeded[0])/tasks/\(task)"])
        try await until("task detail mounted") {
            try await evaluate("return !!document.getElementById('instance-task-detail-title');") as? Bool == true
        }
        try await invoke("logs", 0, "console/logs")
        try await until("return to task is available") {
            menu.update()
            return commands["returnTask"]?.isEnabled == true
        }
        try await invoke("returnTask", 0, "tasks/\(task)")
        try await invoke("logs", 0, "console/logs")
        try await invoke("overview", 0, "overview")
        try await invoke("java", 0, "overview/java")
        try await invoke("core", 0, "overview/core")
        _ = try await evaluate("document.getElementById('tab-config').click(); return true;")
        try await until("config toolbar shortcut removed") {
            try await evaluate("""
                const panel = document.getElementById('panel-config');
                return !!panel && ![...panel.querySelectorAll('button')].some(button => button.textContent === '打开服务器属性');
                """) as? Bool == true
        }
        try await invoke("properties", 0, "properties")
        try await select(1, "菜单测试 B")
        try await invoke("players", 1, "console/players")
        window.miniaturize(nil)
        try await until("minimized window") { window.isMiniaturized }
        menu.update()
        try require(commands.values.allSatisfy { !$0.isEnabled }, "minimized window disables commands")
        restoreMainWindow(NSApp)
        try await until("restored window") { window.isKeyWindow && NSApp.isActive }
        try await invoke("overview", 1, "overview")
        try await until("first launch available") {
            try await evaluate("""
                const button = [...document.querySelectorAll('.instance-header__actions button')].find(button => button.textContent.trim() === '启动');
                if (!button || button.disabled) return false;
                button.click();
                return true;
                """) as? Bool == true
        }
        try await until("first launch core and Java links") {
            try await evaluate("""
                const buttons = [...document.querySelectorAll('[role="dialog"] button')].map(button => button.textContent.trim());
                return buttons.includes('打开核心安装') && buttons.includes('打开 Java 绑定');
                """) as? Bool == true
        }
        try require(true, "first-launch guidance preserves core and Java actions")
    }

    @MainActor
    private func smokeDirectoryPicker(_ web: WKWebView, fixture: String) async throws {
        enum Check: Error { case failed(String) }
        guard fixture.hasPrefix("/private/tmp/mc001-directory-fixture.") else { throw Check.failed("isolated fixture required") }
        func check(_ ok: Bool, _ label: String) throws {
            guard ok else { throw Check.failed(label) }
            emit(["stage": "directory-picker-check", "check": label, "ok": true])
        }
        func evaluate(_ code: String) async throws -> Any? {
            try await withCheckedThrowingContinuation { continuation in
                web.callAsyncJavaScript(code, arguments: [:], in: nil, in: .page) { result in
                    continuation.resume(with: result)
                }
            }
        }
        func wait(_ code: String, _ label: String) async throws {
            for _ in 0..<160 {
                if try await evaluate(code) as? Bool == true { return }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            throw Check.failed(label)
        }
        func clickPicker() async throws {
            _ = try await evaluate("""
                const button = [...document.querySelectorAll('[aria-labelledby="native-import-title"] button')].find(button => button.textContent.trim() === '选择目录…');
                if (!button || button.disabled) throw Error('picker unavailable');
                button.click();
                return true;
                """)
        }
        restoreMainWindow(NSApp)
        _ = try await evaluate("location.hash = '#/library/imports'; return true;")
        let ready = "return [...document.querySelectorAll('button')].some(button => button.textContent.trim() === '选择目录…' && !button.disabled);"
        try await wait(ready, "native picker entry")
        try await clickPicker()
        try await wait(ready, "cancel returns")
        let stageRoot = runtimeDir + "/desktop-imports"
        try check(!FileManager.default.fileExists(atPath: stageRoot), "cancel creates no stage")
        try await wait(#"return !document.querySelector('[aria-label="导入预检结果"]');"#, "cancel creates no plan")
        let root = URL(fileURLWithPath: fixture, isDirectory: true)
        for invalid in ["软链包", "权限包"] {
            let selected = root.appendingPathComponent(invalid)
            try check((try? stageImportDirectory(selected)) == nil, "unsafe staging rejects " + invalid)
        }
        directoryPickerSmokeChoice = root.appendingPathComponent("中文 整合包", isDirectory: true)
        try await clickPicker()
        try await wait(#"return !!document.querySelector('[aria-label="导入预检结果"]');"#, "selected directory preflight")
        try await wait("""
            const button = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === '确认创建新实例');
            const response = await fetch('/api/v1/instances');
            return !!button?.disabled && (await response.json()).items.length === 0;
            """, "inspection creates no instance and requires confirmation")
        _ = try await evaluate("""
            const pane = document.querySelector('[aria-label="创建新实例（导入计划提交）"]');
            pane.querySelector('input[type=checkbox]').click();
            [...pane.querySelectorAll('button')].find(button => button.textContent.trim() === '确认创建新实例').click();
            return true;
            """)
        try await wait("""
            const link = document.querySelector('[aria-label="导入进度"] a[href^="#/instance/"]');
            if (!link || link.textContent.trim() !== '打开实例') return false;
            const response = await fetch('/api/v1/instances');
            const {items} = await response.json();
            return response.ok && items.length === 1 && link.hash === '#/instance/' + items[0].id + '/overview';
            """, "confirmed import")
        try check(true, "native panel and WebView committed selected directory")
    }

    @MainActor
    private func smokeBackupSave(_ web: WKWebView, instance: String, backup: String, destination: URL) async throws {
        enum Check: Error { case failed(String) }
        func require(_ result: Bool, _ check: String) throws {
            guard result else { throw Check.failed(check) }
            emit(["stage": "backup-save-check", "check": check, "ok": true])
        }
        func js(_ code: String, _ args: [String: Any] = [:]) async throws -> Any? {
            try await web.callAsyncJavaScript(code, arguments: args, in: nil, contentWorld: .page)
        }
        func clickAndWait(for message: String) async throws -> Bool {
            try await js("""
                const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                for (let i = 0; i < 120; i++) {
                  const button = [...document.querySelectorAll('#panel-archive button')].find(el => el.textContent.trim() === '下载备份' && !el.disabled);
                  if (button) { button.click(); break; }
                  if (i === 119) throw Error('backup action unavailable');
                  await wait(100);
                }
                for (let i = 0; i < 120; i++) {
                  if (document.body.innerText.includes(message)) return true;
                  await wait(100);
                }
                return false;
                """, ["message": message]) as? Bool == true
        }

        restoreMainWindow(NSApp)
        let forbidden = try await js("""
            location.hash = '#/instance/' + instance + '/archive';
            const denied = await window.webkit.messageHandlers.saveBackupArchive.postMessage({ instanceId: instance, backupId: backup, path: '/etc/passwd' });
            return denied.state === 'error' && denied.reason === 'FORBIDDEN';
            """, ["instance": instance, "backup": backup]) as? Bool == true
        try require(forbidden, "WebKit rejects extra path")

        archiveSaveSmokeChoice = .cancel
        let cancelled = try await clickAndWait(for: "已取消保存备份")
        try require(cancelled && !FileManager.default.fileExists(atPath: destination.path), "native save panel cancels")

        archiveSaveSmokeChoice = .save(destination)
        let saved = try await clickAndWait(for: "备份已保存")
        try require(saved && FileManager.default.fileExists(atPath: destination.path), "archive button saves through native panel")

        let missing = destination.deletingLastPathComponent().appendingPathComponent("missing.tar.gz")
        archiveSaveSmokeChoice = .save(missing)
        let failed = try await js("""
            const result = await window.webkit.messageHandlers.saveBackupArchive.postMessage({ instanceId: instance, backupId: missing });
            return result.state === 'error' && result.reason === 'BACKUP_UNAVAILABLE';
            """, ["instance": instance, "missing": UUID().uuidString]) as? Bool == true
        try require(failed && !FileManager.default.fileExists(atPath: missing.path), "HTTP failure leaves no file")

        let occupied = destination.deletingLastPathComponent().appendingPathComponent("occupied.tar.gz")
        let output = try ExportDestination(occupied)
        let original = Data("original".utf8)
        try original.write(to: occupied, options: .withoutOverwriting)
        do {
            try output.save(destination, length: -1, cancelled: { false }, commit: { try $0() })
            throw Check.failed("destination unexpectedly replaced")
        } catch ExportError.destinationExists {}
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: occupied.deletingLastPathComponent().path)
        let unchanged = try Data(contentsOf: occupied) == original
        try require(unchanged && !leftovers.contains(where: { $0.hasSuffix(".partial") }), "late destination collision preserves existing bytes and clears staging")
        archiveSaveSmokeChoice = nil
    }

    @MainActor
    private func smokeClientPack(_ web: WKWebView, instance: String, folder: URL) async throws {
        enum Check: Error { case failed(String) }
        func require(_ result: Bool, _ label: String) throws {
            guard result else { throw Check.failed(label) }
            emit(["stage": "client-pack-check", "check": label, "ok": true])
        }
        func js(_ code: String) async throws -> Bool {
            try await web.callAsyncJavaScript(code, arguments: ["instance": instance],
                                               in: nil, contentWorld: .page) as? Bool == true
        }
        restoreMainWindow(NSApp)
        let file = folder.appendingPathComponent("方屿-客户端.mrpack")
        archiveSaveSmokeChoice = .cancel
        defer { archiveSaveSmokeChoice = nil }
        let blocked = try await js("""
            location.hash = '#/instance/' + instance + '/overview';
            const bridge = window.webkit.messageHandlers.saveClientPack;
            for (const extra of [{path:'/tmp/file'}, {url:'https://invalid.example/'}, {versionId:'*'}]) {
              const r = await bridge.postMessage({instanceId:instance, ...extra});
              if (r.state !== 'error' || r.reason !== 'FORBIDDEN') return false;
            }
            return true;
            """)
        try require(blocked, "reject URL, path and wildcard injection")
        let cancelled = try await js("""
            return (await window.webkit.messageHandlers.saveClientPack.postMessage({instanceId:instance})).state === 'cancelled';
            """)
        try require(cancelled && !FileManager.default.fileExists(atPath: file.path), "cancel saves nothing")
        archiveSaveSmokeChoice = .save(file)
        let stale = try await js("""
            const r = await window.webkit.messageHandlers.saveClientPack.postMessage({
              instanceId:instance, versionId:'0'.repeat(64)
            });
            return r.state === 'error' && r.reason === 'CLIENT_PACK_CHANGED';
            """)
        try require(stale && !FileManager.default.fileExists(atPath: file.path), "stale preview is rejected")
        let fromUI = try await js("""
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            const button = label => [...document.querySelectorAll('.client-pack button')].find(b => !b.disabled && b.textContent.trim() === label);
            for (const label of ['查看清单','下载客户端包']) {
              for (let i = 0; i < 120; i++) {
                if (button(label) && (label === '查看清单' || button('重新检查'))) { button(label).click(); break; }
                if (i === 119) throw new Error('client action unavailable: ' + label);
                await wait(100);
              }
            }
            for (let i = 0; i < 120; i++) {
              if (document.querySelector('.client-pack [role=status]')?.textContent.includes('客户端包已保存')) return true;
              if (document.querySelector('.client-pack [role=alert]')) throw Error('client save was rejected');
              await wait(100);
            }
            return false;
            """)
        guard fromUI else { throw Check.failed("native save status missing") }
        let data = try Data(contentsOf: file)
        try require(data.starts(with: [0x50, 0x4b, 3, 4]), "preview and save from instance UI")
        let collided = try await js("""
            const result = await window.webkit.messageHandlers.saveClientPack.postMessage({instanceId:instance});
            return result.reason === 'CLIENT_PACK_DESTINATION_EXISTS';
            """)
        let unchanged = try Data(contentsOf: file) == data
        try require(collided && unchanged, "never overwrite existing client packs")
        let rejected = folder.appendingPathComponent("invalid.mrpack")
        let output = try ExportDestination(rejected)
        do {
            try output.save(file, length: Int64(data.count), clientDigest: String(repeating: "a", count: 64),
                            cancelled: { false }, commit: { try $0() })
            throw Check.failed("corrupt digest accepted")
        } catch ExportError.invalidResponse {}
        let files = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        try require(!files.contains(where: { $0.hasSuffix(".partial") || $0 == rejected.lastPathComponent }),
                    "checksum failure cleans partial files")

        let kit = folder.appendingPathComponent("方屿-玩家套件.zip")
        archiveSaveSmokeChoice = .cancel
        let kitRejected = try await js("""
            const bridge = window.webkit.messageHandlers.saveClientKit;
            for (const extra of [{path:'/tmp/file'}, {url:'https://invalid.example/'}, {versionId:'*'}, {backupId:instance}]) {
              const r = await bridge.postMessage({instanceId:instance, ...extra});
              if (r.state !== 'error' || r.reason !== 'FORBIDDEN') return false;
            }
            return (await bridge.postMessage({instanceId:instance})).state === 'cancelled';
            """)
        try require(kitRejected && !FileManager.default.fileExists(atPath: kit.path), "kit cancellation and fixed bridge")
        archiveSaveSmokeChoice = .save(folder.appendingPathComponent("wrong.mrpack"))
        let wrongSuffix = try await js("""
            const r = await window.webkit.messageHandlers.saveClientKit.postMessage({instanceId:instance});
            return r.reason === 'CLIENT_PACK_EXTENSION';
            """)
        try require(wrongSuffix, "kit requires zip extension")
        archiveSaveSmokeChoice = .save(kit)
        let kitStale = try await js("""
            const r = await window.webkit.messageHandlers.saveClientKit.postMessage({
              instanceId:instance, versionId:'1'.repeat(64)
            });
            return r.state === 'error' && r.reason === 'CLIENT_PACK_CHANGED';
            """)
        try require(kitStale && !FileManager.default.fileExists(atPath: kit.path), "stale kit preview")
        let kitSaved = try await js("""
            const button = [...document.querySelectorAll('.client-pack button')].find(b =>
              !b.disabled && b.textContent.trim() === '导出玩家套件');
            if (!button) throw Error('missing kit action');
            button.click();
            for (let i=0; i<120; i++) {
              if (document.querySelector('.client-pack [role=status]')?.textContent.includes('玩家套件已保存')) return true;
              if (document.querySelector('.client-pack [role=alert]')) throw Error('kit save failed');
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            return false;
            """)
        let kitData = try Data(contentsOf: kit)
        try require(kitSaved && kitData.starts(with: [0x50, 0x4b, 3, 4]), "save kit from instance UI")
        let kitCollision = try await js("""
            const r = await window.webkit.messageHandlers.saveClientKit.postMessage({instanceId:instance});
            return r.reason === 'CLIENT_PACK_DESTINATION_EXISTS';
            """)
        let kitUnchanged = try Data(contentsOf: kit) == kitData
        try require(kitCollision && kitUnchanged, "never overwrite existing kits")
    }

    private var testedMenuFold = false

    private func smokeClosedHome() {
        guard smokeIdleClose, let host = window, let web = webView, supportsGlance else {
            finish(code: 18); return
        }
        // A pending editor in the document must veto release. Closing and
        // reopening in the grace period must keep this exact page.
        web.evaluateJavaScript("""
            (() => {
              const marker = document.createElement('textarea');
              marker.id = 'island-idle-test';
              const flags = [document.readyState === 'complete', !!document.querySelector('[data-idle-home]'),
                !!document.querySelector('[data-idle-list]'), !!document.querySelector('.statusbar__scope'),
                !!document.querySelector('form,input,textarea,dialog[open],[role="dialog"]'), sessionStorage.length === 0];
              document.body.append(marker);
              return flags;
            })()
            """) { flags, error in
            emit(["stage": "idle-eligibility", "flags": flags ?? [], "candidate": self.idleCandidate(host, web)])
            guard error == nil else { self.finish(code: 18); return }
            self.checkIdleHome(web) { ready in
                guard !ready else { self.finish(code: 18); return }
                web.evaluateJavaScript("document.getElementById('island-idle-test').remove()") { _, error in
                    guard error == nil else { self.finish(code: 18); return }
                    self.checkIdleHome(web) { ready in
                        emit(["stage": "idle-home-check", "valid": ready])
                        guard ready else { self.finish(code: 18); return }
                        host.close()
                        guard self.windowClosed, self.idleTicket != nil else { self.finish(code: 18); return }
                        self.restoreMainWindow(NSApp)
                        guard self.idleTicket == nil, self.window === host, self.webView === web,
                              host.isVisible, self.pageLifetime.isCurrent else { self.finish(code: 18); return }
                        emit(["stage": "idle-preserved", "editor": true, "quickReopen": true])
                        DispatchQueue.main.async { self.smokeMenuFold() }
                    }
                }
            }
        }
    }

    private func smokeMenuFold() {
        guard isSmoke, !testedMenuFold, let web = webView, let owner = verifiedDaemon,
              supportsGlance, let host = window else { finish(code: 17); return }
        testedMenuFold = true
        let launch = LaunchView.current()
        let lifetime = pageLifetime
        let frame = host.frame
        if smokeIdleClose {
            host.close()
            guard idleTicket != nil, windowClosed, !host.isVisible, webView === web else { finish(code: 18); return }
        } else {
            leaveWindowForMenu()
            guard awaitingWindow, statusMenu.installed, !lifetime.isCurrent, window == nil,
                  webView == nil, !host.isVisible, host.contentView == nil, !supportsGlance,
                  glanceView == nil, glanceRefresh == nil else { finish(code: 17); return }
        }
        let pause = Double(max(0, min(smokeHoldMs, 60000))) / 1000.0
        let grace = smokeIdleClose ? LaunchView.idleDelay : 0.0
        DispatchQueue.main.asyncAfter(deadline: .now() + grace + 1.5 + pause) { [weak web] in
            guard web == nil, self.awaitingWindow, self.statusMenu.installed, !lifetime.isCurrent,
                  self.window == nil, self.webView == nil, !self.windowClosed, launch == LaunchView.current(),
                  owner == self.verifiedDaemon else { self.finish(code: 17); return }
            self.readGlance { snapshot in
                guard snapshot != nil else { self.finish(code: 17); return }
                emit(["stage": "menu-fold-confirmed", "released": true])
                self.statusMenu.restore?()
                guard !self.awaitingWindow, self.window?.frame.size == frame.size, self.window?.isVisible == true,
                      !self.statusMenu.installed else { self.finish(code: 17); return }
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView, !quitting else { return }
        let recovered: Bool
        if case .loading(let attempt) = recovery.phase {
            guard navigation === recoveryNavigation, recoveryCommitted else { return }
            recovery.completed(attempt)
            if let origin = openingFrom {
                openingFrom = nil
                recovery = ConsoleRecoveryPolicy()
                if let destination = openingDestination {
                    openingDestination = nil
                    navigateToIslandDestination(destination, in: webView)
                }
                emit(["stage": origin == .glance ? "glance-returned" : "menu-only-returned"])
            }
            recoveryNavigation = nil
            recoveryCommitted = false
            emit(["stage": "webview-recovered"])
            recovered = true
        } else {
            recovered = false
        }
        emit(["stage": "webview-didFinish", "url": webView.url?.absoluteString ?? ""])
        guard isSmoke, !recovered || env["MC001_SHELL_SMOKE_GLANCE"] == "1" ||
              env["MC001_SHELL_SMOKE_START_IN_MENU"] == "1" || testedMenuFold else { return }
        if recovered, let expected = env["MC001_SHELL_SMOKE_SHORTCUT"] {
            Task { @MainActor in
                let instance = UUID(uuidString: expected)
                let target = instance.map(IslandDestination.instance) ?? .downloads
                // WebKit throttles JS timers in an occluded window. Check on
                // the native clock without changing document visibility.
                var state = "pending"
                let until = ProcessInfo.processInfo.systemUptime + 18
                while self.webView === webView && ProcessInfo.processInfo.systemUptime < until {
                    let value = try? await webView.callAsyncJavaScript("""
                        if (location.hash !== route) return "route";
                        const title = document.getElementById(heading);
                        if (title?.textContent.trim()) return "rendered";
                        if (instance && document.hidden &&
                            document.querySelector('#main-content [role=status][aria-label="正在加载实例详情"]')) {
                            // Instance reads intentionally pause while hidden.
                            // Verify the authenticated destination independently.
                            const response = await fetch("/api/v1/instances/" + instance, {cache:"no-store"});
                            if (response.ok && (await response.json()).instance?.id === instance &&
                                location.hash === route && document.hidden) return "deferred";
                        }
                        return document.hidden ? "hidden" : "pending";
                        """, arguments: ["route": target.fragment, "heading": instance == nil ? "transfers-title" : "instance-title",
                                         "instance": instance?.uuidString.lowercased() ?? ""],
                        in: nil, contentWorld: .page)
                    state = value as? String ?? "failed"
                    if state == "rendered" || state == "deferred" { break }
                    try? await Task.sleep(nanoseconds: 150_000_000)
                }
                let ok = (state == "rendered" || state == "deferred") && self.webView === webView
                emit(["stage": "island-destination", "ok": ok, "view": state])
                self.finish(code: ok ? 0 : 18)
            }
            return
        }
        if let instance = env["MC001_SHELL_SMOKE_BACKUP_INSTANCE"], UUID(uuidString: instance) != nil,
           let backup = env["MC001_SHELL_SMOKE_BACKUP_ID"], UUID(uuidString: backup) != nil {
            Task { @MainActor in
                do {
                    let folder = URL(fileURLWithPath: dataDir, isDirectory: true).appendingPathComponent("save-check", isDirectory: true)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
                    let file = folder.appendingPathComponent("saved-测试.tar.gz")
                    try await self.smokeBackupSave(webView, instance: instance, backup: backup, destination: file)
                    if env["MC001_SHELL_SMOKE_CLIENT_PACK"] == "1" {
                        try await self.smokeClientPack(webView, instance: instance, folder: folder)
                    }
                    self.finish(code: 0)
                } catch {
                    emit(["stage": "backup-save-failure", "reason": String(describing: error)])
                    self.finish(code: 13)
                }
            }
            return
        }
        if let key = env["MC001_SHELL_SMOKE_DOWNLOAD_KEY"], key.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            Task { @MainActor in
                do {
                    let found = try await webView.callAsyncJavaScript("""
                        location.hash = '#/library/cores';
                        const button = async (root, label) => {
                          for (let i = 0; i < 80; i++) {
                            const match = [...root.querySelectorAll('button')].find(el => el.textContent.trim() === label && !el.disabled);
                            if (match) return match;
                            await new Promise(r => setTimeout(r, 100));
                          }
                          throw Error('Missing action: ' + label);
                        };
                        (await button(document, '文件管理')).click();
                        (await button(document, '在 Finder 显示')).click();
                        for (let i = 0; i < 80 && !document.body.innerText.includes('已请求 Finder 显示文件'); i++)
                          await new Promise(r => setTimeout(r, 100));
                        const rejected = await window.webkit.messageHandlers.revealDownloadResource.postMessage({kind:'core-cache', id:key, path:'/etc/passwd'});
                        return document.body.innerText.includes('已请求 Finder 显示文件') && rejected.state === 'error';
                        """, arguments: ["key": key], in: nil, contentWorld: .page)
                    let ok = found as? Bool == true
                    emit(["stage": "download-resource-finder", "ok": ok])
                    self.finish(code: ok ? 0 : 12)
                } catch {
                    emit(["stage": "download-resource-finder", "ok": false, "reason": String(describing: error)])
                    self.finish(code: 12)
                }
            }
            return
        }
        if let fixture = env["MC001_SHELL_SMOKE_IMPORT_ROOT"] {
            Task { @MainActor in
                do {
                    try await self.smokeDirectoryPicker(webView, fixture: fixture)
                    self.finish(code: 0)
                } catch {
                    emit(["stage": "directory-picker-failure", "reason": String(describing: error)])
                    self.finish(code: 11)
                }
            }
            return
        }
        if env["MC001_SHELL_SMOKE_INSTANCE_MENU"] == "1" {
            Task { @MainActor in
                do {
                    try await self.smokeInstanceMenu(webView)
                    self.finish(code: 0)
                } catch {
                    emit(["stage": "instance-menu-failure", "reason": String(describing: error)])
                    self.finish(code: 10)
                }
            }
            return
        }
        if smokeReopen {
            guard !reopenSmokeStarted, let window else { return }
            reopenSmokeStarted = true
            // Allow the initial Launch Services event and focus transition to settle.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                window.miniaturize(nil)
                self.observeReopenSmokeWindow(window, validation: { window.isMiniaturized }, stage: "window-minimized") {
                    self.observeReopenSmokeWindow(window, validation: {
                        !window.isMiniaturized && window.isVisible && window.isKeyWindow && NSApp.isActive
                    }, stage: "window-restored") {
                        window.performClose(nil)
                        self.observeReopenSmokeWindow(window, validation: { !window.isVisible }, stage: "window-closed") {
                            self.observeReopenSmokeWindow(window, validation: {
                                window.isVisible && window.isKeyWindow && NSApp.isActive
                            }, stage: "closed-window-restored") {
                                NSApp.terminate(nil)
                            }
                        }
                    }
                }
            }
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5 + Double(smokeHoldMs) / 1000.0) {
            guard webView === self.webView, !self.quitting else { return }
            webView.evaluateJavaScript(
                "({title: document.title, text: (document.body ? document.body.innerText : '').slice(0, 400), theme: document.documentElement.dataset.theme || null, eulaBridge: typeof window.webkit?.messageHandlers?.confirmInstanceEula?.postMessage === 'function'})"
            ) { value, error in
                guard webView === self.webView, !self.quitting else { return }
                if let dict = value as? [String: Any] {
                    emit(["stage": "smoke-check", "title": dict["title"] ?? "", "text": dict["text"] ?? "", "theme": dict["theme"] ?? "", "eulaBridge": dict["eulaBridge"] ?? false])
                    let text = (dict["text"] as? String) ?? ""
                    let title = dict["title"] as? String
                    let knownTitle = title == "方屿 BlockIsle" ||
                        (self.attachedVersionLabel != nil && title == "MC-001 服务器控制台")
                    let ok = knownTitle && text.contains("实例")
                    if ok && !self.testedMenuFold && smokeIdleClose {
                        DispatchQueue.main.async { self.smokeClosedHome() }
                    } else if ok && !self.testedMenuFold && env["MC001_SHELL_SMOKE_FOLD"] == "1" {
                        DispatchQueue.main.async { self.smokeMenuFold() }
                    } else if ok && smokeStopAndQuit { self.stopAndQuit() }
                    else { self.finish(code: ok ? 0 : 4) }
                } else {
                    emit(["stage": "smoke-check", "ok": false, "error": error?.localizedDescription ?? "no result"])
                    self.finish(code: 5)
                }
            }
        }
    }

    private func observeReopenSmokeWindow(
        _ window: NSWindow, validation: @escaping () -> Bool, stage: String, remaining: Int = 70,
        completion: @escaping () -> Void
    ) {
        if self.window === window && validation() {
            emit(["stage": stage, "ok": true, "pid": getpid()])
            completion()
        } else if remaining == 0 {
            emit(["stage": stage, "ok": false, "miniaturized": window.isMiniaturized,
                  "visible": window.isVisible, "key": window.isKeyWindow, "active": NSApp.isActive])
            finish(code: 9)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                self.observeReopenSmokeWindow(
                    window, validation: validation, stage: stage, remaining: remaining - 1, completion: completion
                )
            }
        }
    }

    // 安全导航：主窗口只允许本机后端同源；外链交给系统默认浏览器，不在 WebView 内打开。
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard webView === self.webView, !quitting else { decisionHandler(.cancel); return }
        if case .loading = recovery.phase {
            decisionHandler(recovery.authorize(navigationAction.request, port: daemonPort,
                mainFrame: navigationAction.targetFrame?.isMainFrame == true) ? .allow : .cancel)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let allowedHosts = ["127.0.0.1", "localhost"]
        if url.scheme == "http", let host = url.host, allowedHosts.contains(host), url.port == daemonPort {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "http" || url.scheme == "https" {
            emit(["stage": "external-link", "url": url.absoluteString, "action": "open-in-default-browser"])
            NSWorkspace.shared.open(url)
        } else {
            emit(["stage": "blocked-navigation", "url": url.absoluteString, "scheme": url.scheme ?? ""])
        }
        decisionHandler(.cancel)
    }

    // On macOS the default WKUIDelegate response to a file input is Cancel.
    // Give WebKit a single user-selected file only while the initiating route
    // and verified window are still current. Guest pages never get this bridge.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let origin = frame.securityOrigin
        guard !parameters.allowsMultipleSelection, !parameters.allowsDirectories,
              frame.isMainFrame, origin.protocol == "http", origin.host == "127.0.0.1", origin.port == daemonPort,
              webView === self.webView, let url = webView.url,
              let purpose = ConsoleFilePurpose(page: url, port: daemonPort),
              let window, !windowClosed, window.isVisible, window.isKeyWindow, NSApp.isActive,
              !window.isMiniaturized, window.attachedSheet == nil, recovery.phase == .ready,
              verifiedDaemon != nil, !quitting, !stopInProgress, !directoryPickerInProgress,
              !eulaInProgress, !archiveSaveInProgress else { completionHandler(nil); return }

        let lifetime = pageLifetime
        let validator = ConsoleOpenValidator(purpose)
        let panel = NSOpenPanel()
        panel.title = purpose.title
        panel.message = purpose.hint
        panel.prompt = "选择文件"
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.resolvesAliases = false
        panel.allowedContentTypes = purpose.extensions.compactMap { UTType(filenameExtension: $0) }
        panel.allowsOtherFileTypes = false
        panel.delegate = validator
        directoryPickerInProgress = true
        panel.beginSheetModal(for: window) { [weak self, weak webView, validator] reply in
            defer { self?.directoryPickerInProgress = false }
            guard reply == .OK, let self, let webView, webView === self.webView,
                  self.window === window, !self.windowClosed, window.isVisible, !self.quitting,
                  !self.stopInProgress, self.recovery.phase == .ready, self.verifiedDaemon != nil,
                  let selected = validator.purpose.selectedFile(panel.urls, from: url,
                      current: webView.url, isCurrent: lifetime.isCurrent) else {
                completionHandler(nil)
                return
            }
            completionHandler([selected])
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard webView === self.webView, !quitting, recovery.phase == .ready else { return nil }
        if let url = navigationAction.request.url, url.scheme == "http" || url.scheme == "https" {
            emit(["stage": "external-link", "url": url.absoluteString, "action": "open-in-default-browser"])
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    private func finish(code: Int32) {
        if finished { return }
        finished = true
        watchdogItem?.cancel()
        emit(["stage": "shell-exit", "code": code])
        if isSmoke {
            // 仅测试夹具清理自己 spawn 的 daemon；不是用户停止服务路径。
            if daemonOwned && !smokeKeepDaemon && !smokeStopAndQuit && daemon?.isRunning == true { daemon?.terminate() }
            emit(["stage": "smoke-cleanup", "owned": daemonOwned, "keepDaemon": smokeKeepDaemon])
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { exit(code) }
        } else {
            if code == 8 || code == 3 {
                let alert = NSAlert()
                alert.messageText = "无法确认后台身份或版本"
                alert.informativeText = "请在原控制台检查服务状态。如果后台正在启动，请稍后重新打开应用。切换版本前请先在原控制台正常停止服务。"
                alert.runModal()
            }
            exit(code)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // 关闭窗口不退出、不停止 daemon；显式「退出应用」才结束界面进程。
        return false
    }

}

func authInjectionJS(token: String, port: Int) -> String {
    let data = try? JSONSerialization.data(withJSONObject: [token], options: [])
    let array = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
    let jsonToken = String(array.dropFirst().dropLast())
    return """
    (() => {
      if (location.origin !== 'http://127.0.0.1:\(port)' ||
          (location.pathname !== '/app' && !location.pathname.startsWith('/app/'))) return;
      const token = \(jsonToken);
      const originalFetch = window.fetch;
      window.fetch = function(input, init) {
        init = init || {};
        try {
          const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
          const url = new URL(raw, location.href);
          // A visitor may reach the standalone board by changing the hash
          // after the console loaded. Never lend it the host credential.
          const api = '/api/v1/';
          const path = url.pathname;
          const watch = api + 'watch/';
          const guest = path.startsWith(watch) && path !== watch + 'invitations' &&
                        !path.startsWith(watch + 'invitations/');
          const publicPage = location.hash === '#watch' || location.hash.startsWith('#get-pack') ||
                             location.hash.startsWith('#check-pack');
          if (url.origin === location.origin && !publicPage &&
              path.startsWith(api) && path !== api + 'auth/pair' && !guest) {
            const headers = new Headers(init.headers || (input && input.headers) || {});
            if (!headers.has('Authorization')) {
              headers.set('Authorization', 'Bearer ' + token);
              init = Object.assign({}, init, { headers });
            }
          }
        } catch (e) { /* 非 http(s) 或不合法 URL 不注入 */ }
        return originalFetch.call(this, input, init);
      };
    })();
    """
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    let shell = Shell()
    @MainActor private var updates: UpdatePanel?
    @MainActor private var installerOnly = false
    func applicationDidFinishLaunching(_ notification: Notification) {
        if let issue = shell.prepareBundledLaunch() {
            installerOnly = true
            updates = UpdatePanel(repair: issue)
            buildMenu()
            updates?.show()
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        shell.applicationDidFinishLaunching(notification)
        buildMenu()
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if installerOnly { updates?.show() }
        else { shell.restoreMainWindow(sender) }
        return false
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        installerOnly
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        shell.finishTransferBeforeQuitting(installer: updates?.prepareToQuit())
    }

    @MainActor private func buildMenu() {
        let mainMenu = NSMenu()
        func group(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title: title)
            item.submenu = menu
            mainMenu.addItem(item)
            return menu
        }
        let app = group("方屿 BlockIsle")
        app.addItem(withTitle: "关于方屿 BlockIsle", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(withTitle: installerOnly ? "显示安装助手" : "检查更新…",
                    action: #selector(checkForUpdates), keyEquivalent: "").target = self
        app.addItem(.separator())
        app.addItem(withTitle: "隐藏方屿", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = app.addItem(withTitle: "隐藏其他应用", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: installerOnly ? "退出安装助手" : "退出界面（服务继续运行）",
                    action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        if !installerOnly {
            app.addItem(withTitle: "停止服务并退出", action: #selector(stopServiceAndQuit), keyEquivalent: "").target = self
        }

        let edit = group("编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        if !installerOnly { mainMenu.addItem(shell.makeInstanceMenu()) }

        let window = group("窗口")
        if !installerOnly {
            let startup = NSMenu(title: "启动时打开")
            for view in LaunchView.allCases {
                let row = startup.addItem(withTitle: view.title, action: #selector(Shell.chooseLaunchView(_:)), keyEquivalent: "")
                row.tag = view.rawValue
                row.target = shell
            }
            window.addItem(withTitle: startup.title, action: nil, keyEquivalent: "").submenu = startup
            let glance = window.addItem(withTitle: "切换到轻量看板…", action: #selector(Shell.toggleGlance(_:)), keyEquivalent: "")
            glance.target = shell
            window.addItem(withTitle: "收起到菜单栏…", action: #selector(Shell.foldIntoMenu(_:)), keyEquivalent: "").target = shell
            let idle = window.addItem(withTitle: "关闭空闲实例列表 30 秒后收起到菜单栏", action: #selector(Shell.toggleIdleRelease(_:)), keyEquivalent: "")
            idle.target = shell
            idle.toolTip = "下次关闭默认实例列表后释放页面。最小化、其他页面和未保存的编辑会保留，后台服务继续运行。"
            window.addItem(withTitle: "在菜单栏显示方屿", action: #selector(Shell.toggleStatusMenu(_:)), keyEquivalent: "").target = shell
            window.addItem(withTitle: "在菜单栏显示下载速度", action: #selector(Shell.toggleDownloadRate), keyEquivalent: "").target = shell
            window.addItem(.separator())
        }
        window.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = window
        let help = group("帮助")
        help.addItem(withTitle: "使用指南", action: #selector(showGuide), keyEquivalent: "").target = self
        help.addItem(withTitle: "反馈问题…", action: #selector(showIssues), keyEquivalent: "").target = self
        NSApp.helpMenu = help
        NSApp.mainMenu = mainMenu
    }

    private func visitProject(_ path: String) {
        // Only explicit menu clicks open these fixed public destinations.
        guard let url = URL(string: "https://github.com/JuuWaii/mc_servers_tools" + path) else { return }
        NSWorkspace.shared.open(url)
    }
    @objc private func showGuide() { visitProject("#readme") }
    @objc private func showIssues() { visitProject("/issues") }
    @MainActor @objc private func checkForUpdates() {
        if updates == nil { updates = UpdatePanel() }
        updates?.show()
    }

    @MainActor @objc private func stopServiceAndQuit() {
        guard !installerOnly else { return }
        shell.requestStopAndQuit()
    }
}

@main
enum BlockIsleDesktop {
    @MainActor static func main() {
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        let delegate = AppDelegate()
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }
}

// Snapshot the directory selected in NSOpenPanel. Descriptor-relative opens keep
// child lookups inside directory handles even if the source is renamed during a copy.
private struct DirectorySelectionError: Error {}

private func stageImportDirectory(_ source: URL, cancelled: () -> Bool = { false }) throws -> String {
    guard !cancelled() else { throw DirectorySelectionError() }
    let manager = FileManager.default
    let id = UUID().uuidString.lowercased()
    let root = URL(fileURLWithPath: runtimeDir, isDirectory: true)
        .resolvingSymlinksInPath().appendingPathComponent("desktop-imports", isDirectory: true)
    let normalizedSource = source.resolvingSymlinksInPath().standardizedFileURL.path
    if normalizedSource == "/" || root.path == normalizedSource || root.path.hasPrefix(normalizedSource + "/") {
        throw DirectorySelectionError()
    }
    let sourceFD = open(source.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard sourceFD >= 0 else { throw DirectorySelectionError() }
    defer { close(sourceFD) }
    if mkdir(root.path, 0o700) != 0 && errno != EEXIST { throw DirectorySelectionError() }
    var rootInfo = stat()
    guard lstat(root.path, &rootInfo) == 0, (rootInfo.st_mode & S_IFMT) == S_IFDIR,
          rootInfo.st_uid == geteuid(), (rootInfo.st_mode & 0o777) == 0o700,
          try manager.contentsOfDirectory(atPath: root.path).count < 4 else { throw DirectorySelectionError() }

    let stage = root.appendingPathComponent(id, isDirectory: true)
    guard mkdir(stage.path, 0o700) == 0 else { throw DirectorySelectionError() }
    var completed = false
    defer { if !completed { try? manager.removeItem(at: stage) } }
    var entries = 0
    var bytes: Int64 = 0
    let disk = try stage.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity ?? 0
    let budget = min(Int64(4) << 30, Int64(disk) - (256 << 20))

    func copyFile(_ input: Int32, _ target: URL, _ size: Int64) throws {
        let output = open(target.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard output >= 0 else { throw DirectorySelectionError() }
        defer { close(output) }
        var buffer = [UInt8](repeating: 0, count: 128 * 1024)
        var copied: Int64 = 0
        try buffer.withUnsafeMutableBytes { buffer in
            guard let base = buffer.baseAddress else { throw DirectorySelectionError() }
            while true {
                guard !cancelled() else { throw DirectorySelectionError() }
                let n = read(input, base, buffer.count)
                if n < 0 && errno == EINTR { continue }
                if n == 0 { break }
                guard n > 0, Int64(n) <= size - copied else { throw DirectorySelectionError() }
                var offset = 0
                while offset < n {
                    let written = write(output, base.advanced(by: offset), n - offset)
                    if written < 0 && errno == EINTR { continue }
                    guard written > 0 else { throw DirectorySelectionError() }
                    offset += written
                }
                copied += Int64(n)
            }
        }
        guard copied == size else { throw DirectorySelectionError() }
    }

    func visit(_ fd: Int32, _ target: URL, depth: Int) throws {
        guard depth <= 64 else { throw DirectorySelectionError() }
        let scanFD = dup(fd)
        guard scanFD >= 0 else { throw DirectorySelectionError() }
        guard let dir = fdopendir(scanFD) else { close(scanFD); throw DirectorySelectionError() }
        defer { closedir(dir) }
        while true {
            errno = 0
            guard !cancelled() else { throw DirectorySelectionError() }
            guard let entry = readdir(dir) else {
                if errno != 0 { throw DirectorySelectionError() }
                break
            }
            let name = withUnsafeBytes(of: &entry.pointee.d_name) {
                String(validatingUTF8: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
            }
            guard let name else { throw DirectorySelectionError() }
            if name == "." || name == ".." || name == ".DS_Store" { continue }
            entries += 1
            guard entries <= 20_000 else { throw DirectorySelectionError() }
            var info = stat()
            guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw DirectorySelectionError() }
            let kind = info.st_mode & S_IFMT
            guard kind == S_IFDIR || (kind == S_IFREG && info.st_nlink == 1) else { throw DirectorySelectionError() }
            let child = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | (kind == S_IFDIR ? O_DIRECTORY : 0))
            guard child >= 0 else { throw DirectorySelectionError() }
            defer { close(child) }
            var opened = stat()
            guard fstat(child, &opened) == 0, opened.st_dev == info.st_dev, opened.st_ino == info.st_ino,
                  (opened.st_mode & S_IFMT) == kind else { throw DirectorySelectionError() }
            let next = target.appendingPathComponent(name, isDirectory: kind == S_IFDIR)
            if kind == S_IFDIR {
                guard mkdir(next.path, 0o700) == 0 else { throw DirectorySelectionError() }
                try visit(child, next, depth: depth + 1)
            } else {
                let size = Int64(opened.st_size)
                guard opened.st_nlink == 1, size >= 0, size <= 512 << 20, size <= budget - bytes else { throw DirectorySelectionError() }
                try copyFile(child, next, size)
                var copied = stat()
                guard fstat(child, &copied) == 0, copied.st_size == opened.st_size,
                      copied.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec,
                      copied.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec,
                      copied.st_ctimespec.tv_sec == opened.st_ctimespec.tv_sec,
                      copied.st_ctimespec.tv_nsec == opened.st_ctimespec.tv_nsec else { throw DirectorySelectionError() }
                bytes += size
            }
        }
    }

    try visit(sourceFD, stage, depth: 0)
    completed = true
    return id
}
