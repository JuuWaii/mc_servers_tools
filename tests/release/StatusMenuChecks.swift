import AppKit

@main struct StatusMenuChecks {
    @MainActor static func main() {
        // A fresh process must observe the choice, without arguments
        // overriding it or touching the user's real preference domain.
        if CommandLine.arguments.count == 3 {
            let key = UUID(uuidString: CommandLine.arguments[1])!
            let prefs = UserDefaults(suiteName: "island-check-" + key.uuidString)!
            precondition(LaunchView.current(in: prefs).rawValue == Int(CommandLine.arguments[2]))
            return
        }
        let key = UUID().uuidString
        let suite = "island-check-" + key
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        func restart(_ expected: LaunchView) {
            precondition(prefs.synchronize())
            let check = Process()
            check.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            check.arguments = [key, String(expected.rawValue)]
            try! check.run()
            check.waitUntilExit()
            precondition(check.terminationReason == .exit && check.terminationStatus == 0)
        }
        precondition(LaunchView.current(in: prefs) == .console)
        prefs.set(true, forKey: "BlockIsleOpenGlance")
        precondition(LaunchView.current(in: prefs) == .glance)
        restart(.glance)
        LaunchView.menu.select(in: prefs)
        restart(.menu)
        let reopened = UserDefaults(suiteName: suite)!
        precondition(LaunchView.current(in: reopened) == .menu && reopened.bool(forKey: LaunchView.menuVisible))
        precondition(!reopened.bool(forKey: "BlockIsleOpenGlance"))
        LaunchView.setMenuVisible(false, in: prefs)
        restart(.console)
        precondition(LaunchView.current(in: reopened) == .console)
        LaunchView.setMenuVisible(true, in: prefs)
        precondition(LaunchView.current(in: reopened) == .console)
        LaunchView.glance.select(in: prefs)
        precondition(LaunchView.current(in: reopened) == .glance && reopened.bool(forKey: LaunchView.menuVisible))
        LaunchView.console.select(in: prefs)
        precondition(LaunchView.current(in: reopened) == .console && reopened.bool(forKey: LaunchView.menuVisible))
        _ = NSApplication.shared
        let status = IslandStatusMenu()
        let menu = status.testMenu
        let base = menu.items.map(\.title)
        var requests: [(GlanceSnapshot?) -> Void] = []
        status.read = { requests.append($0) }
        status.install(hidden: true)
        status.install(hidden: true)
        precondition(status.installed && requests.isEmpty)
        status.menuWillOpen(menu)
        precondition(requests.count == 1)
        status.menuDidClose(menu)
        precondition(menu.items.map(\.title) == base)
        status.menuWillOpen(menu)
        requests[0](nil)
        precondition(menu.items.last?.title == "正在读取本机状态…")
        let now = Date()
        let data: [String: Any] = [
            "ok": true, "total": 1, "sampledAtMs": Int64(now.timeIntervalSince1970 * 1000),
            "items": [["name": "南岛", "core": "vanilla", "mcVersion": "1.21.4", "state": "running", "playersOnline": 0]],
            "countdowns": [["index": 0, "action": "restart", "state": "waiting", "remainingSeconds": 60]],
            "downloads": ["active": 1, "waiting": 2, "processing": 0, "paused": 3, "bytesPerSecond": 2048]
        ]
        let snap = GlanceSnapshot.decode(data, now: now)!
        requests[1](snap)
        let titles = menu.items.map(\.title)
        precondition(titles.starts(with: base) && titles.contains(snap.menuRows[0]))
        precondition(titles.contains("合计速度  2.0 KiB/s"))
        precondition(menu.items.dropFirst(base.count).allSatisfy { $0.action == nil && !$0.isEnabled })
        status.menuDidClose(menu)
        precondition(menu.items.map(\.title) == base)
        status.menuWillOpen(menu)
        requests[2](nil)
        precondition(menu.items.last?.title.contains("无法核实") == true && !menu.items.map(\.title).contains(snap.menuRows[0]))
        status.menuDidClose(menu)
        status.menuWillOpen(menu)
        status.uninstall()
        requests[3](snap)
        precondition(!status.installed && menu.items.map(\.title) == base)
        print("Status menu lifetime passed")
    }
}
