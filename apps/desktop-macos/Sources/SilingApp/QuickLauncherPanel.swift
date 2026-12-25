import AppKit
import SilingCore

enum LauncherTab: Int, CaseIterable {
    case all = 0
    case apps = 1
    case files = 2
    case clipboard = 3

    var title: String {
        switch self {
        case .all: return "全部"
        case .apps: return "应用"
        case .files: return "文件"
        case .clipboard: return "剪贴板"
        }
    }

    var placeholder: String {
        switch self {
        case .all: return "检索应用、文件、剪贴板、计算或动作…（f 找文件 · c 剪贴板）"
        case .apps: return "检索本机应用（支持中英文与拼音首字母）…"
        case .files: return "检索本地文件（Spotlight 实时索引）…"
        case .clipboard: return "检索剪贴板历史（文本、链接、图片、文件）…"
        }
    }
}

enum LauncherTriggerSource {
    case hotkey
    case dock
    case menu
}

struct LauncherQuickAction: Equatable {
    let id: String
    let title: String
    let subtitle: String
    let symbol: String
    let shortcutHint: String
    let keywords: [String]
}

private enum LauncherRowItem {
    case section(String)
    case calculator(QuickCalculatorResult)
    case app(IndexedApp)
    case file(FileSearchResult)
    case clipboard(ClipboardHistoryItem)
    case action(LauncherQuickAction)

    var isSelectable: Bool {
        if case .section = self { return false }
        return true
    }
}

private final class LauncherTableView: NSTableView {
    var onHoverRow: ((Int) -> Void)?
    var onContextMenuForRow: ((Int) -> NSMenu?)?
    private var hoverTrackingArea: NSTrackingArea?
    private var lastHoverPoint: NSPoint = .zero
    private var lastHoverRow: Int = -1

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = hoverTrackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverTrackingArea = area
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        let loc = convert(event.locationInWindow, from: nil)
        guard hypot(loc.x - lastHoverPoint.x, loc.y - lastHoverPoint.y) >= 1.5 else { return }
        lastHoverPoint = loc
        let row = self.row(at: loc)
        if row >= 0 && row != lastHoverRow {
            lastHoverRow = row
            onHoverRow?(row)
        }
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        lastHoverRow = -1
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let loc = convert(event.locationInWindow, from: nil)
        let row = self.row(at: loc)
        guard row >= 0 else { return nil }
        return onContextMenuForRow?(row)
    }
}

private final class LauncherMenuActionBox: NSObject {
    let handler: () -> Void
    init(_ handler: @escaping () -> Void) {
        self.handler = handler
    }
}

private final class LauncherNSPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if handleStandardEditKeyEquivalent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

private final class ConstrainedPreviewImageView: NSImageView {
    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric)
    }
}

private final class LauncherBorderOverlayView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 16
        layer?.borderWidth = 1.0
        layer?.backgroundColor = NSColor.clear.cgColor
        updateBorder()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateBorder()
    }

    private func updateBorder() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            layer?.borderColor = isDark
                ? NSColor.white.withAlphaComponent(0.16).cgColor
                : NSColor.black.withAlphaComponent(0.11).cgColor
        }
    }
}

private final class LauncherTableRowView: NSTableRowView {
    private static let silingCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)

    override func drawSelection(in dirtyRect: NSRect) {
        guard selectionHighlightStyle != .none else { return }
        let inset = bounds.insetBy(dx: 8, dy: 2)
        let path = NSBezierPath(roundedRect: inset, xRadius: 8, yRadius: 8)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isDark {
            Self.silingCrimson.withAlphaComponent(0.30).setFill()
            path.fill()
            Self.silingCrimson.withAlphaComponent(0.56).setStroke()
            path.lineWidth = 1.0
            path.stroke()
        } else {
            Self.silingCrimson.withAlphaComponent(0.17).setFill()
            path.fill()
            Self.silingCrimson.withAlphaComponent(0.38).setStroke()
            path.lineWidth = 1.0
            path.stroke()
        }
    }

    override var interiorBackgroundStyle: NSView.BackgroundStyle { .normal }
}

private final class LauncherTabButton: NSButton {
    private static let silingCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    var isTabSelected: Bool = false {
        didSet { refreshStyle() }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        bezelStyle = .regularSquare
        focusRingType = .none
        wantsLayer = true
        layer?.cornerRadius = 7
        font = .systemFont(ofSize: 11.5, weight: .medium)
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 24).isActive = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshStyle()
    }

    func refreshStyle() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            if isTabSelected {
                layer?.backgroundColor = Self.silingCrimson.withAlphaComponent(isDark ? 0.28 : 0.15).cgColor
                contentTintColor = Self.silingCrimson
                attributedTitle = NSAttributedString(
                    string: title,
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                        .foregroundColor: isDark ? NSColor(srgbRed: 1.0, green: 0.45, blue: 0.45, alpha: 1.0) : Self.silingCrimson,
                    ]
                )
            } else {
                layer?.backgroundColor = NSColor.clear.cgColor
                attributedTitle = NSAttributedString(
                    string: title,
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 11.5, weight: .medium),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]
                )
            }
        }
    }
}

/// Native macOS Raycast-style frosted glass Command Launcher combining:
/// 1) App Search (localized + English + Pinyin + frecency)
/// 2) Local File Search (Spotlight NSMetadataQuery + recent files)
/// 3) Clipboard History (split-pane text/link/image/file preview + pin/delete/auto-paste)
/// 4) Deep Siling integration (Quick Clip, Quick Chat, Workspace tabs, Meeting Markers)
final class QuickLauncherPanelController: NSObject, NSWindowDelegate, NSTextFieldDelegate, NSTableViewDataSource, NSTableViewDelegate, NSMenuDelegate {
    struct Callbacks {
        let getConfig: () -> ClipperConfig
        let isRecordingActive: () -> Bool
        let onLaunchApp: (_ app: IndexedApp) -> Void
        let onRevealInFinder: (_ path: String) -> Void
        let onOpenFile: (_ file: FileSearchResult) -> Void
        let onSendFileToClip: (_ file: FileSearchResult) -> Void
        let onPasteClipboardItem: (
            _ item: ClipboardHistoryItem,
            _ plainTextOnly: Bool,
            _ autoPaste: Bool,
            _ targetApp: NSRunningApplication?,
            _ targetWindow: NSWindow?
        ) -> Void
        let onSendClipboardToClip: (_ item: ClipboardHistoryItem) -> Void
        let onSendClipboardToQuickChat: (_ item: ClipboardHistoryItem, _ targetApp: NSRunningApplication?) -> Void
        let onPinClipboardItemImage: (_ item: ClipboardHistoryItem) -> Void
        let onExecuteQuickAction: (_ actionId: String, _ queryText: String, _ targetApp: NSRunningApplication?) -> Void
        let onToast: (_ message: String, _ duration: TimeInterval) -> Void
    }

