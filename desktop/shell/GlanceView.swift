import Foundation
#if canImport(AppKit) && !GLANCE_MODEL_TEST
import AppKit
#endif

/// Keep the two older preferences readable. A missing or hidden menu
/// always falls back to a window so there is a visible way into the app.
enum LaunchView: Int, CaseIterable {
    case console, glance, menu

    static let menuVisible = "BlockIsleShowStatusItem"
    private static let menuOnly = "BlockIsleOpenMenuOnly"
    private static let openGlance = "BlockIsleOpenGlance"

    var title: String {
        switch self {
        case .console: return "控制台"
        case .glance: return "轻量看板"
        case .menu: return "仅菜单栏，不打开窗口"
        }
    }

    static func current(in preferences: UserDefaults = .standard) -> Self {
        if preferences.bool(forKey: menuOnly) && preferences.bool(forKey: menuVisible) { return .menu }
        return preferences.bool(forKey: openGlance) ? .glance : .console
    }

    func select(in preferences: UserDefaults = .standard) {
        if self == .menu { preferences.set(true, forKey: Self.menuVisible) }
        preferences.set(self == .menu, forKey: Self.menuOnly)
        preferences.set(self == .glance, forKey: Self.openGlance)
    }

    static func setMenuVisible(_ visible: Bool, in preferences: UserDefaults = .standard) {
        if !visible { preferences.set(false, forKey: menuOnly) }
        preferences.set(visible, forKey: menuVisible)
    }
}

/// The desktop socket answers with an already-authorized, bounded projection.
/// No paths, ids, credentials or per-player records are retained in this model.
struct GlanceSnapshot: Decodable, Equatable {
    enum State: String, Decodable {
        case running, starting, stopping, stopped, unknown

        var title: String {
            switch self {
            case .running: return "运行中"
            case .starting: return "启动中"
            case .stopping: return "停止中"
            case .stopped: return "已停止"
            case .unknown: return "待确认"
            }
        }
    }

    struct Row: Decodable, Equatable {
        let name: String
        let core: String
        let mcVersion: String
        let state: State
        let playersOnline: Int?
        let playersMax: Int?
        let uptimeSeconds: Int?

        var players: String {
            guard state == .running, let count = playersOnline else { return "—" }
            guard let limit = playersMax else { return "\(count)" }
            return "\(count) / \(limit)"
        }

        var elapsed: String {
            guard state == .running, let seconds = uptimeSeconds else { return "—" }
            if seconds < 60 { return "< 1 分" }
            if seconds < 3600 { return "\(seconds / 60) 分" }
            if seconds < 86400 { return "\(seconds / 3600) 时 \(seconds % 3600 / 60) 分" }
            return "\(seconds / 86400) 天 \(seconds % 86400 / 3600) 时"
        }

        var detail: String {
            [core, mcVersion].filter { $0 != "unknown" }.joined(separator: " · ")
        }

        func looksLike(_ other: Row) -> Bool {
            name == other.name && detail == other.detail && state == other.state &&
                players == other.players && elapsed == other.elapsed
        }

        var isValid: Bool {
            let fields = [name, core, mcVersion]
            return fields.allSatisfy {
                !$0.isEmpty && $0.utf16.count <= 96 && $0.rangeOfCharacter(from: .controlCharacters) == nil
            } && [playersOnline, playersMax, uptimeSeconds].allSatisfy {
                $0.map { (0 ... Int(Int32.max)).contains($0) } ?? true
            }
        }
    }

    /// Counts and a recent aggregate rate from the already-authorized local
    /// transfer center. No task identities, filenames or links enter the view.
    struct Downloads: Decodable, Equatable {
        let active: Int
        let waiting: Int
        let paused: Int
        let processing: Int
        let bytesPerSecond: Int?

        var isValid: Bool {
            [active, waiting, paused, processing].allSatisfy { (0 ... 999).contains($0) } &&
                (bytesPerSecond.map { active > 0 && (0 ... 9_007_199_254_740_991).contains($0) } ?? true)
        }
        var hasWork: Bool { active + waiting + paused + processing > 0 }

        var summary: String {
            [(active, "下载中"), (waiting, "等待"), (paused, "暂停"), (processing, "处理中")]
                .compactMap { count, label in count > 0 ? "\(label) \(count)" : nil }
                .joined(separator: "  ·  ")
        }

