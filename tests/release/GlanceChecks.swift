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
        print("Glance bounds and formatting passed")
    }
}