    private static let silingCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    private static let silingCaretColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 1.0, green: 100.0 / 255.0, blue: 100.0 / 255.0, alpha: 1.0)
            : NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    }
    private static let silingSelectionBackground = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 1.0, green: 77.0 / 255.0, blue: 79.0 / 255.0, alpha: 0.54)
            : NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 0.42)
    }
    private static let silingSelectionForeground = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white
            : NSColor(srgbRed: 15.0 / 255.0, green: 17.0 / 255.0, blue: 21.0 / 255.0, alpha: 1.0)
    }
    private static var silingSelectedTextAttributes: [NSAttributedString.Key: Any] {
        [
            .backgroundColor: silingSelectionBackground,
            .foregroundColor: silingSelectionForeground,
        ]
    }
    private static let panelWidth: CGFloat = 740
    private static let panelHeight: CGFloat = 490
    private static let rowCellID = NSUserInterfaceItemIdentifier("LauncherItemCell")
    private static let sectionCellID = NSUserInterfaceItemIdentifier("LauncherSectionCell")
    private static let calculatorCellID = NSUserInterfaceItemIdentifier("LauncherCalculatorCell")

    private let appIndex: AppSearchIndex
    private let fileEngine: FileSearchEngine
    private let clipboardStore: ClipboardHistoryStore
    private let frecency: FrecencyStore
    private let callbacks: Callbacks

    private let panel: LauncherNSPanel
    private let glassView = NSVisualEffectView()
    private let borderView = LauncherBorderOverlayView()
    private let searchIconView = NSImageView()
    private let searchField = NSTextField()
    private let searchSpinner = NSProgressIndicator()
    private let tabStack = NSStackView()
    private var tabButtons: [LauncherTabButton] = []

    // Main split content: left list + right clipboard preview (visible in Clipboard tab)
    private let bodyContainer = NSView()
    private let listScrollView = NSScrollView()
    private let tableView = LauncherTableView()
    private let emptyStateLabel = NSTextField(labelWithString: "")

    private let previewDivider = NSView()
    private let previewContainer = NSView()
    private let previewKindBadge = NSTextField(labelWithString: "")
    private let previewMetaLabel = NSTextField(labelWithString: "")
    private let previewPinBtn = NSButton(title: "", target: nil, action: nil)
    private let previewDeleteBtn = NSButton(title: "", target: nil, action: nil)
    private let previewTextScroll = NSScrollView()
    private let previewTextView = NSTextView()
    private let previewImageBackdrop = NSView()
    private let previewImageView = ConstrainedPreviewImageView()
    private let previewActionBar = NSStackView()
    private let previewPasteBtn = NSButton(title: "粘贴 ↩", target: nil, action: nil)
    private let previewPlainBtn = NSButton(title: "纯文本 ⇧↩", target: nil, action: nil)
    private let previewPinScreenBtn = NSButton(title: "📌 贴图", target: nil, action: nil)
    private let previewClipBtn = NSButton(title: "入剪藏 ⌘↩", target: nil, action: nil)
    private let previewChatBtn = NSButton(title: "问随心聊 ⌥↩", target: nil, action: nil)

    private var listTrailingToBodyConstraint: NSLayoutConstraint!
    private var listTrailingToPreviewConstraint: NSLayoutConstraint!

    // Bottom footer bar
    private let footerStatusLabel = NSTextField(labelWithString: "")
    private let footerHintsLabel = NSTextField(labelWithString: "")

    private var activeTab: LauncherTab = .all
    private var rows: [LauncherRowItem] = []
    private var fileResults: [FileSearchResult] = []
    private var isSearchingFiles = false
    private var previousApp: NSRunningApplication?
    private weak var previousSilingWindow: NSWindow?
    private var keyMonitor: Any?
    private let iconCache = NSCache<NSString, NSImage>()
    private var suppressResignHide = false

    private static let builtInActions: [LauncherQuickAction] = [
        LauncherQuickAction(
            id: "capture-screenshot",
            title: "截屏直问 / 贴图置顶",
            subtitle: "框选截屏（自动识别窗口/UI/画面区块），成功后自动入剪贴板；编辑态按 F3 直接贴出",
            symbol: "camera.viewfinder",
            shortcutHint: "F1",
            keywords: ["screenshot", "snip", "snipaste", "jietu", "jt", "f1", "截屏", "截图", "框选", "贴图"]
        ),
        LauncherQuickAction(
            id: "pin-clipboard",
            title: "贴图置顶剪贴板最新内容",
            subtitle: "将剪贴板最新一条图片或文本置顶悬停在屏幕上（支持滚轮缩放、双击关闭）",
            symbol: "pin.fill",
            shortcutHint: "F3",
            keywords: ["pin", "tietu", "tt", "snipaste", "f3", "贴图", "置顶", "图片"]
        ),
        LauncherQuickAction(
            id: "quick-note",
            title: "打开随手记",
            subtitle: "弹出置顶多标签临时便签（类 VS Code 临时页，热退出自动保存，一键转存笔记）",
            symbol: "square.and.pencil",
            shortcutHint: "⌥N",
            keywords: ["suishouji", "ssj", "note", "scratch", "scratchpad", "draft", "memo", "untitled", "随手记", "便签", "草稿", "临时", "记一下"]
        ),
        LauncherQuickAction(
            id: "quick-chat",
            title: "打开随心聊",
            subtitle: "弹出置顶轻量 AI 问答窗（⌥S 可带划词）",
            symbol: "sparkles",
            shortcutHint: "⌥S",
            keywords: ["suixinliao", "sxl", "chat", "ai", "ask", "随心聊", "问答"]
        ),
        LauncherQuickAction(
            id: "open-agents",
            title: "打开 Agent 工作台",
            subtitle: "切换至统一多 Agent 主工作区",
            symbol: "cpu",
            shortcutHint: "⌘1",
            keywords: ["agent", "workspace", "gongzuotai", "gzt", "工作台", "智能体"]
        ),
        LauncherQuickAction(
            id: "open-library",
            title: "打开 Library 论文与笔记",
            subtitle: "进入论文库、笔记与科研阅读工作区",
            symbol: "books.vertical",
            shortcutHint: "⌘2",
            keywords: ["library", "paper", "notes", "lunwen", "biji", "论文", "笔记"]
        ),
        LauncherQuickAction(
            id: "open-personal",
            title: "打开个人管家",
            subtitle: "查看今日聚焦、日程与事项",
            symbol: "calendar.badge.clock",
            shortcutHint: "⌘3",
            keywords: ["personal", "calendar", "guanjia", "richeng", "个人管家", "日程", "待办"]
        ),
        LauncherQuickAction(
            id: "open-mail",
            title: "打开邮件收件箱",
            subtitle: "查看本地统一收件箱与 AI 分诊",
            symbol: "envelope",
            shortcutHint: "⌘4",
            keywords: ["mail", "email", "youjian", "yj", "邮件", "邮箱"]
        ),
        LauncherQuickAction(
            id: "open-clip",
            title: "打开随手剪藏",
            subtitle: "浏览与整理已收集的文本与文档片段（⌥X）",
            symbol: "scissors",
            shortcutHint: "⌥X",
            keywords: ["clip", "jiancang", "jc", "随手剪藏", "剪藏"]
        ),
        LauncherQuickAction(
            id: "toggle-recording",
            title: "开始 / 停止会议双轨录音",
            subtitle: "录制系统音频与麦克风双轨会议音频",
            symbol: "record.circle",
            shortcutHint: "",
            keywords: ["record", "meeting", "luyin", "huiyi", "录音", "会议"]
        ),
        LauncherQuickAction(
            id: "open-settings",
            title: "打开 Siling 偏好设置",
            subtitle: "配置快捷启动、剪贴板历史、开机自启与桌宠",
            symbol: "gearshape",
            shortcutHint: "⌘,",
            keywords: ["settings", "preferences", "shezhi", "sz", "设置", "偏好"]
        ),
    ]

    var isVisible: Bool { panel.isVisible }

    init(
        appIndex: AppSearchIndex,
        fileEngine: FileSearchEngine,
        clipboardStore: ClipboardHistoryStore,
        frecency: FrecencyStore,
        callbacks: Callbacks
    ) {
        self.appIndex = appIndex
        self.fileEngine = fileEngine
        self.clipboardStore = clipboardStore
        self.frecency = frecency
        self.callbacks = callbacks

        let rect = NSRect(x: 0, y: 0, width: Self.panelWidth, height: Self.panelHeight)
        self.panel = LauncherNSPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        super.init()

        iconCache.countLimit = 240

        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let fixedSize = NSSize(width: Self.panelWidth, height: Self.panelHeight)
        panel.minSize = fixedSize
        panel.maxSize = fixedSize
        panel.delegate = self

        buildUI()
        installKeyMonitor()
    }

    deinit {
        if let m = keyMonitor {
            NSEvent.removeMonitor(m)
        }
    }

    // MARK: - Public Show / Hide / Toggle

    func toggle(
        tab: LauncherTab = .all,
        source: LauncherTriggerSource = .hotkey,
        dockFrame: NSRect? = nil,
        returningFocusTo app: NSRunningApplication? = nil
    ) {
        if panel.isVisible && panel.isKeyWindow && activeTab == tab {
            hide(restoreFocus: true)
            return
        }
        show(tab: tab, source: source, dockFrame: dockFrame, returningFocusTo: app)
    }

    func show(
        tab: LauncherTab = .all,
        source: LauncherTriggerSource = .hotkey,
        dockFrame: NSRect? = nil,
        returningFocusTo app: NSRunningApplication? = nil
    ) {
        if !panel.isVisible {
            let front = app ?? NSWorkspace.shared.frontmostApplication
            if let front, front.bundleIdentifier != Bundle.main.bundleIdentifier {
                previousApp = front
                previousSilingWindow = nil
            } else {
                // User triggered from inside Siling's own window (e.g. main workspace or Quick Chat)
                let activeWin = NSApp.keyWindow
                if let activeWin, activeWin !== panel {
                    previousSilingWindow = activeWin
                    previousApp = nil
                } else if let fallbackFront = NSWorkspace.shared.frontmostApplication,
                          fallbackFront.bundleIdentifier != Bundle.main.bundleIdentifier {
                    previousApp = fallbackFront
                    previousSilingWindow = nil
                }
            }
        }

        activeTab = tab
        searchField.stringValue = ""
        updateTabButtons()
        updatePreviewPaneVisibility()
        positionPanel(source: source, dockFrame: dockFrame)

        panel.level = .floating
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(searchField)
        styleSearchFieldEditor()

        refreshResults(triggerFileSearch: true)
    }

    func hide(restoreFocus: Bool = true) {
        fileEngine.cancel()
        isSearchingFiles = false
        searchSpinner.stopAnimation(nil)
        searchSpinner.isHidden = true
        panel.orderOut(nil)
        if restoreFocus {
            if let silingWin = previousSilingWindow, silingWin.isVisible {
                silingWin.makeKeyAndOrderFront(nil)
            } else if NSApp.isActive, let prev = previousApp, !prev.isTerminated {
                if #available(macOS 14.0, *) {
                    NSApp.yieldActivation(to: prev)
                }
                prev.activate()
            }
        }
    }

    func reloadIfVisible() {
        guard panel.isVisible else { return }
        refreshResults(triggerFileSearch: false)
    }

    // MARK: - Window Delegate

    func windowDidResignKey(_ notification: Notification) {
        guard !suppressResignHide, panel.isVisible else { return }
        hide(restoreFocus: false)
    }

    // MARK: - Positioning

    private func positionPanel(source: LauncherTriggerSource, dockFrame: NSRect?) {
        let anchorMode = callbacks.getConfig().launcherAnchorMode
        let size = NSSize(width: Self.panelWidth, height: Self.panelHeight)

        let shouldAnchorToDock: Bool
        switch anchorMode {
        case "dock":
            shouldAnchorToDock = dockFrame != nil
        case "center":
            shouldAnchorToDock = false
        default: // "auto"
            shouldAnchorToDock = (source == .dock && dockFrame != nil)
        }

        if shouldAnchorToDock, let dock = dockFrame {
            let screen = NSScreen.screens.first(where: { $0.frame.intersects(dock) }) ?? NSScreen.main
            let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let gap: CGFloat = 12
            var x = dock.midX - size.width * 0.5
            x = min(max(visible.minX + 12, x), visible.maxX - size.width - 12)

            var y = dock.minY - size.height - gap
            if y < visible.minY + 12 {
                y = dock.maxY + gap
            }
            if y + size.height > visible.maxY - 12 {
                y = visible.maxY - size.height - 12
            }
            y = max(visible.minY + 12, y)
            panel.setFrame(NSRect(x: round(x), y: round(y), width: size.width, height: size.height), display: true)
            return
        }

        // Classic Raycast/Spotlight upper-center position on the screen under the mouse pointer
        let mouseLoc = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { $0.frame.contains(mouseLoc) }) ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = visible.midX - size.width * 0.5
        let topOffset = max(64, visible.height * 0.16)
        let y = max(visible.minY + 24, visible.maxY - size.height - topOffset)
        panel.setFrame(NSRect(x: round(x), y: round(y), width: size.width, height: size.height), display: true)
    }

    // MARK: - UI Construction

    private func buildUI() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: Self.panelWidth, height: Self.panelHeight))
        root.wantsLayer = true
        root.layer?.cornerRadius = 16
        root.layer?.masksToBounds = true
        panel.contentView = root

        glassView.material = .popover
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(glassView)

        borderView.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(borderView)

        NSLayoutConstraint.activate([
            glassView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            glassView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            glassView.topAnchor.constraint(equalTo: root.topAnchor),
            glassView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            glassView.widthAnchor.constraint(equalToConstant: Self.panelWidth),
            glassView.heightAnchor.constraint(equalToConstant: Self.panelHeight),

            borderView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            borderView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            borderView.topAnchor.constraint(equalTo: root.topAnchor),
            borderView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])

        // 1. Search header bar
        let headerView = NSView()
        headerView.translatesAutoresizingMaskIntoConstraints = false
        glassView.addSubview(headerView)

        if let img = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: "Search") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 16, weight: .medium)
            searchIconView.image = img.withSymbolConfiguration(cfg)
        }
        searchIconView.contentTintColor = Self.silingCrimson
        searchIconView.translatesAutoresizingMaskIntoConstraints = false
        headerView.addSubview(searchIconView)

        searchField.isBordered = false
        searchField.isBezeled = false
        searchField.drawsBackground = false
        searchField.focusRingType = .none
        searchField.font = .systemFont(ofSize: 16.5, weight: .regular)
        searchField.textColor = .labelColor
        searchField.placeholderString = activeTab.placeholder
        searchField.delegate = self
        searchField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        searchField.translatesAutoresizingMaskIntoConstraints = false
        headerView.addSubview(searchField)

        searchSpinner.style = .spinning
        searchSpinner.controlSize = .small
        searchSpinner.isDisplayedWhenStopped = false
        searchSpinner.isHidden = true
        searchSpinner.translatesAutoresizingMaskIntoConstraints = false
        headerView.addSubview(searchSpinner)

        tabStack.orientation = .horizontal
        tabStack.alignment = .centerY
        tabStack.spacing = 4
        tabStack.translatesAutoresizingMaskIntoConstraints = false
        for tab in LauncherTab.allCases {
            let btn = LauncherTabButton()
            btn.title = tab.title
            btn.tag = tab.rawValue
            btn.target = self
            btn.action = #selector(tabButtonClicked(_:))
            btn.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            tabButtons.append(btn)
            tabStack.addArrangedSubview(btn)
        }
        headerView.addSubview(tabStack)

        let topDivider = makeHorizontalDivider()
        glassView.addSubview(topDivider)

        // 2. Body container (table list + optional right clipboard preview)
        bodyContainer.translatesAutoresizingMaskIntoConstraints = false
        glassView.addSubview(bodyContainer)

        let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("MainCol"))
        col.resizingMask = .autoresizingMask
        tableView.addTableColumn(col)
        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.intercellSpacing = NSSize(width: 0, height: 0)
        tableView.selectionHighlightStyle = .regular
        tableView.allowsEmptySelection = true
        tableView.allowsMultipleSelection = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.target = self
        tableView.action = #selector(tableSingleClicked)
        tableView.doubleAction = #selector(tableDoubleClicked)
        tableView.onHoverRow = { [weak self] row in
            self?.handleHoverRow(row)
        }
        tableView.onContextMenuForRow = { [weak self] row in
            self?.buildContextMenu(forRow: row)
        }

        listScrollView.documentView = tableView
        listScrollView.drawsBackground = false
        listScrollView.hasVerticalScroller = true
        listScrollView.autohidesScrollers = true
        listScrollView.borderType = .noBorder
        listScrollView.translatesAutoresizingMaskIntoConstraints = false
        bodyContainer.addSubview(listScrollView)

        emptyStateLabel.font = .systemFont(ofSize: 13)
        emptyStateLabel.textColor = .secondaryLabelColor
        emptyStateLabel.alignment = .center
        emptyStateLabel.isHidden = true
        emptyStateLabel.translatesAutoresizingMaskIntoConstraints = false
        bodyContainer.addSubview(emptyStateLabel)

        previewDivider.wantsLayer = true
        previewDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.32).cgColor
        previewDivider.translatesAutoresizingMaskIntoConstraints = false
        previewDivider.isHidden = true
        bodyContainer.addSubview(previewDivider)

        buildPreviewPane()
        previewContainer.isHidden = true
        bodyContainer.addSubview(previewContainer)

        // 3. Footer bar
        let bottomDivider = makeHorizontalDivider()
        glassView.addSubview(bottomDivider)

        let footerView = NSView()
        footerView.translatesAutoresizingMaskIntoConstraints = false
        glassView.addSubview(footerView)

        footerStatusLabel.font = .systemFont(ofSize: 11)
        footerStatusLabel.textColor = .secondaryLabelColor
        footerStatusLabel.lineBreakMode = .byTruncatingTail
        footerStatusLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(400), for: .horizontal)
        footerStatusLabel.translatesAutoresizingMaskIntoConstraints = false
        footerView.addSubview(footerStatusLabel)

        footerHintsLabel.font = .systemFont(ofSize: 11, weight: .medium)
        footerHintsLabel.textColor = .secondaryLabelColor
        footerHintsLabel.alignment = .right
        footerHintsLabel.lineBreakMode = .byTruncatingHead
        footerHintsLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        footerHintsLabel.translatesAutoresizingMaskIntoConstraints = false
        footerView.addSubview(footerHintsLabel)

        listTrailingToBodyConstraint = listScrollView.trailingAnchor.constraint(equalTo: bodyContainer.trailingAnchor)
        listTrailingToPreviewConstraint = listScrollView.trailingAnchor.constraint(equalTo: previewDivider.leadingAnchor)

        NSLayoutConstraint.activate([
            headerView.topAnchor.constraint(equalTo: glassView.topAnchor),
            headerView.leadingAnchor.constraint(equalTo: glassView.leadingAnchor),
            headerView.trailingAnchor.constraint(equalTo: glassView.trailingAnchor),
            headerView.heightAnchor.constraint(equalToConstant: 54),

            searchIconView.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 16),
            searchIconView.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            searchIconView.widthAnchor.constraint(equalToConstant: 18),
            searchIconView.heightAnchor.constraint(equalToConstant: 18),

            searchField.leadingAnchor.constraint(equalTo: searchIconView.trailingAnchor, constant: 10),
            searchField.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            searchField.trailingAnchor.constraint(equalTo: searchSpinner.leadingAnchor, constant: -8),

            searchSpinner.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            searchSpinner.trailingAnchor.constraint(equalTo: tabStack.leadingAnchor, constant: -8),

            tabStack.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -14),
            tabStack.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

            topDivider.topAnchor.constraint(equalTo: headerView.bottomAnchor),
            topDivider.leadingAnchor.constraint(equalTo: glassView.leadingAnchor),
            topDivider.trailingAnchor.constraint(equalTo: glassView.trailingAnchor),
            topDivider.heightAnchor.constraint(equalToConstant: 1),

            bodyContainer.topAnchor.constraint(equalTo: topDivider.bottomAnchor),
            bodyContainer.leadingAnchor.constraint(equalTo: glassView.leadingAnchor),
            bodyContainer.trailingAnchor.constraint(equalTo: glassView.trailingAnchor),
            bodyContainer.bottomAnchor.constraint(equalTo: bottomDivider.topAnchor),

            listScrollView.topAnchor.constraint(equalTo: bodyContainer.topAnchor, constant: 4),
            listScrollView.bottomAnchor.constraint(equalTo: bodyContainer.bottomAnchor, constant: -4),
            listScrollView.leadingAnchor.constraint(equalTo: bodyContainer.leadingAnchor),
            listTrailingToBodyConstraint,

            emptyStateLabel.centerXAnchor.constraint(equalTo: listScrollView.centerXAnchor),
            emptyStateLabel.centerYAnchor.constraint(equalTo: listScrollView.centerYAnchor),
            emptyStateLabel.leadingAnchor.constraint(greaterThanOrEqualTo: listScrollView.leadingAnchor, constant: 20),
            emptyStateLabel.trailingAnchor.constraint(lessThanOrEqualTo: listScrollView.trailingAnchor, constant: -20),

            previewDivider.topAnchor.constraint(equalTo: bodyContainer.topAnchor),
            previewDivider.bottomAnchor.constraint(equalTo: bodyContainer.bottomAnchor),
            previewDivider.widthAnchor.constraint(equalToConstant: 1),
            previewDivider.leadingAnchor.constraint(equalTo: bodyContainer.leadingAnchor, constant: 300),

            previewContainer.topAnchor.constraint(equalTo: bodyContainer.topAnchor),
            previewContainer.bottomAnchor.constraint(equalTo: bodyContainer.bottomAnchor),
            previewContainer.leadingAnchor.constraint(equalTo: previewDivider.trailingAnchor),
            previewContainer.trailingAnchor.constraint(equalTo: bodyContainer.trailingAnchor),

            bottomDivider.leadingAnchor.constraint(equalTo: glassView.leadingAnchor),
            bottomDivider.trailingAnchor.constraint(equalTo: glassView.trailingAnchor),
            bottomDivider.heightAnchor.constraint(equalToConstant: 1),
            bottomDivider.bottomAnchor.constraint(equalTo: footerView.topAnchor),

            footerView.leadingAnchor.constraint(equalTo: glassView.leadingAnchor),
            footerView.trailingAnchor.constraint(equalTo: glassView.trailingAnchor),
            footerView.bottomAnchor.constraint(equalTo: glassView.bottomAnchor),
            footerView.heightAnchor.constraint(equalToConstant: 32),

            footerStatusLabel.leadingAnchor.constraint(equalTo: footerView.leadingAnchor, constant: 14),
            footerStatusLabel.centerYAnchor.constraint(equalTo: footerView.centerYAnchor),
            footerStatusLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 210),

            footerHintsLabel.leadingAnchor.constraint(greaterThanOrEqualTo: footerStatusLabel.trailingAnchor, constant: 10),
            footerHintsLabel.trailingAnchor.constraint(equalTo: footerView.trailingAnchor, constant: -14),
            footerHintsLabel.centerYAnchor.constraint(equalTo: footerView.centerYAnchor),
        ])

        updateTabButtons()
    }

    private func buildPreviewPane() {
        previewContainer.translatesAutoresizingMaskIntoConstraints = false

        let metaRow = NSView()
        metaRow.translatesAutoresizingMaskIntoConstraints = false
        previewContainer.addSubview(metaRow)

        previewKindBadge.font = .systemFont(ofSize: 10.5, weight: .semibold)
        previewKindBadge.textColor = Self.silingCrimson
        previewKindBadge.setContentHuggingPriority(.required, for: .horizontal)
        previewKindBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
        previewKindBadge.translatesAutoresizingMaskIntoConstraints = false
        metaRow.addSubview(previewKindBadge)

        previewMetaLabel.font = .systemFont(ofSize: 11)
        previewMetaLabel.textColor = .secondaryLabelColor
        previewMetaLabel.lineBreakMode = .byTruncatingMiddle
        previewMetaLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        previewMetaLabel.translatesAutoresizingMaskIntoConstraints = false
        metaRow.addSubview(previewMetaLabel)

        previewPinBtn.bezelStyle = .inline
        previewPinBtn.isBordered = false
        previewPinBtn.image = NSImage(systemSymbolName: "pin", accessibilityDescription: "置顶")
        previewPinBtn.toolTip = "置顶 / 取消置顶（⌘P）"
        previewPinBtn.target = self
        previewPinBtn.action = #selector(pinSelectedClipboardAction)
        previewPinBtn.translatesAutoresizingMaskIntoConstraints = false
        metaRow.addSubview(previewPinBtn)

        previewDeleteBtn.bezelStyle = .inline
        previewDeleteBtn.isBordered = false
        previewDeleteBtn.image = NSImage(systemSymbolName: "trash", accessibilityDescription: "删除")
        previewDeleteBtn.toolTip = "删除该条记录（⌘⌫）"
        previewDeleteBtn.target = self
        previewDeleteBtn.action = #selector(deleteSelectedClipboardAction)
        previewDeleteBtn.translatesAutoresizingMaskIntoConstraints = false
        metaRow.addSubview(previewDeleteBtn)

        previewTextView.isEditable = false
        previewTextView.isSelectable = true
        previewTextView.drawsBackground = false
        previewTextView.textContainerInset = NSSize(width: 10, height: 10)
        previewTextView.font = .systemFont(ofSize: 12.5)
        previewTextView.textColor = .labelColor
        previewTextView.insertionPointColor = Self.silingCaretColor
        previewTextView.selectedTextAttributes = Self.silingSelectedTextAttributes
        previewTextView.isVerticallyResizable = true
        previewTextView.isHorizontallyResizable = false
        previewTextView.autoresizingMask = [.width]
        previewTextView.textContainer?.widthTracksTextView = true

        previewTextScroll.documentView = previewTextView
        previewTextScroll.drawsBackground = false
        previewTextScroll.hasVerticalScroller = true
        previewTextScroll.autohidesScrollers = true
        previewTextScroll.borderType = .noBorder
        previewTextScroll.wantsLayer = true
        previewTextScroll.layer?.cornerRadius = 10
        previewTextScroll.layer?.backgroundColor = NSColor.textBackgroundColor.withAlphaComponent(0.35).cgColor
        previewTextScroll.translatesAutoresizingMaskIntoConstraints = false
        previewContainer.addSubview(previewTextScroll)

        previewImageBackdrop.wantsLayer = true
        previewImageBackdrop.layer?.cornerRadius = 10
        previewImageBackdrop.layer?.masksToBounds = true
        previewImageBackdrop.layer?.backgroundColor = NSColor.textBackgroundColor.withAlphaComponent(0.35).cgColor
        previewImageBackdrop.clipsToBounds = true
        previewImageBackdrop.translatesAutoresizingMaskIntoConstraints = false
        previewImageBackdrop.isHidden = true
        previewContainer.addSubview(previewImageBackdrop)

        previewImageView.imageScaling = .scaleProportionallyDown
        previewImageView.imageAlignment = .alignCenter
        previewImageView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        previewImageView.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        previewImageView.setContentHuggingPriority(.defaultLow, for: .horizontal)
        previewImageView.setContentHuggingPriority(.defaultLow, for: .vertical)
        previewImageView.translatesAutoresizingMaskIntoConstraints = false
        previewImageBackdrop.addSubview(previewImageView)

        previewActionBar.orientation = .horizontal
        previewActionBar.alignment = .centerY
        previewActionBar.spacing = 6
        previewActionBar.translatesAutoresizingMaskIntoConstraints = false
        for (btn, action) in [
            (previewPasteBtn, #selector(previewPasteClicked)),
            (previewPlainBtn, #selector(previewPlainClicked)),
            (previewPinScreenBtn, #selector(previewPinScreenClicked)),
            (previewClipBtn, #selector(previewClipClicked)),
            (previewChatBtn, #selector(previewChatClicked)),
        ] {
            btn.bezelStyle = .rounded
            btn.controlSize = .small
            btn.font = .systemFont(ofSize: 11, weight: .medium)
            btn.target = self
            btn.action = action
            previewActionBar.addArrangedSubview(btn)
        }
        previewContainer.addSubview(previewActionBar)

        NSLayoutConstraint.activate([
            metaRow.topAnchor.constraint(equalTo: previewContainer.topAnchor, constant: 10),
            metaRow.leadingAnchor.constraint(equalTo: previewContainer.leadingAnchor, constant: 12),
            metaRow.trailingAnchor.constraint(equalTo: previewContainer.trailingAnchor, constant: -12),
            metaRow.heightAnchor.constraint(equalToConstant: 22),

            previewKindBadge.leadingAnchor.constraint(equalTo: metaRow.leadingAnchor),
            previewKindBadge.centerYAnchor.constraint(equalTo: metaRow.centerYAnchor),

            previewMetaLabel.leadingAnchor.constraint(equalTo: previewKindBadge.trailingAnchor, constant: 8),
            previewMetaLabel.centerYAnchor.constraint(equalTo: metaRow.centerYAnchor),
            previewMetaLabel.trailingAnchor.constraint(lessThanOrEqualTo: previewPinBtn.leadingAnchor, constant: -8),

            previewPinBtn.trailingAnchor.constraint(equalTo: previewDeleteBtn.leadingAnchor, constant: -6),
            previewPinBtn.centerYAnchor.constraint(equalTo: metaRow.centerYAnchor),
            previewPinBtn.widthAnchor.constraint(equalToConstant: 22),
            previewPinBtn.heightAnchor.constraint(equalToConstant: 22),

            previewDeleteBtn.trailingAnchor.constraint(equalTo: metaRow.trailingAnchor),
            previewDeleteBtn.centerYAnchor.constraint(equalTo: metaRow.centerYAnchor),
            previewDeleteBtn.widthAnchor.constraint(equalToConstant: 22),
            previewDeleteBtn.heightAnchor.constraint(equalToConstant: 22),

            previewTextScroll.topAnchor.constraint(equalTo: metaRow.bottomAnchor, constant: 8),
            previewTextScroll.leadingAnchor.constraint(equalTo: previewContainer.leadingAnchor, constant: 12),
            previewTextScroll.trailingAnchor.constraint(equalTo: previewContainer.trailingAnchor, constant: -12),
            previewTextScroll.bottomAnchor.constraint(equalTo: previewActionBar.topAnchor, constant: -10),

            previewImageBackdrop.topAnchor.constraint(equalTo: metaRow.bottomAnchor, constant: 8),
            previewImageBackdrop.leadingAnchor.constraint(equalTo: previewContainer.leadingAnchor, constant: 12),
            previewImageBackdrop.trailingAnchor.constraint(equalTo: previewContainer.trailingAnchor, constant: -12),
            previewImageBackdrop.bottomAnchor.constraint(equalTo: previewActionBar.topAnchor, constant: -10),

            previewImageView.topAnchor.constraint(equalTo: previewImageBackdrop.topAnchor, constant: 10),
            previewImageView.bottomAnchor.constraint(equalTo: previewImageBackdrop.bottomAnchor, constant: -10),
            previewImageView.leadingAnchor.constraint(equalTo: previewImageBackdrop.leadingAnchor, constant: 10),
            previewImageView.trailingAnchor.constraint(equalTo: previewImageBackdrop.trailingAnchor, constant: -10),

            previewActionBar.leadingAnchor.constraint(equalTo: previewContainer.leadingAnchor, constant: 12),
            previewActionBar.trailingAnchor.constraint(lessThanOrEqualTo: previewContainer.trailingAnchor, constant: -12),
            previewActionBar.bottomAnchor.constraint(equalTo: previewContainer.bottomAnchor, constant: -10),
            previewActionBar.heightAnchor.constraint(equalToConstant: 24),
        ])
    }

    private func makeHorizontalDivider() -> NSView {
        let v = NSView()
        v.wantsLayer = true
        v.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.32).cgColor
        v.translatesAutoresizingMaskIntoConstraints = false
        return v
    }

    private func updateTabButtons() {
        for btn in tabButtons {
            btn.isTabSelected = (btn.tag == activeTab.rawValue)
        }
        searchField.placeholderString = activeTab.placeholder
    }

    private func updatePreviewPaneVisibility(effectiveTab: LauncherTab? = nil) {
        let showSplit = ((effectiveTab ?? activeTab) == .clipboard)
        previewDivider.isHidden = !showSplit
        previewContainer.isHidden = !showSplit
        listTrailingToBodyConstraint.isActive = !showSplit
        listTrailingToPreviewConstraint.isActive = showSplit
    }

    // MARK: - Search & Result Aggregation

    private func parseEffectiveQuery() -> (effectiveTab: LauncherTab, query: String) {
        let raw = searchField.stringValue
        guard activeTab == .all else {
            return (activeTab, raw.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("f ") {
            return (.files, String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces))
        }
        if lower.hasPrefix("file ") {
            return (.files, String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespaces))
        }
        if lower.hasPrefix("c ") {
            return (.clipboard, String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces))
        }
        if lower.hasPrefix("cb ") {
            return (.clipboard, String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces))
        }
        if lower.hasPrefix("a ") {
            return (.apps, String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces))
        }
        return (.all, trimmed)
    }

    private func refreshResults(triggerFileSearch: Bool) {
        let (effectiveTab, query) = parseEffectiveQuery()
        let runningBundleIds = Set(NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier))

        if triggerFileSearch {
            if effectiveTab == .files || (effectiveTab == .all && !query.isEmpty) {
                isSearchingFiles = true
                searchSpinner.isHidden = false
                searchSpinner.startAnimation(nil)
                let limit = effectiveTab == .files ? 40 : 12
                fileEngine.search(query: query, limit: limit) { [weak self] results, isFinal in
                    guard let self else { return }
                    self.fileResults = results
                    if isFinal {
                        self.isSearchingFiles = false
                        self.searchSpinner.stopAnimation(nil)
                        self.searchSpinner.isHidden = true
                    }
                    self.rebuildRows(effectiveTab: effectiveTab, query: query, runningBundleIds: runningBundleIds)
                }
            } else {
                fileEngine.cancel()
                isSearchingFiles = false
                searchSpinner.stopAnimation(nil)
                searchSpinner.isHidden = true
                if effectiveTab == .all && query.isEmpty {
                    fileResults = fileEngine.recentFiles(limit: 5) { [weak self] fresh in
                        guard let self, self.panel.isVisible else { return }
                        self.fileResults = fresh
                        self.rebuildRows(effectiveTab: effectiveTab, query: query, runningBundleIds: runningBundleIds)
                    }
                }
            }
        }

        rebuildRows(effectiveTab: effectiveTab, query: query, runningBundleIds: runningBundleIds)
    }

    private func rebuildRows(effectiveTab: LauncherTab, query: String, runningBundleIds: Set<String>) {
        updatePreviewPaneVisibility(effectiveTab: effectiveTab)
        var nextRows: [LauncherRowItem] = []

        switch effectiveTab {
        case .apps:
            let apps = appIndex.search(query: query, frecency: frecency, runningBundleIds: runningBundleIds, limit: 32)
            if !apps.isEmpty {
                nextRows.append(.section(query.isEmpty ? "常用与运行中的应用" : "应用程序（\(apps.count)）"))
                nextRows.append(contentsOf: apps.map { .app($0) })
            }

        case .files:
            if !fileResults.isEmpty {
                nextRows.append(.section(query.isEmpty ? "最近访问与常用文件" : "本地文件（\(fileResults.count)）"))
                nextRows.append(contentsOf: fileResults.map { .file($0) })
            }

        case .clipboard:
            let clips = clipboardStore.search(query: query, limit: 120)
            if !clips.isEmpty {
                nextRows.append(contentsOf: clips.map { .clipboard($0) })
            }

        case .all:
            if callbacks.isRecordingActive() && !query.isEmpty {
                nextRows.append(.section("会议录音中"))
                nextRows.append(.action(LauncherQuickAction(
                    id: "meeting-marker",
                    title: "⚑ 记录会议标记：「\(query)」",
                    subtitle: "附加当前录音时间戳并归还焦点",
                    symbol: "flag.fill",
                    shortcutHint: "↩",
                    keywords: []
                )))
            }

            if !query.isEmpty, let calcResult = QuickCalculatorEngine.evaluate(query) {
                nextRows.append(.section("计算器"))
                nextRows.append(.calculator(calcResult))
            }

            let apps = appIndex.search(
                query: query,
                frecency: frecency,
                runningBundleIds: runningBundleIds,
                limit: query.isEmpty ? 6 : 8
            )
            if !apps.isEmpty {
                nextRows.append(.section(query.isEmpty ? "常用应用" : "应用程序"))
                nextRows.append(contentsOf: apps.map { .app($0) })
            }

            if query.isEmpty {
                let recentClips = clipboardStore.search(query: "", limit: 4)
                if !recentClips.isEmpty {
                    nextRows.append(.section("最近剪贴板（⌘4 查看全部）"))
                    nextRows.append(contentsOf: recentClips.map { .clipboard($0) })
                }

                let quickFiles = Array(fileResults.prefix(4))
                if !quickFiles.isEmpty {
                    nextRows.append(.section("最近文件（⌘3 深度检索）"))
                    nextRows.append(contentsOf: quickFiles.map { .file($0) })
                }

                nextRows.append(.section("Siling 快捷入口"))
                nextRows.append(contentsOf: Self.builtInActions.prefix(6).map { .action($0) })
            } else {
                let matchedActions = matchQuickActions(query: query)
                if !matchedActions.isEmpty {
                    nextRows.append(.section("Siling 快捷动作"))
                    nextRows.append(contentsOf: matchedActions.map { .action($0) })
                }

                let matchedFiles = Array(fileResults.prefix(10))
                if !matchedFiles.isEmpty {
                    nextRows.append(.section("本地文件"))
                    nextRows.append(contentsOf: matchedFiles.map { .file($0) })
                }

                let matchedClips = clipboardStore.search(query: query, limit: 6)
                if !matchedClips.isEmpty {
                    nextRows.append(.section("剪贴板历史"))
                    nextRows.append(contentsOf: matchedClips.map { .clipboard($0) })
                }
            }
        }

        rows = nextRows
        tableView.reloadData()

        if rows.isEmpty {
            emptyStateLabel.isHidden = false
            switch effectiveTab {
            case .files:
                emptyStateLabel.stringValue = isSearchingFiles ? "正在通过 Spotlight 检索文件…" : "未找到匹配的本地文件"
            case .clipboard:
                emptyStateLabel.stringValue = callbacks.getConfig().clipboardHistoryEnabled
                    ? (query.isEmpty ? "剪贴板历史为空，复制任意内容后将自动记录" : "未找到匹配的剪贴板记录")
                    : "后台剪贴板历史已关闭（可在 ⌘, 偏好设置开启）"
            case .apps:
                emptyStateLabel.stringValue = "未找到匹配的应用程序"
            case .all:
                emptyStateLabel.stringValue = isSearchingFiles ? "正在检索…" : "未找到匹配结果"
            }
        } else {
            emptyStateLabel.isHidden = true
            selectFirstSelectableRow()
        }

        updateFooterAndPreview()
    }

    private func matchQuickActions(query: String) -> [LauncherQuickAction] {
        var scored: [(LauncherQuickAction, Double)] = []
        for action in Self.builtInActions {
            if let s = FuzzyMatcher.score(query: query, primary: action.title, secondary: [action.subtitle] + action.keywords) {
                scored.append((action, s))
            }
        }
        scored.sort { $0.1 > $1.1 }
        return Array(scored.prefix(4).map(\.0))
    }

    // MARK: - Selection Navigation

    private func selectFirstSelectableRow() {
        if let firstIdx = rows.firstIndex(where: { $0.isSelectable }) {
            tableView.selectRowIndexes(IndexSet(integer: firstIdx), byExtendingSelection: false)
            tableView.scrollRowToVisible(firstIdx)
        } else {
            tableView.deselectAll(nil)
        }
    }

    private func moveSelection(delta: Int) {
        guard !rows.isEmpty else { return }
        let current = tableView.selectedRow
        if current < 0 || current >= rows.count {
            selectFirstSelectableRow()
            updateFooterAndPreview()
            return
        }
        var candidate = current + delta
        while candidate >= 0 && candidate < rows.count {
            if rows[candidate].isSelectable {
                tableView.selectRowIndexes(IndexSet(integer: candidate), byExtendingSelection: false)
                tableView.scrollRowToVisible(candidate)
                updateFooterAndPreview()
                return
            }
            candidate += delta
        }
        // Wrap around cleanly
        if delta > 0, let first = rows.firstIndex(where: { $0.isSelectable }) {
            tableView.selectRowIndexes(IndexSet(integer: first), byExtendingSelection: false)
            tableView.scrollRowToVisible(first)
        } else if delta < 0, let last = rows.lastIndex(where: { $0.isSelectable }) {
            tableView.selectRowIndexes(IndexSet(integer: last), byExtendingSelection: false)
            tableView.scrollRowToVisible(last)
        }
        updateFooterAndPreview()
    }

    private func selectedItem() -> LauncherRowItem? {
        let row = tableView.selectedRow
        guard row >= 0, row < rows.count else { return nil }
        return rows[row]
    }

    private func updateFooterAndPreview() {
        // Left status summary
        switch activeTab {
        case .apps:
            footerStatusLabel.stringValue = "已索引 \(appIndex.allApps.count) 个应用"
        case .files:
            footerStatusLabel.stringValue = isSearchingFiles ? "Spotlight 检索中…" : "Spotlight 本地检索（\(fileResults.count) 项）"
        case .clipboard:
            let total = clipboardStore.count
            footerStatusLabel.stringValue = "剪贴板历史 · 共 \(total) 条"
        case .all:
            footerStatusLabel.stringValue = isSearchingFiles
                ? "正在聚合本地结果…"
                : "Tab 切换分类 · ⌘1–4 直达"
        }

        // Right contextual shortcut hints + Clipboard preview pane
        guard let item = selectedItem() else {
            footerHintsLabel.stringValue = "Tab 切换 · Esc 关闭"
            clearPreviewPane()
            return
        }

        switch item {
        case .section:
            footerHintsLabel.stringValue = "Tab 切换 · Esc 关闭"
        case .calculator:
            footerHintsLabel.stringValue = "↩ 复制结果 · ⇧↩ 复制算式 · ⌘↩ 继续计算 · Esc 关闭"
        case .app:
            footerHintsLabel.stringValue = "↩ 打开应用 · ⌘↩ 访达显示 · Esc 关闭"
        case .file:
            footerHintsLabel.stringValue = "↩ 打开 · ⌘↩ 访达 · ⌥↩ 入剪藏 · ⌘C 复制路径 · 右键更多"
        case .clipboard:
            let autoPaste = callbacks.getConfig().clipboardAutoPaste
            let primary = autoPaste ? "单击/↩ 贴入光标" : "单击/↩ 复制"
            footerHintsLabel.stringValue = "\(primary) · ⇧ 纯文本 · ⌘ 入剪藏 · ⌥ 问随心聊 · ⌘P 置顶"
        case .action:
            footerHintsLabel.stringValue = "↩ 执行动作 · Tab 切换分类 · Esc 关闭"
        }

        if !previewContainer.isHidden {
            if case .clipboard(let clip) = item {
                renderPreviewPane(for: clip)
            } else {
                clearPreviewPane()
            }
        }
    }

    private func clearPreviewPane() {
        previewKindBadge.stringValue = ""
        previewMetaLabel.stringValue = ""
        previewTextView.string = ""
        previewTextScroll.isHidden = false
        previewImageBackdrop.isHidden = true
        previewImageView.image = nil
        previewPinBtn.isHidden = true
        previewDeleteBtn.isHidden = true
        previewActionBar.isHidden = true
    }

    private func renderPreviewPane(for item: ClipboardHistoryItem) {
        previewPinBtn.isHidden = false
        previewDeleteBtn.isHidden = false
        previewActionBar.isHidden = false

        let kindLabel: String
        switch item.kind {
        case .text: kindLabel = "文本"
        case .link: kindLabel = "链接"
        case .image: kindLabel = "图片"
        case .files: kindLabel = "文件"
        }
        previewKindBadge.stringValue = item.isPinned ? "📌 \(kindLabel)" : kindLabel

        var metaParts: [String] = []
        if !item.sourceAppName.isEmpty { metaParts.append(item.sourceAppName) }
        metaParts.append(Self.relativeTimeLabel(item.copiedAt))
        if item.kind == .image, let w = item.imageWidth, let h = item.imageHeight, w > 0, h > 0 {
            metaParts.append("\(w)×\(h)")
        } else if item.kind == .files {
            metaParts.append("\(item.filePaths.count) 项")
        } else {
            metaParts.append("\(item.plainText.count) 字符")
        }
        previewMetaLabel.stringValue = metaParts.joined(separator: " · ")

        previewPinBtn.image = NSImage(
            systemSymbolName: item.isPinned ? "pin.fill" : "pin",
            accessibilityDescription: item.isPinned ? "取消置顶" : "置顶"
        )
        previewPinBtn.contentTintColor = item.isPinned ? Self.silingCrimson : .secondaryLabelColor
        previewDeleteBtn.contentTintColor = .secondaryLabelColor

        let autoPaste = callbacks.getConfig().clipboardAutoPaste
        previewPasteBtn.title = autoPaste ? "粘贴 ↩" : "复制 ↩"
        previewPlainBtn.isHidden = (item.kind == .image)
        previewPinScreenBtn.isHidden = (item.kind != .image)

        switch item.kind {
        case .image:
            previewTextScroll.isHidden = true
            previewImageBackdrop.isHidden = false
            if let url = clipboardStore.imageURL(for: item) {
                previewImageView.image = NSImage(contentsOf: url)
            } else {
                previewImageView.image = nil
            }
        case .files:
            previewImageBackdrop.isHidden = true
            previewImageView.image = nil
            previewTextScroll.isHidden = false
            previewTextView.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
            let lines = item.filePaths.map { path -> String in
                let exists = FileManager.default.fileExists(atPath: path)
                let mark = exists ? "• " : "⚠ [不存在] "
                return "\(mark)\(path)"
            }
            previewTextView.string = lines.joined(separator: "\n")
        case .link, .text:
            previewImageBackdrop.isHidden = true
            previewImageView.image = nil
            previewTextScroll.isHidden = false
            let looksLikeCode = item.plainText.contains("\n") && (
                item.plainText.contains("{") || item.plainText.contains("func ") || item.plainText.contains("import ") || item.plainText.contains("const ")
            )
            previewTextView.font = looksLikeCode
                ? .monospacedSystemFont(ofSize: 12, weight: .regular)
                : .systemFont(ofSize: 12.5)
            previewTextView.string = item.plainText
        }
    }

    // MARK: - Actions & Keyboard Handling

    private func installKeyMonitor() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.panel.isVisible, self.panel.isKeyWindow, !self.suppressResignHide else { return event }
            return self.handleLocalKeyEvent(event)
        }
    }

    private func isIMEComposing() -> Bool {
        if let editor = searchField.currentEditor() as? NSTextView {
            return editor.hasMarkedText()
        }
        return false
    }

    private func handleLocalKeyEvent(_ event: NSEvent) -> NSEvent? {
        if isIMEComposing() {
            return event
        }

        let mods = event.modifierFlags.intersection([.command, .option, .shift, .control])
        let keyCode = event.keyCode

        // ⌘1 - ⌘4 direct tab switching
        if mods == .command {
            switch event.charactersIgnoringModifiers {
            case "1": switchToTab(.all); return nil
            case "2": switchToTab(.apps); return nil
            case "3": switchToTab(.files); return nil
            case "4": switchToTab(.clipboard); return nil
            case "p", "P":
                if case .clipboard = selectedItem() {
                    pinSelectedClipboardAction()
                    return nil
                }
            case "c", "C":
                // Only intercept ⌘C when search box has no active text selection
                if let editor = searchField.currentEditor(), editor.selectedRange.length > 0 {
                    return event
                }
                if handleCopyShortcut() {
                    return nil
                }
            default:
                break
            }
            // ⌘⌫ delete selected clipboard item
            if keyCode == 51, case .clipboard = selectedItem() {
                deleteSelectedClipboardAction()
                return nil
            }
            // ⌘↩ secondary action
            if keyCode == 36 || keyCode == 76 {
                executeSelected(modifier: .command)
                return nil
            }
        }

        // ⌥↩ Siling AI / Clip bridge action
        if mods == .option && (keyCode == 36 || keyCode == 76) {
            executeSelected(modifier: .option)
            return nil
        }

        // ⇧↩ plain-text paste / copy path
        if mods == .shift && (keyCode == 36 || keyCode == 76) {
            executeSelected(modifier: .shift)
            return nil
        }

        // Plain Return
        if mods.isEmpty && (keyCode == 36 || keyCode == 76) {
            executeSelected(modifier: [])
            return nil
        }

        // Escape: clear non-empty query first, otherwise close and restore focus
        if mods.isEmpty && keyCode == 53 {
            if !searchField.stringValue.isEmpty {
                searchField.stringValue = ""
                refreshResults(triggerFileSearch: true)
            } else {
                hide(restoreFocus: true)
            }
            return nil
        }

        // Tab / Shift+Tab cycle tabs
        if keyCode == 48 && (mods.isEmpty || mods == .shift) {
            let count = LauncherTab.allCases.count
            let nextRaw = (activeTab.rawValue + (mods == .shift ? count - 1 : 1)) % count
            if let next = LauncherTab(rawValue: nextRaw) {
                switchToTab(next)
            }
            return nil
        }

        // Up / Down / Ctrl+P / Ctrl+N navigation
        if (mods.isEmpty && keyCode == 125) || (mods == .control && event.charactersIgnoringModifiers == "n") {
            moveSelection(delta: 1)
            return nil
        }
        if (mods.isEmpty && keyCode == 126) || (mods == .control && event.charactersIgnoringModifiers == "p") {
            moveSelection(delta: -1)
            return nil
        }

        return event
    }

    private func switchToTab(_ tab: LauncherTab) {
        guard tab != activeTab else { return }
        activeTab = tab
        updateTabButtons()
        updatePreviewPaneVisibility()
        refreshResults(triggerFileSearch: true)
        panel.makeFirstResponder(searchField)
    }

    private func handleCopyShortcut() -> Bool {
        guard let item = selectedItem() else { return false }
        switch item {
        case .calculator(let calc):
            copyStringToPasteboard(calc.rawValue, toast: "已复制计算结果：\(calc.formattedValue)")
            return true
        case .file(let f):
            ClipboardTransientGuard.shared.suppress(for: 0.5)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(f.path, forType: .string)
            callbacks.onToast("已复制文件路径：\(f.name)", 2.0)
            return true
        case .clipboard(let clip):
            let target = previousApp
            let targetWin = previousSilingWindow
            hide(restoreFocus: true)
            callbacks.onPasteClipboardItem(clip, false, false, target, targetWin)
            return true
        default:
            return false
        }
    }

    private func executeSelected(modifier: NSEvent.ModifierFlags) {
        guard let item = selectedItem() else { return }
        let targetApp = previousApp
        let targetWindow = previousSilingWindow
        let currentQuery = searchField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)

        switch item {
        case .section:
            return
        case .calculator(let calc):
            if modifier.contains(.command) {
                continueCalculating(with: calc)
            } else if modifier.contains(.shift) {
                copyStringToPasteboard(calc.equationText, toast: "已复制完整算式：\(calc.equationText)")
                hide(restoreFocus: true)
            } else {
                copyStringToPasteboard(calc.rawValue, toast: "已复制计算结果：\(calc.formattedValue)")
                hide(restoreFocus: true)
            }
        case .app(let app):
            frecency.recordUse(key: app.frecencyKey)
            hide(restoreFocus: false)
            if modifier.contains(.command) {
                callbacks.onRevealInFinder(app.path)
            } else {
                callbacks.onLaunchApp(app)
            }

        case .file(let file):
            frecency.recordUse(key: file.frecencyKey)
            if modifier.contains(.option) {
                hide(restoreFocus: true)
                callbacks.onSendFileToClip(file)
            } else if modifier.contains(.command) {
                hide(restoreFocus: false)
                callbacks.onRevealInFinder(file.path)
            } else if modifier.contains(.shift) {
                ClipboardTransientGuard.shared.suppress(for: 0.5)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(file.path, forType: .string)
                callbacks.onToast("已复制文件路径：\(file.name)", 2.0)
                hide(restoreFocus: true)
            } else {
                hide(restoreFocus: false)
                callbacks.onOpenFile(file)
            }

        case .clipboard(let clip):
            if modifier.contains(.command) {
                hide(restoreFocus: true)
                callbacks.onSendClipboardToClip(clip)
            } else if modifier.contains(.option) {
                hide(restoreFocus: false)
                callbacks.onSendClipboardToQuickChat(clip, targetApp)
            } else {
                let plainOnly = modifier.contains(.shift)
                let autoPaste = callbacks.getConfig().clipboardAutoPaste
                hide(restoreFocus: true)
                callbacks.onPasteClipboardItem(clip, plainOnly, autoPaste, targetApp, targetWindow)
            }

        case .action(let act):
            hide(restoreFocus: act.id == "meeting-marker")
            callbacks.onExecuteQuickAction(act.id, currentQuery, targetApp)
        }
    }

    @objc private func tabButtonClicked(_ sender: NSButton) {
        if let tab = LauncherTab(rawValue: sender.tag) {
            switchToTab(tab)
        }
    }

    private func handleHoverRow(_ row: Int) {
        guard !suppressResignHide,
              !previewContainer.isHidden,
              row >= 0, row < rows.count,
              rows[row].isSelectable,
              tableView.selectedRow != row else {
            return
        }
        tableView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        updateFooterAndPreview()
    }

    // MARK: - Context Menu

    func menuWillOpen(_ menu: NSMenu) {
        suppressResignHide = true
    }

    func menuDidClose(_ menu: NSMenu) {
        suppressResignHide = false
    }

    @objc private func handleContextMenuItem(_ sender: NSMenuItem) {
        guard let box = sender.representedObject as? LauncherMenuActionBox else { return }
        box.handler()
    }

    private func makeContextMenuItem(
        title: String,
        symbol: String? = nil,
        keyEquivalent: String = "",
        modifiers: NSEvent.ModifierFlags = [],
        enabled: Bool = true,
        action: @escaping () -> Void
    ) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(handleContextMenuItem(_:)), keyEquivalent: keyEquivalent)
        item.keyEquivalentModifierMask = modifiers
        item.target = self
        item.isEnabled = enabled
        item.representedObject = LauncherMenuActionBox(action)
        if let symbol,
           let img = NSImage(systemSymbolName: symbol, accessibilityDescription: title)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)) {
            item.image = img
        }
        return item
    }

    func buildContextMenu(forRow row: Int) -> NSMenu? {
        guard row >= 0, row < rows.count, rows[row].isSelectable else { return nil }
        if tableView.selectedRow != row {
            tableView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            updateFooterAndPreview()
        }

        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self

        switch rows[row] {
        case .section, .action:
            return nil

        case .calculator(let calc):
            menu.addItem(makeContextMenuItem(
                title: "复制结果（\(calc.rawValue)）",
                symbol: "doc.on.doc",
                keyEquivalent: "\r"
            ) { [weak self] in
                guard let self else { return }
                self.copyStringToPasteboard(calc.rawValue, toast: "已复制计算结果：\(calc.formattedValue)")
                self.hide(restoreFocus: true)
            })
            if calc.formattedValue != calc.rawValue {
                menu.addItem(makeContextMenuItem(
                    title: "复制千分位格式（\(calc.formattedValue)）",
                    symbol: "number"
                ) { [weak self] in
                    guard let self else { return }
                    self.copyStringToPasteboard(calc.formattedValue, toast: "已复制：\(calc.formattedValue)")
                    self.hide(restoreFocus: true)
                })
            }
            menu.addItem(makeContextMenuItem(
                title: "复制完整算式",
                symbol: "equal.square",
                keyEquivalent: "\r",
                modifiers: [.shift]
            ) { [weak self] in
                guard let self else { return }
                self.copyStringToPasteboard(calc.equationText, toast: "已复制完整算式：\(calc.equationText)")
                self.hide(restoreFocus: true)
            })
            menu.addItem(.separator())
            menu.addItem(makeContextMenuItem(
                title: "以结果继续计算",
                symbol: "plus.forwardslash.minus",
                keyEquivalent: "\r",
                modifiers: [.command]
            ) { [weak self] in
                self?.continueCalculating(with: calc)
            })

        case .file(let file):
            populateFileContextMenu(menu, for: file)

        case .app(let app):
            menu.addItem(makeContextMenuItem(
                title: "打开应用",
                symbol: "arrow.up.forward.app",
                keyEquivalent: "\r"
            ) { [weak self] in
                guard let self else { return }
                self.frecency.recordUse(key: app.frecencyKey)
                self.hide(restoreFocus: false)
                self.callbacks.onLaunchApp(app)
            })
            menu.addItem(makeContextMenuItem(
                title: "在访达中显示",
                symbol: "folder",
                keyEquivalent: "\r",
                modifiers: [.command]
            ) { [weak self] in
                guard let self else { return }
                self.hide(restoreFocus: false)
                self.callbacks.onRevealInFinder(app.path)
            })
            menu.addItem(.separator())
            menu.addItem(makeContextMenuItem(
                title: "复制应用路径",
                symbol: "link"
            ) { [weak self] in
                guard let self else { return }
                self.copyStringToPasteboard(app.path, toast: "已复制应用路径：\(app.displayName)")
                self.hide(restoreFocus: true)
            })

        case .clipboard(let clip):
            let targetApp = previousApp
            let targetWin = previousSilingWindow
            let autoPaste = callbacks.getConfig().clipboardAutoPaste
            menu.addItem(makeContextMenuItem(
                title: autoPaste ? "粘贴到当前应用" : "复制到剪贴板",
                symbol: "doc.on.clipboard",
                keyEquivalent: "\r"
            ) { [weak self] in
                guard let self else { return }
                self.hide(restoreFocus: true)
                self.callbacks.onPasteClipboardItem(clip, false, autoPaste, targetApp, targetWin)
            })
            if clip.kind != .image {
                menu.addItem(makeContextMenuItem(
                    title: "以纯文本粘贴",
                    symbol: "text.alignleft",
                    keyEquivalent: "\r",
                    modifiers: [.shift]
                ) { [weak self] in
                    guard let self else { return }
                    self.hide(restoreFocus: true)
                    self.callbacks.onPasteClipboardItem(clip, true, autoPaste, targetApp, targetWin)
                })
            } else {
                menu.addItem(makeContextMenuItem(
                    title: "贴图置顶",
                    symbol: "pin.circle"
                ) { [weak self] in
                    guard let self else { return }
                    self.hide(restoreFocus: true)
                    self.callbacks.onPinClipboardItemImage(clip)
                })
            }
            if clip.kind == .files, let firstPath = clip.filePaths.first,
               FileManager.default.fileExists(atPath: firstPath) {
                menu.addItem(makeContextMenuItem(
                    title: "在访达中显示",
                    symbol: "folder"
                ) { [weak self] in
                    guard let self else { return }
                    self.hide(restoreFocus: false)
                    self.callbacks.onRevealInFinder(firstPath)
                })
            }
            menu.addItem(makeContextMenuItem(
                title: clip.isPinned ? "取消置顶" : "置顶记录",
                symbol: clip.isPinned ? "pin.slash" : "pin",
                keyEquivalent: "p",
                modifiers: [.command]
            ) { [weak self] in
                self?.pinSelectedClipboardAction()
            })
            menu.addItem(makeContextMenuItem(
                title: "发送到随手剪藏",
                symbol: "scissors",
                keyEquivalent: "\r",
                modifiers: [.command]
            ) { [weak self] in
                guard let self else { return }
                self.hide(restoreFocus: true)
                self.callbacks.onSendClipboardToClip(clip)
            })
            menu.addItem(makeContextMenuItem(
                title: "问随心聊",
                symbol: "sparkles",
                keyEquivalent: "\r",
                modifiers: [.option]
            ) { [weak self] in
                guard let self else { return }
                self.hide(restoreFocus: false)
                self.callbacks.onSendClipboardToQuickChat(clip, targetApp)
            })
            menu.addItem(.separator())
            menu.addItem(makeContextMenuItem(
                title: "删除记录",
                symbol: "trash"
            ) { [weak self] in
                self?.deleteSelectedClipboardAction()
            })
        }

        return menu
    }

    func populateFileContextMenu(_ menu: NSMenu, for file: FileSearchResult) {
        let fm = FileManager.default
        let fileURL = URL(fileURLWithPath: file.path)
        let parentURL = fileURL.deletingLastPathComponent()
        let exists = fm.fileExists(atPath: file.path)
        let parentExists = fm.fileExists(atPath: parentURL.path)
        let dirForTerminal = file.isDirectory ? fileURL : parentURL
        let dirForTerminalExists = fm.fileExists(atPath: dirForTerminal.path)
        let terminalURL = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app")

        menu.addItem(makeContextMenuItem(
            title: file.isDirectory ? "打开文件夹" : "打开",
            symbol: file.isDirectory ? "folder.badge.plus" : "arrow.up.forward.app",
            keyEquivalent: "\r",
            enabled: exists
        ) { [weak self] in
            guard let self else { return }
            self.frecency.recordUse(key: file.frecencyKey)
            self.hide(restoreFocus: false)
            self.callbacks.onOpenFile(file)
        })

        if !file.isDirectory && exists {
            if let openWithMenu = buildOpenWithSubmenu(for: file) {
                let openWithItem = NSMenuItem(title: "打开方式", action: nil, keyEquivalent: "")
                if let img = NSImage(systemSymbolName: "app.badge", accessibilityDescription: "打开方式")?
                    .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)) {
                    openWithItem.image = img
                }
                openWithItem.submenu = openWithMenu
                menu.addItem(openWithItem)
            }
        }

        menu.addItem(makeContextMenuItem(
            title: "在访达中显示",
            symbol: "folder",
            keyEquivalent: "\r",
            modifiers: [.command],
            enabled: exists || parentExists
        ) { [weak self] in
            guard let self else { return }
            self.frecency.recordUse(key: file.frecencyKey)
            self.hide(restoreFocus: false)
            if fm.fileExists(atPath: file.path) {
                self.callbacks.onRevealInFinder(file.path)
            } else if fm.fileExists(atPath: parentURL.path) {
                NSWorkspace.shared.open(parentURL)
            } else {
                self.callbacks.onToast("文件及所在目录不存在：\(file.name)", 2.0)
            }
        })

        if fm.fileExists(atPath: terminalURL.path) {
            menu.addItem(makeContextMenuItem(
                title: "在终端中打开所在目录",
                symbol: "terminal",
                enabled: dirForTerminalExists
            ) { [weak self] in
                guard let self else { return }
                self.frecency.recordUse(key: file.frecencyKey)
                self.hide(restoreFocus: false)
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = true
                NSWorkspace.shared.open([dirForTerminal], withApplicationAt: terminalURL, configuration: cfg) { _, _ in }
            })
        }

        menu.addItem(.separator())

        menu.addItem(makeContextMenuItem(
            title: "复制文件",
            symbol: "doc.on.doc",
            enabled: exists
        ) { [weak self] in
            guard let self else { return }
            self.copyFileToPasteboard(file)
            self.hide(restoreFocus: true)
        })

        menu.addItem(makeContextMenuItem(
            title: "复制路径",
            symbol: "link",
            keyEquivalent: "\r",
            modifiers: [.shift]
        ) { [weak self] in
            guard let self else { return }
            self.copyStringToPasteboard(file.path, toast: "已复制文件路径：\(file.name)")
            self.hide(restoreFocus: true)
        })

        menu.addItem(makeContextMenuItem(
            title: "复制文件名",
            symbol: "character.cursor.ibeam"
        ) { [weak self] in
            guard let self else { return }
            self.copyStringToPasteboard(file.name, toast: "已复制文件名：\(file.name)")
            self.hide(restoreFocus: true)
        })

        menu.addItem(.separator())

        menu.addItem(makeContextMenuItem(
            title: "发送到随手剪藏",
            symbol: "scissors",
            keyEquivalent: "\r",
            modifiers: [.option],
            enabled: exists
        ) { [weak self] in
            guard let self else { return }
            self.frecency.recordUse(key: file.frecencyKey)
            self.hide(restoreFocus: true)
            self.callbacks.onSendFileToClip(file)
        })
    }

    private func buildOpenWithSubmenu(for file: FileSearchResult) -> NSMenu? {
        let fileURL = URL(fileURLWithPath: file.path)
        let defaultAppURL = NSWorkspace.shared.urlForApplication(toOpen: fileURL)?.standardizedFileURL
        let rawApps = NSWorkspace.shared.urlsForApplications(toOpen: fileURL)
        guard !rawApps.isEmpty else { return nil }

        var seenPaths = Set<String>()
        var orderedApps: [URL] = []
        if let def = defaultAppURL {
            seenPaths.insert(def.path)
            orderedApps.append(def)
        }
        let sortedOthers = rawApps
            .map(\.standardizedFileURL)
            .filter { seenPaths.insert($0.path).inserted }
            .sorted {
                FileManager.default.displayName(atPath: $0.path)
                    .localizedCaseInsensitiveCompare(FileManager.default.displayName(atPath: $1.path)) == .orderedAscending
            }
        orderedApps.append(contentsOf: sortedOthers.prefix(11))

        let submenu = NSMenu()
        submenu.autoenablesItems = false
        for (idx, appURL) in orderedApps.enumerated() {
            let displayName = FileManager.default.displayName(atPath: appURL.path)
            let isDefault = (appURL == defaultAppURL)
            let title = isDefault ? "\(displayName)（默认）" : displayName
            let item = makeContextMenuItem(title: title) { [weak self] in
                guard let self else { return }
                self.frecency.recordUse(key: file.frecencyKey)
                self.hide(restoreFocus: false)
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = true
                NSWorkspace.shared.open([fileURL], withApplicationAt: appURL, configuration: cfg) { _, _ in }
            }
            let icon = NSWorkspace.shared.icon(forFile: appURL.path)
            if let copy = icon.copy() as? NSImage {
                copy.size = NSSize(width: 16, height: 16)
                item.image = copy
            }
            submenu.addItem(item)
            if isDefault && idx == 0 && orderedApps.count > 1 {
                submenu.addItem(.separator())
            }
        }
        return submenu
    }

    private func copyStringToPasteboard(_ text: String, toast: String) {
        ClipboardTransientGuard.shared.suppress(for: 0.5)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        callbacks.onToast(toast, 2.0)
    }

    private func copyFileToPasteboard(_ file: FileSearchResult) {
        guard FileManager.default.fileExists(atPath: file.path) else {
            callbacks.onToast("文件不存在：\(file.name)", 2.0)
            return
        }
        let fileURL = URL(fileURLWithPath: file.path)
        ClipboardTransientGuard.shared.suppress(for: 0.5)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([fileURL as NSURL])
        callbacks.onToast("已复制文件：\(file.name)", 2.0)
    }

    private func continueCalculating(with calc: QuickCalculatorResult) {
        searchField.stringValue = calc.rawValue
        panel.makeFirstResponder(searchField)
        if let editor = searchField.currentEditor() {
            editor.selectedRange = NSRange(location: calc.rawValue.utf16.count, length: 0)
        }
        refreshResults(triggerFileSearch: false)
        callbacks.onToast("已填入结果：\(calc.formattedValue)", 1.5)
    }

    @objc private func tableSingleClicked() {
        let row = tableView.clickedRow
        guard row >= 0, row < rows.count else { return }
        switch rows[row] {
        case .clipboard, .calculator:
            tableView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            let mods = NSApp.currentEvent?.modifierFlags.intersection([.command, .option, .shift]) ?? []
            executeSelected(modifier: mods)
        default:
            break
        }
    }

    @objc private func tableDoubleClicked() {
        let row = tableView.clickedRow
        guard row >= 0, row < rows.count, rows[row].isSelectable else { return }
        switch rows[row] {
        case .clipboard, .calculator:
            // Single-click already executed clipboard / calculator items
            return
        default:
            break
        }
        tableView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        executeSelected(modifier: [])
    }

    @objc private func pinSelectedClipboardAction() {
        guard case .clipboard(let clip) = selectedItem() else { return }
        let updated = clipboardStore.togglePin(id: clip.id)
        refreshResults(triggerFileSearch: false)
        if let updated, let idx = rows.firstIndex(where: {
            if case .clipboard(let c) = $0 { return c.id == updated.id }
            return false
        }) {
            tableView.selectRowIndexes(IndexSet(integer: idx), byExtendingSelection: false)
            tableView.scrollRowToVisible(idx)
            updateFooterAndPreview()
        }
    }

    @objc private func deleteSelectedClipboardAction() {
        guard case .clipboard(let clip) = selectedItem() else { return }
        let prevRow = tableView.selectedRow
        _ = clipboardStore.delete(id: clip.id)
        refreshResults(triggerFileSearch: false)
        if !rows.isEmpty {
            let clamped = min(prevRow, rows.count - 1)
            if clamped >= 0 && rows[clamped].isSelectable {
                tableView.selectRowIndexes(IndexSet(integer: clamped), byExtendingSelection: false)
            }
            updateFooterAndPreview()
        }
    }

    @objc private func previewPasteClicked() { executeSelected(modifier: []) }
    @objc private func previewPlainClicked() { executeSelected(modifier: .shift) }
    @objc private func previewPinScreenClicked() {
        guard case .clipboard(let clip) = selectedItem(), clip.kind == .image else { return }
        hide(restoreFocus: true)
        callbacks.onPinClipboardItemImage(clip)
    }
    @objc private func previewClipClicked() { executeSelected(modifier: .command) }
    @objc private func previewChatClicked() { executeSelected(modifier: .option) }

    // MARK: - NSTextFieldDelegate

    private func styleSearchFieldEditor() {
        guard let editor = searchField.currentEditor() as? NSTextView else { return }
        editor.insertionPointColor = Self.silingCaretColor
        editor.selectedTextAttributes = Self.silingSelectedTextAttributes
    }

    func controlTextDidBeginEditing(_ obj: Notification) {
        styleSearchFieldEditor()
    }

    func controlTextDidChange(_ obj: Notification) {
        styleSearchFieldEditor()
        refreshResults(triggerFileSearch: true)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if textView.hasMarkedText() {
            return false
        }
        // Let our local key monitor handle navigation/confirm/cancel cleanly
        if commandSelector == #selector(NSResponder.moveDown(_:)) ||
            commandSelector == #selector(NSResponder.moveUp(_:)) ||
            commandSelector == #selector(NSResponder.insertNewline(_:)) ||
            commandSelector == #selector(NSResponder.insertTab(_:)) ||
            commandSelector == #selector(NSResponder.insertBacktab(_:)) ||
            commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            return true
        }
        return false
    }

    // MARK: - NSTableViewDataSource & Delegate

    func numberOfRows(in tableView: NSTableView) -> Int {
        rows.count
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        LauncherTableRowView()
    }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool {
        guard row >= 0, row < rows.count else { return false }
        return rows[row].isSelectable
    }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row >= 0, row < rows.count else { return 44 }
        switch rows[row] {
        case .section: return 26
        case .calculator: return 74
        default: return activeTab == .clipboard ? 48 : 44
        }
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        updateFooterAndPreview()
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard row >= 0, row < rows.count else { return nil }
        let item = rows[row]

        if case .section(let heading) = item {
            let cell = (tableView.makeView(withIdentifier: Self.sectionCellID, owner: self) as? NSTableCellView)
                ?? makeSectionCellView()
            cell.textField?.stringValue = heading
            return cell
        }

        if case .calculator(let calc) = item {
            let cell = (tableView.makeView(withIdentifier: Self.calculatorCellID, owner: self) as? LauncherCalculatorCellView)
                ?? LauncherCalculatorCellView(identifier: Self.calculatorCellID)
            cell.configure(result: calc, accentColor: Self.silingCrimson)
            return cell
        }

        let cell = (tableView.makeView(withIdentifier: Self.rowCellID, owner: self) as? LauncherItemCellView)
            ?? LauncherItemCellView(identifier: Self.rowCellID)

        switch item {
        case .section, .calculator:
            break
        case .app(let app):
            let sub = app.englishName.caseInsensitiveCompare(app.displayName) == .orderedSame
                ? URL(fileURLWithPath: app.path).deletingLastPathComponent().path
                : app.englishName
            cell.configure(
                icon: cachedIcon(forPath: app.path),
                title: app.displayName,
                subtitle: sub,
                trailingBadge: "应用",
                isSymbolIcon: false
            )
        case .file(let file):
            let ext = URL(fileURLWithPath: file.path).pathExtension.uppercased()
            let badge: String
            if file.isDirectory {
                badge = "文件夹"
            } else if !ext.isEmpty && file.fileSize > 0 {
                badge = "\(ext) · \(ClipboardHistoryItem.formatBytes(Int(min(file.fileSize, Int64(Int.max)))))"
            } else if !ext.isEmpty {
                badge = ext
            } else {
                badge = "文件"
            }
            cell.configure(
                icon: cachedIcon(forPath: file.path),
                title: file.name,
                subtitle: file.parentDisplayPath,
                trailingBadge: badge,
                isSymbolIcon: false
            )
        case .clipboard(let clip):
            let symbolName: String
            let tint: NSColor
            switch clip.kind {
            case .text: symbolName = "doc.text"; tint = .systemBlue
            case .link: symbolName = "link"; tint = .systemTeal
            case .image: symbolName = "photo"; tint = .systemPurple
            case .files: symbolName = "folder"; tint = .systemOrange
            }
            let sym = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .medium))
            let timeStr = Self.relativeTimeLabel(clip.copiedAt)
            let sub = clip.sourceAppName.isEmpty ? timeStr : "\(clip.sourceAppName) · \(timeStr)"
            let badge = clip.isPinned ? "📌" : (activeTab == .clipboard ? "" : "剪贴板")
            cell.configure(
                icon: sym,
                title: clip.singleLinePreview,
                subtitle: sub,
                trailingBadge: badge,
                isSymbolIcon: true,
                symbolTint: tint
            )
        case .action(let act):
            let sym = NSImage(systemSymbolName: act.symbol, accessibilityDescription: nil)?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .medium))
            cell.configure(
                icon: sym,
                title: act.title,
                subtitle: act.subtitle,
                trailingBadge: act.shortcutHint.isEmpty ? "Siling" : act.shortcutHint,
                isSymbolIcon: true,
                symbolTint: Self.silingCrimson
            )
        }
        return cell
    }

    private func makeSectionCellView() -> NSTableCellView {
        let cell = NSTableCellView()
        cell.identifier = Self.sectionCellID
        let label = NSTextField(labelWithString: "")
        label.font = .systemFont(ofSize: 10.5, weight: .semibold)
        label.textColor = .tertiaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(label)
        cell.textField = label
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 18),
            label.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -16),
            label.bottomAnchor.constraint(equalTo: cell.bottomAnchor, constant: -4),
        ])
        return cell
    }

    private func cachedIcon(forPath path: String) -> NSImage {
        let key = path as NSString
        if let hit = iconCache.object(forKey: key) {
            return hit
        }
        let img = NSWorkspace.shared.icon(forFile: path)
        img.size = NSSize(width: 24, height: 24)
        iconCache.setObject(img, forKey: key)
        return img
    }

    private static func relativeTimeLabel(_ date: Date, now: Date = Date()) -> String {
        let secs = Int(max(0, now.timeIntervalSince(date)))
        if secs < 45 { return "刚刚" }
        if secs < 3600 { return "\(secs / 60) 分钟前" }
        if secs < 86_400 { return "\(secs / 3600) 小时前" }
        let days = secs / 86_400
        if days < 7 { return "\(days) 天前" }
        let fmt = DateFormatter()
        fmt.dateFormat = "MM-dd HH:mm"
        return fmt.string(from: date)
    }
}

