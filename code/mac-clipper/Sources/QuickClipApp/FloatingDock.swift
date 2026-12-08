import AppKit
import QuickClipCore

private final class DockPanel: NSPanel {
    var allowsKeyFocus: Bool = false
    var onLeftMouseDown: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { allowsKeyFocus }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown,
           let handler = onLeftMouseDown,
           handler(event) {
            return
        }
        super.sendEvent(event)
    }
}

private final class DropContainerView: NSView {
    var onDragEntered: ((NSDraggingInfo) -> NSDragOperation)?
    var onDragUpdated: ((NSDraggingInfo) -> NSDragOperation)?
    var onDragExited: (() -> Void)?
    var onPerformDrop: ((NSDraggingInfo) -> Bool)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        registerForDraggedTypes(DockDropParser.acceptedPasteboardTypes)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        onDragEntered?(sender) ?? []
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        onDragUpdated?(sender) ?? .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        onDragExited?()
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        onDragExited?()
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        true
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        onPerformDrop?(sender) ?? false
    }
}

private final class RoundedBorderOverlayView: NSView {
    let cornerRadius: CGFloat
    var isDragging: Bool = false {
        didSet {
            if oldValue != isDragging {
                needsDisplay = true
            }
        }
    }
    var isAlerting: Bool = false {
        didSet {
            if oldValue != isAlerting {
                needsDisplay = true
            }
        }
    }
    var isDropTargeted: Bool = false {
        didSet {
            if oldValue != isDropTargeted {
                needsDisplay = true
            }
        }
    }

    init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        let lineWidth: CGFloat = isDropTargeted ? 2.0 : (isDragging ? 1.75 : (isAlerting ? 1.5 : 1.0))
        let half = lineWidth / 2.0
        let inset = bounds.insetBy(dx: half, dy: half)
        guard inset.width > 0, inset.height > 0 else { return }
        let path = NSBezierPath(roundedRect: inset, xRadius: cornerRadius - half, yRadius: cornerRadius - half)
        path.lineWidth = lineWidth
        if isDropTargeted {
            let dash: [CGFloat] = [5.0, 3.0]
            path.setLineDash(dash, count: dash.count, phase: 0)
        }
        let strokeColor: NSColor
        if isDropTargeted {
            strokeColor = NSColor.systemTeal.withAlphaComponent(0.95)
        } else if isDragging {
            strokeColor = NSColor.controlAccentColor.withAlphaComponent(0.85)
        } else if isAlerting {
            strokeColor = NSColor.systemBlue.withAlphaComponent(0.85)
        } else {
            strokeColor = NSColor.separatorColor.withAlphaComponent(0.45)
        }
        strokeColor.setStroke()
        path.stroke()
    }
}

private final class LevelBarView: NSView {
    private var level: CGFloat = 0
    private let labelText: String

    init(label: String) {
        self.labelText = label
        super.init(frame: NSRect(x: 0, y: 0, width: 34, height: 18))
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

    func update(level raw: Double) {
        let clamped = CGFloat(min(1.0, max(0.0, raw * 4.5)))
        if abs(clamped - level) > 0.02 || (clamped == 0 && level != 0) {
            level = clamped
            needsDisplay = true
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 9.5, weight: .medium),
            .foregroundColor: NSColor.secondaryLabelColor,
        ]
        (labelText as NSString).draw(at: NSPoint(x: 0, y: 3), withAttributes: attrs)

        let trackRect = NSRect(x: 13, y: 6, width: 20, height: 5)
        let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: 2.5, yRadius: 2.5)
        NSColor.separatorColor.withAlphaComponent(0.35).setFill()
        trackPath.fill()

        if level > 0.01 {
            let fillW = max(3, trackRect.width * level)
            let fillRect = NSRect(x: trackRect.minX, y: trackRect.minY, width: fillW, height: trackRect.height)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: 2.5, yRadius: 2.5)
            (level > 0.85 ? NSColor.systemOrange : NSColor.systemGreen).setFill()
            fillPath.fill()
        }
    }
}

/// Draggable, collapsible macOS floating mini dock combining Meeting Voice Recording
/// and Quick Clip (selection / clipboard capture) without stealing window focus.
final class FloatingDockController: NSObject, NSTextFieldDelegate, NSWindowDelegate, NSMenuDelegate {
    struct MailNotice {
        let unreadCount: Int
        let newCount: Int
        let accountName: String
        let sender: String
        let subject: String
        let snippet: String
        let threadId: String
        let messageId: String
        let isManualPreview: Bool
        let isDemo: Bool

        init(
            unreadCount: Int,
            newCount: Int = 1,
            accountName: String = "",
            sender: String = "",
            subject: String = "",
            snippet: String = "",
            threadId: String = "",
            messageId: String = "",
            isManualPreview: Bool = false,
            isDemo: Bool = false
        ) {
            self.unreadCount = unreadCount
            self.newCount = newCount
            self.accountName = accountName
            self.sender = sender
            self.subject = subject
            self.snippet = snippet
            self.threadId = threadId
            self.messageId = messageId
            self.isManualPreview = isManualPreview
            self.isDemo = isDemo
        }
    }

    struct Callbacks {
        let onStartRecording: (RecordingMode) -> Void
        let onPauseToggle: () -> Void
        let onStopRecording: () -> Void
        let onSubmitMarker: (String) -> Void
        let onClipSelection: () -> Void
        let onClipClipboard: () -> Void
        let onDropContent: (DockDropContent) -> Void
        let onOpenMeetingTab: () -> Void
        let onOpenClipTab: () -> Void
        let onOpenQuickChat: () -> Void
        let onOpenMail: (String) -> Void
        let onRequestMailPreview: () -> Void
        let onMarkMailRead: (MailNotice) -> Void
        let onHideDock: () -> Void
    }

    private static let cornerRadius: CGFloat = 14
    private static let originDefaultsKey = "LibraryQuickClip.dockOrigin"
    private static let collapsedDefaultsKey = "LibraryQuickClip.dockCollapsed"

    private let panel: DockPanel
    private let containerView: DropContainerView
    private let effectView: NSVisualEffectView
    private let borderOverlay: RoundedBorderOverlayView
    private let callbacks: Callbacks

    private var collapsed: Bool
    private var markerInputOpen = false
    private var selectedMode: RecordingMode = .dual
    private var snapshot: RecordingSnapshot
    private var previousApp: NSRunningApplication?
    private var clipCount: Int = 0
    private var mailUnreadCount: Int = 0
    private var latestMail: MailBadgeMessage?
    private var activeMailAlert: MailNotice?
    private var isMarkingMailRead = false
    private var mailAlertDismissWork: DispatchWorkItem?
    private let dragPolicy = DockPressDragPolicy()
    private var buttonTints: [ObjectIdentifier: NSColor] = [:]
    private var flatButtons: Set<ObjectIdentifier> = []
    private var isTrackingInteraction = false
    private var pendingResizeAfterTracking = false
    private var activeDropHint: String?
    private var dropHintWidthConstraint: NSLayoutConstraint?
    private var mailAlertSnippetWidthConstraint: NSLayoutConstraint?
    private let mailContextMenu = NSMenu(title: "邮件")

