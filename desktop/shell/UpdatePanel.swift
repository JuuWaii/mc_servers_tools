// Native, manually invoked update panel. Web content cannot open the file picker.
import AppKit
import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class UpdatePanel: NSObject, NSWindowDelegate, ObservableObject {
    enum Stage: Equatable {
        case loading
        case available(MacRelease)
        case failed(UpdateFailure)
    }

    enum Check: Equatable {
        case idle, reading, matches, failed(UpdateFailure)
    }

    let installed: AppReleaseVersion?
    @Published private(set) var stage = Stage.loading
    @Published private(set) var check = Check.idle
    @Published private(set) var browserUnavailable = false
    private var window: NSWindow?
    private var task: Task<Void, Never>?
    private var selection: NSOpenPanel?

    override init() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        installed = version.flatMap(AppReleaseVersion.init)
        super.init()
    }

    func show() {
        if let window {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            return
        }
        let frame = NSRect(x: 0, y: 0, width: 478, height: 378)
        let panel = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable],
                             backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.title = "方屿更新"
        panel.collectionBehavior = [.moveToActiveSpace]
        panel.delegate = self
        panel.contentView = NSHostingView(rootView: UpdateView(model: self))
        panel.center()
        window = panel
        panel.makeKeyAndOrderFront(nil)
        refresh()
    }

    func windowWillClose(_ notification: Notification) {
        task?.cancel()
        task = nil
        selection?.cancel(nil)
        selection = nil
        window?.contentView = nil
        window = nil
    }

    func refresh() {
        guard window != nil, selection == nil, task == nil else { return }
        browserUnavailable = false
        check = .idle
        stage = .loading
        guard installed != nil else { stage = .failed(.invalid); return }
        task = Task { [weak self] in
            let result: Stage
            do { result = .available(try await MacUpdateFeed.shared.current()) }
            catch { result = .failed(error as? UpdateFailure ?? .offline) }
            guard !Task.isCancelled, let self else { return }
            self.stage = result
            self.task = nil
        }
    }

    func visit(_ url: URL) {
        browserUnavailable = !NSWorkspace.shared.open(url)
    }

    func chooseFile(for release: MacRelease) {
        guard let window, task == nil, selection == nil, stage == .available(release) else { return }
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [UTType(filenameExtension: "dmg") ?? .diskImage]
        picker.canChooseDirectories = false
        picker.canChooseFiles = true
        picker.allowsMultipleSelection = false
        picker.resolvesAliases = false
        picker.message = "选择已下载的 \(release.fileName)"
        picker.prompt = "校验"
        selection = picker
        picker.beginSheetModal(for: window) { [weak self, weak picker] response in
            guard let self, let picker, self.selection === picker else { return }
            self.selection = nil
            guard response == .OK, let url = picker.url, self.window != nil else { return }
            self.check = .reading
            self.task = Task { [weak self] in
                let result: Check
                do {
                    try await release.verify(url)
                    result = .matches
                } catch {
                    result = .failed(error as? UpdateFailure ?? .fileAccess)
                }
                guard !Task.isCancelled, let self else { return }
                self.check = result
                self.task = nil
            }
        }
    }
}

private struct UpdateView: View {
    @ObservedObject var model: UpdatePanel
    @State private var copied = false
    private var release: MacRelease? {
        if case let .available(item) = model.stage { return item }
        return nil
    }
    private var newer: Bool {
        guard let installed = model.installed, let release else { return false }
        return installed < release.version
    }
    private var title: String {
        switch model.stage {
        case .loading: return "正在检查更新…"
        case .failed: return "暂时无法确认新版本"
        case let .available(item):
            if newer { return "发现新版本 \(item.version)" }
            if model.installed == item.version { return "已是最新版本" }
            return "本机版本高于最新正式版"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 13) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable().frame(width: 62, height: 62)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 6) {
                    Text(title).font(.system(size: 20, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.9)
                    Text("方屿 \(model.installed?.description ?? "未知版本")   ·   \(MacChip.native.title)")
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if case .loading = model.stage {
                    ProgressView().controlSize(.small).accessibilityLabel("正在连接 GitHub")
                }
            }
            if let item = release {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Image(systemName: "externaldrive").foregroundStyle(.secondary)
                        Text(verbatim: item.fileName).fontWeight(.medium).lineLimit(1).minimumScaleFactor(0.82)
                        Spacer()
                        Text(item.size.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) } ?? "发行校验表")
                            .foregroundStyle(.secondary)
                    }
                    Divider()
                    HStack {
                        Text("SHA-256").font(.caption).foregroundStyle(.secondary)
                        Spacer()
                        Button {
                            let board = NSPasteboard.general
                            board.clearContents()
                            copied = board.setString(item.sha256, forType: .string)
                        } label: {
                            Label(copied ? "已复制" : "复制校验值", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(.caption)
                        }
                        .buttonStyle(.link)
                        .onChange(of: item.sha256) { _ in copied = false }
                    }
                    Text(verbatim: String(item.sha256.prefix(32)) + "\n" + String(item.sha256.suffix(32)))
                        .font(.system(.body, design: .monospaced))
                        .accessibilityLabel("SHA-256 校验值 " + item.sha256)
                }
                .padding(13)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
            }
            status
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            HStack(spacing: 10) {
                Button("发行说明") { model.visit(release?.detailsURL ?? MacRelease.latestPage) }
                    .buttonStyle(.link)
                Spacer()
                if let item = release {
                    Button("校验本地 DMG…") { model.chooseFile(for: item) }
                        .disabled(model.check == .reading)
                    if model.installed == item.version || newer {
                        Button(newer ? "在浏览器下载" : "重新下载") { model.visit(item.downloadURL) }
                            .buttonStyle(.borderedProminent)
                    }
                } else if case .failed = model.stage {
                    Button("重新检查") { model.refresh() }.buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(23)
        .frame(width: 478, height: 378, alignment: .topLeading)
    }

    @ViewBuilder private var status: some View {
        if model.browserUnavailable {
            Label("无法打开默认浏览器。请在 GitHub 搜索 JuuWaii/mc_servers_tools，进入 Releases。", systemImage: "exclamationmark.triangle")
        } else {
            switch model.stage {
            case .loading:
                Text("仅在你点选检查更新时访问 GitHub。不会上传实例信息，也不会自动安装。")
                    .foregroundStyle(.secondary)
            case let .failed(issue):
                Label(issue.explanation, systemImage: "exclamationmark.triangle")
            case .available:
                switch model.check {
                case .idle:
                    Text("下载后可在此校验安装包。更新前请先停服，选择「停止服务并退出」，备份数据后再替换应用。")
                        .foregroundStyle(.secondary)
                case .reading:
                    HStack { ProgressView().controlSize(.small); Text("正在本机计算文件的 SHA-256…") }
                case .matches:
                    Label {
                        Text("文件校验通过。安装前请停服、完整退出并备份数据。此版本使用临时签名，未经 Apple 公证。")
                    } icon: { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green) }
                case let .failed(problem):
                    Label { Text(problem.explanation) } icon: {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    }
                }
            }
        }
    }
}
