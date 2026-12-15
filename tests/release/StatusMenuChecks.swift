import AppKit

@main struct StatusMenuChecks {
    @MainActor static func main() {
        // A fresh process must observe the choice, without arguments
        // overriding it or touching the user's real preference domain.
        if CommandLine.arguments.count == 5 {
            let key = UUID(uuidString: CommandLine.arguments[1])!
            let prefs = UserDefaults(suiteName: "island-check-" + key.uuidString)!
            precondition(LaunchView.current(in: prefs).rawValue == Int(CommandLine.arguments[2]))
            precondition(prefs.bool(forKey: LaunchView.downloadRate) == (CommandLine.arguments[3] == "on"))
            precondition(prefs.bool(forKey: LaunchView.releaseIdle) == (CommandLine.arguments[4] == "on"))
            return
        }
        let key = UUID().uuidString
        let suite = "island-check-" + key
        let prefs = UserDefaults(suiteName: suite)!
        defer { prefs.removePersistentDomain(forName: suite) }
        func restart(_ expected: LaunchView, rate: Bool = false, idle: Bool = false) {
            precondition(prefs.synchronize())
            let check = Process()
            check.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            check.arguments = [key, String(expected.rawValue), rate ? "on" : "off", idle ? "on" : "off"]
            try! check.run()
            check.waitUntilExit()
            precondition(check.terminationReason == .exit && check.terminationStatus == 0)
        }
        precondition(LaunchView.current(in: prefs) == .console)
        precondition(!prefs.bool(forKey: LaunchView.releaseIdle))
        prefs.set(true, forKey: LaunchView.releaseIdle)
        restart(.console, idle: true)
        precondition(!prefs.bool(forKey: LaunchView.menuVisible))
        prefs.set(false, forKey: LaunchView.releaseIdle)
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
        LaunchView.setDownloadRate(true, in: prefs)
        restart(.console, rate: true)
        precondition(prefs.bool(forKey: LaunchView.menuVisible))
        LaunchView.menu.select(in: prefs)
        restart(.menu, rate: true)
        LaunchView.setDownloadRate(false, in: prefs)
        restart(.menu)
        LaunchView.setDownloadRate(true, in: prefs)
        LaunchView.setMenuVisible(false, in: prefs)
        restart(.console)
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
        var polls: [(GlanceSnapshot.Downloads?) -> Void] = []
        status.readDownloads = { polls.append($0) }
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
            "downloads": ["active": 1, "waiting": 2, "processing": 0, "paused": 3, "bytesPerSecond": 2048,
                          "progress": ["scope": "file", "receivedBytes": 1024, "totalBytes": 2048]] as [String: Any]
        ]
        let snap = GlanceSnapshot.decode(data, now: now)!
        requests[1](snap)
        let titles = menu.items.map(\.title)
        precondition(titles.starts(with: base) && titles.contains(snap.menuRows[0]))
        precondition(titles.contains("合计速度  2.0 KiB/s"))
        precondition(titles.contains("文件已接收 50%  ·  1.0 KiB / 2.0 KiB"))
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
        precondition(polls.isEmpty && !status.hasTimer)
        status.install(hidden: true)
        status.displayRate(true)
        status.testTick()
        precondition(polls.count == 1 && !status.hasTimer)
        polls[0](snap.downloads)
        precondition(status.testTitle == "2.0 KiB/s" && status.testHint?.contains("已接收 50%") == true && status.hasTimer)
        status.testTick()
        status.testEvent(NSWorkspace.screensDidSleepNotification)
        status.testEvent(NSWorkspace.willSleepNotification)
        polls[1](snap.downloads)
        status.testEvent(NSWorkspace.didWakeNotification)
        precondition(status.testTitle == "" && !status.hasTimer && polls.count == 2)
        status.testEvent(NSWorkspace.screensDidWakeNotification)
        polls[2](nil)
        precondition(status.testTitle == "" && status.hasTimer)
        status.testTick()
        status.displayRate(false)
        status.displayRate(true)
        polls[3](snap.downloads)
        precondition(status.testTitle == "" && !status.hasTimer)
        polls[4](snap.downloads)
        precondition(status.testTitle == "2.0 KiB/s")
        status.testTick()
        status.uninstall()
        polls[5](snap.downloads)
        precondition(!status.showsRate && !status.hasTimer && status.testTitle == nil)
        precondition(requests.count == 4)

