import Foundation
import Darwin

@main struct ConsoleFileChecks {
    static func main() throws {
        let id = UUID().uuidString.lowercased()
        let root = "http://127.0.0.1:13131/app/#/instance/\(id)"
        let client = URL(string: root + "/overview/client")!
        let archives = URL(string: root + "/archive")!
        func purpose(_ address: String) -> ConsoleFilePurpose? {
            ConsoleFilePurpose(page: URL(string: address)!, port: 13131)
        }
        for suffix in ["", "/overview", "/overview/prepare", "/overview/client", "/overview/core", "/overview/java"] {
            precondition(purpose(root + suffix) == .previousClient)
        }
        precondition(purpose(archives.absoluteString) == .worldBackup)
        for suffix in ["/components", "/archive/more", "/overview/", "/overview/client/other", "/config", "/console", "/overview?x"] {
            precondition(purpose(root + suffix) == nil)
        }
        for (from, replacement) in [("13131/", "13130/"), ("127.0.0.1", "localhost"), ("127.0.0.1", "user@127.0.0.1"),
                                    ("http:", "https:"), ("app/", "app/?file"), ("app/", "app/extra/"), ("instance/", "watch/"),
                                    (id, "bad"), (id, "file%2Fname"), ("127.0.0.1", "10.20.1.4")] {
            precondition(purpose(root.replacingOccurrences(of: from, with: replacement)) == nil)
        }
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let fm = FileManager.default
        try fm.createDirectory(at: temp, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: temp) }
        let pack = temp.appendingPathComponent("玩家客户端.MRPACK")
        let kit = temp.appendingPathComponent("上个版本.ZiP")
        let kitLink = temp.appendingPathComponent("linked.zip")
        let backup = temp.appendingPathComponent("世界.tar.gz")
        let empty = temp.appendingPathComponent("blank.mrpack")
        let linked = temp.appendingPathComponent("linked.mrpack")
        let pipe = temp.appendingPathComponent("pipe.mrpack")
        let folder = temp.appendingPathComponent("folder.mrpack")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        try Data().write(to: empty)
        try Data([1]).write(to: pack)
        try Data([3]).write(to: kit)
        try fm.createSymbolicLink(at: kitLink, withDestinationURL: kit)
        try Data([2]).write(to: backup)
        try fm.createSymbolicLink(at: linked, withDestinationURL: pack)
        precondition(mkfifo(pipe.path, 0o600) == 0)
        let reader = ConsoleFilePurpose.previousClient
        let world = ConsoleFilePurpose.worldBackup
        func selection(_ urls: [URL]?, _ current: URL? = client, _ alive: Bool = true) -> URL? {
            reader.selectedFile(urls, from: client, current: current, isCurrent: alive)
        }
        precondition(selection([pack]) == pack)
        precondition(selection([kit]) == kit && selection([pack, kit]) == nil)
        precondition(selection([kit], archives) == nil && selection([kit], client, false) == nil)
        precondition(world.selectedFile([kit], from: archives, current: archives, isCurrent: true) == nil)
        precondition(world.selectedFile([backup], from: archives, current: archives, isCurrent: true) == backup)
        precondition(world.selectedFile([pack], from: archives, current: archives, isCurrent: true) == nil)
        precondition(selection(nil) == nil && selection([]) == nil && selection([pack, pack]) == nil)
        precondition(selection([pack], nil) == nil && selection([pack], archives) == nil && selection([pack], client, false) == nil)
        precondition(selection([pack], URL(string: client.absoluteString.replacingOccurrences(of: id, with: UUID().uuidString))) == nil)
        for wrong in [linked, kitLink, empty, folder, pipe, backup, temp.appendingPathComponent("missing.mrpack"),
                      URL(string: "file://remote/dir/file.mrpack")!, URL(string: "https://example.invalid/file.mrpack")!] {
            precondition(selection([wrong]) == nil)
        }
        for (url, purpose, size) in [(pack, reader, 4_194_304), (kit, reader, 8_388_608), (backup, world, 2_147_483_648)] {
            let file = try FileHandle(forWritingTo: url)
            defer { try? file.close() }
            try file.truncate(atOffset: UInt64(size))
            try purpose.validate(url)
            try file.truncate(atOffset: UInt64(size + 1))
            do { try purpose.validate(url); preconditionFailure("oversized file accepted") }
            catch ConsoleFilePurpose.InvalidFile.tooLarge { }
        }
        let ids = (0..<512).map { String(format: "A%07d", $0) }
        let joined = ids.joined(separator: ",")
        let versions = ClientVersionReference(joined)!
        var message = URLRequest(url: URL(string: "http://127.0.0.1:13131/")!)
        message.setValue("\"ready\"", forHTTPHeaderField: "If-Match")
        versions.apply(to: &message)
        let payload = try JSONSerialization.jsonObject(with: message.httpBody!) as! [String: [String]]
        precondition(payload == ["versions": ids])
        precondition(message.httpMethod == "POST")
        precondition(message.value(forHTTPHeaderField: "Content-Type") == "application/json")
        precondition(message.value(forHTTPHeaderField: "If-Match") == "\"ready\"")
        for bad in ["", "bCdef012,", "bCdef012,,zZ000001", "Abc12345,Abc12345", "x/y?token",
                    "0123456+", "中文ab", "1234567\n", joined + ",X0000000"] {
            precondition(ClientVersionReference(bad) == nil)
        }
        print("Native file selection checks passed")
    }
}
