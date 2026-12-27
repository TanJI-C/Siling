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
        let getClipboardCount: () -> Int
        let onOpenLauncher: () -> Void
        let onOpenClipboardHistory: () -> Void
        let onClearClipboardHistory: () -> Int
        let onPreviewRestReminder: () -> Void
        let onPreviewAggressiveRestReminder: () -> Void
        let getAvailablePetActions: () -> [(id: String, label: String)]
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
    private let petRestReminderSwitch = NSSwitch()
    private let petRestIntervalSegment = NSSegmentedControl(
        labels: ["15分", "30分", "45分", "60分", "90分"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let petRestIntervalField = NSTextField(string: "45")
    private let petRestIntervalStepper = NSStepper()
    private let petRestStyleSegment = NSSegmentedControl(
        labels: ["傲娇督促", "温柔端茶", "随机轮换"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let petRestModeSegment = NSSegmentedControl(
        labels: ["轻量气泡", "居中督促"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let petRestBreakField = NSTextField(string: "5")
    private let petRestBreakStepper = NSStepper()
    private let petRestActionPopup = NSPopUpButton(frame: .zero, pullsDown: false)
    private let petRestPreviewBtn = NSButton(title: "立即试看", target: nil, action: nil)
    private let petRestAggressivePreviewBtn = NSButton(title: "试看居中弹窗", target: nil, action: nil)
    private let hotkeysSwitch = NSSwitch()
    private let mailNotifySwitch = NSSwitch()
    private let alwaysOnTopSwitch = NSSwitch()

    // Tab 3: Quick Launcher & Clipboard History
    private let launcherEnabledSwitch = NSSwitch()
    private let clipboardHistorySwitch = NSSwitch()
    private let clipboardAutoPasteSwitch = NSSwitch()
    private let launcherAnchorSegment = NSSegmentedControl(
        labels: ["智能（热键居中 / 悬浮栏贴边）", "始终屏幕居中", "贴近悬浮伙伴"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let clipboardMaxSegment = NSSegmentedControl(
        labels: ["100 条", "200 条", "500 条"],
        trackingMode: .selectOne,
        target: nil,
        action: nil
    )
    private let clipboardStatsLabel = NSTextField(labelWithString: "—")

    // Tab 4: Services & Permissions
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
        let rect = NSRect(x: 0, y: 0, width: 610, height: 745)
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
        petRestReminderSwitch.state = cfg.petRestReminderEnabled ? .on : .off
        petRestReminderSwitch.isEnabled = cfg.petEnabled
        let restControlsEnabled = cfg.petEnabled && cfg.petRestReminderEnabled
        let restPresets = [15, 30, 45, 60, 90]
        if let presetIdx = restPresets.firstIndex(of: cfg.petRestReminderIntervalMinutes) {
            petRestIntervalSegment.selectedSegment = presetIdx
        } else {
            petRestIntervalSegment.selectedSegment = -1
        }
        petRestIntervalSegment.isEnabled = restControlsEnabled
        petRestIntervalField.stringValue = "\(cfg.petRestReminderIntervalMinutes)"
        petRestIntervalField.isEnabled = restControlsEnabled
        petRestIntervalStepper.integerValue = cfg.petRestReminderIntervalMinutes
        petRestIntervalStepper.isEnabled = restControlsEnabled
        switch cfg.petRestReminderStyle {
        case "tsundere": petRestStyleSegment.selectedSegment = 0
        case "gentle": petRestStyleSegment.selectedSegment = 1
        default: petRestStyleSegment.selectedSegment = 2
        }
        petRestStyleSegment.isEnabled = restControlsEnabled
        petRestModeSegment.selectedSegment = (cfg.petRestReminderMode == "aggressive") ? 1 : 0
        petRestModeSegment.isEnabled = restControlsEnabled
        petRestBreakField.stringValue = "\(cfg.petRestBreakDurationMinutes)"
        petRestBreakField.isEnabled = restControlsEnabled
        petRestBreakStepper.integerValue = cfg.petRestBreakDurationMinutes
        petRestBreakStepper.isEnabled = restControlsEnabled
        rebuildRestActionPopup(selectedId: cfg.petRestAggressiveAction)
        petRestActionPopup.isEnabled = restControlsEnabled
        petRestPreviewBtn.isEnabled = cfg.petEnabled
        petRestAggressivePreviewBtn.isEnabled = cfg.petEnabled
        hotkeysSwitch.state = cfg.hotkeysEnabled ? .on : .off
        mailNotifySwitch.state = cfg.mailNotificationsEnabled ? .on : .off
        alwaysOnTopSwitch.state = cfg.alwaysOnTop ? .on : .off

        launcherEnabledSwitch.state = cfg.launcherEnabled ? .on : .off
        clipboardHistorySwitch.state = cfg.clipboardHistoryEnabled ? .on : .off
        clipboardAutoPasteSwitch.state = cfg.clipboardAutoPaste ? .on : .off
        clipboardAutoPasteSwitch.isEnabled = cfg.clipboardHistoryEnabled
        switch cfg.launcherAnchorMode {
        case "center": launcherAnchorSegment.selectedSegment = 1
        case "dock": launcherAnchorSegment.selectedSegment = 2
        default: launcherAnchorSegment.selectedSegment = 0
        }
        if cfg.clipboardHistoryMaxItems <= 120 {
            clipboardMaxSegment.selectedSegment = 0
        } else if cfg.clipboardHistoryMaxItems <= 300 {
            clipboardMaxSegment.selectedSegment = 1
        } else {
            clipboardMaxSegment.selectedSegment = 2
        }
        clipboardStatsLabel.stringValue = "当前已记录 \(callbacks.getClipboardCount()) 条（自动忽略密码管理器敏感内容，保留 \(cfg.clipboardHistoryRetentionDays) 天）"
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

        let tabLauncher = NSTabViewItem(identifier: "launcher")
        tabLauncher.label = "快捷启动与剪贴板"
        tabLauncher.view = buildLauncherTab()
        tabView.addTabViewItem(tabLauncher)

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

        addFullWidth(makeSwitchRow(
            title: "定时提醒休息（傲娇督促 / 温柔端茶）",
            subtitle: "可在悬浮窗随时设置倒计时；离开电脑超过 5 分钟或系统休眠唤醒后自动重置计时。",
            toggle: petRestReminderSwitch
        ), to: stack)

        addFullWidth(makeRestIntervalRow(), to: stack)
        addFullWidth(makeRestStyleRow(), to: stack)
        addFullWidth(makeRestModeAndBreakRow(), to: stack)
        addFullWidth(makeRestActionRow(), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        addFullWidth(makeSwitchRow(
            title: "启用剪藏全局快捷键（默认 ⌥S / ⌥N / ⌥C / ⌥X / ⌥V）",
            subtitle: "可在任意软件中一键收集片段或带划词呼出随心聊；在主界面「设置 → 快捷键」可修改或删除。",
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

    private func makeRestIntervalRow() -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: "提醒间隔")
        label.font = .systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false

        petRestIntervalSegment.translatesAutoresizingMaskIntoConstraints = false
        petRestIntervalSegment.segmentStyle = .rounded
        petRestIntervalSegment.controlSize = .small

        let formatter = NumberFormatter()
        formatter.numberStyle = .none
        formatter.allowsFloats = false
        formatter.minimum = NSNumber(value: ClipperConfig.minPetRestReminderIntervalMinutes)
        formatter.maximum = NSNumber(value: ClipperConfig.maxPetRestReminderIntervalMinutes)
        petRestIntervalField.formatter = formatter
        petRestIntervalField.alignment = .right
        petRestIntervalField.controlSize = .small
        petRestIntervalField.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        petRestIntervalField.bezelStyle = .roundedBezel
        (petRestIntervalField.cell as? NSTextFieldCell)?.sendsActionOnEndEditing = true
        petRestIntervalField.translatesAutoresizingMaskIntoConstraints = false

        petRestIntervalStepper.minValue = Double(ClipperConfig.minPetRestReminderIntervalMinutes)
        petRestIntervalStepper.maxValue = Double(ClipperConfig.maxPetRestReminderIntervalMinutes)
        petRestIntervalStepper.increment = 5
        petRestIntervalStepper.valueWraps = false
        petRestIntervalStepper.controlSize = .small
        petRestIntervalStepper.translatesAutoresizingMaskIntoConstraints = false

        let unitLabel = NSTextField(labelWithString: "分钟")
        unitLabel.font = .systemFont(ofSize: 12)
        unitLabel.textColor = .secondaryLabelColor
        unitLabel.translatesAutoresizingMaskIntoConstraints = false

        petRestPreviewBtn.bezelStyle = .rounded
        petRestPreviewBtn.controlSize = .small
        petRestPreviewBtn.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(label)
        row.addSubview(petRestIntervalSegment)
        row.addSubview(petRestIntervalField)
        row.addSubview(petRestIntervalStepper)
        row.addSubview(unitLabel)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            label.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestIntervalSegment.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 10),
            petRestIntervalSegment.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestIntervalField.leadingAnchor.constraint(equalTo: petRestIntervalSegment.trailingAnchor, constant: 10),
            petRestIntervalField.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            petRestIntervalField.widthAnchor.constraint(equalToConstant: 46),

            petRestIntervalStepper.leadingAnchor.constraint(equalTo: petRestIntervalField.trailingAnchor, constant: 2),
            petRestIntervalStepper.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            unitLabel.leadingAnchor.constraint(equalTo: petRestIntervalStepper.trailingAnchor, constant: 4),
            unitLabel.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            row.heightAnchor.constraint(equalToConstant: 26),
        ])
        return row
    }

    private func makeRestStyleRow() -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: "提醒风格")
        label.font = .systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false

        petRestStyleSegment.translatesAutoresizingMaskIntoConstraints = false
        petRestStyleSegment.segmentStyle = .rounded
        petRestStyleSegment.controlSize = .small

        petRestPreviewBtn.bezelStyle = .rounded
        petRestPreviewBtn.controlSize = .small
        petRestPreviewBtn.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(label)
        row.addSubview(petRestStyleSegment)
        row.addSubview(petRestPreviewBtn)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            label.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestStyleSegment.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 10),
            petRestStyleSegment.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestPreviewBtn.trailingAnchor.constraint(equalTo: row.trailingAnchor),
            petRestPreviewBtn.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            row.heightAnchor.constraint(equalToConstant: 26),
        ])
        return row
    }

    private func makeRestModeAndBreakRow() -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: "提醒模式")
        label.font = .systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false

        petRestModeSegment.translatesAutoresizingMaskIntoConstraints = false
        petRestModeSegment.segmentStyle = .rounded
        petRestModeSegment.controlSize = .small

        let breakLabel = NSTextField(labelWithString: "休息时长")
        breakLabel.font = .systemFont(ofSize: 12.5, weight: .medium)
        breakLabel.textColor = .secondaryLabelColor
        breakLabel.translatesAutoresizingMaskIntoConstraints = false

        let formatter = NumberFormatter()
        formatter.numberStyle = .none
        formatter.allowsFloats = false
        formatter.minimum = NSNumber(value: ClipperConfig.minPetRestBreakDurationMinutes)
        formatter.maximum = NSNumber(value: ClipperConfig.maxPetRestBreakDurationMinutes)
        petRestBreakField.formatter = formatter
        petRestBreakField.alignment = .right
        petRestBreakField.controlSize = .small
        petRestBreakField.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        petRestBreakField.bezelStyle = .roundedBezel
        (petRestBreakField.cell as? NSTextFieldCell)?.sendsActionOnEndEditing = true
        petRestBreakField.translatesAutoresizingMaskIntoConstraints = false

        petRestBreakStepper.minValue = Double(ClipperConfig.minPetRestBreakDurationMinutes)
        petRestBreakStepper.maxValue = Double(ClipperConfig.maxPetRestBreakDurationMinutes)
        petRestBreakStepper.increment = 1
        petRestBreakStepper.valueWraps = false
        petRestBreakStepper.controlSize = .small
        petRestBreakStepper.translatesAutoresizingMaskIntoConstraints = false

        let unitLabel = NSTextField(labelWithString: "分钟")
        unitLabel.font = .systemFont(ofSize: 12)
        unitLabel.textColor = .secondaryLabelColor
        unitLabel.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(label)
        row.addSubview(petRestModeSegment)
        row.addSubview(breakLabel)
        row.addSubview(petRestBreakField)
        row.addSubview(petRestBreakStepper)
        row.addSubview(unitLabel)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            label.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestModeSegment.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 10),
            petRestModeSegment.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            breakLabel.leadingAnchor.constraint(equalTo: petRestModeSegment.trailingAnchor, constant: 18),
            breakLabel.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestBreakField.leadingAnchor.constraint(equalTo: breakLabel.trailingAnchor, constant: 8),
            petRestBreakField.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            petRestBreakField.widthAnchor.constraint(equalToConstant: 42),

            petRestBreakStepper.leadingAnchor.constraint(equalTo: petRestBreakField.trailingAnchor, constant: 2),
            petRestBreakStepper.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            unitLabel.leadingAnchor.constraint(equalTo: petRestBreakStepper.trailingAnchor, constant: 4),
            unitLabel.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            row.heightAnchor.constraint(equalToConstant: 26),
        ])
        return row
    }

    private func makeRestActionRow() -> NSView {
        let row = NSView()
        row.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: "居中动作")
        label.font = .systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false

        petRestActionPopup.controlSize = .small
        petRestActionPopup.translatesAutoresizingMaskIntoConstraints = false

        petRestAggressivePreviewBtn.bezelStyle = .rounded
        petRestAggressivePreviewBtn.controlSize = .small
        petRestAggressivePreviewBtn.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(label)
        row.addSubview(petRestActionPopup)
        row.addSubview(petRestAggressivePreviewBtn)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            label.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            petRestActionPopup.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 10),
            petRestActionPopup.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            petRestActionPopup.widthAnchor.constraint(greaterThanOrEqualToConstant: 210),

            petRestAggressivePreviewBtn.trailingAnchor.constraint(equalTo: row.trailingAnchor),
            petRestAggressivePreviewBtn.centerYAnchor.constraint(equalTo: row.centerYAnchor),

            row.heightAnchor.constraint(equalToConstant: 26),
        ])
        return row
    }

    private func rebuildRestActionPopup(selectedId: String) {
        let normalized = ClipperConfig.normalizeRestAggressiveAction(selectedId)
        petRestActionPopup.removeAllItems()
        let autoItem = NSMenuItem(title: "跟随提醒风格（傲娇 / 温柔 / 随机）", action: nil, keyEquivalent: "")
        autoItem.representedObject = ClipperConfig.defaultPetRestAggressiveAction
        petRestActionPopup.menu?.addItem(autoItem)

        var selectedItem: NSMenuItem = autoItem
        for opt in callbacks.getAvailablePetActions() {
            let item = NSMenuItem(title: opt.label, action: nil, keyEquivalent: "")
            item.representedObject = opt.id
            petRestActionPopup.menu?.addItem(item)
            if opt.id.lowercased() == normalized {
                selectedItem = item
            }
        }
        petRestActionPopup.select(selectedItem)
    }

    private func buildLauncherTab() -> NSView {
        let (container, stack) = makeStackContainer()

        addFullWidth(makeSwitchRow(
            title: "启用快捷启动器与全局热键（⌥Space 检索 / ⌥A 剪贴板历史）",
            subtitle: "原生毫秒级浮窗：支持应用检索（中英文与拼音首字母）、Spotlight 本地文件检索、剪贴板历史与 Siling 快捷联动，无需等待后端启动。",
            toggle: launcherEnabledSwitch
        ), to: stack)

        addFullWidth(makeSegmentedRow(
            title: "启动面板呼出位置",
            subtitle: "默认热键呼出时在屏幕中上方居中，点击悬浮栏/桌宠按钮时贴近悬浮伙伴展开。",
            control: launcherAnchorSegment
        ), to: stack)

        addFullWidth(makeSeparator(), to: stack)

        addFullWidth(makeSwitchRow(
            title: "开启后台剪贴板历史记录（文本 / 链接 / 图片 / 文件）",
            subtitle: "自动跳过 1Password / 钥匙串等密码管理器的隐藏标记内容，并与划词剪藏（⌥C / ⌥S）去重避免污染历史。",
            toggle: clipboardHistorySwitch
        ), to: stack)

        addFullWidth(makeSwitchRow(
            title: "在剪贴板历史按回车自动粘贴回原应用",
            subtitle: "自动将焦点归还上一个窗口并粘贴（需辅助功能权限；未授权时自动降级为复制回剪贴板）。支持 ⇧↩ 纯文本、⌘↩ 入剪藏、⌥↩ 问随心聊。",
            toggle: clipboardAutoPasteSwitch
        ), to: stack)

        addFullWidth(makeSegmentedRow(
            title: "剪贴板历史最大保留条数（置顶条目永不自动清理）",
            subtitle: "历史记录加密权限（0o600）存储在 Siling Data/data/runtime/clipboard/。",
            control: clipboardMaxSegment
        ), to: stack)

        clipboardStatsLabel.font = .systemFont(ofSize: 11.5)
        clipboardStatsLabel.textColor = .secondaryLabelColor
        addFullWidth(clipboardStatsLabel, to: stack)

        let btnRow = NSStackView()
        btnRow.orientation = .horizontal
        btnRow.spacing = 8
        let openLauncherBtn = NSButton(title: "打开启动面板（⌥Space）", target: self, action: #selector(openLauncherClicked))
        openLauncherBtn.bezelStyle = .rounded
        let openClipHistBtn = NSButton(title: "打开剪贴板历史（⌥A）", target: self, action: #selector(openClipboardHistoryClicked))
        openClipHistBtn.bezelStyle = .rounded
        let clearClipBtn = NSButton(title: "清空非置顶历史", target: self, action: #selector(clearClipboardHistoryClicked))
        clearClipBtn.bezelStyle = .rounded
        btnRow.addArrangedSubview(openLauncherBtn)
        btnRow.addArrangedSubview(openClipHistBtn)
        btnRow.addArrangedSubview(clearClipBtn)
        stack.addArrangedSubview(btnRow)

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
        petRestReminderSwitch.target = self
        petRestReminderSwitch.action = #selector(switchChanged(_:))
        petRestIntervalSegment.target = self
        petRestIntervalSegment.action = #selector(petRestIntervalSegmentChanged)
        petRestIntervalField.target = self
        petRestIntervalField.action = #selector(petRestIntervalFieldCommitted)
        petRestIntervalStepper.target = self
        petRestIntervalStepper.action = #selector(petRestIntervalStepperChanged)
        petRestStyleSegment.target = self
        petRestStyleSegment.action = #selector(petRestStyleSegmentChanged)
        petRestModeSegment.target = self
        petRestModeSegment.action = #selector(petRestModeSegmentChanged)
        petRestBreakField.target = self
        petRestBreakField.action = #selector(petRestBreakFieldCommitted)
        petRestBreakStepper.target = self
        petRestBreakStepper.action = #selector(petRestBreakStepperChanged)
        petRestActionPopup.target = self
        petRestActionPopup.action = #selector(petRestActionPopupChanged)
        petRestPreviewBtn.target = self
        petRestPreviewBtn.action = #selector(petRestPreviewClicked)
        petRestAggressivePreviewBtn.target = self
        petRestAggressivePreviewBtn.action = #selector(petRestAggressivePreviewClicked)
        hotkeysSwitch.target = self
        hotkeysSwitch.action = #selector(switchChanged(_:))
        mailNotifySwitch.target = self
        mailNotifySwitch.action = #selector(switchChanged(_:))
        alwaysOnTopSwitch.target = self
        alwaysOnTopSwitch.action = #selector(switchChanged(_:))

        launcherEnabledSwitch.target = self
        launcherEnabledSwitch.action = #selector(switchChanged(_:))
        clipboardHistorySwitch.target = self
        clipboardHistorySwitch.action = #selector(switchChanged(_:))
        clipboardAutoPasteSwitch.target = self
        clipboardAutoPasteSwitch.action = #selector(switchChanged(_:))
        launcherAnchorSegment.target = self
        launcherAnchorSegment.action = #selector(launcherAnchorChanged)
        clipboardMaxSegment.target = self
        clipboardMaxSegment.action = #selector(clipboardMaxChanged)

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
        case petRestReminderSwitch:
            patch["petRestReminderEnabled"] = on
        case hotkeysSwitch:
            patch["hotkeysEnabled"] = on
        case mailNotifySwitch:
            patch["mailNotificationsEnabled"] = on
        case alwaysOnTopSwitch:
            patch["alwaysOnTop"] = on
        case launcherEnabledSwitch:
            patch["launcherEnabled"] = on
        case clipboardHistorySwitch:
            patch["clipboardHistoryEnabled"] = on
        case clipboardAutoPasteSwitch:
            patch["clipboardAutoPaste"] = on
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
    @objc private func openLauncherClicked() { callbacks.onOpenLauncher() }
    @objc private func openClipboardHistoryClicked() { callbacks.onOpenClipboardHistory() }

    @objc private func launcherAnchorChanged() {
        guard !isSyncingUI else { return }
        let modes = ["auto", "center", "dock"]
        let idx = launcherAnchorSegment.selectedSegment
        guard idx >= 0, idx < modes.count else { return }
        callbacks.applyPatch(["launcherAnchorMode": modes[idx]])
        syncFromConfig()
    }

    @objc private func clipboardMaxChanged() {
        guard !isSyncingUI else { return }
        let counts = [100, 200, 500]
        let idx = clipboardMaxSegment.selectedSegment
        guard idx >= 0, idx < counts.count else { return }
        callbacks.applyPatch(["clipboardHistoryMaxItems": counts[idx]])
        syncFromConfig()
    }

    @objc private func clearClipboardHistoryClicked() {
        _ = callbacks.onClearClipboardHistory()
        syncFromConfig()
    }

    @objc private func petRestIntervalSegmentChanged() {
        guard !isSyncingUI else { return }
        let presets = [15, 30, 45, 60, 90]
        let idx = petRestIntervalSegment.selectedSegment
        guard idx >= 0, idx < presets.count else { return }
        callbacks.applyPatch(["petRestReminderEnabled": true, "petRestReminderIntervalMinutes": presets[idx]])
        syncFromConfig()
    }

    @objc private func petRestIntervalFieldCommitted() {
        guard !isSyncingUI else { return }
        let raw = petRestIntervalField.integerValue
        let clamped = ClipperConfig.clampRestReminderIntervalMinutes(raw > 0 ? raw : callbacks.getConfig().petRestReminderIntervalMinutes)
        callbacks.applyPatch(["petRestReminderEnabled": true, "petRestReminderIntervalMinutes": clamped])
        syncFromConfig()
    }

    @objc private func petRestIntervalStepperChanged() {
        guard !isSyncingUI else { return }
        let clamped = ClipperConfig.clampRestReminderIntervalMinutes(petRestIntervalStepper.integerValue)
        callbacks.applyPatch(["petRestReminderEnabled": true, "petRestReminderIntervalMinutes": clamped])
        syncFromConfig()
    }

    @objc private func petRestStyleSegmentChanged() {
        guard !isSyncingUI else { return }
        let styles = ["tsundere", "gentle", "random"]
        let idx = petRestStyleSegment.selectedSegment
        guard idx >= 0, idx < styles.count else { return }
        callbacks.applyPatch(["petRestReminderStyle": styles[idx]])
        syncFromConfig()
    }

    @objc private func petRestPreviewClicked() {
        callbacks.onPreviewRestReminder()
    }

    @objc private func petRestModeSegmentChanged() {
        guard !isSyncingUI else { return }
        let mode = petRestModeSegment.selectedSegment == 1 ? "aggressive" : "bubble"
        callbacks.applyPatch(["petRestReminderMode": mode])
        syncFromConfig()
    }

    @objc private func petRestBreakFieldCommitted() {
        guard !isSyncingUI else { return }
        let raw = petRestBreakField.integerValue
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(raw > 0 ? raw : callbacks.getConfig().petRestBreakDurationMinutes)
        callbacks.applyPatch(["petRestBreakDurationMinutes": clamped])
        syncFromConfig()
    }

    @objc private func petRestBreakStepperChanged() {
        guard !isSyncingUI else { return }
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(petRestBreakStepper.integerValue)
        callbacks.applyPatch(["petRestBreakDurationMinutes": clamped])
        syncFromConfig()
    }

    @objc private func petRestActionPopupChanged() {
        guard !isSyncingUI else { return }
        guard let raw = petRestActionPopup.selectedItem?.representedObject as? String else { return }
        callbacks.applyPatch(["petRestAggressiveAction": ClipperConfig.normalizeRestAggressiveAction(raw)])
        syncFromConfig()
    }

    @objc private func petRestAggressivePreviewClicked() {
        callbacks.onPreviewAggressiveRestReminder()
    }
}
