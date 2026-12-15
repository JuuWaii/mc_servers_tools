import Foundation

@main struct GlanceChecks {
    static func main() {
        let now = Date(timeIntervalSince1970: 1_723_333_120)
        let stamp = Int64(now.timeIntervalSince1970 * 1000)
        let row: [String: Any] = [
            "name": "试验岛", "state": "running", "core": "paper", "mcVersion": "1.21.4",
            "playersOnline": 0, "playersMax": 24, "uptimeSeconds": 59, "tps": NSNull()
        ]
        func request(_ changes: [String: Any] = [:], rowUpdates: [String: Any] = [:]) -> GlanceSnapshot? {
            let updated = row.merging(rowUpdates) { _, new in new }
            let reply: [String: Any] = ["ok": true, "daemonPid": 123, "sampledAtMs": stamp, "total": 1, "items": [updated]]
            return GlanceSnapshot.decode(reply.merging(changes) { _, new in new }, now: now)
        }
        let snapshot = request()!
        precondition(snapshot.menuRows == ["试验岛  ·  运行中  ·  在线 0 / 24"])
        precondition(request(rowUpdates: ["state": "stopped"])?.menuRows == ["试验岛  ·  已停止"])
        let first = "01a2651a-01a2-7df0-8ea1-f115f5e622ab"
        let second = UUID().uuidString.lowercased()
        let linked = request(["instanceIds": [first]])!
        let target = IslandDestination.instance(UUID(uuidString: first)!)
        precondition(snapshot.destination(at: 0) == nil && linked.destination(at: 0) == target)
        precondition(linked.destination(at: 1) == nil && linked.destination(at: -1) == nil)
        precondition(linked.menuRows == snapshot.menuRows && target.fragment == "#/instance/" + first + "/overview")
        precondition(IslandDestination.downloads.fragment == "#/transfers")
        let pair = request(["total": 2, "items": [row, row], "instanceIds": [first, second]])!
        let reversed = request(["total": 2, "items": [row, row], "instanceIds": [second, first]])!
        precondition(pair.menuRows == reversed.menuRows && !pair.sameDestinations(as: reversed))
        precondition(pair.destination(at: 1) == reversed.destination(at: 0))
        for bad: Any in [NSNull(), [], "invalid", [first], [first, first], [first, first.uppercased()],
                         [first, second + "/../tasks"], [first, second, first], [first, false] as [Any]] {
            let partial = request(["total": 2, "items": [row, row], "instanceIds": bad])!
            precondition(partial.destination(at: 0) == nil && partial.destination(at: 1) == nil)
        }
        let base = "http://127.0.0.1:12345/app/"
        for path in ["", "#/", "#/instances"] {
            precondition(LaunchView.isInstanceHome(URL(string: base + path)!, port: 12345))
            precondition(!LaunchView.isInstanceHome(URL(string: base + path)!, port: 12346))
        }
        for path in ["?pair=one", "#check-pack", "#/instance/" + first + "/config", "#/transfers",
                     "#/instances?new", "#/instances/", "#/%69nstances", "guide/", "#watch"] {
            precondition(!LaunchView.isInstanceHome(URL(string: base + path)!, port: 12345))
        }
        precondition(!LaunchView.isInstanceHome(URL(string: "http://localhost:12345/app/")!, port: 12345))
        for path in ["", "#/instances", "#/transfers", "#/instance/" + first + "/tasks"] {
            precondition(target.accepts(page: URL(string: base + path)!, port: 12345))
        }
        for path in ["?token=demo", "#check-pack", "#watch", "#get-pack", "BlockIsle-Mods.html", "#check-pack/file"] {
            precondition(!target.accepts(page: URL(string: base + path)!, port: 12345))
        }
        for page in ["https://127.0.0.1:12345/app/", "http://localhost:12345/app/", "http://127.0.0.1:12346/app/",
                     "http://example.test:12345/app/", "http://user@127.0.0.1:12345/app/", "file:///app/"] {
            precondition(!target.accepts(page: URL(string: page)!, port: 12345))
        }
        let longName = String(repeating: "岛", count: 60)
        let longRow = request(rowUpdates: ["name": longName])!
        precondition(longRow.items[0].name == longName && longRow.menuRows[0].contains("…  ·  运行中"))
        let restart: [String: Any] = ["index": 0, "state": "waiting", "action": "restart", "remainingSeconds": 1800]
        func patch(_ values: [String: Any]) -> [String: Any] { restart.merging(values) { _, new in new } }
        let pending = request(["countdowns": [restart]])!
        precondition(pending.plans[0]!.hasSuffix(" 重启") && pending.menuRows[0].hasSuffix(" 重启"))
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(secondsFromGMT: 0)!
        precondition(pending.countdowns[0].caption(at: 86_382_000, calendar: utc) == "约 00:29:42 重启")
        let stop = patch(["action": "stop", "state": "executing", "remainingSeconds": 0])
        precondition(request(["countdowns": [stop]])?.plans == [0: "正在停服"])
        precondition(request(["countdowns": [patch(["remainingSeconds": 0])]])?.plans == [0: "即将重启"])
        let multi = request(["total": 2, "items": [row, row], "countdowns": [patch(["index": 1]), stop]])!
        precondition(multi.menuRows[0].hasSuffix("正在停服") && multi.menuRows[1].hasSuffix(" 重启"))
        for bad: Any in [NSNull(), [], "bad", [restart, stop], [patch(["index": -1])], [patch(["index": 1])],
                         [patch(["remainingSeconds": 1801])], [patch(["remainingSeconds": -1])],
                         [patch(["remainingSeconds": 2.5])], [patch(["action": "destroy"])],
                         [patch(["state": "unknown"])], [patch(["state": "executing"])]] {
            let result = request(["countdowns": bad])!
            precondition(result.plans.isEmpty && result.menuRows == snapshot.menuRows)
        }
        precondition(snapshot.items[0].players == "0 / 24")
        precondition(snapshot.items[0].elapsed == "< 1 分")
        precondition(snapshot.items[0].detail == "paper · 1.21.4")
        precondition(request(rowUpdates: ["playersOnline": NSNull()])!.items[0].players == "—")
        precondition(request(rowUpdates: ["playersMax": NSNull()])!.items[0].players == "0")
        precondition(request(rowUpdates: ["state": "stopped"])!.items[0].players == "—")
        precondition(request(rowUpdates: ["state": "unknown"])!.items[0].elapsed == "—")
        precondition(request(rowUpdates: ["uptimeSeconds": 125])!.items[0].elapsed == "2 分")
        precondition(request(rowUpdates: ["uptimeSeconds": 54032])!.items[0].elapsed == "15 时 0 分")
        precondition(request(rowUpdates: ["uptimeSeconds": 456000])!.items[0].elapsed == "5 天 6 时")
        precondition(request(["total": 0, "items": []])!.items.isEmpty)
        precondition(request(["total": 1024, "items": Array(repeating: row, count: 8)])!.total == 1024)
        for changes: [String: Any] in [
            ["ok": false], ["total": -1], ["sampledAtMs": stamp - 16_001], ["sampledAtMs": stamp + 60_000],
            ["total": 3], ["total": 2, "items": []], ["total": 10, "items": Array(repeating: row, count: 9)]
        ] {
            precondition(request(changes) == nil)
        }
        for changes: [String: Any] in [
            ["playersOnline": -1], ["playersMax": -1], ["uptimeSeconds": -1], ["state": "OK"],
            ["core": "in\nvalid"], ["name": ""], ["name": String(repeating: "甲", count: 2048)]
        ] {
            precondition(request(rowUpdates: changes) == nil)
        }
        precondition(snapshot.downloads == nil)
        let active: [String:Any] = ["active": 2, "waiting": 4, "paused": 1, "processing": 0, "bytesPerSecond": 1_572_864]
        func transfers(_ updates: [String:Any] = [:]) -> GlanceSnapshot.Downloads? {
            request(["downloads": active.merging(updates) { _, new in new }])!.downloads
        }
        let current = transfers()!
        precondition(current.hasWork && current.summary == "下载中 2  ·  等待 4  ·  暂停 1")
        precondition(current.rate == "1.5 MiB/s")
        precondition(transfers(["bytesPerSecond": NSNull()])!.rate == "速度待测")
        precondition(transfers(["bytesPerSecond": 0])!.rate == "0 B/s")
        precondition(transfers(["bytesPerSecond": 1023])!.rate == "1023 B/s")
        precondition(transfers(["bytesPerSecond": 1024])!.rate == "1.0 KiB/s")
        precondition(transfers(["bytesPerSecond": 2_147_483_648])!.rate == "2.0 GiB/s")
        let quiet: [String:Any] = ["active": 0, "waiting": 0, "paused": 0, "processing": 0, "bytesPerSecond": NSNull()]
        precondition(!transfers(quiet)!.hasWork && transfers(quiet)!.rate.isEmpty)
        precondition(transfers(quiet.merging(["processing": 3]) { _, new in new })!.summary == "处理中 3")
        precondition(request(["downloads": "invalid"])!.downloads == nil)
        for field in ["active", "waiting", "processing", "paused"] {
            for value: Any in [-1, 1_000, "two", false, 1.5] {
                precondition(transfers([field: value]) == nil)
            }
        }
        for changes: [String:Any] in [["bytesPerSecond": -1], ["bytesPerSecond": 9_007_199_254_740_992], ["active": 0]] {
            precondition(transfers(changes) == nil)
        }
        let meter: [String: Any] = ["ok": true, "sampledAtMs": stamp, "downloads": active]
        func read(_ changes: [String: Any]) -> GlanceSnapshot.Downloads? {
            GlanceSnapshot.Downloads.decode(meter.merging(changes) { _, new in new }, now: now)
        }
        precondition(read([:]) == current && current.refreshAfter == 2)
        precondition(read(["downloads": quiet])?.refreshAfter == 15)
        precondition(transfers(["active": 0, "bytesPerSecond": NSNull()])?.refreshAfter == 5)
        for change: [String: Any] in [
            ["ok": 1], ["ok": false], ["sampledAtMs": stamp + 15_001], ["sampledAtMs": stamp - 15_001],
            ["downloads": [:]], ["downloads": active.merging(["processing": -1]) { _, new in new }]
        ] { precondition(read(change) == nil) }

        let part: [String: Any] = ["scope": "pack", "receivedBytes": 1_024, "totalBytes": 4_096]
        func single(_ changes: [String: Any]) -> GlanceSnapshot.Downloads.Progress? {
            transfers(["active": 1, "progress": part.merging(changes) { _, new in new }])!.progress
        }
        precondition(transfers(["progress": part])?.progress == nil)
        precondition(single([:])?.caption == "整合包已接收 25%  ·  1.0 KiB / 4.0 KiB")
        precondition(single([:])?.fraction == 0.25)
        precondition(single(["scope": "libraries", "receivedBytes": 1])?.caption.hasPrefix("加载器依赖已接收 <1%") == true)
        precondition(single(["scope": "file", "receivedBytes": 4_095])?.caption.hasPrefix("文件已接收 99%") == true)
        precondition(single(["receivedBytes": 9_007_199_254_740_991, "totalBytes": 9_007_199_254_740_991])?.fraction == 1)
        for change: [String: Any] in [
            ["totalBytes": 0], ["totalBytes": -1], ["totalBytes": 9_007_199_254_740_992],
            ["receivedBytes": 4_097], ["receivedBytes": -1], ["receivedBytes": false], ["scope": "unknown"]
        ] { precondition(single(change) == nil) }
        print("Glance bounds and formatting passed")
    }
}
