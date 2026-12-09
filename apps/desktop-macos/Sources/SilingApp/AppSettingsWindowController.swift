import AppKit
import ApplicationServices
import SilingCore

/// Native macOS Preferences window (`⌘,`) for configuring Siling as a first-class desktop app:
/// Launch-at-Login, silent background boot, backend lifecycle (auto-start / stop-on-quit / restart),
/// window hibernation, floating pet/dock toggles, and live service/permission diagnostics.
final class AppSettingsWindowController: NSObject, NSWindowDelegate {
    struct Callbacks {
        let getConfig: () -> ClipperConfig
        let applyPatch: ([String: Any]) -> Void
        let onSelectPort: (Int) -> Void
        let onRestartBackend: (@escaping () -> Void) -> Void
        let onStopBackend: (@escaping () -> Void) -> Void
        let onOpenAccessibility: () -> Void
        let onResetAccessibility: () -> Void
        let onOpenAudioSettings: () -> Void
        let onRevealApp: () -> Void
        let onOpenLog: () -> Void
    }

    private let callbacks: Callbacks
    private let window: NSWindow
    private let tabView = NSTabView()

    // Tab 1: General & Startup
    private let launchAtLoginSwitch = NSSwitch()
    private let launchSilentSwitch = NSSwitch()
    private let autoStartBackendSwitch = NSSwitch()
    private let stopBackendOnQuitSwitch = NSSwitch()
    private let hibernateOnCloseSwitch = NSSwitch()
    private let openModeSegment = NSSegmentedControl(
        labels: ["原生 Mac 窗口", "默认浏览器", "独立剪藏浮窗"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let portSegment = NSSegmentedControl(
        labels: ["3081（主工作台）", "3082（工作树）"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )

    // Tab 2: Floating Partner & Hotkeys
    private let showDockSwitch = NSSwitch()
    private let petEnabledSwitch = NSSwitch()
    private let petFollowCursorSwitch = NSSwitch()
    private let petRoamSwitch = NSSwitch()
    private let petEdgeSnapSwitch = NSSwitch()
    private let petIdleActionsSwitch = NSSwitch()
    private let hotkeysSwitch = NSSwitch()
    private let mailNotifySwitch = NSSwitch()
    private let alwaysOnTopSwitch = NSSwitch()

    // Tab 3: Services & Permissions
    private let apiStatusLabel = NSTextField(labelWithString: "检测中…")
    private let dshStatusLabel = NSTextField(labelWithString: "检测中…")
    private let axStatusLabel = NSTextField(labelWithString: "检测中…")
    private let loginItemPathLabel = NSTextField(labelWithString: "—")
    private let bundlePathLabel = NSTextField(labelWithString: "—")
    private let restartBtn = NSButton(title: "启动 / 重启全部后端服务", target: nil, action: nil)
    private let stopBtn = NSButton(title: "停止全部后端服务", target: nil, action: nil)
    private let refreshBtn = NSButton(title: "刷新状态", target: nil, action: nil)

    private var isSyncingUI = false
    private var isServiceActionBusy = false

    init(callbacks: Callbacks) {
        self.callbacks = callbacks
        let rect = NSRect(x: 0, y: 0, width: 580, height: 560)
        self.window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        super.init()

        window.title = "Siling 偏好设置"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()

        buildUI()
        wireActions()
    }

    func show(tabIndex: Int? = nil) {
        if let idx = tabIndex, idx >= 0, idx < tabView.numberOfTabViewItems {
            tabView.selectTabViewItem(at: idx)
        }
        syncFromConfig()
        refreshServiceStatus()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func syncFromConfig() {
        let cfg = callbacks.getConfig()
        isSyncingUI = true
        defer { isSyncingUI = false }

        launchAtLoginSwitch.state = cfg.launchAtLogin ? .on : .off
        launchSilentSwitch.state = cfg.launchAtLoginSilently ? .on : .off
        launchSilentSwitch.isEnabled = cfg.launchAtLogin
        autoStartBackendSwitch.state = cfg.autoStartWorkspace ? .on : .off
        stopBackendOnQuitSwitch.state = cfg.stopBackendOnQuit ? .on : .off
        hibernateOnCloseSwitch.state = cfg.hibernateOnWindowClose ? .on : .off

        switch cfg.openMode {
        case "native": openModeSegment.selectedSegment = 0
        case "web": openModeSegment.selectedSegment = 1
        case "panel": openModeSegment.selectedSegment = 2
        default: openModeSegment.selectedSegment = 0
        }
        portSegment.selectedSegment = cfg.port == 3082 ? 1 : 0

        showDockSwitch.state = cfg.showFloatingDock ? .on : .off
        petEnabledSwitch.state = cfg.petEnabled ? .on : .off
        petFollowCursorSwitch.state = cfg.petFollowCursor ? .on : .off
        petFollowCursorSwitch.isEnabled = cfg.petEnabled
        petRoamSwitch.state = cfg.petRoamEnabled ? .on : .off
        petRoamSwitch.isEnabled = cfg.petEnabled
        petEdgeSnapSwitch.state = cfg.petEdgeSnapEnabled ? .on : .off
        petEdgeSnapSwitch.isEnabled = cfg.petEnabled
        petIdleActionsSwitch.state = cfg.petIdleActionsEnabled ? .on : .off
        petIdleActionsSwitch.isEnabled = cfg.petEnabled
        hotkeysSwitch.state = cfg.hotkeysEnabled ? .on : .off
        mailNotifySwitch.state = cfg.mailNotificationsEnabled ? .on : .off
        alwaysOnTopSwitch.state = cfg.alwaysOnTop ? .on : .off
    }

    func refreshServiceStatus() {
        let cfg = callbacks.getConfig()
        let axTrusted = AXIsProcessTrusted()
        axStatusLabel.stringValue = axTrusted ? "已授权 ✓（⌥C / ⌥S 划词可用）" : "未授权（剪贴板与主窗口仍可正常使用）"
        axStatusLabel.textColor = axTrusted ? .systemGreen : .systemOrange

        let loginMgr = LoginItemManager()
        if loginMgr.isEnabled(), let target = loginMgr.configuredAppPath() {
            loginItemPathLabel.stringValue = "已启用 → \(target)"
            loginItemPathLabel.textColor = .systemGreen
        } else {
            loginItemPathLabel.stringValue = "未开启（可在「启动与通用」一键开启）"
            loginItemPathLabel.textColor = .secondaryLabelColor
        }
        bundlePathLabel.stringValue = Bundle.main.bundlePath

        apiStatusLabel.stringValue = "检测中…"
        dshStatusLabel.stringValue = "检测中…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let status = LocalStackManager.probeStatus(config: cfg)
            DispatchQueue.main.async {
                guard let self else { return }
                self.apiStatusLabel.stringValue = status.apiRunning
                    ? "运行中 ✓（127.0.0.1:\(status.apiPort)）"
                    : "未运行（127.0.0.1:\(status.apiPort)）"
                self.apiStatusLabel.textColor = status.apiRunning ? .systemGreen : .secondaryLabelColor

                self.dshStatusLabel.stringValue = status.dshRunning
                    ? "运行中 ✓（127.0.0.1:\(status.dshPort)）"
                    : "未运行（127.0.0.1:\(status.dshPort)）"
                self.dshStatusLabel.textColor = status.dshRunning ? .systemGreen : .secondaryLabelColor
            }
        }
    }

    // MARK: - UI Construction

    private func buildUI() {
        let root = NSView(frame: window.contentRect(forFrameRect: window.frame))
        root.translatesAutoresizingMaskIntoConstraints = false
        window.contentView = root

        tabView.translatesAutoresizingMaskIntoConstraints = false
        tabView.tabViewType = .topTabsBezelBorder
        root.addSubview(tabView)

        NSLayoutConstraint.activate([
            tabView.topAnchor.constraint(equalTo: root.topAnchor, constant: 12),
            tabView.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            tabView.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            tabView.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -14),
        ])

        let tab1 = NSTabViewItem(identifier: "general")
        tab1.label = "启动与通用"
        tab1.view = buildGeneralTab()
        tabView.addTabViewItem(tab1)

        let tab2 = NSTabViewItem(identifier: "partner")
        tab2.label = "悬浮伙伴与快捷键"
        tab2.view = buildPartnerTab()
        tabView.addTabViewItem(tab2)

        let tab3 = NSTabViewItem(identifier: "services")
        tab3.label = "后台服务与权限"
        tab3.view = buildServicesTab()
        tabView.addTabViewItem(tab3)
    }

    private func makeStackContainer() -> (container: NSView, stack: NSStackView) {
        let container = NSView()
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: container.topAnchor, constant: 16),
            stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
            stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
        ])
        return (container, stack)
    }

    private func makeSwitchRow(title: String, subtitle: String, toggle: NSSwitch) -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let titleField = NSTextField(labelWithString: title)
        titleField.font = .systemFont(ofSize: 13, weight: .medium)
        titleField.textColor = .labelColor
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let subField = NSTextField(wrappingLabelWithString: subtitle)
        subField.font = .systemFont(ofSize: 11.5)
        subField.textColor = .secondaryLabelColor
        subField.translatesAutoresizingMaskIntoConstraints = false

        toggle.translatesAutoresizingMaskIntoConstraints = false
        toggle.controlSize = .small

        row.addSubview(titleField)
        row.addSubview(subField)
        row.addSubview(toggle)

        NSLayoutConstraint.activate([
            titleField.topAnchor.constraint(equalTo: row.topAnchor),
            titleField.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            titleField.trailingAnchor.constraint(lessThanOrEqualTo: toggle.leadingAnchor, constant: -14),

            subField.topAnchor.constraint(equalTo: titleField.bottomAnchor, constant: 2),
            subField.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            subField.trailingAnchor.constraint(lessThanOrEqualTo: toggle.leadingAnchor, constant: -14),
            subField.bottomAnchor.constraint(equalTo: row.bottomAnchor),

            toggle.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            toggle.trailingAnchor.constraint(equalTo: row.trailingAnchor),
        ])
        return row
    }

    private func makeSegmentedRow(title: String, subtitle: String, control: NSSegmentedControl) -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let titleField = NSTextField(labelWithString: title)
        titleField.font = .systemFont(ofSize: 13, weight: .medium)
        titleField.textColor = .labelColor
        titleField.translatesAutoresizingMaskIntoConstraints = false

        let subField = NSTextField(wrappingLabelWithString: subtitle)
        subField.font = .systemFont(ofSize: 11.5)
        subField.textColor = .secondaryLabelColor
        subField.translatesAutoresizingMaskIntoConstraints = false

        control.translatesAutoresizingMaskIntoConstraints = false
        control.segmentStyle = .rounded

        row.addSubview(titleField)
        row.addSubview(subField)
        row.addSubview(control)

        NSLayoutConstraint.activate([
            titleField.topAnchor.constraint(equalTo: row.topAnchor),
            titleField.leadingAnchor.constraint(equalTo: row.leadingAnchor),

            subField.topAnchor.constraint(equalTo: titleField.bottomAnchor, constant: 2),
            subField.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            subField.trailingAnchor.constraint(equalTo: row.trailingAnchor),

            control.topAnchor.constraint(equalTo: subField.bottomAnchor, constant: 7),
            control.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            control.bottomAnchor.constraint(equalTo: row.bottomAnchor),
        ])
        return row
    }

    private func makeSeparator() -> NSBox {
        let sep = NSBox()
        sep.boxType = .separator
        sep.translatesAutoresizingMaskIntoConstraints = false
        return sep
    }

    private func addFullWidth(_ view: NSView, to stack: NSStackView) {
        stack.addArrangedSubview(view)
        view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
    }

    private func buildGeneralTab() -> NSView {
        let (container, stack) = makeStackContainer()

        addFullWidth(makeSwitchRow(
            title: "登录 macOS 时自动启动 Siling",
            subtitle: "写入 ~/Library/LaunchAgents/com.siling.app.plist，开机后自动就绪（可在系统设置「登录项」中随时查看）。",
            toggle: launchAtLoginSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "开机自启时静默驻留后台",
            subtitle: "开机自启只拉起本地服务、顶部菜单栏与桌面伙伴，不主动弹出主窗口打扰；手动点击 Siling 图标始终打开主窗口。",
            toggle: launchSilentSwitch
        ), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        addFullWidth(makeSwitchRow(
            title: "打开应用时自动启动本地后台服务",
            subtitle: "双击 /Applications/Siling.app 自动拉起 Library API (8787) 与轻量 DSH Host，无需打开终端。",
            toggle: autoStartBackendSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "退出应用（⌘Q）时一并停止本地后台服务",
            subtitle: "退出 Siling 时同步关闭 API 与 DSH 进程释放全部内存（会议录音期间自动受保护，不会误停）。",
            toggle: stopBackendOnQuitSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "关闭主窗口（⌘W）时休眠释放 WebKit 内存",
            subtitle: "关闭后默认保留页面热状态（<10ms 瞬开）；开启后每次 ⌘W 会释放页面内存，重新点开自动重连。",
            toggle: hibernateOnCloseSwitch
        ), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        addFullWidth(makeSegmentedRow(
            title: "默认唤出方式",
            subtitle: "选择点击桌宠、邮件提醒、随心聊跳转或按下 ⌥X 时的默认打开目标。",
            control: openModeSegment
        ), to: stack)

        addFullWidth(makeSegmentedRow(
            title: "连接工作台端口",
            subtitle: "日常使用选 3081；并行调试 Git Worktree 时可临时切到 3082。",
            control: portSegment
        ), to: stack)

        return container
    }

    private func buildPartnerTab() -> NSView {
        let (container, stack) = makeStackContainer()

        addFullWidth(makeSwitchRow(
            title: "显示桌面悬浮栏（桌宠 + 会议录音 + 划词剪藏）",
            subtitle: "在桌面悬浮透明伙伴与磨砂玻璃工具栏，支持文件拖入剪藏与双轨会议录音。",
            toggle: showDockSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "启用桌面宠物形象（默认：乐正绫）",
            subtitle: "关闭后切换为极简磨砂玻璃胶囊模式。",
            toggle: petEnabledSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "16 方向视线跟随鼠标",
            subtitle: "待机时眼睛与头部按 Codex V2 16 方向平滑跟随鼠标指针。",
            toggle: petFollowCursorSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "桌面自由巡逻",
            subtitle: "空闲收起时偶尔在桌面水平小幅漫步；悬停或 Agent 工作时自动停驻。",
            toggle: petRoamSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "拖到屏幕边缘自动吸附",
            subtitle: "将乐正绫拖至屏幕左/右边缘时自动吸附贴边腾出桌面空间，向外拖出即可解除吸附。",
            toggle: petEdgeSnapSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "空闲偶发趣味动作",
            subtitle: "空闲待机时偶尔自发表演唱跳、弹释天电吉他、写歌或给粉丝写信。",
            toggle: petIdleActionsSwitch
        ), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        addFullWidth(makeSwitchRow(
            title: "启用全局快捷键（⌥S 随心聊 / ⌥C 划词 / ⌥X 工作台 / ⌥V 剪贴板）",
            subtitle: "可在任意软件中一键收集片段或带划词呼出随心聊。",
            toggle: hotkeysSwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "悬浮栏新邮件弹窗提醒与一键已读",
            subtitle: "收到新邮件时在桌面悬浮栏弹出两行预览，不打断当前工作即可一键标为已读。",
            toggle: mailNotifySwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "独立剪藏浮窗置顶显示",
            subtitle: "使用独立轻量剪藏浮窗时保持在普通窗口上方并可跨全屏显示。",
            toggle: alwaysOnTopSwitch
        ), to: stack)

        return container
    }

    private func makeInfoRow(label: String, valueField: NSTextField) -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let keyField = NSTextField(labelWithString: label)
        keyField.font = .systemFont(ofSize: 12.5, weight: .medium)
        keyField.textColor = .secondaryLabelColor
        keyField.translatesAutoresizingMaskIntoConstraints = false

        valueField.font = .systemFont(ofSize: 12.5)
        valueField.lineBreakMode = .byTruncatingMiddle
        valueField.isSelectable = true
        valueField.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(keyField)
        row.addSubview(valueField)
        NSLayoutConstraint.activate([
            keyField.topAnchor.constraint(equalTo: row.topAnchor),
            keyField.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            keyField.widthAnchor.constraint(equalToConstant: 126),
            keyField.bottomAnchor.constraint(equalTo: row.bottomAnchor),

            valueField.centerYAnchor.constraint(equalTo: keyField.centerYAnchor),
            valueField.leadingAnchor.constraint(equalTo: keyField.trailingAnchor, constant: 8),
            valueField.trailingAnchor.constraint(equalTo: row.trailingAnchor),
        ])
        return row
    }

    private func buildServicesTab() -> NSView {
        let (container, stack) = makeStackContainer()

        addFullWidth(makeInfoRow(label: "Library API", valueField: apiStatusLabel), to: stack)
        addFullWidth(makeInfoRow(label: "DSH 工作台后端", valueField: dshStatusLabel), to: stack)
        addFullWidth(makeInfoRow(label: "辅助功能权限", valueField: axStatusLabel), to: stack)
        addFullWidth(makeInfoRow(label: "开机自启状态", valueField: loginItemPathLabel), to: stack)
        addFullWidth(makeInfoRow(label: "应用包路径", valueField: bundlePathLabel), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        let svcRow = NSStackView()
        svcRow.orientation = .horizontal
        svcRow.spacing = 8
        restartBtn.bezelStyle = .rounded
        restartBtn.keyEquivalent = ""
        stopBtn.bezelStyle = .rounded
        refreshBtn.bezelStyle = .rounded
        let logBtn = NSButton(title: "查看启动日志", target: self, action: #selector(openLogClicked))
        logBtn.bezelStyle = .rounded
        svcRow.addArrangedSubview(restartBtn)
        svcRow.addArrangedSubview(stopBtn)
        svcRow.addArrangedSubview(refreshBtn)
        svcRow.addArrangedSubview(logBtn)
        stack.addArrangedSubview(svcRow)

        addFullWidth(makeSeparator(), to: stack)

        let permRow = NSStackView()
        permRow.orientation = .horizontal
        permRow.spacing = 8
        let axBtn = NSButton(title: "辅助功能设置 ↗", target: self, action: #selector(openAxClicked))
        axBtn.bezelStyle = .rounded
        let resetAxBtn = NSButton(title: "重置旧签名缓存", target: self, action: #selector(resetAxClicked))
        resetAxBtn.bezelStyle = .rounded
        let audioBtn = NSButton(title: "系统音频 / 麦克风 ↗", target: self, action: #selector(openAudioClicked))
        audioBtn.bezelStyle = .rounded
        let revealBtn = NSButton(title: "在访达显示 App", target: self, action: #selector(revealAppClicked))
        revealBtn.bezelStyle = .rounded
        permRow.addArrangedSubview(axBtn)
        permRow.addArrangedSubview(resetAxBtn)
        permRow.addArrangedSubview(audioBtn)
        permRow.addArrangedSubview(revealBtn)
        stack.addArrangedSubview(permRow)

        let signTip = NSTextField(
            wrappingLabelWithString: "提示：若希望今后每次重新编译更新 Siling.app 后不再需要重新勾选辅助功能权限，可在「钥匙串访问 → 证书助理 → 创建证书」创建一个名为 “Siling Local” 的自签名「代码签名」证书，build_app.sh 会自动识别并使用。"
        )
        signTip.font = .systemFont(ofSize: 11.5)
        signTip.textColor = .secondaryLabelColor
        addFullWidth(signTip, to: stack)

        return container
    }

    // MARK: - Actions

    private func wireActions() {
        launchAtLoginSwitch.target = self
        launchAtLoginSwitch.action = #selector(switchChanged(_:))
        launchSilentSwitch.target = self
        launchSilentSwitch.action = #selector(switchChanged(_:))
        autoStartBackendSwitch.target = self
        autoStartBackendSwitch.action = #selector(switchChanged(_:))
        stopBackendOnQuitSwitch.target = self
        stopBackendOnQuitSwitch.action = #selector(switchChanged(_:))
        hibernateOnCloseSwitch.target = self
        hibernateOnCloseSwitch.action = #selector(switchChanged(_:))
        openModeSegment.target = self
        openModeSegment.action = #selector(openModeChanged)
        portSegment.target = self
        portSegment.action = #selector(portChanged)

        showDockSwitch.target = self
        showDockSwitch.action = #selector(switchChanged(_:))
        petEnabledSwitch.target = self
        petEnabledSwitch.action = #selector(switchChanged(_:))
        petFollowCursorSwitch.target = self
        petFollowCursorSwitch.action = #selector(switchChanged(_:))
        petRoamSwitch.target = self
        petRoamSwitch.action = #selector(switchChanged(_:))
        petEdgeSnapSwitch.target = self
        petEdgeSnapSwitch.action = #selector(switchChanged(_:))
        petIdleActionsSwitch.target = self
        petIdleActionsSwitch.action = #selector(switchChanged(_:))
        hotkeysSwitch.target = self
        hotkeysSwitch.action = #selector(switchChanged(_:))
        mailNotifySwitch.target = self
        mailNotifySwitch.action = #selector(switchChanged(_:))
        alwaysOnTopSwitch.target = self
        alwaysOnTopSwitch.action = #selector(switchChanged(_:))

        restartBtn.target = self
        restartBtn.action = #selector(restartBackendClicked)
        stopBtn.target = self
        stopBtn.action = #selector(stopBackendClicked)
        refreshBtn.target = self
        refreshBtn.action = #selector(refreshStatusClicked)
    }

    @objc private func switchChanged(_ sender: NSSwitch) {
        guard !isSyncingUI else { return }
        let on = sender.state == .on
        var patch: [String: Any] = [:]
        switch sender {
        case launchAtLoginSwitch:
            patch["launchAtLogin"] = on
        case launchSilentSwitch:
            patch["launchAtLoginSilently"] = on
        case autoStartBackendSwitch:
            patch["autoStartWorkspace"] = on
        case stopBackendOnQuitSwitch:
            patch["stopBackendOnQuit"] = on
        case hibernateOnCloseSwitch:
            patch["hibernateOnWindowClose"] = on
        case showDockSwitch:
            patch["showFloatingDock"] = on
        case petEnabledSwitch:
            patch["petEnabled"] = on
        case petFollowCursorSwitch:
            patch["petFollowCursor"] = on
        case petRoamSwitch:
            patch["petRoamEnabled"] = on
        case petEdgeSnapSwitch:
            patch["petEdgeSnapEnabled"] = on
        case petIdleActionsSwitch:
            patch["petIdleActionsEnabled"] = on
        case hotkeysSwitch:
            patch["hotkeysEnabled"] = on
        case mailNotifySwitch:
            patch["mailNotificationsEnabled"] = on
        case alwaysOnTopSwitch:
            patch["alwaysOnTop"] = on
        default:
            return
        }
        callbacks.applyPatch(patch)
        syncFromConfig()
        refreshServiceStatus()
    }

    @objc private func openModeChanged() {
        guard !isSyncingUI else { return }
        let modes = ["native", "web", "panel"]
        let idx = openModeSegment.selectedSegment
        guard idx >= 0, idx < modes.count else { return }
        callbacks.applyPatch(["openMode": modes[idx]])
        syncFromConfig()
    }

    @objc private func portChanged() {
        guard !isSyncingUI else { return }
        let port = portSegment.selectedSegment == 1 ? 3082 : 3081
        callbacks.onSelectPort(port)
        refreshServiceStatus()
    }

    @objc private func restartBackendClicked() {
        guard !isServiceActionBusy else { return }
        isServiceActionBusy = true
        restartBtn.isEnabled = false
        stopBtn.isEnabled = false
        restartBtn.title = "正在重启服务…"
        callbacks.onRestartBackend { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.isServiceActionBusy = false
                self.restartBtn.isEnabled = true
                self.stopBtn.isEnabled = true
                self.restartBtn.title = "启动 / 重启全部后端服务"
                self.refreshServiceStatus()
            }
        }
    }

    @objc private func stopBackendClicked() {
        guard !isServiceActionBusy else { return }
        isServiceActionBusy = true
        restartBtn.isEnabled = false
        stopBtn.isEnabled = false
        stopBtn.title = "正在停止…"
        callbacks.onStopBackend { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.isServiceActionBusy = false
                self.restartBtn.isEnabled = true
                self.stopBtn.isEnabled = true
                self.stopBtn.title = "停止全部后端服务"
                self.refreshServiceStatus()
            }
        }
    }

    @objc private func refreshStatusClicked() { refreshServiceStatus() }
    @objc private func openLogClicked() { callbacks.onOpenLog() }
    @objc private func openAxClicked() { callbacks.onOpenAccessibility() }
    @objc private func resetAxClicked() { callbacks.onResetAccessibility() }
    @objc private func openAudioClicked() { callbacks.onOpenAudioSettings() }
    @objc private func revealAppClicked() { callbacks.onRevealApp() }
}