    // Main controls
    private let mainStack = NSStackView()
    private let collapseBtn = NSButton()
    private let collapsedLabel = NSTextField(labelWithString: "Library")
    private let recDotView = NSView()

    // Idle recording controls
    private let startRecBtn = NSButton()
    private let modeBtn = NSButton()

    // Active recording controls
    private let stopRecBtn = NSButton()
    private let pauseRecBtn = NSButton()
    private let timerLabel = NSTextField(labelWithString: "00:00")
    private let micMeter = LevelBarView(label: "麦")
    private let sysMeter = LevelBarView(label: "系")
    private let markerBtn = NSButton()

    // Navigation + Quick Clip + Quick Chat + Mail controls
    private let collapsedQuickChatBtn = NSButton()
    private let collapsedMailBtn = NSButton()
    private let openMeetingBtn = NSButton()
    private let dividerView = NSView()
    private let clipSelBtn = NSButton()
    private let clipBoardBtn = NSButton()
    private let openClipBtn = NSButton()
    private let quickChatBtn = NSButton()
    private let mailBtn = NSButton()

    // Expandable inline new-mail notification strip (header + actions + snippet preview)
    private let mailAlertRow = NSStackView()
    private let mailAlertDivider = NSView()
    private let mailAlertTopRow = NSStackView()
    private let mailAlertBadgeLabel = NSTextField(labelWithString: " 新邮件 ")
    private let mailAlertContentBtn = NSButton()
    private let mailAlertMarkReadBtn = NSButton()
    private let mailAlertOpenBtn = NSButton()
    private let mailAlertDismissBtn = NSButton()
    private let mailAlertSnippetBtn = NSButton()

    // Expandable inline file/path drop hint strip
    private let dropHintRow = NSStackView()
    private let dropHintIcon = NSImageView()
    private let dropHintLabel = NSTextField(labelWithString: "")

    // Expandable inline marker input row
    private let markerRow = NSStackView()
    private let markerField = NSTextField()
    private let markerSendBtn = NSButton()
    private let markerCancelBtn = NSButton()

    var isVisible: Bool { panel.isVisible }
    var currentFrame: NSRect { panel.frame }

    init(initialSnapshot: RecordingSnapshot, callbacks: Callbacks) {
        self.snapshot = initialSnapshot
        self.callbacks = callbacks
        self.collapsed = UserDefaults.standard.bool(forKey: Self.collapsedDefaultsKey)

        let initRect = NSRect(x: 120, y: 120, width: 470, height: 42)
        self.panel = DockPanel(
            contentRect: initRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.containerView = DropContainerView(frame: initRect)
        self.effectView = NSVisualEffectView(frame: initRect)
        self.borderOverlay = RoundedBorderOverlayView(cornerRadius: Self.cornerRadius)

        super.init()

        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self
        panel.onLeftMouseDown = { [weak self] event in
            self?.handleLeftMouseDown(event) ?? false
        }

        containerView.wantsLayer = true
        containerView.layer?.backgroundColor = NSColor.clear.cgColor
        containerView.onDragEntered = { [weak self] info in
            self?.handleDragEntered(info) ?? []
        }
        containerView.onDragUpdated = { [weak self] info in
            self?.handleDragUpdated(info) ?? []
        }
        containerView.onDragExited = { [weak self] in
            self?.clearDropHoverState()
        }
        containerView.onPerformDrop = { [weak self] info in
            self?.handlePerformDrop(info) ?? false
        }

        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.maskImage = Self.makeRoundedMaskImage(cornerRadius: Self.cornerRadius)
        effectView.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(effectView)

        borderOverlay.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(borderOverlay)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            effectView.topAnchor.constraint(equalTo: containerView.topAnchor),
            effectView.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
            borderOverlay.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            borderOverlay.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            borderOverlay.topAnchor.constraint(equalTo: containerView.topAnchor),
            borderOverlay.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])

        panel.contentView = containerView