        var rate: String {
            guard active > 0 else { return "" }
            guard let bytes = bytesPerSecond else { return "速度待测" }
            if bytes < 1024 { return "\(bytes) B/s" }
            var value = Double(bytes)
            var unit = "B/s"
            for next in ["KiB/s", "MiB/s", "GiB/s", "TiB/s", "PiB/s"] where value >= 1024 {
                value /= 1024
                unit = next
            }
            return String(format: "%.1f ", locale: Locale(identifier: "en_US_POSIX"), value) + unit
        }
    }

    struct Countdown: Decodable, Equatable {
        enum Action: String, Decodable { case restart, stop }
        enum Phase: String, Decodable { case waiting, executing }
        let index: Int
        let action: Action
        let state: Phase
        let remainingSeconds: Int

        func caption(at sampledAtMs: Int64, calendar: Calendar = .current) -> String {
            let verb = action == .restart ? "重启" : "停服"
            if state == .executing { return "正在" + verb }
            if remainingSeconds == 0 { return "即将" + verb }
            // A menu is a single sample. Show the projected time on the
            // wall clock rather than a countdown which would silently stop.
            let target = Date(timeIntervalSince1970: Double(sampledAtMs) / 1000 + Double(remainingSeconds))
            let clock = calendar.dateComponents([.hour, .minute, .second], from: target)
            return String(format: "约 %02d:%02d:%02d ", clock.hour ?? 0, clock.minute ?? 0, clock.second ?? 0) + verb
        }
    }

    var plans: [Int: String] {
        Dictionary(uniqueKeysWithValues: countdowns.map { ($0.index, $0.caption(at: sampledAtMs)) })
    }

    /// Bounded titles for a compact menu. Preserve zero, unavailable counts
    /// and the maintenance notices even when a display name is very long.
    var menuRows: [String] {
        let labels = plans
        return items.enumerated().map { index, row in
            let name = row.name.count > 22 ? String(row.name.prefix(21)) + "…" : row.name
            let players = row.state == .running ? "在线 " + row.players : nil
            return [name, row.state.title, players, labels[index]].compactMap { $0 }.joined(separator: "  ·  ")
        }
    }

    let sampledAtMs: Int64
    let total: Int
    let items: [Row]
    let downloads: Downloads?
    let countdowns: [Countdown]

    private enum CodingKeys: String, CodingKey { case sampledAtMs, total, items, downloads, countdowns }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        sampledAtMs = try fields.decode(Int64.self, forKey: .sampledAtMs)
        total = try fields.decode(Int.self, forKey: .total)
        items = try fields.decode([Row].self, forKey: .items)
        // A missing or unusable optional summary must not hide healthy servers.
        let value = try? fields.decode(Downloads.self, forKey: .downloads)
        downloads = value?.isValid == true ? value : nil
        let size = items.count
        if let plans = try? fields.decode([Countdown].self, forKey: .countdowns),
           (1...8).contains(plans.count), Set(plans.map(\.index)).count == plans.count,
           plans.allSatisfy({ (0..<size).contains($0.index) && (0...1800).contains($0.remainingSeconds) &&
               ($0.state == .waiting || $0.remainingSeconds == 0) }) {
            countdowns = plans
        } else {
            countdowns = []
        }
    }

    static func decode(_ response: [String: Any], now: Date = Date()) -> Self? {
        guard response["ok"] as? Bool == true,
              let data = try? JSONSerialization.data(withJSONObject: response),
              let snapshot = try? JSONDecoder().decode(Self.self, from: data),
              abs(Double(snapshot.sampledAtMs) - now.timeIntervalSince1970 * 1000) <= 15_000,
              snapshot.total >= 0, snapshot.items.count == min(snapshot.total, 8),
              snapshot.items.allSatisfy(\.isValid) else { return nil }
        return snapshot
    }
}

#if canImport(AppKit) && !GLANCE_MODEL_TEST
/// One read on open, no timer, web view, player data or server controls.
/// The two interactive rows stay in place while the reply is in flight.
@MainActor
final class IslandStatusMenu: NSObject, NSMenuDelegate {
    private let menu = NSMenu()
    #if STATUS_MENU_TEST
    var testMenu: NSMenu { menu }
    #endif
    private var item: NSStatusItem?
    private var attempt: UUID?
    private var fixedRows = 0
    var read: ((@escaping (GlanceSnapshot?) -> Void) -> Void)?
    var restore: (() -> Void)?
    var remove: (() -> Void)?
    var installed: Bool { item != nil }