private final class LauncherItemCellView: NSTableCellView {
    private let iconContainer = NSView()
    private let iconImgView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let badgeLabel = NSTextField(labelWithString: "")

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier

        iconContainer.wantsLayer = true
        iconContainer.layer?.cornerRadius = 6
        iconContainer.translatesAutoresizingMaskIntoConstraints = false
        addSubview(iconContainer)

        iconImgView.imageScaling = .scaleProportionallyDown
        iconImgView.translatesAutoresizingMaskIntoConstraints = false
        iconContainer.addSubview(iconImgView)

        titleLabel.font = .systemFont(ofSize: 13, weight: .medium)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(titleLabel)

        subtitleLabel.font = .systemFont(ofSize: 11)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.lineBreakMode = .byTruncatingMiddle
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(subtitleLabel)

        badgeLabel.font = .systemFont(ofSize: 10.5, weight: .medium)
        badgeLabel.textColor = .tertiaryLabelColor
        badgeLabel.alignment = .right
        badgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        badgeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(badgeLabel)

        NSLayoutConstraint.activate([
            iconContainer.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            iconContainer.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconContainer.widthAnchor.constraint(equalToConstant: 26),
            iconContainer.heightAnchor.constraint(equalToConstant: 26),

            iconImgView.centerXAnchor.constraint(equalTo: iconContainer.centerXAnchor),
            iconImgView.centerYAnchor.constraint(equalTo: iconContainer.centerYAnchor),
            iconImgView.widthAnchor.constraint(equalToConstant: 24),
            iconImgView.heightAnchor.constraint(equalToConstant: 24),

            titleLabel.leadingAnchor.constraint(equalTo: iconContainer.trailingAnchor, constant: 10),
            titleLabel.topAnchor.constraint(equalTo: topAnchor, constant: 6),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: badgeLabel.leadingAnchor, constant: -10),

            subtitleLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            subtitleLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 1),
            subtitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: badgeLabel.leadingAnchor, constant: -10),

            badgeLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            badgeLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    func configure(
        icon: NSImage?,
        title: String,
        subtitle: String,
        trailingBadge: String,
        isSymbolIcon: Bool,
        symbolTint: NSColor = .labelColor
    ) {
        iconImgView.image = icon
        if isSymbolIcon {
            iconImgView.contentTintColor = symbolTint
            iconContainer.layer?.backgroundColor = symbolTint.withAlphaComponent(0.13).cgColor
        } else {
            iconImgView.contentTintColor = nil
            iconContainer.layer?.backgroundColor = NSColor.clear.cgColor
        }
        titleLabel.stringValue = title
        subtitleLabel.stringValue = subtitle
        badgeLabel.stringValue = trailingBadge
        badgeLabel.isHidden = trailingBadge.isEmpty
    }
}

