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

    init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        let lineWidth: CGFloat = isDragging ? 1.75 : (isAlerting ? 1.5 : 1.0)
        let half = lineWidth / 2.0
        let inset = bounds.insetBy(dx: half, dy: half)
        guard inset.width > 0, inset.height > 0 else { return }
        let path = NSBezierPath(roundedRect: inset, xRadius: cornerRadius - half, yRadius: cornerRadius - half)
        path.lineWidth = lineWidth
        let strokeColor: NSColor
        if isDragging {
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
final class FloatingDockController: NSObject, NSTextFieldDelegate, NSWindowDelegate {
    struct MailNotice {
        let unreadCount: Int
        let newCount: Int
        let accountName: String
        let sender: String
        let subject: String
        let snippet: String
        let threadId: String
    }

    struct Callbacks {
        let onStartRecording: (RecordingMode) -> Void
        let onPauseToggle: () -> Void
        let onStopRecording: () -> Void
        let onSubmitMarker: (String) -> Void
        let onClipSelection: () -> Void
        let onClipClipboard: () -> Void
        let onOpenMeetingTab: () -> Void
        let onOpenClipTab: () -> Void
        let onOpenMail: (String) -> Void
        let onHideDock: () -> Void
    }

    private static let cornerRadius: CGFloat = 14
    private static let originDefaultsKey = "LibraryQuickClip.dockOrigin"
    private static let collapsedDefaultsKey = "LibraryQuickClip.dockCollapsed"

    private let panel: DockPanel
    private let containerView: NSView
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
    private var latestMailSender: String = ""
    private var latestMailSubject: String = ""
    private var latestMailThreadId: String = ""
    private var activeMailAlert: MailNotice?
    private var mailAlertDismissWork: DispatchWorkItem?
    private let dragPolicy = DockPressDragPolicy()
    private var buttonTints: [ObjectIdentifier: NSColor] = [:]
    private var isTrackingInteraction = false
    private var pendingResizeAfterTracking = false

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

    // Navigation + Quick Clip + Mail controls
    private let collapsedMailBtn = NSButton()
    private let openMeetingBtn = NSButton()
    private let dividerView = NSView()
    private let clipSelBtn = NSButton()
    private let clipBoardBtn = NSButton()
    private let openClipBtn = NSButton()
    private let mailBtn = NSButton()

    // Expandable inline new-mail notification strip
    private let mailAlertRow = NSStackView()
    private let mailAlertBadgeLabel = NSTextField(labelWithString: " 新邮件 ")
    private let mailAlertContentBtn = NSButton()
    private let mailAlertOpenBtn = NSButton()
    private let mailAlertDismissBtn = NSButton()

    // Expandable inline marker input row
    private let markerRow = NSStackView()
    private let markerField = NSTextField()
    private let markerSendBtn = NSButton()
    private let markerCancelBtn = NSButton()

    var isVisible: Bool { panel.isVisible }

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
        self.containerView = NSView(frame: initRect)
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
        stylePillButton(collapseBtn, title: "", symbol: "chevron.left", tooltip: "短按收起/展开悬浮栏；长按或拖动任意位置移动")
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
        collapsedLabel.toolTip = "短按展开悬浮栏；长按或拖动移动位置"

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

        stylePillButton(collapsedMailBtn, title: " 1 ", symbol: "envelope.badge.fill", tooltip: "有未读邮件，点击打开邮件工作台", tint: .systemBlue)
        collapsedMailBtn.target = self
        collapsedMailBtn.action = #selector(openMailAction)
        collapsedMailBtn.isHidden = true

        stylePillButton(mailBtn, title: "", symbol: "envelope", tooltip: "打开工作台「邮件」（暂无未读）")
        mailBtn.target = self
        mailBtn.action = #selector(openMailAction)
        mailBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 26).isActive = true

        for v: NSView in [
            collapseBtn,
            recDotView,
            collapsedLabel,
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
            mailBtn,
        ] {
            mainStack.addArrangedSubview(v)
        }

        // Inline new-mail alert strip (non-activating, expands smoothly below main bar)
        mailAlertRow.orientation = .horizontal
        mailAlertRow.alignment = .centerY
        mailAlertRow.spacing = 6
        mailAlertRow.translatesAutoresizingMaskIntoConstraints = false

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
        mailAlertContentBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 290).isActive = true
        mailAlertContentBtn.target = self
        mailAlertContentBtn.action = #selector(openMailAction)

        stylePillButton(mailAlertOpenBtn, title: " 查看 ", tooltip: "在邮件工作台打开此邮件", tint: .systemBlue)
        mailAlertOpenBtn.target = self
        mailAlertOpenBtn.action = #selector(openMailAction)

        stylePillButton(mailAlertDismissBtn, title: "", symbol: "xmark", tooltip: "关闭此条提醒")
        mailAlertDismissBtn.target = self
        mailAlertDismissBtn.action = #selector(dismissMailAlertAction)
        mailAlertDismissBtn.widthAnchor.constraint(equalToConstant: 22).isActive = true

        mailAlertRow.addArrangedSubview(mailAlertBadgeLabel)
        mailAlertRow.addArrangedSubview(mailAlertContentBtn)
        mailAlertRow.addArrangedSubview(mailAlertOpenBtn)
        mailAlertRow.addArrangedSubview(mailAlertDismissBtn)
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

        rootStack.addArrangedSubview(mainStack)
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
        latestSender: String = "",
        latestSubject: String = "",
        latestThreadId: String = ""
    ) {
        mailUnreadCount = max(0, unreadCount)
        if mailUnreadCount == 0 {
            latestMailSender = ""
            latestMailSubject = ""
            latestMailThreadId = ""
            if activeMailAlert != nil {
                dismissMailAlert()
                return
            }
        } else {
            if !latestSender.isEmpty { latestMailSender = latestSender }
            if !latestSubject.isEmpty { latestMailSubject = latestSubject }
            if !latestThreadId.isEmpty { latestMailThreadId = latestThreadId }
        }
        refreshLayout()
    }

    func showNewMailAlert(_ notice: MailNotice, duration: TimeInterval = 9.0) {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil

        mailUnreadCount = max(notice.unreadCount, mailUnreadCount)
        if !notice.sender.isEmpty { latestMailSender = notice.sender }
        if !notice.subject.isEmpty { latestMailSubject = notice.subject }
        if !notice.threadId.isEmpty { latestMailThreadId = notice.threadId }
        activeMailAlert = notice

        let acc = Self.truncate(notice.accountName, maxChars: 10)
        mailAlertBadgeLabel.stringValue = acc.isEmpty ? " ✉ 新邮件 " : " ✉ \(acc) "

        let sender = notice.sender.isEmpty ? "新发件人" : Self.truncate(notice.sender, maxChars: 14)
        let subject = notice.subject.isEmpty ? "(无主题)" : Self.truncate(notice.subject, maxChars: 24)
        let moreSuffix = notice.newCount > 1 ? " 等\(notice.newCount)封" : ""
        mailAlertContentBtn.title = " \(sender)：\(subject)\(moreSuffix) "

        var tipLines = ["新邮件提醒（共 \(mailUnreadCount) 封未读）"]
        if !notice.accountName.isEmpty { tipLines.append("邮箱：\(notice.accountName)") }
        tipLines.append("发件人：\(notice.sender.isEmpty ? "未知" : notice.sender)")
        tipLines.append("主题：\(notice.subject.isEmpty ? "(无主题)" : notice.subject)")
        if !notice.snippet.isEmpty { tipLines.append(Self.truncate(notice.snippet, maxChars: 80)) }
        tipLines.append("点击立即在工作台查看")
        mailAlertContentBtn.toolTip = tipLines.joined(separator: "\n")

        borderOverlay.isAlerting = true
        refreshLayout()
        if panel.isVisible {
            panel.invalidateShadow()
            panel.orderFrontRegardless()
        }

        let work = DispatchWorkItem { [weak self] in
            self?.dismissMailAlert()
        }
        mailAlertDismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    func dismissMailAlert() {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil
        let wasAlerting = activeMailAlert != nil || borderOverlay.isAlerting
        activeMailAlert = nil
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

        var tip = hasUnread ? "有 \(mailUnreadCount) 封未读邮件 · 点击打开邮件工作台" : "打开工作台「邮件」（暂无未读）"
        if hasUnread && (!latestMailSender.isEmpty || !latestMailSubject.isEmpty) {
            tip += "\n最新：\(latestMailSender.isEmpty ? "" : "\(latestMailSender) — ")\(latestMailSubject)"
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
        mailBtn.isHidden = collapsed
        collapsedMailBtn.isHidden = !collapsed || (mailUnreadCount <= 0 && activeMailAlert == nil)

        updateMailButtonsAppearance()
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
        // Keep top-left anchored when expanding downwards for marker input
        let newY = current.maxY - newHeight
        let targetFrame = NSRect(x: current.origin.x, y: newY, width: newWidth, height: newHeight)
        if abs(targetFrame.width - current.width) > 1 || abs(targetFrame.height - current.height) > 1 {
            panel.setFrame(targetFrame, display: true, animate: false)
            borderOverlay.needsDisplay = true
            panel.invalidateShadow()
            ensureOnScreen()
        }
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

    @objc private func openMailAction() {
        let tid = activeMailAlert?.threadId ?? latestMailThreadId
        dismissMailAlert()
        callbacks.onOpenMail(tid)
    }

    @objc private func dismissMailAlertAction() {
        dismissMailAlert()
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
        let tint = buttonTints[ObjectIdentifier(btn)]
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
        guard let hitView = effectView.hitTest(pointInContainer) else {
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
                untilDate = Date(timeIntervalSinceNow: 0.20)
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
