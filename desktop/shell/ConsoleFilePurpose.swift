import Foundation
import Darwin

/// Only the console’s client pack and backup readers need a file URL.
/// The page never supplies a path. The two readers validate the bytes again.
enum ConsoleFilePurpose: Equatable {
    case previousClient
    case worldBackup

    init?(page: URL, port: Int) {
        guard (1...65535).contains(port), page.scheme == "http", page.host == "127.0.0.1",
              page.port == port, page.user == nil, page.password == nil, page.query == nil,
              page.path == "/app" || page.path == "/app/", let fragment = page.fragment else { return nil }
        let path = fragment.split(separator: "/", omittingEmptySubsequences: false)
        guard (3...5).contains(path.count), path[0].isEmpty, path[1] == "instance",
              UUID(uuidString: String(path[2])) != nil else { return nil }
        if path.count == 4 && path[3] == "archive" {
            self = .worldBackup
        } else if path.count == 3 || (path[3] == "overview" &&
            (path.count == 4 || ["prepare", "core", "java", "client"].contains(path[4]))) {
            self = .previousClient
        } else { return nil }
    }

    var title: String {
        self == .previousClient ? "选择旧客户端包" : "选择世界备份"
    }

    var hint: String {
        self == .previousClient
            ? "选择方屿导出的 .mrpack（最大 4 MiB）或玩家套件 ZIP（最大 8 MiB）。在本机读取。"
            : "选择方屿导出的 .tar.gz，最大 2 GiB。回到存档页后，点击「导入备份」才会导入。"
    }

    var extensions: [String] {
        self == .previousClient ? ["mrpack", "zip"] : ["gz", "tgz"]
    }

    enum InvalidFile: LocalizedError {
        case type, unreadable, empty, tooLarge(String)
        var errorDescription: String? {
            switch self {
            case .type: return "文件类型不匹配，请选择提示中的文件。"
            case .unreadable: return "请选择可读取的普通文件，文件夹和符号链接不可用。"
            case .empty: return "所选文件是空文件。请检查导出是否完成。"
            case .tooLarge(let limit): return "文件超过 \(limit)，请选择其他文件。"
            }
        }
    }

    func selectedFile(_ urls: [URL]?, from route: URL, current: URL?, isCurrent: Bool) -> URL? {
        guard isCurrent, current == route, let urls, urls.count == 1, let selected = urls.first,
              (try? validate(selected)) != nil else { return nil }
        return selected
    }

    func validate(_ url: URL) throws {
        guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
              !url.hasDirectoryPath, url.query == nil, url.fragment == nil,
              extensions.contains(url.pathExtension.lowercased()) else { throw InvalidFile.type }
        var original = stat()
        guard lstat(url.path, &original) == 0, (original.st_mode & S_IFMT) == S_IFREG else {
            throw InvalidFile.unreadable
        }
        let fd = open(url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw InvalidFile.unreadable }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_ino == original.st_ino, info.st_dev == original.st_dev else { throw InvalidFile.unreadable }
        guard info.st_size > 0 else { throw InvalidFile.empty }
        switch self {
        case .previousClient:
            let kit = url.pathExtension.lowercased() == "zip"
            guard info.st_size <= (kit ? 8_388_608 : 4_194_304) else {
                throw InvalidFile.tooLarge(kit ? "8 MiB" : "4 MiB")
            }
        case .worldBackup where info.st_size > 2_147_483_648: throw InvalidFile.tooLarge("2 GiB")
        default: break
        }
    }
}

/// Only public version IDs may accompany a checked client export. The shell
/// constructs the request itself and never receives an old archive or its path.
struct ClientVersionReference {
    let body: Data

    init?(_ value: String) {
        guard (8 ... 512 * 9 - 1).contains(value.utf8.count) else { return nil }
        let ids = value.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
        guard ids.count <= 512, ids.allSatisfy({ id in
            id.utf8.count == 8 && id.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
            }
        }), Set(ids).count == ids.count,
        let json = try? JSONSerialization.data(withJSONObject: ["versions": ids]) else { return nil }
        body = json
    }

    func apply(to request: inout URLRequest) {
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
}