private final class LauncherCalculatorCellView: NSTableCellView {
    private let iconContainer = NSView()
    private let iconImgView = NSImageView()
    private let expressionLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let equalsLabel = NSTextField(labelWithString: "=")
    private let resultLabel = NSTextField(labelWithString: "")

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier

        iconContainer.wantsLayer = true
        iconContainer.layer?.cornerRadius = 9
        iconContainer.translatesAutoresizingMaskIntoConstraints = false
        addSubview(iconContainer)

        let sym = NSImage(systemSymbolName: "plus.forwardslash.minus", accessibilityDescription: "计算器")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
        iconImgView.image = sym
        iconImgView.imageScaling = .scaleProportionallyDown
        iconImgView.translatesAutoresizingMaskIntoConstraints = false
        iconContainer.addSubview(iconImgView)

        expressionLabel.font = .systemFont(ofSize: 14, weight: .medium)
        expressionLabel.textColor = .labelColor
        expressionLabel.lineBreakMode = .byTruncatingMiddle
        expressionLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        expressionLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(expressionLabel)

        subtitleLabel.font = .systemFont(ofSize: 11)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(subtitleLabel)

        equalsLabel.font = .systemFont(ofSize: 18, weight: .regular)
        equalsLabel.textColor = .tertiaryLabelColor
        equalsLabel.setContentHuggingPriority(.required, for: .horizontal)
        equalsLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        equalsLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(equalsLabel)