        let live = IslandStatusMenu()
        live.install(hidden: true)
        var times: [Date] = []
        live.readDownloads = { done in
            times.append(Date())
            done(snap.downloads)
        }
        live.displayRate(true)
        let deadline = Date().addingTimeInterval(5)
        while times.count < 2 && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        live.uninstall()
        precondition(times.count == 2 && times[1].timeIntervalSince(times[0]) >= 1.9 && !live.hasTimer)

        let panel = GlanceView()
        let host = NSWindow(contentRect: panel.bounds, styleMask: [.titled], backing: .buffered, defer: true)
        host.contentView = panel
        let originalHeight = panel.bounds.height
        panel.display(snap, animate: false)
        panel.layoutSubtreeIfNeeded()
        precondition(panel.bounds.height == originalHeight + 56)
        func meters(_ view: NSView) -> [NSProgressIndicator] {
            if let bar = view as? NSProgressIndicator { return [bar] }
            return view.subviews.flatMap(meters)
        }
        precondition(meters(panel).first?.doubleValue == 0.5)
        var two = data
        two["downloads"] = ["active": 2, "waiting": 2, "processing": 0, "paused": 3, "bytesPerSecond": 2048]
        panel.display(GlanceSnapshot.decode(two, now: now), animate: false)
        precondition(panel.bounds.height == originalHeight + 30)
        panel.display(nil, animate: false)
        precondition(panel.bounds.height == originalHeight)
        // A selection is bound to the typed ID supplied with its snapshot.
        // Same names and identical status text can mask a change in row order.
        let first = UUID(), second = UUID()
        func linked(_ id: UUID) -> GlanceSnapshot {
            var fixture = data
            fixture["instanceIds"] = [id.uuidString.lowercased()]
            return GlanceSnapshot.decode(fixture, now: now)!
        }
        var visits: [IslandDestination] = []
        let linkedMenu = IslandStatusMenu()
        linkedMenu.install(hidden: true)
        linkedMenu.visit = { visits.append($0) }
        linkedMenu.read = { done in done(linked(first)) }
        let m = linkedMenu.testMenu
        linkedMenu.menuWillOpen(m)
        let current = m.items.first(where: { $0.title == snap.menuRows[0] })!
        precondition(current.isEnabled && current.action != nil && current.toolTip!.contains("打开实例概览"))
        precondition(!current.title.contains(first.uuidString) && !current.toolTip!.contains(first.uuidString))
        m.performActionForItem(at: m.index(of: current))
        m.performActionForItem(at: m.indexOfItem(withTitle: snap.downloads!.summary))
        m.performActionForItem(at: m.indexOfItem(withTitle: snap.downloads!.progress!.caption))
        precondition(visits == [.instance(first), .downloads, .downloads])
        linkedMenu.menuDidClose(m)
        precondition(m.items.map(\.title) == base)
        linkedMenu.uninstall()
        _ = NSApp.sendAction(current.action!, to: current.target, from: current)
        precondition(visits.count == 3)
        func buttons(_ view: NSView) -> [NSButton] {
            if let button = view as? NSButton { return [button] }
            return view.subviews.flatMap(buttons)
        }
        panel.onVisit = { visits.append($0) }
        panel.display(linked(first), animate: false)
        let old = buttons(panel).first { $0.title == "南岛" }!
        old.performClick(nil)
        panel.display(linked(second), animate: false)
        old.performClick(nil)
        let new = buttons(panel).first { $0.title == "南岛" }!
        precondition(old !== new)
        new.performClick(nil)
        let download = buttons(panel).first { $0.title == "下载中心" }!
        precondition(!download.isHidden)
        download.performClick(nil)
        precondition(visits == [.instance(first), .downloads, .downloads, .instance(first), .instance(second), .downloads])
        panel.display(nil, animate: false)
        precondition(download.isHidden)
        new.performClick(nil)
        download.performClick(nil)
        precondition(visits.count == 6)
        print("Status menu lifetime passed")
    }
}