    override init() {
        super.init()
        menu.autoenablesItems = false
        menu.addItem(withTitle: "打开方屿", action: #selector(openWindow), keyEquivalent: "").target = self
        menu.addItem(withTitle: "从菜单栏移除", action: #selector(removeItem), keyEquivalent: "").target = self
        menu.addItem(.separator())
        fixedRows = menu.numberOfItems
        menu.delegate = self
    }

    func install(hidden: Bool = false) {
        guard item == nil else { return }
        let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if hidden { status.isVisible = false }
        status.button?.image = Self.mark()
        status.button?.toolTip = "方屿 · 查看本机状态"
        status.button?.setAccessibilityLabel("方屿，本机服务器与下载")
        status.menu = menu
        item = status
    }

    func uninstall() {
        clear()
        guard let item else { return }
        item.menu = nil
        NSStatusBar.system.removeStatusItem(item)
        self.item = nil
    }

    // A monochrome version of the floating island, for both appearances.
    private static func mark() -> NSImage {
        let icon = NSImage(size: NSSize(width: 18, height: 18))
        icon.lockFocus()
        NSColor.black.setFill()
        for shape: [NSPoint] in [
            [.init(x: 1, y: 12), .init(x: 9, y: 16), .init(x: 17, y: 12), .init(x: 9, y: 8)],
            [.init(x: 1, y: 10.5), .init(x: 8.3, y: 6.9), .init(x: 8.3, y: 1.5), .init(x: 3.3, y: 5.5)],
            [.init(x: 17, y: 10.5), .init(x: 9.7, y: 6.9), .init(x: 9.7, y: 1.5), .init(x: 14.7, y: 5.5)]
        ] {
            let path = NSBezierPath()
            path.move(to: shape[0])
            for point in shape.dropFirst() { path.line(to: point) }
            path.close()
            path.fill()
        }
        icon.unlockFocus()
        icon.isTemplate = true
        return icon
    }

    @objc private func openWindow() { restore?() }
    @objc private func removeItem() { remove?() }

    private func clear() {
        attempt = nil
        while menu.numberOfItems > fixedRows { menu.removeItem(at: fixedRows) }
    }

    private func detail(_ label: String, hint: String? = nil) {
        let row = menu.addItem(withTitle: label, action: nil, keyEquivalent: "")
        row.isEnabled = false
        row.toolTip = hint
    }

    private func show(_ snapshot: GlanceSnapshot?) {
        clear()
        guard let snapshot else {
            detail("暂时无法核实状态，请打开方屿检查")
            return
        }
        let stamp = Date(timeIntervalSince1970: Double(snapshot.sampledAtMs) / 1000)
        let clock = DateFormatter.localizedString(from: stamp, dateStyle: .none, timeStyle: .medium)
        let scope = snapshot.total > 8 ? "本机 \(snapshot.total) 台，显示前 8 台" : "本机 \(snapshot.total) 台"
        detail(scope + "  ·  " + clock + " 采样")
        for (i, label) in snapshot.menuRows.enumerated() {
            let row = snapshot.items[i]
            detail(label, hint: [row.name, row.detail].filter { !$0.isEmpty }.joined(separator: " · "))
        }
        if let downloads = snapshot.downloads, downloads.hasWork {
            menu.addItem(.separator())
            detail(downloads.summary)
            if !downloads.rate.isEmpty { detail("合计速度  " + downloads.rate) }
        }
    }

    private func present(_ done: ((Bool) -> Void)? = nil) {
        clear()
        guard installed, let read else { done?(false); return }
        detail("正在读取本机状态…")
        let id = UUID()
        attempt = id
        read { [weak self] snapshot in
            guard let self, self.attempt == id, self.installed else { return }
            self.show(snapshot)
            done?(snapshot != nil && self.menu.numberOfItems > self.fixedRows)
        }
    }

    func menuWillOpen(_ menu: NSMenu) { present() }
    func menuDidClose(_ menu: NSMenu) { clear() }

    /// Exercise the real, hidden item with the private socket in packaging
    /// smoke tests. Never read or write a user's choice in this path.
    func exercise(_ done: @escaping (Bool) -> Void) {
        install(hidden: true)
        present { [weak self] ok in
            guard let self else { done(false); return }
            self.menuDidClose(self.menu)
            let clean = self.menu.numberOfItems == self.fixedRows && self.attempt == nil
            self.uninstall()
            done(ok && clean && !self.installed)
        }
    }
}

/// AppKit only. Hosting this view never constructs a WKWebView or installs a web bridge.
@MainActor
final class GlanceView: NSView {
    static let width: CGFloat = 544
    private let list = NSStackView()
    private let scope = NSTextField(labelWithString: "")
    private let progress = GlanceView.label("", .monospacedDigitSystemFont(ofSize: 12, weight: .medium))
    private let speed = GlanceView.label("", .monospacedDigitSystemFont(ofSize: 12, weight: .medium))
    private lazy var transfers: NSStackView = {
        let symbol = NSImageView()
        symbol.image = NSImage(systemSymbolName: "arrow.down.circle", accessibilityDescription: "下载任务")
        symbol.contentTintColor = .controlAccentColor
        let line = Self.line([symbol, progress, NSView(), speed])
        line.heightAnchor.constraint(equalToConstant: 22).isActive = true
        speed.setContentCompressionResistancePriority(.required, for: .horizontal)
        line.toolTip = "下载中心的任务汇总。速度为所有正在下载任务的近期合计。"
        return line
    }()
    private let freshness = NSTextField(labelWithString: "")
    private let toggle = NSButton(checkboxWithTitle: "下次启动时打开轻量看板", target: nil, action: nil)
    private let button = NSButton(title: "打开控制台", target: nil, action: nil)
    private let formatter = DateFormatter()
    private var previous: GlanceSnapshot?
    private var failed = false
    var fittingSizeForWindow: NSSize { NSSize(width: Self.width, height: Self.height(0)) }
    var onConsole: (() -> Void)?
    var onLaunchChoice: ((LaunchView) -> Void)?

    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: Self.width, height: Self.height(0)))
        formatter.dateStyle = .none
        formatter.timeStyle = .medium
        let title = Self.label("轻量看板", .systemFont(ofSize: 19, weight: .semibold))
        let image = NSImageView(image: NSApp.applicationIconImage)
        image.imageScaling = .scaleProportionallyUpOrDown
        image.widthAnchor.constraint(equalToConstant: 44).isActive = true
        image.heightAnchor.constraint(equalToConstant: 44).isActive = true
        scope.font = .systemFont(ofSize: 12)
        scope.textColor = .secondaryLabelColor
        scope.stringValue = "正在读取本机实例…"
        let headings = NSStackView(views: [title, scope])
        headings.orientation = .vertical
        headings.alignment = .leading
        headings.spacing = 3
        button.bezelStyle = .rounded
        button.target = self
        button.action = #selector(openConsole)
        button.keyEquivalent = "\r"
        let top = Self.line([image, headings, NSView(), button])
        let header = Self.columns([
            Self.label("实例", .systemFont(ofSize: 12), .secondaryLabelColor),
            Self.label("状态", .systemFont(ofSize: 12), .secondaryLabelColor),
            Self.label("在线 / 上限", .systemFont(ofSize: 12), .secondaryLabelColor),
            Self.label("运行时长", .systemFont(ofSize: 12), .secondaryLabelColor)
        ])
        list.orientation = .vertical
        list.alignment = .leading
        list.spacing = 0
        list.addArrangedSubview(message("正在连接本机后台…"))
        reflectLaunchChoice()
        toggle.target = self
        toggle.action = #selector(applyPreference)
        toggle.font = .systemFont(ofSize: 12)
        toggle.toolTip = "只更改下次打开方屿时的窗口。不会自动开服，也不会设置开机启动。"
        freshness.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        freshness.textColor = .secondaryLabelColor
        let footer = Self.line([toggle, NSView(), freshness])
        let stack = NSStackView(views: [top, header, Self.rule(), list, Self.rule(), transfers, footer])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.setCustomSpacing(18, after: top)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 20),
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 16),
        ])
        for view in stack.arrangedSubviews {
            view.widthAnchor.constraint(equalToConstant: Self.width - 40).isActive = true
        }
        transfers.isHidden = true
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.windowBackgroundColor.setFill()
        dirtyRect.fill()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    private static func height(_ count: Int) -> CGFloat { 166 + 49 * CGFloat(max(1, count)) }

    private static func label(_ value: String, _ font: NSFont, _ color: NSColor = .labelColor) -> NSTextField {
        let field = NSTextField(labelWithString: value)
        field.font = font
        field.textColor = color
        field.lineBreakMode = .byTruncatingTail
        field.maximumNumberOfLines = 1
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return field
    }

    private static func line(_ views: [NSView]) -> NSStackView {
        let line = NSStackView(views: views)
        line.orientation = .horizontal
        line.alignment = .centerY
        line.spacing = 10
        line.detachesHiddenViews = false
        return line
    }

    private static func columns(_ views: [NSView]) -> NSStackView {
        for (view, width) in zip(views, [202, 74, 99, 99]) {
            view.widthAnchor.constraint(equalToConstant: CGFloat(width)).isActive = true
        }
        return line(views)
    }

    private static func rule() -> NSBox {
        let separator = NSBox()
        separator.boxType = .separator
        return separator
    }

    private func message(_ text: String) -> NSView {
        let row = Self.line([Self.label(text, .systemFont(ofSize: 13), .secondaryLabelColor)])
        row.heightAnchor.constraint(equalToConstant: 49).isActive = true
        return row
    }

    private func cells(_ item: GlanceSnapshot.Row, plan: String?) -> NSView {
        let name = Self.label(item.name, .systemFont(ofSize: 14, weight: .medium))
        name.toolTip = item.name
        let detail = Self.label(plan ?? item.detail, .systemFont(ofSize: 11), plan == nil ? .secondaryLabelColor : .labelColor)
        if let plan { detail.toolTip = plan + " · " + item.detail }
        let title = NSStackView(views: [name, detail])
        title.orientation = .vertical
        title.alignment = .leading
        title.spacing = 2
        let ink: NSColor
        switch item.state {
        case .running:
            ink = NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    ? NSColor(srgbRed: 0.39, green: 0.85, blue: 0.73, alpha: 1)
                    : NSColor(srgbRed: 0.01, green: 0.42, blue: 0.32, alpha: 1)
            }
        case .starting, .stopping, .unknown:
            ink = NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    ? NSColor(srgbRed: 1, green: 0.73, blue: 0.35, alpha: 1)
                    : NSColor(srgbRed: 0.61, green: 0.31, blue: 0.04, alpha: 1)
            }
        case .stopped: ink = .secondaryLabelColor
        }
        let value = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular)
        let state = Self.label(item.state.title, .systemFont(ofSize: 13, weight: .medium), ink)
        let players = Self.label(item.players, value)
        let time = Self.label(item.elapsed, value)
        players.toolTip = item.players
        time.toolTip = item.elapsed
        players.setAccessibilityLabel("在线人数 \(item.players)")
        time.setAccessibilityLabel("运行时长 \(item.elapsed)")
        let row = Self.columns([title, state, players, time])
        row.heightAnchor.constraint(equalToConstant: 49).isActive = true
        return row
    }

    func display(_ snap: GlanceSnapshot?, animate: Bool) {
        if let snap {
            let stamp = Date(timeIntervalSince1970: Double(snap.sampledAtMs) / 1000)
            freshness.stringValue = "同步于 " + formatter.string(from: stamp) + " · 10 秒刷新"
        } else {
            freshness.stringValue = "连接失败 · 稍后重试"
        }
        let summary = snap?.downloads
        let hide = summary?.hasWork != true
        let resized = transfers.isHidden != hide
        if summary != previous?.downloads {
            progress.stringValue = summary?.summary ?? ""
            speed.stringValue = summary?.rate ?? ""
            speed.setAccessibilityLabel(speed.stringValue.isEmpty ? "" : "合计速度 \(speed.stringValue)")
        }
        if resized { transfers.isHidden = hide }
        if !resized, let snap, let previous, snap.total == previous.total, snap.plans == previous.plans,
           snap.items.elementsEqual(previous.items, by: { $0.looksLike($1) }) {
            self.previous = snap
            return
        }
        if snap == nil && failed { return }
        previous = snap
        failed = snap == nil
        for view in list.arrangedSubviews {
            list.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        if let snap {
            scope.stringValue = snap.total > 8 ? "本机 \(snap.total) 台 · 运行优先显示 8 台" : "本机 \(snap.total) 台 · 仅供查看"
            if snap.total == 0 { list.addArrangedSubview(message("还没有实例。在控制台创建或导入一个服务器。")) }
            let plans = snap.plans
            for (i, row) in snap.items.enumerated() { list.addArrangedSubview(cells(row, plan: plans[i])) }
        } else {
            scope.stringValue = "无法核实本机状态"
            list.addArrangedSubview(message("未连接到原后台，请打开控制台检查。"))
        }
        guard let window else { return }
        let content = NSRect(x: 0, y: 0, width: Self.width, height: Self.height(snap?.items.count ?? 0) + (hide ? 0 : 30))
        var next = window.frameRect(forContentRect: content)
        next.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - next.height)
        if let screen = window.screen { next = window.constrainFrameRect(next, to: screen) }
        window.setFrame(next, display: true, animate: animate && window.isVisible)
    }

    @objc private func openConsole() { onConsole?() }

    func reflectLaunchChoice() {
        toggle.state = LaunchView.current() == .glance ? .on : .off
    }

    @objc private func applyPreference() {
        onLaunchChoice?(toggle.state == .on ? .glance : .console)
    }
}
#endif