        resultLabel.font = .monospacedDigitSystemFont(ofSize: 24, weight: .semibold)
        resultLabel.textColor = .labelColor
        resultLabel.alignment = .right
        resultLabel.lineBreakMode = .byTruncatingTail
        resultLabel.setContentHuggingPriority(.required, for: .horizontal)
        resultLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(760), for: .horizontal)
        resultLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(resultLabel)

        NSLayoutConstraint.activate([
            iconContainer.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 18),
            iconContainer.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconContainer.widthAnchor.constraint(equalToConstant: 36),
            iconContainer.heightAnchor.constraint(equalToConstant: 36),

            iconImgView.centerXAnchor.constraint(equalTo: iconContainer.centerXAnchor),
            iconImgView.centerYAnchor.constraint(equalTo: iconContainer.centerYAnchor),
            iconImgView.widthAnchor.constraint(equalToConstant: 20),
            iconImgView.heightAnchor.constraint(equalToConstant: 20),

            expressionLabel.leadingAnchor.constraint(equalTo: iconContainer.trailingAnchor, constant: 12),
            expressionLabel.topAnchor.constraint(equalTo: topAnchor, constant: 16),
            expressionLabel.trailingAnchor.constraint(lessThanOrEqualTo: equalsLabel.leadingAnchor, constant: -14),

            subtitleLabel.leadingAnchor.constraint(equalTo: expressionLabel.leadingAnchor),
            subtitleLabel.topAnchor.constraint(equalTo: expressionLabel.bottomAnchor, constant: 5),
            subtitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: equalsLabel.leadingAnchor, constant: -14),

            equalsLabel.trailingAnchor.constraint(equalTo: resultLabel.leadingAnchor, constant: -8),
            equalsLabel.centerYAnchor.constraint(equalTo: centerYAnchor),

            resultLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -20),
            resultLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            resultLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 320),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    func configure(result: QuickCalculatorResult, accentColor: NSColor) {
        iconImgView.contentTintColor = accentColor
        iconContainer.layer?.backgroundColor = accentColor.withAlphaComponent(0.16).cgColor
        expressionLabel.stringValue = result.expression
        subtitleLabel.stringValue = result.subtitleHint

        let text = result.formattedValue
        let fontSize: CGFloat
        if text.count <= 12 {
            fontSize = 24
        } else if text.count <= 18 {
            fontSize = 20
        } else {
            fontSize = 17
        }
        resultLabel.font = .monospacedDigitSystemFont(ofSize: fontSize, weight: .semibold)
        resultLabel.stringValue = text
    }
}
