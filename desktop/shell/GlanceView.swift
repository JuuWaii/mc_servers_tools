import Foundation
#if canImport(AppKit) && !GLANCE_MODEL_TEST
import AppKit
#endif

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

    let sampledAtMs: Int64
    let total: Int
    let items: [Row]
    let downloads: Downloads?

    private enum CodingKeys: String, CodingKey { case sampledAtMs, total, items, downloads }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        sampledAtMs = try fields.decode(Int64.self, forKey: .sampledAtMs)
        total = try fields.decode(Int.self, forKey: .total)
        items = try fields.decode([Row].self, forKey: .items)
        // A missing or unusable optional summary must not hide healthy servers.
        let value = try? fields.decode(Downloads.self, forKey: .downloads)
        downloads = value?.isValid == true ? value : nil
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
/// AppKit only. Hosting this view never constructs a WKWebView or installs a web bridge.
@MainActor
final class GlanceView: NSView {
    static let preference = "BlockIsleOpenGlance"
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
        toggle.state = UserDefaults.standard.bool(forKey: Self.preference) ? .on : .off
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

    private func cells(_ item: GlanceSnapshot.Row) -> NSView {
        let name = Self.label(item.name, .systemFont(ofSize: 14, weight: .medium))
        name.toolTip = item.name
        let detail = Self.label(item.detail, .systemFont(ofSize: 11), .secondaryLabelColor)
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
        if !resized, let snap, let previous, snap.total == previous.total,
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
            for row in snap.items { list.addArrangedSubview(cells(row)) }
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

    @objc private func applyPreference() {
        UserDefaults.standard.set(toggle.state == .on, forKey: Self.preference)
    }
}
#endif