        setupControls()
        restorePositionOrDefault()
        refreshLayout()
    }

    private static func makeRoundedMaskImage(cornerRadius r: CGFloat) -> NSImage {
        let edge = r * 2 + 2
        let size = NSSize(width: edge, height: edge)
        let image = NSImage(size: size, flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
        image.resizingMode = .stretch
        return image
    }

    private func stylePillButton(_ btn: NSButton, title: String, symbol: String? = nil, tooltip: String, tint: NSColor? = nil) {
        btn.title = title
        btn.toolTip = tooltip
        btn.bezelStyle = .rounded
        btn.isBordered = false
        btn.wantsLayer = true
        btn.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        btn.contentTintColor = tint ?? .labelColor
        btn.layer?.cornerRadius = 8
        if let tint {
            buttonTints[ObjectIdentifier(btn)] = tint
        } else {
            buttonTints.removeValue(forKey: ObjectIdentifier(btn))
        }
        applyButtonVisualState(btn, pressed: false)
        if let symbol, let img = NSImage(systemSymbolName: symbol, accessibilityDescription: title) {
            img.isTemplate = true
            btn.image = img
            btn.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
            btn.imageScaling = .scaleProportionallyDown
        }
        btn.setContentHuggingPriority(.required, for: .horizontal)
        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.heightAnchor.constraint(equalToConstant: 26),
        ])
    }

    private func setupControls() {
        let rootStack = NSStackView()
        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 6
        rootStack.edgeInsets = NSEdgeInsets(top: 7, left: 9, bottom: 7, right: 9)
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(rootStack)
        NSLayoutConstraint.activate([
            rootStack.leadingAnchor.constraint(equalTo: effectView.leadingAnchor),
            rootStack.trailingAnchor.constraint(equalTo: effectView.trailingAnchor),
            rootStack.topAnchor.constraint(equalTo: effectView.topAnchor),
            rootStack.bottomAnchor.constraint(equalTo: effectView.bottomAnchor),
        ])

        mainStack.orientation = .horizontal
        mainStack.alignment = .centerY
        mainStack.spacing = 6
        mainStack.translatesAutoresizingMaskIntoConstraints = false

        // Collapse / Expand handle
        stylePillButton(collapseBtn, title: "", symbol: "chevron.left", tooltip: "短按收起/展开悬浮栏；长按或拖动任意位置移动；拖入文件/本地路径即可剪藏")
        collapseBtn.target = self
        collapseBtn.action = #selector(toggleCollapseAction)
        collapseBtn.widthAnchor.constraint(equalToConstant: 24).isActive = true

        recDotView.wantsLayer = true
        recDotView.layer?.cornerRadius = 4
        recDotView.layer?.backgroundColor = NSColor.systemRed.cgColor
        recDotView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            recDotView.widthAnchor.constraint(equalToConstant: 8),
            recDotView.heightAnchor.constraint(equalToConstant: 8),
        ])

        collapsedLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        collapsedLabel.textColor = .labelColor
        collapsedLabel.toolTip = "短按展开悬浮栏；长按或拖动移动；拖入文档或本地路径链接即可剪藏"

        // Recording idle buttons
        stylePillButton(startRecBtn, title: " 录音 ", symbol: "record.circle.fill", tooltip: "开始后台静默会议录音", tint: .systemRed)
        startRecBtn.target = self
        startRecBtn.action = #selector(startRecAction)

        stylePillButton(modeBtn, title: " 双轨 ", tooltip: "点击切换录音轨道模式：双轨(系统+麦) / 仅麦 / 仅系统")
        modeBtn.target = self
        modeBtn.action = #selector(cycleModeAction)

        // Recording active controls
        stylePillButton(stopRecBtn, title: " 停止 ", symbol: "stop.fill", tooltip: "停止录音并归档（插盘直存外置盘）", tint: .systemRed)
        stopRecBtn.target = self
        stopRecBtn.action = #selector(stopRecAction)

        stylePillButton(pauseRecBtn, title: "", symbol: "pause.fill", tooltip: "暂停 / 继续录音")
        pauseRecBtn.target = self
        pauseRecBtn.action = #selector(pauseRecAction)
        pauseRecBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true

        timerLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold)
        timerLabel.textColor = .labelColor

        micMeter.translatesAutoresizingMaskIntoConstraints = false
        sysMeter.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            micMeter.widthAnchor.constraint(equalToConstant: 34),
            micMeter.heightAnchor.constraint(equalToConstant: 18),
            sysMeter.widthAnchor.constraint(equalToConstant: 34),
            sysMeter.heightAnchor.constraint(equalToConstant: 18),
        ])

        stylePillButton(markerBtn, title: " 标记 ", symbol: "flag.fill", tooltip: "给当前录音时间点打一条笔记标记", tint: .systemOrange)
        markerBtn.target = self
        markerBtn.action = #selector(toggleMarkerInputAction)

        stylePillButton(openMeetingBtn, title: "", symbol: "waveform", tooltip: "打开 Library 工作台「会议语音」页")
        openMeetingBtn.target = self
        openMeetingBtn.action = #selector(openMeetingTabAction)
        openMeetingBtn.widthAnchor.constraint(equalToConstant: 26).isActive = true

        dividerView.wantsLayer = true
        dividerView.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.6).cgColor
        dividerView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dividerView.widthAnchor.constraint(equalToConstant: 1),
            dividerView.heightAnchor.constraint(equalToConstant: 18),
        ])

        // Quick Clip buttons (integrated right into the floating dock)
        stylePillButton(clipSelBtn, title: " 划词 ", symbol: "scissors", tooltip: "不抢焦点直接静默收集当前选中片段", tint: .systemBlue)
        clipSelBtn.target = self
        clipSelBtn.action = #selector(clipSelectionAction)

        stylePillButton(clipBoardBtn, title: " 剪贴板 ", symbol: "doc.on.clipboard", tooltip: "零权限直接收集当前剪贴板内容")
        clipBoardBtn.target = self
        clipBoardBtn.action = #selector(clipClipboardAction)

        stylePillButton(openClipBtn, title: " 工作台 ", symbol: "arrow.up.right.square", tooltip: "打开 Library 工作台「随手剪藏」页")
        openClipBtn.target = self
        openClipBtn.action = #selector(openClipTabAction)

        stylePillButton(collapsedQuickChatBtn, title: "", symbol: "sparkles", tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问", tint: .systemPurple)
        collapsedQuickChatBtn.target = self
        collapsedQuickChatBtn.action = #selector(openQuickChatAction)
        collapsedQuickChatBtn.widthAnchor.constraint(equalToConstant: 24).isActive = true

        stylePillButton(quickChatBtn, title: " 随心聊 ", symbol: "sparkles", tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问", tint: .systemPurple)
        quickChatBtn.target = self
        quickChatBtn.action = #selector(openQuickChatAction)

        mailContextMenu.delegate = self

        stylePillButton(collapsedMailBtn, title: " 1 ", symbol: "envelope.badge.fill", tooltip: "有未读邮件，点击展开预览或设为已读", tint: .systemBlue)
        collapsedMailBtn.target = self
        collapsedMailBtn.action = #selector(mailBadgeButtonAction)
        collapsedMailBtn.menu = mailContextMenu
        collapsedMailBtn.isHidden = true

        stylePillButton(mailBtn, title: "", symbol: "envelope", tooltip: "打开工作台「邮件」（暂无未读）")
        mailBtn.target = self
        mailBtn.action = #selector(mailBadgeButtonAction)
        mailBtn.menu = mailContextMenu
        mailBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 26).isActive = true

        for v: NSView in [
            collapseBtn,
            recDotView,
            collapsedLabel,
            collapsedQuickChatBtn,
            collapsedMailBtn,
            startRecBtn,
            modeBtn,
            stopRecBtn,
            pauseRecBtn,
            timerLabel,
            micMeter,
            sysMeter,
            markerBtn,
            openMeetingBtn,
            dividerView,
            clipSelBtn,
            clipBoardBtn,
            openClipBtn,
            quickChatBtn,
            mailBtn,
        ] {
            mainStack.addArrangedSubview(v)
        }

        // Inline new-mail alert strip (non-activating, expands smoothly below main bar)
        mailAlertRow.orientation = .vertical
        mailAlertRow.alignment = .leading
        mailAlertRow.spacing = 4
        mailAlertRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertDivider.wantsLayer = true
        mailAlertDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.45).cgColor
        mailAlertDivider.translatesAutoresizingMaskIntoConstraints = false
        mailAlertDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true

        mailAlertTopRow.orientation = .horizontal
        mailAlertTopRow.alignment = .centerY
        mailAlertTopRow.spacing = 6
        mailAlertTopRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertBadgeLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        mailAlertBadgeLabel.textColor = .systemBlue
        mailAlertBadgeLabel.wantsLayer = true
        mailAlertBadgeLabel.layer?.cornerRadius = 6
        mailAlertBadgeLabel.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.16).cgColor
        mailAlertBadgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        mailAlertBadgeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        mailAlertBadgeLabel.translatesAutoresizingMaskIntoConstraints = false
        mailAlertBadgeLabel.heightAnchor.constraint(equalToConstant: 20).isActive = true

        stylePillButton(mailAlertContentBtn, title: " 新邮件提醒 ", tooltip: "点击直接打开邮件工作台查看", tint: nil)
        mailAlertContentBtn.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        mailAlertContentBtn.lineBreakMode = .byTruncatingTail
        mailAlertContentBtn.alignment = .left
        mailAlertContentBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 255).isActive = true
        mailAlertContentBtn.target = self
        mailAlertContentBtn.action = #selector(openMailAction)

        stylePillButton(
            mailAlertMarkReadBtn,
            title: " 已读 ",
            symbol: "checkmark.circle",
            tooltip: "将此邮件设为已读并同步远端邮箱（无需打开邮件页）",
            tint: .systemGreen
        )
        mailAlertMarkReadBtn.target = self
        mailAlertMarkReadBtn.action = #selector(markMailAlertReadAction)

        stylePillButton(mailAlertOpenBtn, title: " 查看 ", tooltip: "在邮件工作台打开此邮件", tint: .systemBlue)
        mailAlertOpenBtn.target = self
        mailAlertOpenBtn.action = #selector(openMailAction)

        stylePillButton(mailAlertDismissBtn, title: "", symbol: "xmark", tooltip: "仅关闭提醒（保留未读）")
        mailAlertDismissBtn.target = self
        mailAlertDismissBtn.action = #selector(dismissMailAlertAction)
        mailAlertDismissBtn.widthAnchor.constraint(equalToConstant: 22).isActive = true

        mailAlertTopRow.addArrangedSubview(mailAlertBadgeLabel)
        mailAlertTopRow.addArrangedSubview(mailAlertContentBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertMarkReadBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertOpenBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertDismissBtn)

        // Subtle 1-line snippet preview so spam/promotional emails can be triaged at a glance
        mailAlertSnippetBtn.title = ""
        mailAlertSnippetBtn.bezelStyle = .rounded
        mailAlertSnippetBtn.isBordered = false
        mailAlertSnippetBtn.wantsLayer = true
        mailAlertSnippetBtn.layer?.cornerRadius = 6
        mailAlertSnippetBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        mailAlertSnippetBtn.contentTintColor = .secondaryLabelColor
        mailAlertSnippetBtn.lineBreakMode = .byTruncatingTail
        mailAlertSnippetBtn.alignment = .left
        mailAlertSnippetBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.translatesAutoresizingMaskIntoConstraints = false
        mailAlertSnippetBtn.heightAnchor.constraint(equalToConstant: 20).isActive = true
        let snippetMaxW = mailAlertSnippetBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 460)
        snippetMaxW.isActive = true
        mailAlertSnippetWidthConstraint = snippetMaxW
        mailAlertSnippetBtn.target = self
        mailAlertSnippetBtn.action = #selector(openMailAction)
        flatButtons.insert(ObjectIdentifier(mailAlertSnippetBtn))
        applyButtonVisualState(mailAlertSnippetBtn, pressed: false)
        mailAlertSnippetBtn.isHidden = true

        mailAlertRow.addArrangedSubview(mailAlertDivider)
        mailAlertRow.addArrangedSubview(mailAlertTopRow)
        mailAlertRow.addArrangedSubview(mailAlertSnippetBtn)
        mailAlertDivider.widthAnchor.constraint(equalTo: mailAlertRow.widthAnchor).isActive = true
        mailAlertRow.isHidden = true

        // Inline marker input row
        markerRow.orientation = .horizontal
        markerRow.alignment = .centerY
        markerRow.spacing = 6
        markerRow.translatesAutoresizingMaskIntoConstraints = false

        markerField.placeholderString = "输入此时刻要点，回车打标记（Esc 取消）…"
        markerField.font = NSFont.systemFont(ofSize: 12.5)
        markerField.bezelStyle = .roundedBezel
        markerField.delegate = self
        markerField.translatesAutoresizingMaskIntoConstraints = false
        markerField.widthAnchor.constraint(greaterThanOrEqualToConstant: 260).isActive = true

        stylePillButton(markerSendBtn, title: " 记录 ", tooltip: "记录时间标记", tint: .systemOrange)
        markerSendBtn.target = self
        markerSendBtn.action = #selector(submitMarkerAction)

        stylePillButton(markerCancelBtn, title: " 取消 ", tooltip: "关闭标记输入框")
        markerCancelBtn.target = self
        markerCancelBtn.action = #selector(cancelMarkerAction)

        markerRow.addArrangedSubview(markerField)
        markerRow.addArrangedSubview(markerSendBtn)
        markerRow.addArrangedSubview(markerCancelBtn)
        markerRow.isHidden = true

        // Inline drop hover hint strip (shown only while dragging files/paths over the dock)
        dropHintRow.orientation = .horizontal
        dropHintRow.alignment = .centerY
        dropHintRow.spacing = 6
        dropHintRow.translatesAutoresizingMaskIntoConstraints = false

        if let dropImg = NSImage(systemSymbolName: "tray.and.arrow.down.fill", accessibilityDescription: "拖入剪藏") {
            dropImg.isTemplate = true
            dropHintIcon.image = dropImg
        }
        dropHintIcon.contentTintColor = .systemTeal
        dropHintIcon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dropHintIcon.widthAnchor.constraint(equalToConstant: 14),
            dropHintIcon.heightAnchor.constraint(equalToConstant: 14),
        ])

        dropHintLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        dropHintLabel.textColor = .labelColor
        dropHintLabel.lineBreakMode = .byTruncatingMiddle
        dropHintLabel.maximumNumberOfLines = 1
        dropHintLabel.translatesAutoresizingMaskIntoConstraints = false
        let hintMaxW = dropHintLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 220)
        hintMaxW.isActive = true
        dropHintWidthConstraint = hintMaxW

        dropHintRow.addArrangedSubview(dropHintIcon)
        dropHintRow.addArrangedSubview(dropHintLabel)
        dropHintRow.isHidden = true

        rootStack.addArrangedSubview(mainStack)
        rootStack.addArrangedSubview(dropHintRow)
        rootStack.addArrangedSubview(mailAlertRow)
        rootStack.addArrangedSubview(markerRow)
    }

    func show() {
        ensureOnScreen()
        panel.invalidateShadow()
        panel.orderFrontRegardless()
    }

    func hide() {
        dismissMailAlert()
        closeMarkerInput(restoreFocus: false)
        saveOrigin()
        panel.orderOut(nil)
    }

    func update(snapshot next: RecordingSnapshot) {
        self.snapshot = next
        if next.state == .idle && markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        refreshLayout()
    }

    func updateClipCount(_ count: Int) {
        clipCount = max(0, count)
        openClipBtn.title = clipCount > 0 ? " 剪藏(\(clipCount)) " : " 工作台 "
        resizeToFit()
    }

    private static func truncate(_ text: String, maxChars: Int) -> String {
        let clean = text
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count > maxChars, maxChars > 1 else { return clean }
        return String(clean.prefix(maxChars - 1)) + "…"
    }

    func updateMailBadge(
        unreadCount: Int,
        latestMail nextLatest: MailBadgeMessage? = nil
    ) {
        mailUnreadCount = max(0, unreadCount)
        if mailUnreadCount == 0 {
            latestMail = nil
            if activeMailAlert != nil && activeMailAlert?.isDemo != true {
                dismissMailAlert()
                return
            }
        } else if let nextLatest {
            latestMail = nextLatest
        }
        refreshLayout()
    }

    func setMailMarkReadBusy(_ busy: Bool) {
        isMarkingMailRead = busy
        mailAlertMarkReadBtn.isEnabled = !busy
        mailAlertMarkReadBtn.title = busy ? " … " : " 已读 "
        applyButtonVisualState(mailAlertMarkReadBtn, pressed: false)
    }

    private func scheduleMailAlertDismiss(after delay: TimeInterval) {
        mailAlertDismissWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.activeMailAlert != nil else { return }
            if self.isMarkingMailRead || self.panel.frame.contains(NSEvent.mouseLocation) {
                self.scheduleMailAlertDismiss(after: 4.0)
                return
            }
            self.dismissMailAlert()
        }
        mailAlertDismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func showNewMailAlert(_ notice: MailNotice, duration: TimeInterval = 12.0) {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil

        if !notice.isDemo {
            mailUnreadCount = max(notice.unreadCount, notice.isManualPreview ? notice.unreadCount : mailUnreadCount)
            if !notice.threadId.isEmpty || !notice.messageId.isEmpty {
                latestMail = MailBadgeMessage(
                    messageId: notice.messageId,
                    threadId: notice.threadId,
                    accountName: notice.accountName,
                    subject: notice.subject,
                    fromName: notice.sender,
                    snippet: notice.snippet
                )
            }
        }
        activeMailAlert = notice
        setMailMarkReadBusy(false)

        let acc = Self.truncate(notice.accountName, maxChars: 10)
        if notice.isManualPreview {
            mailAlertBadgeLabel.stringValue = acc.isEmpty ? " ✉ 未读(\(max(1, mailUnreadCount))) " : " ✉ \(acc) "
        } else {
            mailAlertBadgeLabel.stringValue = acc.isEmpty ? " ✉ 新邮件 " : " ✉ \(acc) "
        }

        let sender = notice.sender.isEmpty ? "新发件人" : Self.truncate(notice.sender, maxChars: 14)
        let subject = notice.subject.isEmpty ? "(无主题)" : Self.truncate(notice.subject, maxChars: 22)
        let moreSuffix: String
        if notice.isManualPreview && mailUnreadCount > 1 {
            moreSuffix = " · 共\(mailUnreadCount)封未读"
        } else if notice.newCount > 1 {
            moreSuffix = " 等\(notice.newCount)封"
        } else {
            moreSuffix = ""
        }
        mailAlertContentBtn.title = " \(sender)：\(subject)\(moreSuffix) "

        let cleanSnippet = Self.truncate(notice.snippet, maxChars: 90)
        if cleanSnippet.isEmpty {
            mailAlertSnippetBtn.isHidden = true
            mailAlertSnippetBtn.title = ""
            mailAlertSnippetBtn.toolTip = nil
        } else {
            mailAlertSnippetBtn.title = "  \(cleanSnippet) "
            mailAlertSnippetBtn.isHidden = false
        }

        var tipLines = [notice.isManualPreview ? "未读邮件预览（共 \(mailUnreadCount) 封未读）" : "新邮件提醒（共 \(mailUnreadCount) 封未读）"]
        if !notice.accountName.isEmpty { tipLines.append("邮箱：\(notice.accountName)") }
        tipLines.append("发件人：\(notice.sender.isEmpty ? "未知" : notice.sender)")
        tipLines.append("主题：\(notice.subject.isEmpty ? "(无主题)" : notice.subject)")
        if !notice.snippet.isEmpty { tipLines.append("简介：\(Self.truncate(notice.snippet, maxChars: 160))") }
        tipLines.append("点击在邮件工作台查看，或点右侧「已读」直接标为已读")
        let fullTip = tipLines.joined(separator: "\n")
        mailAlertContentBtn.toolTip = fullTip
        if !cleanSnippet.isEmpty {
            mailAlertSnippetBtn.toolTip = fullTip
        }

        borderOverlay.isAlerting = true
        refreshLayout()
        if panel.isVisible {
            panel.invalidateShadow()
            panel.orderFrontRegardless()
        }

        scheduleMailAlertDismiss(after: duration)
    }

    func dismissMailAlert() {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil
        let wasAlerting = activeMailAlert != nil || borderOverlay.isAlerting
        activeMailAlert = nil
        isMarkingMailRead = false
        mailAlertMarkReadBtn.isEnabled = true
        mailAlertMarkReadBtn.title = " 已读 "
        borderOverlay.isAlerting = false
        if wasAlerting {
            refreshLayout()
        }
    }

    private func updateMailButtonsAppearance() {
        let isAlerting = activeMailAlert != nil
        let hasUnread = mailUnreadCount > 0
        let badgeText = mailUnreadCount > 99 ? "99+" : "\(mailUnreadCount)"
        let accentTint: NSColor = isAlerting ? .systemOrange : .systemBlue

        var tip = hasUnread
            ? "有 \(mailUnreadCount) 封未读邮件 · 点击展开预览/设为已读（再次点击或右键打开工作台）"
            : "打开工作台「邮件」（暂无未读）"
        if hasUnread, let latest = latestMail {
            let sender = latest.displaySender
            if !sender.isEmpty || !latest.subject.isEmpty {
                tip += "\n最新：\(sender.isEmpty ? "" : "\(sender) — ")\(latest.subject)"
            }
            let snippet = Self.truncate(latest.snippet, maxChars: 80)
            if !snippet.isEmpty {
                tip += "\n简介：\(snippet)"
            }
        }

        if hasUnread || isAlerting {
            mailBtn.title = hasUnread ? " \(badgeText) " : " 新 "
            mailBtn.imagePosition = .imageLeading
            mailBtn.contentTintColor = accentTint
            buttonTints[ObjectIdentifier(mailBtn)] = accentTint
            if let img = NSImage(systemSymbolName: "envelope.badge.fill", accessibilityDescription: "未读邮件") {
                img.isTemplate = true
                mailBtn.image = img
            }
        } else {
            mailBtn.title = ""
            mailBtn.imagePosition = .imageOnly
            mailBtn.contentTintColor = .labelColor
            buttonTints.removeValue(forKey: ObjectIdentifier(mailBtn))
            if let img = NSImage(systemSymbolName: "envelope", accessibilityDescription: "邮件") {
                img.isTemplate = true
                mailBtn.image = img
            }
        }
        mailBtn.toolTip = tip
        applyButtonVisualState(mailBtn, pressed: false)

        collapsedMailBtn.title = hasUnread ? " \(badgeText) " : " 新 "
        collapsedMailBtn.contentTintColor = accentTint
        collapsedMailBtn.toolTip = tip
        buttonTints[ObjectIdentifier(collapsedMailBtn)] = accentTint
        applyButtonVisualState(collapsedMailBtn, pressed: false)
    }

    private func formatTimer(_ ms: Int) -> String {
        let total = max(0, ms / 1000)
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return h > 0 ? String(format: "%02d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    private func refreshLayout() {
        let isRecording = snapshot.state == .recording || snapshot.state == .paused
        let isPaused = snapshot.state == .paused

        if let img = NSImage(
            systemSymbolName: collapsed ? "chevron.right" : "chevron.left",
            accessibilityDescription: collapsed ? "展开悬浮栏" : "收起悬浮栏"
        ) {
            img.isTemplate = true
            collapseBtn.image = img
        }

        recDotView.isHidden = !isRecording
        recDotView.layer?.backgroundColor = (isPaused ? NSColor.systemOrange : NSColor.systemRed).cgColor

        collapsedLabel.isHidden = !collapsed
        if collapsed {
            collapsedLabel.stringValue = isRecording ? formatTimer(snapshot.elapsedMs) : "Library"
        }

        // Expanded recording controls
        startRecBtn.isHidden = collapsed || isRecording
        modeBtn.isHidden = collapsed || isRecording
        modeBtn.title = " \(selectedMode.label) "

        stopRecBtn.isHidden = collapsed || !isRecording
        pauseRecBtn.isHidden = collapsed || !isRecording
        timerLabel.isHidden = collapsed || !isRecording
        micMeter.isHidden = collapsed || !isRecording || snapshot.mode == .system
        sysMeter.isHidden = collapsed || !isRecording || snapshot.mode == .mic
        markerBtn.isHidden = collapsed || !isRecording
        openMeetingBtn.isHidden = collapsed

        if isRecording {
            timerLabel.stringValue = formatTimer(snapshot.elapsedMs)
            micMeter.update(level: snapshot.micLevel)
            sysMeter.update(level: snapshot.systemLevel)
            if let img = NSImage(
                systemSymbolName: isPaused ? "play.fill" : "pause.fill",
                accessibilityDescription: isPaused ? "继续" : "暂停"
            ) {
                img.isTemplate = true
                pauseRecBtn.image = img
            }
        }

        dividerView.isHidden = collapsed
        clipSelBtn.isHidden = collapsed
        clipBoardBtn.isHidden = collapsed
        openClipBtn.isHidden = collapsed
        quickChatBtn.isHidden = collapsed
        mailBtn.isHidden = collapsed
        collapsedQuickChatBtn.isHidden = !collapsed
        collapsedMailBtn.isHidden = !collapsed || (mailUnreadCount <= 0 && activeMailAlert == nil)

        updateMailButtonsAppearance()
        dropHintWidthConstraint?.constant = collapsed ? 210 : 340
        mailAlertSnippetWidthConstraint?.constant = collapsed ? 370 : 475
        dropHintRow.isHidden = (activeDropHint == nil)
        mailAlertRow.isHidden = activeMailAlert == nil
        markerRow.isHidden = collapsed || !isRecording || !markerInputOpen
        resizeToFit()
    }

    private func resizeToFit() {
        if isTrackingInteraction {
            pendingResizeAfterTracking = true
            return
        }
        effectView.layoutSubtreeIfNeeded()
        let fitting = effectView.fittingSize
        let current = panel.frame
        let minW: CGFloat = (collapsed && mailAlertRow.isHidden) ? 96 : 360
        let newWidth = max(minW, ceil(fitting.width))
        let newHeight = max(38, ceil(fitting.height))
        // Keep top-left anchored when expanding downwards for marker/drop hint strips
        let newY = current.maxY - newHeight
        let targetFrame = NSRect(x: current.origin.x, y: newY, width: newWidth, height: newHeight)
        if abs(targetFrame.width - current.width) > 1 || abs(targetFrame.height - current.height) > 1 {
            panel.setFrame(targetFrame, display: true, animate: false)
            borderOverlay.needsDisplay = true
            panel.invalidateShadow()
            ensureOnScreen()
        }
    }

    // MARK: - Drag-and-Drop to Clip

    private func handleDragEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        guard !content.isEmpty else {
            clearDropHoverState()
            return []
        }
        let summary = DockDropParser.previewSummary(for: content)
        let wasTargeted = borderOverlay.isDropTargeted
        activeDropHint = summary.isEmpty ? "松手剪藏" : summary
        dropHintLabel.stringValue = activeDropHint ?? ""
        if case .missingFiles = content {
            dropHintIcon.contentTintColor = .systemOrange
        } else {
            dropHintIcon.contentTintColor = .systemTeal
        }
        borderOverlay.isDropTargeted = true
        refreshLayout()
        if !wasTargeted {
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
        return .copy
    }

    private func handleDragUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        borderOverlay.isDropTargeted ? .copy : handleDragEntered(sender)
    }

    private func clearDropHoverState() {
        let hadHover = activeDropHint != nil || borderOverlay.isDropTargeted
        activeDropHint = nil
        borderOverlay.isDropTargeted = false
        if hadHover {
            refreshLayout()
        }
    }

    private func handlePerformDrop(_ sender: NSDraggingInfo) -> Bool {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        clearDropHoverState()
        guard !content.isEmpty else { return false }
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .now)
        callbacks.onDropContent(content)
        return true
    }

    private func openMarkerInput() {
        let front = NSWorkspace.shared.frontmostApplication
        if let front, front.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousApp = front
        }
        collapsed = false
        markerInputOpen = true
        refreshLayout()
        panel.allowsKeyFocus = true
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeFirstResponder(markerField)
    }

    private func closeMarkerInput(restoreFocus: Bool) {
        markerInputOpen = false
        markerField.stringValue = ""
        panel.allowsKeyFocus = false
        refreshLayout()
        if restoreFocus, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    // MARK: - Actions

    @objc private func toggleCollapseAction() {
        collapsed.toggle()
        UserDefaults.standard.set(collapsed, forKey: Self.collapsedDefaultsKey)
        if collapsed && markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            refreshLayout()
        }
    }

    @objc private func cycleModeAction() {
        selectedMode = selectedMode.next
        refreshLayout()
    }

    @objc private func startRecAction() {
        callbacks.onStartRecording(selectedMode)
    }

    @objc private func pauseRecAction() {
        callbacks.onPauseToggle()
    }

    @objc private func stopRecAction() {
        closeMarkerInput(restoreFocus: false)
        callbacks.onStopRecording()
    }

    @objc private func toggleMarkerInputAction() {
        if markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            openMarkerInput()
        }
    }

    @objc private func submitMarkerAction() {
        let text = markerField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        closeMarkerInput(restoreFocus: true)
        if !text.isEmpty {
            callbacks.onSubmitMarker(text)
        }
    }

    @objc private func cancelMarkerAction() {
        closeMarkerInput(restoreFocus: true)
    }

    @objc private func clipSelectionAction() {
        callbacks.onClipSelection()
    }

    @objc private func clipClipboardAction() {
        callbacks.onClipClipboard()
    }

    @objc private func openMeetingTabAction() {
        callbacks.onOpenMeetingTab()
    }

    @objc private func openClipTabAction() {
        callbacks.onOpenClipTab()
    }

    @objc private func openQuickChatAction() {
        callbacks.onOpenQuickChat()
    }

    @objc private func mailBadgeButtonAction() {
        if mailUnreadCount > 0 && activeMailAlert == nil {
            callbacks.onRequestMailPreview()
            return
        }
        openMailAction()
    }

    @objc private func openMailAction() {
        let tid = activeMailAlert?.threadId ?? latestMail?.threadId ?? ""
        dismissMailAlert()
        callbacks.onOpenMail(tid)
    }

    @objc private func markMailAlertReadAction() {
        guard let notice = activeMailAlert, !isMarkingMailRead else { return }
        callbacks.onMarkMailRead(notice)
    }

    @objc private func dismissMailAlertAction() {
        dismissMailAlert()
    }

    @objc private func previewLatestMailMenuAction() {
        callbacks.onRequestMailPreview()
    }

    @objc private func markLatestMailReadMenuAction() {
        if let active = activeMailAlert {
            callbacks.onMarkMailRead(active)
            return
        }
        guard let latest = latestMail, mailUnreadCount > 0 else { return }
        let notice = MailNotice(
            unreadCount: mailUnreadCount,
            newCount: 1,
            accountName: latest.accountName,
            sender: latest.displaySender,
            subject: latest.subject,
            snippet: latest.snippet,
            threadId: latest.threadId,
            messageId: latest.messageId,
            isManualPreview: false,
            isDemo: false
        )
        callbacks.onMarkMailRead(notice)
    }

    @objc private func openMailWorkspaceMenuAction() {
        openMailAction()
    }

    // MARK: - NSMenuDelegate (Right-Click Menu on Mail Badge)

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === mailContextMenu else { return }
        menu.removeAllItems()
        if mailUnreadCount > 0 {
            let previewItem = NSMenuItem(
                title: "展开最新未读预览（\(mailUnreadCount) 封未读）",
                action: #selector(previewLatestMailMenuAction),
                keyEquivalent: ""
            )
            previewItem.target = self
            menu.addItem(previewItem)

            let markReadItem = NSMenuItem(
                title: "将最新未读设为已读",
                action: #selector(markLatestMailReadMenuAction),
                keyEquivalent: ""
            )
            markReadItem.target = self
            markReadItem.isEnabled = (activeMailAlert != nil || latestMail != nil) && !isMarkingMailRead
            menu.addItem(markReadItem)
            menu.addItem(.separator())
        }
        let openItem = NSMenuItem(
            title: "打开邮件工作台",
            action: #selector(openMailWorkspaceMenuAction),
            keyEquivalent: ""
        )
        openItem.target = self
        menu.addItem(openItem)
    }

    // MARK: - NSTextFieldDelegate (Enter submits, Esc cancels)

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitMarkerAction()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            cancelMarkerAction()
            return true
        }
        return false
    }

    // MARK: - Press vs Long-Press Drag Handling

    private func applyButtonVisualState(_ btn: NSButton, pressed: Bool) {
        let id = ObjectIdentifier(btn)
        if flatButtons.contains(id) {
            panel.effectiveAppearance.performAsCurrentDrawingAppearance {
                btn.layer?.backgroundColor = pressed
                    ? NSColor.controlBackgroundColor.withAlphaComponent(0.38).cgColor
                    : NSColor.clear.cgColor
            }
            btn.alphaValue = pressed ? 0.88 : 1.0
            return
        }
        let tint = buttonTints[id]
        panel.effectiveAppearance.performAsCurrentDrawingAppearance {
            if pressed {
                btn.layer?.backgroundColor = (
                    tint?.withAlphaComponent(0.32) ?? NSColor.controlBackgroundColor.withAlphaComponent(0.78)
                ).cgColor
            } else {
                btn.layer?.backgroundColor = (
                    tint?.withAlphaComponent(0.14) ?? NSColor.controlBackgroundColor.withAlphaComponent(0.45)
                ).cgColor
            }
        }
        btn.alphaValue = pressed ? 0.84 : 1.0
    }

    private func setDragVisualState(_ active: Bool, cursorPushed: inout Bool, haptic: Bool = false) {
        borderOverlay.isDragging = active
        mainStack.alphaValue = active ? 0.86 : 1.0
        mailAlertRow.alphaValue = active ? 0.86 : 1.0
        markerRow.alphaValue = active ? 0.86 : 1.0
        if active {
            if !cursorPushed {
                NSCursor.closedHand.push()
                cursorPushed = true
            }
            if haptic {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
            }
        } else if cursorPushed {
            NSCursor.pop()
            cursorPushed = false
        }
        panel.displayIfNeeded()
    }

    private func isDescendant(_ view: NSView, of ancestor: NSView) -> Bool {
        var cur: NSView? = view
        while let node = cur {
            if node === ancestor { return true }
            cur = node.superview
        }
        return false
    }

    private func enclosingEnabledButton(from view: NSView) -> NSButton? {
        var cur: NSView? = view
        while let node = cur {
            if let btn = node as? NSButton {
                return (btn.isEnabled && !btn.isHidden) ? btn : nil
            }
            cur = node.superview
        }
        return nil
    }

    private func handleLeftMouseDown(_ event: NSEvent) -> Bool {
        if isTrackingInteraction {
            return true
        }
        if event.modifierFlags.contains(.control) {
            return false
        }

        let pointInContainer = containerView.convert(event.locationInWindow, from: nil)
        guard let hitView = effectView.hitTest(pointInContainer) ?? containerView.hitTest(pointInContainer) else {
            return false
        }

        // Preserve native text editing & drag-selection inside the inline marker field.
        if markerInputOpen && isDescendant(hitView, of: markerField) {
            return false
        }

        let targetButton: NSButton?
        if let btn = enclosingEnabledButton(from: hitView) {
            targetButton = btn
        } else if collapsed && collapseBtn.isEnabled && !collapseBtn.isHidden {
            targetButton = collapseBtn
        } else {
            targetButton = nil
        }

        isTrackingInteraction = true
        var activePressedButton: NSButton?
        var dragVisualActive = false
        var didPushDragCursor = false

        func cleanupTrackingVisuals() {
            if let btn = activePressedButton {
                applyButtonVisualState(btn, pressed: false)
                activePressedButton = nil
            }
            if dragVisualActive {
                setDragVisualState(false, cursorPushed: &didPushDragCursor)
                dragVisualActive = false
            } else if didPushDragCursor {
                NSCursor.pop()
                didPushDragCursor = false
            }
            if isTrackingInteraction {
                isTrackingInteraction = false
            }
            if pendingResizeAfterTracking {
                pendingResizeAfterTracking = false
                resizeToFit()
            }
        }

        defer {
            cleanupTrackingVisuals()
        }

        var tracker = DockDragGestureTracker(policy: dragPolicy)
        let startCursor = NSEvent.mouseLocation
        let startOrigin = panel.frame.origin
        let startTime = ProcessInfo.processInfo.systemUptime
        let hardwareButtonWasDown = (NSEvent.pressedMouseButtons & 1) != 0

        let initialUpdate = tracker.beginPress(
            at: startCursor,
            windowOrigin: startOrigin,
            timestamp: startTime,
            hasActionTarget: targetButton != nil
        )
        switch initialUpdate {
        case .enteredDrag:
            dragVisualActive = true
            setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: false)
        case .unchanged, .moved:
            if let btn = targetButton {
                activePressedButton = btn
                applyButtonVisualState(btn, pressed: true)
                panel.displayIfNeeded()
            }
        }

        var outcome: DockPressDragOutcome = .none
        let eventMask: NSEvent.EventTypeMask = [.leftMouseDragged, .leftMouseUp, .rightMouseDown, .keyDown]

        while tracker.phase != .idle {
            let now = ProcessInfo.processInfo.systemUptime
            let untilDate: Date
            if let remaining = tracker.remainingLongPressInterval(at: now) {
                untilDate = Date(timeIntervalSinceNow: max(0.001, remaining))
            } else {
                untilDate = Date(timeIntervalSinceNow: 0.05)
            }

            guard let nextEvent = NSApp.nextEvent(
                matching: eventMask,
                until: untilDate,
                inMode: .eventTracking,
                dequeue: true
            ) else {
                let tickNow = ProcessInfo.processInfo.systemUptime
                let cursor = NSEvent.mouseLocation
                if hardwareButtonWasDown && (NSEvent.pressedMouseButtons & 1) == 0 {
                    if tracker.phase == .dragging {
                        outcome = tracker.handleRelease(at: cursor, timestamp: tickNow)
                    } else {
                        _ = tracker.cancel()
                        outcome = .none
                    }
                    break
                }
                if case .enteredDrag(let newOrigin) = tracker.handleTick(at: cursor, timestamp: tickNow) {
                    if let btn = activePressedButton {
                        applyButtonVisualState(btn, pressed: false)
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                } else if tracker.phase == .dragging,
                          case .moved(let newOrigin) = tracker.handleDrag(to: cursor, timestamp: tickNow),
                          panel.frame.origin != newOrigin {
                    panel.setFrameOrigin(newOrigin)
                }
                continue
            }

            let eventNow = ProcessInfo.processInfo.systemUptime
            switch nextEvent.type {
            case .leftMouseDragged:
                let cursor = NSEvent.mouseLocation
                switch tracker.handleDrag(to: cursor, timestamp: eventNow) {
                case .unchanged:
                    break
                case .enteredDrag(let newOrigin):
                    if let btn = activePressedButton {
                        applyButtonVisualState(btn, pressed: false)
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                case .moved(let newOrigin):
                    panel.setFrameOrigin(newOrigin)
                }

            case .leftMouseUp:
                let cursor = NSEvent.mouseLocation
                outcome = tracker.handleRelease(at: cursor, timestamp: eventNow)

            case .keyDown:
                if nextEvent.keyCode == 53 {
                    if let restoreOrigin = tracker.cancel() {
                        panel.setFrameOrigin(restoreOrigin)
                    }
                    outcome = .none
                }

            case .rightMouseDown:
                if tracker.phase == .pendingAction {
                    _ = tracker.cancel()
                    outcome = .none
                }

            default:
                break
            }
        }

        // Restore visual state & tracking flag before dispatching any short-press button action.
        cleanupTrackingVisuals()

        switch outcome {
        case .finishedDrag(let finalOrigin):
            panel.setFrameOrigin(finalOrigin)
            ensureOnScreen()
            saveOrigin()
        case .triggerShortPressAction:
            if let btn = targetButton, btn.isEnabled, !btn.isHidden, let action = btn.action {
                NSApp.sendAction(action, to: btn.target, from: btn)
            }
        case .none:
            break
        }

        return true
    }

    // MARK: - Frame Persistence

    func windowDidMove(_ notification: Notification) {
        if !isTrackingInteraction {
            saveOrigin()
        }
    }

    private func saveOrigin() {
        UserDefaults.standard.set(NSStringFromPoint(panel.frame.origin), forKey: Self.originDefaultsKey)
    }

    private func restorePositionOrDefault() {
        if let str = UserDefaults.standard.string(forKey: Self.originDefaultsKey) {
            let pt = NSPointFromString(str)
            panel.setFrameOrigin(pt)
            ensureOnScreen()
            return
        }
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = screen.maxX - panel.frame.width - 24
        let y = screen.maxY - panel.frame.height - 16
        panel.setFrameOrigin(NSPoint(x: x, y: y))
    }

    private func bestScreen(for frame: NSRect) -> NSScreen? {
        let center = NSPoint(x: frame.midX, y: frame.midY)
        if let containing = NSScreen.screens.first(where: { $0.frame.contains(center) }) {
            return containing
        }
        var best: NSScreen?
        var bestArea: CGFloat = 0
        for screen in NSScreen.screens {
            let overlap = screen.visibleFrame.intersection(frame)
            if !overlap.isNull {
                let area = overlap.width * overlap.height
                if area > bestArea {
                    bestArea = area
                    best = screen
                }
            }
        }
        return best ?? NSScreen.main ?? NSScreen.screens.first
    }

    private func ensureOnScreen() {
        guard let screen = bestScreen(for: panel.frame) else {
            return
        }
        let vis = screen.visibleFrame
        var origin = panel.frame.origin
        if origin.x + panel.frame.width > vis.maxX { origin.x = vis.maxX - panel.frame.width - 8 }
        if origin.x < vis.minX { origin.x = vis.minX + 8 }
        if origin.y + panel.frame.height > vis.maxY { origin.y = vis.maxY - panel.frame.height - 8 }
        if origin.y < vis.minY { origin.y = vis.minY + 8 }
        panel.setFrameOrigin(origin)
    }
}
