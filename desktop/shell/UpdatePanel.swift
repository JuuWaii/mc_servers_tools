// Native, manually invoked update panel. Web content cannot open the file picker.
import AppKit
import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class UpdatePanel: NSObject, NSWindowDelegate, ObservableObject {
    enum Stage: Equatable {
        case introduction
        case loading
        case available(MacRelease)
        case failed(UpdateFailure)
    }

    enum Check: Equatable {
        case idle, reading, matches, failed(UpdateFailure)
    }

    let installed: AppReleaseVersion?
    let repair: MacInstallationIssue?
    var canLookUp: Bool { installed != nil && MacChip.detected != nil && repair != .unknownChip }
    let transfer = InstallerTransfer()
    @Published private(set) var stage = Stage.loading
    @Published private(set) var check = Check.idle
    @Published private(set) var browserUnavailable = false
    // The user opts in for this window. A saved checkpoint stores file identity only.
    @Published var tryParallel = false
    @Published var downloadRate = InstallerDownload.Rate.unlimited
    private var window: NSWindow?
    private var task: Task<Void, Never>?
    private var selection: NSOpenPanel?

    init(repair: MacInstallationIssue? = nil) {
        self.repair = repair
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
        let frame = NSRect(x: 0, y: 0, width: 540, height: 440)
        let panel = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable],
                             backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.title = repair == nil ? "方屿更新" : "方屿安装助手"
        panel.collectionBehavior = [.moveToActiveSpace]
        panel.delegate = self
        panel.contentView = NSHostingView(rootView: UpdateView(model: self, transfer: transfer))
        panel.center()
        window = panel
        if repair != nil { stage = .introduction }
        panel.makeKeyAndOrderFront(nil)
        if repair == nil { refresh() }
    }

    func prepareToQuit() -> Task<Void, Never>? {
        window?.close()
        return transfer.prepareToQuit()
    }

    func windowWillClose(_ notification: Notification) {
        transfer.closePanel()
        tryParallel = false
        downloadRate = .unlimited
        task?.cancel()
        task = nil
        let previous = selection
        selection = nil
        previous?.cancel(nil)
        window?.contentView = nil
        window = nil
    }

    func refresh() {
        guard window != nil, selection == nil, task == nil else { return }
        browserUnavailable = false
        check = .idle
        stage = .loading
        guard canLookUp else { stage = .failed(.invalid); return }
        task = Task { [weak self] in
            let result: Stage
            do { result = .available(try await MacUpdateFeed.shared.current()) }
            catch { result = .failed(error as? UpdateFailure ?? .offline) }
            guard !Task.isCancelled, let self else { return }
            if case .available(let release) = result, !InstallerTransfer.allowsParallel(release) {
                self.tryParallel = false
                self.downloadRate = .unlimited
            }
            self.stage = result
            self.task = nil
        }
    }

    func visit(_ url: URL) {
        browserUnavailable = !NSWorkspace.shared.open(url)
    }

    func chooseFolder(for release: MacRelease) {
        guard let window, task == nil, selection == nil, !transfer.phase.active,
              stage == .available(release), let installed, installed <= release.version else { return }
        let picker = NSOpenPanel()
        picker.message = "选择保存文件夹。已有同名文件时不会覆盖。"
        picker.title = release.fileName
        picker.prompt = "下载并校验"
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        picker.canCreateDirectories = true
        picker.allowsMultipleSelection = false
        picker.resolvesAliases = false
        picker.directoryURL = transfer.matches(release) ? transfer.target?.deletingLastPathComponent()
            : FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        selection = picker
        picker.beginSheetModal(for: window) { [weak self, weak picker] response in
            guard let self, let picker, self.selection === picker else { return }
            self.selection = nil
            guard response == .OK, let url = picker.url, self.window != nil,
                  self.stage == .available(release), self.task == nil else { return }
            self.check = .idle
            self.browserUnavailable = false
            self.transfer.start(release, in: url, parallel: self.tryParallel, rate: self.downloadRate)
        }
    }

    func resume(_ item: MacRelease) {
        guard window != nil, stage == .available(item), selection == nil,
              task == nil, let installed, installed <= item.version else { return }
        check = .idle
        browserUnavailable = false
        transfer.retry(item, parallel: tryParallel, rate: downloadRate)
    }

    func returnToDownload() {
        guard task == nil else { return }
        check = .idle
        browserUnavailable = false
    }

    func reveal(_ item: MacRelease) {
        guard stage == .available(item), transfer.matches(item), transfer.phase == .saved,
              let target = transfer.target else { return }
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }

    func chooseFile(for release: MacRelease) {
        guard let window, task == nil, selection == nil, !transfer.phase.active, stage == .available(release) else { return }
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
            self.browserUnavailable = false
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
    @ObservedObject var transfer: InstallerTransfer
    @State private var confirmRemoval = false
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
        case .introduction: return model.repair?.title ?? "方屿安装助手"
        case .loading: return model.repair == nil ? "正在检查更新…" : "正在查找安装包…"
        case .failed: return model.repair == nil ? "暂时无法确认新版本" : "暂时无法确认安装包"
        case let .available(item):
            if model.repair != nil, canDownload { return "适用的安装包 \(item.version)" }
            if newer { return "发现新版本 \(item.version)" }
            if model.installed == item.version { return "已是最新版本" }
            return "本机版本高于最新正式版"
        }
    }

    private var subtitle: String {
        let version = model.installed?.description ?? "未知版本"
        if model.stage == .introduction, model.repair == .translated {
            return "当前安装   ·   方屿 \(version)   ·   Intel 版 x86_64"
        }
        guard let chip = MacChip.detected else { return "方屿 \(version)" }
        return "方屿 \(version)   ·   \(chip.title)   ·   \(chip.rawValue)"
    }

    @ViewBuilder private func introduction(_ issue: MacInstallationIssue) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(issue.guidance).font(.body)
            if let chip = MacChip.detected {
                HStack(spacing: 12) {
                    Image(systemName: "cpu").font(.title).foregroundStyle(Color.accentColor)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("适合这台 Mac 的安装包").font(.caption).foregroundStyle(.secondary)
                        Text("方屿   ·   \(chip.title)   ·   \(chip.rawValue)").font(.headline)
                    }
                    Spacer()
                    Text("DMG").font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                }
                .padding(14)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.accentColor.opacity(0.08)))
            }
            VStack(alignment: .leading, spacing: 9) {
                Label("安装助手不会连接或停止已运行的服务器。", systemImage: "server.rack")
                Label("更换应用前，请先停服、备份世界并退出方屿。", systemImage: "externaldrive")
            }
            Divider()
            Text(model.canLookUp
                 ? "点「查找安装包」会连接 GitHub，显示版本和校验值。下载和安装都由你决定。"
                 : "请在 GitHub 发行页手动核对芯片和版本。安装助手不会自动下载。")
                .font(.callout).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 13) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable().frame(width: 62, height: 62)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 6) {
                    Text(title).font(.system(size: 20, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.9)
                    Text(subtitle)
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
                        Text(verbatim: item.fileName).fontWeight(.semibold).lineLimit(1).minimumScaleFactor(0.82)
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
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(nsColor: .separatorColor), lineWidth: 0.5))
            }
            if let item = release, canDownload, phase != .saved, InstallerTransfer.allowsParallel(item) {
                downloadMethod
            }
            status
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            controls
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(22)
        .frame(width: 540, height: 440, alignment: .topLeading)
        .background(Color(nsColor: .windowBackgroundColor))
        .alert("清除这次下载的断点？", isPresented: $confirmRemoval) {
            Button("取消", role: .cancel) {}
            Button("清除断点", role: .destructive) {
                if let release, transfer.matches(release) { transfer.discardPartial(release) }
            }
        } message: {
            Text("只会删除所选文件夹里与本次下载对应的临时文件。已保存的 DMG 会保留。")
        }
    }

    private var canDownload: Bool {
        guard let installed = model.installed, let release else { return false }
        return installed <= release.version
    }

    private var phase: InstallerTransfer.Phase {
        guard let release, transfer.matches(release) else { return .idle }
        return transfer.phase
    }

    private func methodDetail(_ method: InstallerDownload.Method) -> String {
        let read = transfer.reading
        if let received = read.received {
            let tally = "本次接收 " + amount(received)
            if read.carried > 0 { return tally + " · 上次暂存 " + amount(read.carried) }
            if read.buffered > 0 && (read.reconnect != nil || method == .single) {
                return tally + " · 已暂存后段 " + amount(read.buffered)
            }
            if read.buffered > 0 { return tally + " · 其中 " + amount(read.buffered) + " 等待写入" }
            if read.reconnectCount > 0 { return tally + " · 已重连 " + String(read.reconnectCount) + " 次" }
            if method == .single && model.tryParallel { return tally + " · 此次未启用双路" }
            return tally
        }
        if method == .segmented { return "按顺序保存，进度只统计已写入的数据。" }
        if transfer.reading.reconnectCount > 0 { return "已重新连接，完成后会核对整个文件。" }
        return model.tryParallel ? "此次未启用双路，暂停后可更改选项。" : "暂停后可以切换下载方式。"
    }

    private var methodHint: String {
        if model.downloadRate != .unlimited {
            return "两路共享上限，瞬时速度会波动。暂停后可改，关闭窗口后重置。"
        }
        return model.tryParallel ? "剩余不足 8 MiB 或来源不支持分段时使用单路。" : "下载慢时可以试试双路，暂停后也能切换。"
    }

    @ViewBuilder private var downloadMethod: some View {
        if phase == .running || phase == .pausing {
            if let method = transfer.method {
                HStack(spacing: 10) {
                    let label = method == .segmented ? "双路分段下载" : "单路下载"
                    Label(transfer.reading.carried > 0 ? "正在补齐前段" : label,
                          systemImage: method == .segmented ? "rectangle.split.2x1" : "arrow.down")
                    if model.downloadRate != .unlimited {
                        Text("限 " + model.downloadRate.title)
                            .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                            .help("按分段请求控制总量，瞬时速度会波动。暂停后可以更改。")
                    }
                    Text(methodDetail(method)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                        .help("从点击下载或继续时起，统计本次接收的安装包数据，包括自动重连时重复接收的部分。进度条只统计按顺序写入的部分。")
                }
            } else {
                // Keep the progress bar in place during the redirect and reconnect delay.
                Color.clear.frame(height: 16).accessibilityHidden(true)
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 12) {
                    Toggle("尝试双路下载", isOn: $model.tryParallel)
                        .toggleStyle(.checkbox)
                        .help("最多同时下载两段。不限速时，暂停或重连两次仍中断可在本窗口暂存已收齐的后段。")
                    Spacer()
                    Picker("安装包限速", selection: $model.downloadRate) {
                        ForEach(InstallerDownload.Rate.allCases, id: \.self) { rate in
                            Text(rate.title).tag(rate)
                        }
                    }
                    .pickerStyle(.menu)
                    .fixedSize()
                    .accessibilityHint("仅当前更新窗口有效。两路共享，暂停后可更改。")
                }
                .disabled(transfer.phase.active || model.check == .reading)
                Text(methodHint)
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder private var controls: some View {
        HStack(spacing: 12) {
            Button("发行说明") { model.visit(release?.detailsURL ?? MacRelease.latestPage) }
                .buttonStyle(.link)
            if let item = release, canDownload {
                Button("在浏览器下载") { model.visit(item.downloadURL) }
                    .buttonStyle(.link)
                    .disabled(transfer.phase.active)
            }
            Spacer()
            if model.stage == .introduction {
                Button("退出") { NSApp.terminate(nil) }
                if model.canLookUp {
                    Button("查找安装包") { model.refresh() }
                        .buttonStyle(.borderedProminent)
                }
            } else if let item = release {
                if !transfer.phase.active {
                    Button("校验本地 DMG…") { model.chooseFile(for: item) }
                        .disabled(model.check == .reading)
                }
                if canDownload {
                    Group {
                        switch phase {
                        case .running:
                            Button("暂停") { transfer.pause() }
                        case .pausing, .discarding:
                            ProgressView().controlSize(.small)
                        case .paused, .failed:
                            Button("换位置…") { model.chooseFolder(for: item) }
                            Button(phase == .paused ? "继续下载" : "重试") { model.resume(item) }
                                .buttonStyle(.borderedProminent)
                        case .saved:
                            Button("另存…") { model.chooseFolder(for: item) }
                            Button("在访达中显示") { model.reveal(item) }.buttonStyle(.borderedProminent)
                        case .idle:
                            Button(newer || model.repair != nil ? "下载并校验…" : "重新下载并校验…") { model.chooseFolder(for: item) }
                                .buttonStyle(.borderedProminent)
                                .disabled(transfer.phase.active)
                        }
                    }
                    .disabled(model.check == .reading)
                }
            } else if case .failed = model.stage {
                Button("重新检查") { model.refresh() }.buttonStyle(.borderedProminent)
            }
        }
    }

    private func amount(_ value: Int64) -> String {
        value == 0 ? "0 B" : ByteCountFormatter.string(fromByteCount: value, countStyle: .file)
    }

    private func speedLabel(_ value: Int64) -> String {
        if value < 1024 { return "\(value) B/s" }
        if value < 1_048_576 { return String(format: "%.1f KiB/s", Double(value) / 1024) }
        return String(format: "%.2f MiB/s", Double(value) / 1_048_576)
    }

    private func timeLabel(_ seconds: Int) -> String {
        if seconds < 60 { return "\(seconds) 秒" }
        if seconds < 3600 { return "\(seconds / 60) 分 \(seconds % 60) 秒" }
        return "\(seconds / 3600) 小时 \((seconds % 3600) / 60) 分"
    }

    private var meter: some View {
        let read = transfer.reading
        return VStack(alignment: .leading, spacing: 7) {
            if read.total > 0 {
                ProgressView(value: Double(read.bytes), total: Double(read.total))
                    .tint(.teal)
                    .accessibilityLabel("安装包下载进度")
            } else {
                ProgressView().progressViewStyle(.linear).accessibilityLabel("准备下载")
            }
            HStack {
                if phase == .pausing {
                    Text("正在保存断点…")
                } else if let reconnect = read.reconnect {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        Label(reconnect.title(at: ProcessInfo.processInfo.systemUptime),
                              systemImage: "arrow.clockwise")
                            .monospacedDigit()
                    }
                    if read.bytes > 0 {
                        Spacer()
                        Text("已保留 " + amount(read.bytes)).monospacedDigit()
                    }
                } else if read.complete {
                    Text("正在核对安装包和 SHA-256…")
                } else if read.total > 0 {
                    Text("已写入 " + amount(read.bytes) + " / " + amount(read.total)).monospacedDigit()
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        if read.waiting(at: ProcessInfo.processInfo.systemUptime) {
                            Text(read.buffered > 0 ? "等待前段数据…" : "等待网络响应…").foregroundStyle(.secondary)
                        } else if let speed = read.speed, speed > 0 {
                            Text((read.received == nil ? "" : "接收 ") + speedLabel(speed)).monospacedDigit()
                        }
                    }
                } else {
                    Text("正在检查保存位置和可用断点…")
                }
            }
            if phase == .running && !read.complete && read.reconnect == nil {
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    if let estimate = read.estimate(at: ProcessInfo.processInfo.systemUptime, rate: model.downloadRate) {
                        Text("还需接收 " + amount(estimate.bytes) + " · 预计 " + timeLabel(estimate.seconds))
                            .monospacedDigit().font(.caption).foregroundStyle(.secondary)
                            .help("按最近一段时间的接收速度和本次限速估算。已接收但等待写入的部分不会重复计算。")
                    }
                }
            }
            Text("关闭窗口会暂停。再次下载同一版时，选择原来的文件夹即可续传。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var downloadStatus: some View {
        switch phase {
        case .idle:
            Text(canDownload
                 ? "选择保存文件夹，方屿会在下载完成后自动核对 SHA-256。不会覆盖已有文件，也不会自动安装。"
                 : "本机版本较新。可查看发行说明，或核对已下载的公开版本。")
                .foregroundStyle(.secondary)
        case .running, .pausing:
            meter
        case .discarding:
            Label("正在清除本次临时文件…", systemImage: "trash")
        case .paused, .failed:
            VStack(alignment: .leading, spacing: 6) {
                if case let .failed(issue) = phase {
                    let retries = transfer.reading.reconnectCount
                    let reason = issue == .network && retries > 0
                        ? "已尝试重连 \(retries) 次，下载仍中断。请检查网络后点「重试」。"
                        : issue.explanation
                    Label(reason, systemImage: "exclamationmark.triangle")
                } else {
                    let read = transfer.reading
                    let detail = read.total > 0 ? " · " + amount(read.bytes) + " / " + amount(read.total)
                        : (read.bytes > 0 ? " · 已保留 " + amount(read.bytes) : "")
                    Label("已暂停" + detail + "。继续时会核对断点。", systemImage: "pause.circle")
                }
                if transfer.pausedBytes > 0 {
                    let saved = phase == .paused ? "" : "已写入 " + amount(transfer.reading.bytes) + "，"
                    Text(saved + "另有 " + amount(transfer.pausedBytes) + " 暂存于内存。双路不限速可复用，关窗后释放。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    if let folder = transfer.target?.deletingLastPathComponent().lastPathComponent {
                        Text("保存到「" + folder + "」").lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("清除断点…") { confirmRemoval = true }.buttonStyle(.link)
                }
                .font(.caption)
            }
        case .saved:
            Label {
                Text("DMG 已保存，SHA-256 校验通过。安装前请停服、完整退出并备份数据。应用使用临时签名，未经 Apple 公证。")
            } icon: { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green) }
        }
    }

    @ViewBuilder private var status: some View {
        if model.browserUnavailable && !transfer.phase.active {
            Label("无法打开默认浏览器。请在 GitHub 搜索 JuuWaii/mc_servers_tools，进入 Releases。", systemImage: "exclamationmark.triangle")
        } else {
            switch model.stage {
            case .introduction:
                if let issue = model.repair { introduction(issue) }
            case .loading:
                Text("正在读取 GitHub 正式版信息。不会上传实例信息，也不会自动安装。")
                    .foregroundStyle(.secondary)
            case let .failed(issue):
                Label(issue.explanation, systemImage: "exclamationmark.triangle")
            case .available:
                if model.check != .idle && model.check != .reading && phase != .idle {
                    Button("返回下载详情") { model.returnToDownload() }.buttonStyle(.link)
                }
                switch model.check {
                case .idle:
                    downloadStatus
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
