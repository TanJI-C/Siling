import AppKit
import CoreGraphics
import SilingCore

/// Codex-inspired macOS Desktop Pet Companion + Redesigned Frosted Glass Floating Dock.
///
/// Combines a frameless, cursor-tracking Codex V2 sprite companion (default: 乐正绫) with
/// Meeting Voice Recording, Quick Clip (selection / clipboard / drag-and-drop), Quick Chat,
/// live AgentHub status bubbles, and inline new-mail triage — all without stealing window focus.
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

    struct PetPreference {
        var enabled: Bool
        var petId: String
        var size: PetSizePreset
        var followCursor: Bool
        var roamEnabled: Bool
        var edgeSnapEnabled: Bool
        var idleActionsEnabled: Bool
        var restReminderEnabled: Bool
        var restReminderIntervalMinutes: Int
        var restReminderStyle: PetRestReminderStyle
        var restReminderMode: PetRestReminderMode
        var restBreakDurationMinutes: Int
        var restAggressiveAction: String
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
        let onOpenQuickChat: () -> Void
        let onOpenQuickNote: () -> Void
        let onOpenLauncher: () -> Void
        let onOpenClipboardHistory: () -> Void
        let onCaptureScreenshot: () -> Void
        let onPinClipboardImage: () -> Void
        let onOpenMail: (String) -> Void
        let onRequestMailPreview: () -> Void
        let onMarkMailRead: (MailNotice) -> Void
        let onOpenAgentSession: (String) -> Void
        let onPetPreferenceChanged: (PetPreference) -> Void
        let onOpenCustomPetsFolder: () -> Void
        let onHideDock: () -> Void
    }

    static let originDefaultsKey = "Siling.dockOrigin"
    static let anchorDefaultsKey = "Siling.petAnchor"
    static let collapsedDefaultsKey = "Siling.dockCollapsed"
    static let dockedEdgeDefaultsKey = "Siling.petDockedEdge"

    let panel: DockPanel
    let containerView: DropContainerView
    let outerStack = NSStackView()

    // Decoupled character dialogue speech-bubble window (Pet Mode) so expanding/hovering controls
    // NEVER resizes the character panel or pushes the pet away from screen edges.
    let bubblePanel: DockPanel
    let bubbleContainerView: DropContainerView
    let bubbleShadowPad: CGFloat = 12.0
    var isDockHostedInBubblePanel: Bool? = nil
    var bubbleVisibilityToken: Int = 0
    var isBubbleDesiredVisible: Bool = false

    // Status row displayed inside the character's dialogue bubble
    let statusBubbleRow = NSStackView()
    let statusBubbleDot = NSView()
    let statusBubbleBtn = DockPillButton()
    let statusBubbleDivider = NSView()

    let petStageContainer = PassthroughContainerView()
    let petSpriteView = PetSpriteView()
    let petFloatingMailBadge = DockPillButton()
    var petWidthConstraint: NSLayoutConstraint?
    var petHeightConstraint: NSLayoutConstraint?

    // Sleek frosted glass dock / dialogue speech-bubble surface
    let dockGlassSurface = GlassSurfaceView()
    let dockRootStack = NSStackView()

    let callbacks: Callbacks
    var petPref: PetPreference
    var petCatalog: [PetPackage]
    var petStateController = PetStateController()
    var animationTimer: Timer?
    var lastTickUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    var lastMouseScreenPoint: NSPoint = NSEvent.mouseLocation
    var lastMouseMoveUptime: TimeInterval = 0
    var lastDragSamplePoint: NSPoint = .zero
    var lastDragSampleTime: TimeInterval = 0
    var smoothedDragVx: CGFloat = 0

    // Hover micro-dock state (when collapsed in Pet mode)
    var isPointerHoveringCompanion = false
    var hoverExitWork: DispatchWorkItem?

    // Optional autonomous roam state
    var roamNextChangeUptime: TimeInterval = 0
    var roamTargetCenterX: CGFloat? = nil

    // Desktop edge docking & spontaneous idle performances
    var dockedEdge: PetDockedEdge = .none
    var lastDragEdgeCandidate: PetDockedEdge = .none
    var nextIdleActionUptime: TimeInterval = 0
    var lastIdleActionId: String = ""

    // Periodic rest reminder scheduler (smart idle/sleep reset + polite defer)
    var restReminderScheduler: PetRestReminderScheduler
    var lastRestIdleProbeUptime: TimeInterval = 0
    var cachedUserIdleSeconds: TimeInterval = 0
    var wakeObserver: NSObjectProtocol?
    var restTimerDrawerOpen = false
    var lastRenderedRestCountdownSecond: Int = -2
    var restPreviewCycleCounter: Int = 0

    // Aggressive center-stage rest choreography & centered break countdown popup
    var centerStageChoreographer = PetCenterStageChoreographer()
    var centerStageLayout: PetCenterStageLayout? = nil
    var centerStageActiveChoice: PetCenterStageActionChoice = .standard(.waving)
    var centerStageResolvedStyle: PetRestReminderStyle = .tsundere
    var centerStageTone: PetStatusTone = .restTsundere
    var centerStageMessage: String = ""
    var centerStageCanvasExpanded: Bool = false
    var isHighFrameRateLoop: Bool = false
    lazy var restBreakPopup: RestBreakPopupController = RestBreakPopupController(
        callbacks: RestBreakPopupController.Callbacks(
            onSelectDurationMinutes: { [weak self] mins in
                self?.selectLiveBreakDuration(minutes: mins)
            },
            onExtendOneMinute: { [weak self] in
                self?.extendLiveBreak(bySeconds: 60)
            },
            onTogglePause: { [weak self] in
                self?.toggleLiveBreakPause()
            },
            onSnooze: { [weak self] mins in
                self?.dismissCenterStageBreak(snoozeMinutes: mins)
            },
            onFinishOrSkip: { [weak self] in
                self?.dismissCenterStageBreak(snoozeMinutes: nil)
            }
        )
    )

    // Screen anchor for keeping the pet's feet completely stationary when dock/bubbles expand or collapse
    var savedAnchorPoint: NSPoint?

    var collapsed: Bool
    var markerInputOpen = false
    var selectedMode: RecordingMode = .dual
    var snapshot: RecordingSnapshot
    var previousApp: NSRunningApplication?
    var clipCount: Int = 0
    var mailUnreadCount: Int = 0
    var latestMail: MailBadgeMessage?
    var activeMailAlert: MailNotice?
    var isMarkingMailRead = false
    var mailAlertDismissWork: DispatchWorkItem?
    var activeAgentSessionKey: String = ""
    var activeStatusBubbleText: String = ""
    var activeStatusBubbleTone: PetStatusTone = .neutral

    let dragPolicy = DockPressDragPolicy()
    var isTrackingInteraction = false
    var pendingResizeAfterTracking = false
    var activeDropHint: String?
    var dropHintWidthConstraint: NSLayoutConstraint?
    var mailAlertSnippetWidthConstraint: NSLayoutConstraint?
    let mailContextMenu = NSMenu(title: "邮件")
    let petContextMenu = NSMenu(title: "桌面宠物")

    // Main dock controls
    let mainStack = NSStackView()
    let collapseBtn = DockPillButton()
    let classicBrandBadge = NSTextField(labelWithString: "Lib")
    let recDotView = NSView()

    // Compact pet hover micro-controls (shown cleanly under pet feet on hover when collapsed)
    let petQuickLauncherBtn = DockPillButton()
    let petQuickChatBtn = DockPillButton()
    let petQuickNoteBtn = DockPillButton()
    let petQuickRecBtn = DockPillButton()
    let petQuickMailBtn = DockPillButton()
    let petQuickRestBtn = DockPillButton()
    let petQuickExpandBtn = DockPillButton()

    // Idle recording controls (expanded)
    let startRecBtn = DockPillButton()
    let modeBtn = DockPillButton()

    // Active recording controls
    let stopRecBtn = DockPillButton()
    let pauseRecBtn = DockPillButton()
    let timerLabel = NSTextField(labelWithString: "00:00")
    let micMeter = LevelBarView(label: "麦")
    let sysMeter = LevelBarView(label: "系")
    let markerBtn = DockPillButton()

    // Navigation + Quick Launcher + Quick Chat + Mail controls
    let collapsedLauncherBtn = DockPillButton()
    let collapsedQuickChatBtn = DockPillButton()
    let collapsedQuickNoteBtn = DockPillButton()
    let collapsedMailBtn = DockPillButton()
    let openMeetingBtn = DockPillButton()
    let dividerA = NSView()
    let launcherBtn = DockPillButton()
    let quickChatBtn = DockPillButton()
    let quickNoteBtn = DockPillButton()
    let restTimerBtn = DockPillButton()
    let mailBtn = DockPillButton()

    // Expandable inline new-mail notification strip
    let mailAlertRow = NSStackView()
    let mailAlertDivider = NSView()
    let mailAlertTopRow = NSStackView()
    let mailAlertBadgeLabel = NSTextField(labelWithString: " 新邮件 ")
    let mailAlertContentBtn = DockPillButton()
    let mailAlertMarkReadBtn = DockPillButton()
    let mailAlertOpenBtn = DockPillButton()
    let mailAlertDismissBtn = DockPillButton()
    let mailAlertSnippetBtn = DockPillButton()

    // Expandable inline file/path drop hint strip
    let dropHintRow = NSStackView()
    let dropHintIcon = NSImageView()
    let dropHintLabel = NSTextField(labelWithString: "")

    // Expandable inline marker input row
    let markerRow = NSStackView()
    let markerField = NSTextField()
    let markerSendBtn = DockPillButton()
    let markerCancelBtn = DockPillButton()

    // Expandable inline rest countdown drawer (quick presets, custom minutes, live countdown & style toggle)
    let restTimerRow = NSStackView()
    let restTimerDivider = NSView()
    let restTimerTopRow = NSStackView()
    let restTimerStatusBadge = NSTextField(labelWithString: " ⏱ 45:00 ")
    var restTimerPresetBtns: [(minutes: Int, button: DockPillButton)] = []
    let restTimerField = NSTextField(string: "")
    let restTimerUnitLabel = NSTextField(labelWithString: "分")
    let restTimerStartBtn = DockPillButton()
    let restTimerToggleBtn = DockPillButton()
    let restTimerCloseBtn = DockPillButton()
    let restTimerStyleRow = NSStackView()
    let restTimerStyleLabel = NSTextField(labelWithString: "提醒风格")
    var restTimerStyleBtns: [(style: PetRestReminderStyle, button: DockPillButton)] = []
    let restTimerPreviewBtn = DockPillButton()
    let restTimerSnoozeBtn = DockPillButton()
    let restTimerModeRow = NSStackView()
    let restTimerModeLabel = NSTextField(labelWithString: "提醒模式")
    var restTimerModeBtns: [(mode: PetRestReminderMode, button: DockPillButton)] = []
    let restTimerBreakLabel = NSTextField(labelWithString: "休息")
    var restTimerBreakBtns: [(minutes: Int, button: DockPillButton)] = []

    var isVisible: Bool { panel.isVisible }
    var currentFrame: NSRect { panel.frame }
    var currentPetPreference: PetPreference { petPref }
    var availablePets: [PetPackage] { petCatalog }
    var activePet: PetPackage? { petSpriteView.loadedPackage }
    var currentAgentActivity: PetAgentActivity { petStateController.agentActivity }
    var currentDockedEdge: PetDockedEdge { dockedEdge }
    var isCenterStageBreakActive: Bool { centerStageChoreographer.isActive }
    var centerStageBreakRemainingSeconds: Int? {
        guard centerStageChoreographer.isActive else { return nil }
        return max(0, Int(ceil(centerStageChoreographer.breakRemainingSeconds)))
    }
    var restReminderRemainingSeconds: Int? {
        guard petPref.enabled,
              let rem = restReminderScheduler.remainingSeconds(now: ProcessInfo.processInfo.systemUptime) else {
            return nil
        }
        return Int(ceil(rem))
    }

    init(
        initialSnapshot: RecordingSnapshot,
        petPreference: PetPreference,
        petCatalog: [PetPackage],
        callbacks: Callbacks
    ) {
        self.snapshot = initialSnapshot
        self.petPref = petPreference
        self.petCatalog = petCatalog
        self.callbacks = callbacks
        self.restReminderScheduler = PetRestReminderScheduler(
            enabled: petPreference.restReminderEnabled,
            intervalMinutes: petPreference.restReminderIntervalMinutes
        )
        // When pet mode is active on first launch, default to collapsed clean companion if user never saved a preference
        if UserDefaults.standard.object(forKey: Self.collapsedDefaultsKey) == nil {
            self.collapsed = petPreference.enabled
        } else {
            self.collapsed = UserDefaults.standard.bool(forKey: Self.collapsedDefaultsKey)
        }

        let initRect = NSRect(x: 120, y: 120, width: 128, height: 124)
        self.panel = DockPanel(
            contentRect: initRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.containerView = DropContainerView(frame: initRect)

        let initBubbleRect = NSRect(x: 120, y: 260, width: 220, height: 64)
        self.bubblePanel = DockPanel(
            contentRect: initBubbleRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.bubbleContainerView = DropContainerView(frame: initBubbleRect)

        super.init()

        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        // Hardware-accelerated CALayer shadow on glass surfaces + soft contact shadow under pet
        // prevents WindowServer shadow-recomputation flicker during sprite frame animation.
        panel.hasShadow = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self
        panel.onLeftMouseDown = { [weak self] event in
            self?.handleLeftMouseDown(event) ?? false
        }

        bubblePanel.isFloatingPanel = true
        bubblePanel.level = .floating
        bubblePanel.hidesOnDeactivate = false
        bubblePanel.isReleasedWhenClosed = false
        bubblePanel.isOpaque = false
        bubblePanel.backgroundColor = .clear
        bubblePanel.hasShadow = false
        bubblePanel.isMovableByWindowBackground = false
        bubblePanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        containerView.wantsLayer = true
        containerView.layer?.backgroundColor = NSColor.clear.cgColor
        containerView.interactiveRegions = { [weak self] in
            guard let self else { return [] }
            var regions: [NSView] = []
            if !self.petStageContainer.isHidden { regions.append(self.petStageContainer) }
            if !self.petPref.enabled && !self.dockGlassSurface.isHidden { regions.append(self.dockGlassSurface) }
            return regions
        }
        containerView.onDragEntered = { [weak self] info in self?.handleDragEntered(info) ?? [] }
        containerView.onDragUpdated = { [weak self] info in self?.handleDragUpdated(info) ?? [] }
        containerView.onDragExited = { [weak self] in self?.clearDropHoverState() }
        containerView.onPerformDrop = { [weak self] info in self?.handlePerformDrop(info) ?? false }

        bubbleContainerView.wantsLayer = true
        bubbleContainerView.layer?.backgroundColor = NSColor.clear.cgColor
        bubbleContainerView.interactiveRegions = { [weak self] in
            guard let self, self.petPref.enabled, !self.dockGlassSurface.isHidden else { return [] }
            return [self.dockGlassSurface]
        }
        bubbleContainerView.onDragEntered = { [weak self] info in self?.handleDragEntered(info) ?? [] }
        bubbleContainerView.onDragUpdated = { [weak self] info in self?.handleDragUpdated(info) ?? [] }
        bubbleContainerView.onDragExited = { [weak self] in self?.clearDropHoverState() }
        bubbleContainerView.onPerformDrop = { [weak self] info in self?.handlePerformDrop(info) ?? false }

        panel.contentView = containerView
        bubblePanel.contentView = bubbleContainerView

        setupControls()
        syncSurfaceHost(petMode: petPreference.enabled)
        if petPreference.enabled && petPreference.edgeSnapEnabled {
            dockedEdge = PetDockedEdge.parse(UserDefaults.standard.string(forKey: Self.dockedEdgeDefaultsKey) ?? "")
        }
        loadSelectedPet()
        restorePositionOrDefault()
        refreshLayout(forceResize: true)

        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.configure(
            enabled: petPreference.restReminderEnabled,
            intervalMinutes: petPreference.restReminderIntervalMinutes,
            now: now
        )
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        }
    }

    deinit {
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
        }
        animationTimer?.invalidate()
        hoverExitWork?.cancel()
        mailAlertDismissWork?.cancel()
    }

    // MARK: - View Hierarchy Setup

    func makeDivider() -> NSView {
        let v = NSView()
        v.wantsLayer = true
        v.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.38).cgColor
        v.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            v.widthAnchor.constraint(equalToConstant: 1),
            v.heightAnchor.constraint(equalToConstant: 15),
        ])
        return v
    }

    func setupControls() {
        outerStack.orientation = .vertical
        outerStack.alignment = .centerX
        outerStack.spacing = 2
        // Outer padding gives CALayer shadows generous room without clipping while remaining click-through
        outerStack.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 14, right: 16)
        outerStack.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(outerStack)
        NSLayoutConstraint.activate([
            outerStack.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            outerStack.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            outerStack.topAnchor.constraint(equalTo: containerView.topAnchor),
            outerStack.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])

        // 1. Live status line displayed cleanly inside the character's dialogue speech bubble
        statusBubbleRow.orientation = .horizontal
        statusBubbleRow.alignment = .centerY
        statusBubbleRow.spacing = 6
        statusBubbleRow.edgeInsets = NSEdgeInsets(top: 1, left: 2, bottom: 1, right: 2)
        statusBubbleRow.translatesAutoresizingMaskIntoConstraints = false

        statusBubbleDot.wantsLayer = true
        statusBubbleDot.layer?.cornerRadius = 3.5
        statusBubbleDot.layer?.backgroundColor = NSColor.silingCrimson.cgColor
        statusBubbleDot.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            statusBubbleDot.widthAnchor.constraint(equalToConstant: 7),
            statusBubbleDot.heightAnchor.constraint(equalToConstant: 7),
        ])

        statusBubbleBtn.configure(title: "", tooltip: "点击在 Agent 工作台查看详情", style: .flatText, height: 19, horizontalPadding: 2)
        statusBubbleBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        statusBubbleBtn.contentTintColor = .labelColor
        statusBubbleBtn.target = self
        statusBubbleBtn.action = #selector(statusBubbleClickedAction)

        statusBubbleRow.addArrangedSubview(statusBubbleDot)
        statusBubbleRow.addArrangedSubview(statusBubbleBtn)
        statusBubbleRow.isHidden = true

        statusBubbleDivider.wantsLayer = true
        statusBubbleDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.28).cgColor
        statusBubbleDivider.translatesAutoresizingMaskIntoConstraints = false
        statusBubbleDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true
        statusBubbleDivider.isHidden = true

        // 2. Frameless pet sprite stage + optional floating unread mail badge on shoulder
        petStageContainer.wantsLayer = true
        petStageContainer.layer?.backgroundColor = NSColor.clear.cgColor
        petStageContainer.translatesAutoresizingMaskIntoConstraints = false

        petSpriteView.translatesAutoresizingMaskIntoConstraints = false
        petSpriteView.toolTip = "悬停呼出角色功能对话框（离开 2 秒自动收起）· 拖到屏幕左右边缘自动吸附 · 拖入文件即可剪藏 · 右键打开动作菜单"
        petSpriteView.onRightClick = { [weak self] event in
            self?.presentPetContextMenu(event: event)
        }
        petStageContainer.addSubview(petSpriteView)

        petFloatingMailBadge.configure(
            title: "1",
            symbol: "envelope.fill",
            symbolSize: 9.5,
            tooltip: "有未读邮件，点击展开预览或一键设为已读",
            style: .pillBadge(.silingCrimson),
            height: 20,
            horizontalPadding: 6
        )
        petFloatingMailBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .bold)
        petFloatingMailBadge.target = self
        petFloatingMailBadge.action = #selector(mailBadgeButtonAction)
        petFloatingMailBadge.menu = mailContextMenu
        petFloatingMailBadge.translatesAutoresizingMaskIntoConstraints = false
        petFloatingMailBadge.isHidden = true
        petStageContainer.addSubview(petFloatingMailBadge)

        let ptSize = petPref.size.pointSize
        let pw = petSpriteView.widthAnchor.constraint(equalToConstant: ptSize.width)
        let ph = petSpriteView.heightAnchor.constraint(equalToConstant: ptSize.height)
        petWidthConstraint = pw
        petHeightConstraint = ph

        NSLayoutConstraint.activate([
            pw,
            ph,
            petSpriteView.leadingAnchor.constraint(equalTo: petStageContainer.leadingAnchor, constant: 4),
            petSpriteView.trailingAnchor.constraint(equalTo: petStageContainer.trailingAnchor, constant: -4),
            petSpriteView.topAnchor.constraint(equalTo: petStageContainer.topAnchor),
            petSpriteView.bottomAnchor.constraint(equalTo: petStageContainer.bottomAnchor),
            petFloatingMailBadge.topAnchor.constraint(equalTo: petStageContainer.topAnchor, constant: 4),
            petFloatingMailBadge.trailingAnchor.constraint(equalTo: petStageContainer.trailingAnchor, constant: 2),
        ])

        // 3. Frosted glass character dialogue bubble / classic dock surface
        dockGlassSurface.cornerRadius = 16
        dockGlassSurface.translatesAutoresizingMaskIntoConstraints = false

        dockRootStack.orientation = .vertical
        dockRootStack.alignment = .leading
        dockRootStack.spacing = 6
        dockRootStack.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
        dockRootStack.translatesAutoresizingMaskIntoConstraints = false
        dockGlassSurface.contentContainer.addSubview(dockRootStack)
        NSLayoutConstraint.activate([
            dockRootStack.leadingAnchor.constraint(equalTo: dockGlassSurface.contentContainer.leadingAnchor),
            dockRootStack.trailingAnchor.constraint(equalTo: dockGlassSurface.contentContainer.trailingAnchor),
            dockRootStack.topAnchor.constraint(equalTo: dockGlassSurface.contentContainer.topAnchor),
            dockRootStack.bottomAnchor.constraint(equalTo: dockGlassSurface.contentContainer.bottomAnchor),
        ])

        mainStack.orientation = .horizontal
        mainStack.alignment = .centerY
        mainStack.spacing = 4
        mainStack.translatesAutoresizingMaskIntoConstraints = false

        // Collapse / Expand handle
        collapseBtn.configure(
            title: "",
            symbol: "chevron.up",
            symbolSize: 11,
            tooltip: "收起/展开悬浮工具栏 · 长按或拖动任意位置移动",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        collapseBtn.target = self
        collapseBtn.action = #selector(toggleCollapseAction)

        recDotView.wantsLayer = true
        recDotView.layer?.cornerRadius = 4
        recDotView.layer?.backgroundColor = NSColor.systemRed.cgColor
        recDotView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            recDotView.widthAnchor.constraint(equalToConstant: 8),
            recDotView.heightAnchor.constraint(equalToConstant: 8),
        ])

        classicBrandBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        classicBrandBadge.textColor = .labelColor
        classicBrandBadge.toolTip = "短按展开悬浮栏 · 长按或拖动移动 · 拖入文档/链接即可剪藏"

        // Compact Pet Hover Micro-Bar controls (shown right beneath her boots on hover in collapsed pet mode)
        petQuickLauncherBtn.configure(
            title: "",
            symbol: "magnifyingglass",
            symbolSize: 11,
            tooltip: "快捷启动器：检索应用 / 本地文件 / 剪贴板（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 24,
            horizontalPadding: 5
        )
        petQuickLauncherBtn.target = self
        petQuickLauncherBtn.action = #selector(openLauncherAction)

        petQuickChatBtn.configure(
            title: "随心聊",
            symbol: "sparkles",
            symbolSize: 11,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 24,
            horizontalPadding: 7
        )
        petQuickChatBtn.target = self
        petQuickChatBtn.action = #selector(openQuickChatAction)

        petQuickNoteBtn.configure(
            title: "",
            symbol: "square.and.pencil",
            symbolSize: 11,
            tooltip: "打开随手记浮窗（⌥N）：多标签临时草稿，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 24,
            horizontalPadding: 5
        )
        petQuickNoteBtn.target = self
        petQuickNoteBtn.action = #selector(openQuickNoteAction)

        petQuickRecBtn.configure(
            title: "",
            symbol: "record.circle.fill",
            symbolSize: 11.5,
            tooltip: "开始会议双轨录音",
            style: .softAccent(.systemRed),
            height: 24,
            horizontalPadding: 5
        )
        petQuickRecBtn.target = self
        petQuickRecBtn.action = #selector(startRecAction)

        petQuickMailBtn.configure(
            title: "",
            symbol: "envelope",
            symbolSize: 11,
            tooltip: "查看邮件 / 未读预览",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickMailBtn.target = self
        petQuickMailBtn.action = #selector(mailBadgeButtonAction)
        petQuickMailBtn.menu = mailContextMenu

        petQuickRestBtn.configure(
            title: "",
            symbol: "timer",
            symbolSize: 11,
            tooltip: "设置休息提醒倒计时与提醒风格",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickRestBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        petQuickRestBtn.target = self
        petQuickRestBtn.action = #selector(toggleRestTimerDrawerAction)

        petQuickExpandBtn.configure(
            title: "",
            symbol: "ellipsis",
            symbolSize: 11,
            tooltip: "展开完整工具栏",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickExpandBtn.target = self
        petQuickExpandBtn.action = #selector(toggleCollapseAction)

        // Expanded primary hero: Quick Launcher + Quick Chat
        launcherBtn.configure(
            title: "检索",
            symbol: "magnifyingglass",
            symbolSize: 11.5,
            tooltip: "打开快捷启动器：检索应用 / 本地文件 / 剪贴板历史（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 26,
            horizontalPadding: 8
        )
        launcherBtn.target = self
        launcherBtn.action = #selector(openLauncherAction)

        collapsedLauncherBtn.configure(
            title: "",
            symbol: "magnifyingglass",
            symbolSize: 11.5,
            tooltip: "打开快捷启动器：检索应用 / 本地文件 / 剪贴板历史（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 24,
            horizontalPadding: 5
        )
        collapsedLauncherBtn.target = self
        collapsedLauncherBtn.action = #selector(openLauncherAction)

        quickChatBtn.configure(
            title: "随心聊",
            symbol: "sparkles",
            symbolSize: 11.5,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 26,
            horizontalPadding: 8
        )
        quickChatBtn.target = self
        quickChatBtn.action = #selector(openQuickChatAction)

        collapsedQuickChatBtn.configure(
            title: "",
            symbol: "sparkles",
            symbolSize: 11.5,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 24,
            horizontalPadding: 5
        )
        collapsedQuickChatBtn.target = self
        collapsedQuickChatBtn.action = #selector(openQuickChatAction)

        quickNoteBtn.configure(
            title: "随手记",
            symbol: "square.and.pencil",
            symbolSize: 11.5,
            tooltip: "打开随手记浮窗（⌥N）：类似 VS Code 临时页，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 26,
            horizontalPadding: 8
        )
        quickNoteBtn.target = self
        quickNoteBtn.action = #selector(openQuickNoteAction)

        collapsedQuickNoteBtn.configure(
            title: "",
            symbol: "square.and.pencil",
            symbolSize: 11.5,
            tooltip: "打开随手记浮窗（⌥N）：类似 VS Code 临时页，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 24,
            horizontalPadding: 5
        )
        collapsedQuickNoteBtn.target = self
        collapsedQuickNoteBtn.action = #selector(openQuickNoteAction)

        // Recording idle buttons
        startRecBtn.configure(
            title: "录音",
            symbol: "record.circle.fill",
            symbolSize: 11.5,
            tooltip: "开始后台静默会议录音",
            style: .softAccent(.systemRed),
            height: 26,
            horizontalPadding: 8
        )
        startRecBtn.target = self
        startRecBtn.action = #selector(startRecAction)

        modeBtn.configure(
            title: "双轨",
            tooltip: "点击切换录音轨道模式：双轨(系统+麦) / 仅麦 / 仅系统",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        modeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        modeBtn.target = self
        modeBtn.action = #selector(cycleModeAction)

        // Recording active controls
        stopRecBtn.configure(
            title: "停止",
            symbol: "stop.fill",
            symbolSize: 10.5,
            tooltip: "停止录音并归档（插盘直存外置盘）",
            style: .softAccent(.systemRed),
            height: 26,
            horizontalPadding: 8
        )
        stopRecBtn.target = self
        stopRecBtn.action = #selector(stopRecAction)

        pauseRecBtn.configure(
            title: "",
            symbol: "pause.fill",
            symbolSize: 11,
            tooltip: "暂停 / 继续录音",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        pauseRecBtn.target = self
        pauseRecBtn.action = #selector(pauseRecAction)

        timerLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        timerLabel.textColor = .labelColor

        micMeter.translatesAutoresizingMaskIntoConstraints = false
        sysMeter.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            micMeter.widthAnchor.constraint(equalToConstant: 32),
            micMeter.heightAnchor.constraint(equalToConstant: 18),
            sysMeter.widthAnchor.constraint(equalToConstant: 32),
            sysMeter.heightAnchor.constraint(equalToConstant: 18),
        ])

        markerBtn.configure(
            title: "标记",
            symbol: "flag.fill",
            symbolSize: 10.5,
            tooltip: "给当前录音时间点打一条笔记标记",
            style: .softAccent(.systemOrange),
            height: 26,
            horizontalPadding: 7
        )
        markerBtn.target = self
        markerBtn.action = #selector(toggleMarkerInputAction)

        openMeetingBtn.configure(
            title: "",
            symbol: "waveform",
            symbolSize: 11.5,
            tooltip: "打开 Siling 工作台「会议语音」页",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        openMeetingBtn.target = self
        openMeetingBtn.action = #selector(openMeetingTabAction)

        dividerA.wantsLayer = true
        dividerA.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.36).cgColor
        dividerA.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dividerA.widthAnchor.constraint(equalToConstant: 1),
            dividerA.heightAnchor.constraint(equalToConstant: 15),
        ])

        mailContextMenu.delegate = self
        petContextMenu.delegate = self

        collapsedMailBtn.configure(
            title: "1",
            symbol: "envelope.badge.fill",
            symbolSize: 10.5,
            tooltip: "有未读邮件，点击展开预览或设为已读",
            style: .pillBadge(.silingCrimson),
            height: 22,
            horizontalPadding: 7
        )
        collapsedMailBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        collapsedMailBtn.target = self
        collapsedMailBtn.action = #selector(mailBadgeButtonAction)
        collapsedMailBtn.menu = mailContextMenu
        collapsedMailBtn.isHidden = true

        mailBtn.configure(
            title: "",
            symbol: "envelope",
            symbolSize: 11.5,
            tooltip: "打开工作台「邮件」（暂无未读）",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        mailBtn.target = self
        mailBtn.action = #selector(mailBadgeButtonAction)
        mailBtn.menu = mailContextMenu

        restTimerBtn.configure(
            title: "休息",
            symbol: "timer",
            symbolSize: 11,
            tooltip: "设置休息提醒倒计时与风格（傲娇 / 温柔）",
            style: .ghost,
            height: 26,
            horizontalPadding: 7
        )
        restTimerBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        restTimerBtn.target = self
        restTimerBtn.action = #selector(toggleRestTimerDrawerAction)

        for v: NSView in [
            // Classic collapsed cluster
            recDotView,
            classicBrandBadge,
            collapsedLauncherBtn,
            collapsedQuickChatBtn,
            collapsedQuickNoteBtn,
            collapsedMailBtn,
            // Pet hover compact micro-bar cluster
            petQuickLauncherBtn,
            petQuickChatBtn,
            petQuickNoteBtn,
            petQuickRecBtn,
            petQuickMailBtn,
            petQuickRestBtn,
            petQuickExpandBtn,
            // Expanded bar: Hero Launcher & Chat & Note -> Recording -> Rest Timer -> Mail -> Collapse
            launcherBtn,
            quickChatBtn,
            quickNoteBtn,
            dividerA,
            startRecBtn,
            modeBtn,
            stopRecBtn,
            pauseRecBtn,
            timerLabel,
            micMeter,
            sysMeter,
            markerBtn,
            openMeetingBtn,
            restTimerBtn,
            mailBtn,
            collapseBtn,
        ] {
            mainStack.addArrangedSubview(v)
        }

        // Inline new-mail alert strip
        mailAlertRow.orientation = .vertical
        mailAlertRow.alignment = .leading
        mailAlertRow.spacing = 4
        mailAlertRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertDivider.wantsLayer = true
        mailAlertDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.32).cgColor
        mailAlertDivider.translatesAutoresizingMaskIntoConstraints = false
        mailAlertDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true

        mailAlertTopRow.orientation = .horizontal
        mailAlertTopRow.alignment = .centerY
        mailAlertTopRow.spacing = 6
        mailAlertTopRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertBadgeLabel.font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
        mailAlertBadgeLabel.textColor = .silingCrimson
        mailAlertBadgeLabel.wantsLayer = true
        mailAlertBadgeLabel.layer?.cornerRadius = 6
        mailAlertBadgeLabel.layer?.backgroundColor = NSColor.silingCrimson.withAlphaComponent(0.14).cgColor
        mailAlertBadgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        mailAlertBadgeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        mailAlertBadgeLabel.translatesAutoresizingMaskIntoConstraints = false
        mailAlertBadgeLabel.heightAnchor.constraint(equalToConstant: 20).isActive = true

        mailAlertContentBtn.configure(title: "新邮件提醒", tooltip: "点击直接打开邮件工作台查看", style: .flatText, height: 22, horizontalPadding: 4)
        mailAlertContentBtn.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        mailAlertContentBtn.contentTintColor = .labelColor
        mailAlertContentBtn.lineBreakMode = .byTruncatingTail
        mailAlertContentBtn.alignment = .left
        mailAlertContentBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 255).isActive = true
        mailAlertContentBtn.target = self
        mailAlertContentBtn.action = #selector(openMailAction)

        mailAlertMarkReadBtn.configure(
            title: "已读",
            symbol: "checkmark.circle.fill",
            symbolSize: 11,
            tooltip: "将此邮件设为已读并同步远端邮箱（无需打开邮件页）",
            style: .softAccent(.systemGreen),
            height: 23,
            horizontalPadding: 7
        )
        mailAlertMarkReadBtn.target = self
        mailAlertMarkReadBtn.action = #selector(markMailAlertReadAction)

        mailAlertOpenBtn.configure(
            title: "查看",
            tooltip: "在邮件工作台打开此邮件",
            style: .softAccent(.silingCrimson),
            height: 23,
            horizontalPadding: 7
        )
        mailAlertOpenBtn.target = self
        mailAlertOpenBtn.action = #selector(openMailAction)

        mailAlertDismissBtn.configure(
            title: "",
            symbol: "xmark",
            symbolSize: 10,
            tooltip: "仅关闭提醒（保留未读）",
            style: .ghost,
            height: 22,
            horizontalPadding: 5
        )
        mailAlertDismissBtn.target = self
        mailAlertDismissBtn.action = #selector(dismissMailAlertAction)

        mailAlertTopRow.addArrangedSubview(mailAlertBadgeLabel)
        mailAlertTopRow.addArrangedSubview(mailAlertContentBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertMarkReadBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertOpenBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertDismissBtn)

        mailAlertSnippetBtn.configure(title: "", style: .flatText, height: 19, horizontalPadding: 4)
        mailAlertSnippetBtn.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        mailAlertSnippetBtn.lineBreakMode = .byTruncatingTail
        mailAlertSnippetBtn.alignment = .left
        mailAlertSnippetBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.translatesAutoresizingMaskIntoConstraints = false
        let snippetMaxW = mailAlertSnippetBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 440)
        snippetMaxW.isActive = true
        mailAlertSnippetWidthConstraint = snippetMaxW
        mailAlertSnippetBtn.target = self
        mailAlertSnippetBtn.action = #selector(openMailAction)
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
        markerField.font = NSFont.systemFont(ofSize: 12)
        markerField.bezelStyle = .roundedBezel
        markerField.delegate = self
        markerField.translatesAutoresizingMaskIntoConstraints = false
        markerField.widthAnchor.constraint(greaterThanOrEqualToConstant: 260).isActive = true

        markerSendBtn.configure(title: "记录", tooltip: "记录时间标记", style: .softAccent(.systemOrange), height: 24, horizontalPadding: 8)
        markerSendBtn.target = self
        markerSendBtn.action = #selector(submitMarkerAction)

        markerCancelBtn.configure(title: "取消", tooltip: "关闭标记输入框", style: .ghost, height: 24, horizontalPadding: 7)
        markerCancelBtn.target = self
        markerCancelBtn.action = #selector(cancelMarkerAction)

        markerRow.addArrangedSubview(markerField)
        markerRow.addArrangedSubview(markerSendBtn)
        markerRow.addArrangedSubview(markerCancelBtn)
        markerRow.isHidden = true

        // Inline rest countdown timer drawer
        restTimerRow.orientation = .vertical
        restTimerRow.alignment = .leading
        restTimerRow.spacing = 5
        restTimerRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerDivider.wantsLayer = true
        restTimerDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.30).cgColor
        restTimerDivider.translatesAutoresizingMaskIntoConstraints = false
        restTimerDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true

        restTimerTopRow.orientation = .horizontal
        restTimerTopRow.alignment = .centerY
        restTimerTopRow.spacing = 4
        restTimerTopRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerStatusBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        restTimerStatusBadge.textColor = .silingRestTeal
        restTimerStatusBadge.wantsLayer = true
        restTimerStatusBadge.layer?.cornerRadius = 6
        restTimerStatusBadge.layer?.backgroundColor = NSColor.silingRestTeal.withAlphaComponent(0.14).cgColor
        restTimerStatusBadge.translatesAutoresizingMaskIntoConstraints = false
        restTimerStatusBadge.heightAnchor.constraint(equalToConstant: 21).isActive = true
        restTimerTopRow.addArrangedSubview(restTimerStatusBadge)

        restTimerPresetBtns.removeAll()
        for mins in [15, 25, 30, 45, 60] {
            let btn = DockPillButton()
            btn.configure(
                title: "\(mins)分",
                tooltip: "立即开始 \(mins) 分钟休息倒计时",
                style: .ghost,
                height: 22,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
            btn.tag = mins
            btn.target = self
            btn.action = #selector(restTimerQuickPresetAction(_:))
            restTimerPresetBtns.append((mins, btn))
            restTimerTopRow.addArrangedSubview(btn)
        }

        let restNumFormatter = NumberFormatter()
        restNumFormatter.numberStyle = .none
        restNumFormatter.allowsFloats = false
        restNumFormatter.minimum = NSNumber(value: ClipperConfig.minPetRestReminderIntervalMinutes)
        restNumFormatter.maximum = NSNumber(value: ClipperConfig.maxPetRestReminderIntervalMinutes)
        restTimerField.formatter = restNumFormatter
        restTimerField.placeholderString = "\(petPref.restReminderIntervalMinutes)"
        restTimerField.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        restTimerField.alignment = .right
        restTimerField.controlSize = .small
        restTimerField.bezelStyle = .roundedBezel
        restTimerField.delegate = self
        restTimerField.toolTip = "输入 1–240 分钟自定义倒计时，按回车立即开始"
        restTimerField.translatesAutoresizingMaskIntoConstraints = false
        restTimerField.widthAnchor.constraint(equalToConstant: 42).isActive = true
        restTimerTopRow.addArrangedSubview(restTimerField)

        restTimerUnitLabel.font = NSFont.systemFont(ofSize: 11)
        restTimerUnitLabel.textColor = .secondaryLabelColor
        restTimerTopRow.addArrangedSubview(restTimerUnitLabel)

        restTimerStartBtn.configure(
            title: "开始",
            tooltip: "按输入框分钟数启动或重置休息倒计时",
            style: .softAccent(.silingRestTeal),
            height: 22,
            horizontalPadding: 7
        )
        restTimerStartBtn.target = self
        restTimerStartBtn.action = #selector(applyRestTimerCustomInputAction)
        restTimerTopRow.addArrangedSubview(restTimerStartBtn)

        restTimerToggleBtn.configure(
            title: "暂停",
            tooltip: "开启 / 暂停定时休息提醒",
            style: .ghost,
            height: 22,
            horizontalPadding: 6
        )
        restTimerToggleBtn.target = self
        restTimerToggleBtn.action = #selector(togglePetRestReminderMenuAction)
        restTimerTopRow.addArrangedSubview(restTimerToggleBtn)

        restTimerCloseBtn.configure(
            title: "",
            symbol: "xmark",
            symbolSize: 10,
            tooltip: "收起倒计时设置面板（Esc）",
            style: .ghost,
            height: 22,
            horizontalPadding: 5
        )
        restTimerCloseBtn.target = self
        restTimerCloseBtn.action = #selector(closeRestTimerDrawerAction)
        restTimerTopRow.addArrangedSubview(restTimerCloseBtn)

        restTimerStyleRow.orientation = .horizontal
        restTimerStyleRow.alignment = .centerY
        restTimerStyleRow.spacing = 5
        restTimerStyleRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerStyleLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerStyleLabel.textColor = .secondaryLabelColor
        restTimerStyleRow.addArrangedSubview(restTimerStyleLabel)

        restTimerStyleBtns.removeAll()
        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let btn = DockPillButton()
            let tip: String
            switch style {
            case .tsundere: tip = "傲娇督促：乐正绫鼓着脸指着你提醒休息"
            case .gentle: tip = "温柔端茶：乐正绫端着热茶温柔提醒休息"
            case .random: tip = "随机轮换：傲娇与温柔两种风格交替登场"
            }
            btn.configure(
                title: style.label,
                tooltip: tip,
                style: .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
            btn.target = self
            btn.action = #selector(selectRestStyleFromDrawerAction(_:))
            restTimerStyleBtns.append((style, btn))
            restTimerStyleRow.addArrangedSubview(btn)
        }

        restTimerPreviewBtn.configure(
            title: "试看",
            symbol: "play.fill",
            symbolSize: 9.5,
            tooltip: "立即播放当前风格的提醒休息动画",
            style: .ghost,
            height: 21,
            horizontalPadding: 7
        )
        restTimerPreviewBtn.target = self
        restTimerPreviewBtn.action = #selector(previewPetRestReminderMenuAction)
        restTimerStyleRow.addArrangedSubview(restTimerPreviewBtn)

        restTimerSnoozeBtn.configure(
            title: "+5分",
            tooltip: "临时延后 5 分钟后再提醒",
            style: .ghost,
            height: 21,
            horizontalPadding: 6
        )
        restTimerSnoozeBtn.target = self
        restTimerSnoozeBtn.action = #selector(snoozePetRestReminderMenuAction)
        restTimerStyleRow.addArrangedSubview(restTimerSnoozeBtn)

        restTimerModeRow.orientation = .horizontal
        restTimerModeRow.alignment = .centerY
        restTimerModeRow.spacing = 5
        restTimerModeRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerModeLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerModeLabel.textColor = .secondaryLabelColor
        restTimerModeRow.addArrangedSubview(restTimerModeLabel)

        restTimerModeBtns.removeAll()
        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let btn = DockPillButton()
            let tip = (mode == .aggressive)
                ? "居中督促：桌宠经动画过渡来到桌面中央执行提醒动作，并展开休息倒计时弹窗"
                : "轻量气泡：桌宠在原位播放动画并弹出提示气泡"
            btn.configure(
                title: mode.label,
                tooltip: tip,
                style: .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
            btn.target = self
            btn.action = #selector(selectRestModeFromDrawerAction(_:))
            restTimerModeBtns.append((mode, btn))
            restTimerModeRow.addArrangedSubview(btn)
        }

        restTimerBreakLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerBreakLabel.textColor = .secondaryLabelColor
        restTimerModeRow.addArrangedSubview(restTimerBreakLabel)

        restTimerBreakBtns.removeAll()
        for mins in [3, 5, 10] {
            let btn = DockPillButton()
            btn.configure(
                title: "\(mins)分",
                tooltip: "设置居中休息弹窗的默认倒计时为 \(mins) 分钟",
                style: .ghost,
                height: 21,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
            btn.tag = mins
            btn.target = self
            btn.action = #selector(selectRestBreakDurationFromDrawerAction(_:))
            restTimerBreakBtns.append((mins, btn))
            restTimerModeRow.addArrangedSubview(btn)
        }

        restTimerRow.addArrangedSubview(restTimerDivider)
        restTimerRow.addArrangedSubview(restTimerTopRow)
        restTimerRow.addArrangedSubview(restTimerStyleRow)
        restTimerRow.addArrangedSubview(restTimerModeRow)
        restTimerDivider.widthAnchor.constraint(equalTo: restTimerRow.widthAnchor).isActive = true
        restTimerRow.isHidden = true

        // Inline drop hover hint strip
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
        let hintMaxW = dropHintLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 240)
        hintMaxW.isActive = true
        dropHintWidthConstraint = hintMaxW

        dropHintRow.addArrangedSubview(dropHintIcon)
        dropHintRow.addArrangedSubview(dropHintLabel)
        dropHintRow.isHidden = true

        dockRootStack.addArrangedSubview(statusBubbleRow)
        dockRootStack.addArrangedSubview(statusBubbleDivider)
        dockRootStack.addArrangedSubview(mainStack)
        dockRootStack.addArrangedSubview(dropHintRow)
        dockRootStack.addArrangedSubview(mailAlertRow)
        dockRootStack.addArrangedSubview(markerRow)
        dockRootStack.addArrangedSubview(restTimerRow)
        statusBubbleDivider.widthAnchor.constraint(equalTo: dockRootStack.widthAnchor, constant: -16).isActive = true

        outerStack.addArrangedSubview(petStageContainer)
    }

    var speechBubbleHostPanel: DockPanel {
        petPref.enabled ? bubblePanel : panel
    }

    /// Hosts `dockGlassSurface` in the decoupled `bubblePanel` during Pet Mode (so the pet window
    /// stays fixed-size and is NEVER pushed away from screen edges), or directly in `panel` in Classic Mode.
    func syncSurfaceHost(petMode: Bool) {
        guard isDockHostedInBubblePanel != petMode else { return }
        isDockHostedInBubblePanel = petMode

        if dockGlassSurface.superview === outerStack {
            outerStack.removeArrangedSubview(dockGlassSurface)
        }
        dockGlassSurface.removeFromSuperview()

        if petMode {
            outerStack.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
            bubbleContainerView.addSubview(dockGlassSurface)
            NSLayoutConstraint.activate([
                dockGlassSurface.leadingAnchor.constraint(equalTo: bubbleContainerView.leadingAnchor, constant: bubbleShadowPad),
                dockGlassSurface.trailingAnchor.constraint(equalTo: bubbleContainerView.trailingAnchor, constant: -bubbleShadowPad),
                dockGlassSurface.topAnchor.constraint(equalTo: bubbleContainerView.topAnchor, constant: bubbleShadowPad),
                dockGlassSurface.bottomAnchor.constraint(equalTo: bubbleContainerView.bottomAnchor, constant: -bubbleShadowPad),
            ])
        } else {
            hideBubblePanel(animated: false)
            dockGlassSurface.setSpeechTail(edge: nil, offset: 0)
            outerStack.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 14, right: 16)
            outerStack.addArrangedSubview(dockGlassSurface)
        }
    }

    // MARK: - Public Lifecycle & Updates

    func show() {
        ensureOnScreen()
        savedAnchorPoint = currentPetAnchorOnScreen()
        panel.orderFrontRegardless()
        if petPref.enabled {
            startAnimationLoop()
            if dockedEdge == .none {
                triggerPetReaction(.waving)
            }
            refreshLayout()
        }
    }

    func hide() {
        cancelCenterStageImmediately(restoreHomePosition: true)
        stopAnimationLoop()
        hoverExitWork?.cancel()
        hoverExitWork = nil
        isPointerHoveringCompanion = false
        dismissMailAlert()
        closeMarkerInput(restoreFocus: false)
        closeRestTimerDrawer(restoreFocus: false)
        saveAnchorAndOrigin()
        hideBubblePanel(animated: false)
        panel.orderOut(nil)
    }

    func update(snapshot next: RecordingSnapshot) {
        let prevState = snapshot.state
        self.snapshot = next
        petStateController.recordingState = next.state
        if next.state == .idle && markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        if prevState != .idle && next.state == .idle {
            triggerPetReaction(.jumping)
        }
        refreshLayout()
    }

    func updateClipCount(_ count: Int) {
        let increased = count > clipCount
        clipCount = max(0, count)
        if increased {
            triggerPetReaction(.jumping)
        }
    }

    static func truncate(_ text: String, maxChars: Int) -> String {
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
        mailAlertMarkReadBtn.title = busy ? "…" : "已读"
        mailAlertMarkReadBtn.invalidateIntrinsicContentSize()
    }

    func scheduleMailAlertDismiss(after delay: TimeInterval) {
        mailAlertDismissWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.activeMailAlert != nil else { return }
            if self.isMarkingMailRead
                || self.panel.frame.contains(NSEvent.mouseLocation)
                || (self.bubblePanel.isVisible && self.bubblePanel.frame.contains(NSEvent.mouseLocation)) {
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
        mailAlertContentBtn.title = "\(sender)：\(subject)\(moreSuffix)"
        mailAlertContentBtn.invalidateIntrinsicContentSize()

        let cleanSnippet = Self.truncate(notice.snippet, maxChars: 90)
        if cleanSnippet.isEmpty {
            mailAlertSnippetBtn.isHidden = true
            mailAlertSnippetBtn.title = ""
            mailAlertSnippetBtn.toolTip = nil
        } else {
            mailAlertSnippetBtn.title = cleanSnippet
            mailAlertSnippetBtn.invalidateIntrinsicContentSize()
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

        dockGlassSurface.isAlerting = true
        if !notice.isManualPreview {
            triggerPetReaction(.waving)
        }
        refreshLayout()
        if panel.isVisible {
            panel.orderFrontRegardless()
        }

        scheduleMailAlertDismiss(after: duration)
    }

    func dismissMailAlert() {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil
        let wasAlerting = activeMailAlert != nil || dockGlassSurface.isAlerting
        activeMailAlert = nil
        isMarkingMailRead = false
        mailAlertMarkReadBtn.isEnabled = true
        mailAlertMarkReadBtn.title = "已读"
        dockGlassSurface.isAlerting = false
        if wasAlerting {
            refreshLayout()
        }
    }

    // MARK: - Layout & Visual Refresh

    func updateMailButtonsAppearance() {
        let isAlerting = activeMailAlert != nil
        let hasUnread = mailUnreadCount > 0
        let badgeText = mailUnreadCount > 99 ? "99+" : "\(mailUnreadCount)"
        let accentTint: NSColor = isAlerting ? .systemOrange : .silingCrimson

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
            mailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 11,
                tooltip: tip,
                style: .softAccent(accentTint),
                height: 26,
                horizontalPadding: 7
            )
            petQuickMailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 10.5,
                tooltip: tip,
                style: .softAccent(accentTint),
                height: 24,
                horizontalPadding: 6
            )
            collapsedMailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 10.5,
                tooltip: tip,
                style: .pillBadge(accentTint),
                height: 22,
                horizontalPadding: 7
            )
            petFloatingMailBadge.configure(
                title: badgeText,
                symbol: "envelope.fill",
                symbolSize: 9,
                tooltip: tip,
                style: .pillBadge(accentTint),
                height: 19,
                horizontalPadding: 6
            )
        } else {
            mailBtn.configure(
                title: "",
                symbol: "envelope",
                symbolSize: 11.5,
                tooltip: tip,
                style: .ghost,
                height: 26,
                horizontalPadding: 6
            )
            petQuickMailBtn.configure(
                title: "",
                symbol: "envelope",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 24,
                horizontalPadding: 5
            )
        }
    }

    func formatTimer(_ ms: Int) -> String {
        let total = max(0, ms / 1000)
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return h > 0 ? String(format: "%02d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    func refreshLayout(forceResize: Bool = false) {
        let isRecording = snapshot.state == .recording || snapshot.state == .paused
        let isPaused = snapshot.state == .paused
        let petMode = petPref.enabled

        syncSurfaceHost(petMode: petMode)

        petStageContainer.isHidden = !petMode

        let showStatusRow = petMode && !activeStatusBubbleText.isEmpty && activeDropHint == nil
        statusBubbleRow.isHidden = !showStatusRow

        // Determine what dialogue bubble / glass dock content should be shown
        let showPetHoverMicroBar = petMode && collapsed && !isRecording && (isPointerHoveringCompanion || restTimerDrawerOpen)
        let showPetCollapsedRecordingPill = petMode && collapsed && isRecording
        let hasInlineDrawer = (activeDropHint != nil) || (activeMailAlert != nil) || (!collapsed && isRecording && markerInputOpen) || restTimerDrawerOpen
        let showMainRow = !collapsed || !petMode || showPetHoverMicroBar || showPetCollapsedRecordingPill
        mainStack.isHidden = !showMainRow

        let hasContentBelowStatus = showMainRow || hasInlineDrawer
        statusBubbleDivider.isHidden = !(showStatusRow && hasContentBelowStatus)

        let showGlassDock = !petMode || !collapsed || showPetHoverMicroBar || showPetCollapsedRecordingPill || hasInlineDrawer || showStatusRow
        dockGlassSurface.isHidden = !showGlassDock

        // Floating shoulder badge on pet only when collapsed & dialogue bubble isn't already showing mail controls
        petFloatingMailBadge.isHidden = !(petMode && collapsed && mailUnreadCount > 0 && !showPetHoverMicroBar && activeMailAlert == nil)

        let showClassicCollapsed = !petMode && collapsed
        let showExpanded = !collapsed

        // Collapse chevron icon
        let collapseSymbol = petMode
            ? "chevron.down"
            : (collapsed ? "chevron.right" : "chevron.left")
        collapseBtn.configure(
            title: "",
            symbol: collapseSymbol,
            symbolSize: 10.5,
            tooltip: collapsed ? "展开悬浮工具栏" : (petMode ? "收起对话框（悬停角色时再显示）" : "收起为迷你胶囊"),
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )

        recDotView.isHidden = !(isRecording && (showClassicCollapsed || showPetCollapsedRecordingPill || showExpanded))
        recDotView.layer?.backgroundColor = (isPaused ? NSColor.systemOrange : NSColor.systemRed).cgColor

        // Classic collapsed cluster
        classicBrandBadge.isHidden = !showClassicCollapsed
        if showClassicCollapsed {
            classicBrandBadge.stringValue = isRecording ? formatTimer(snapshot.elapsedMs) : "Library"
        }
        collapsedLauncherBtn.isHidden = !showClassicCollapsed
        collapsedQuickChatBtn.isHidden = !showClassicCollapsed
        collapsedQuickNoteBtn.isHidden = !showClassicCollapsed
        collapsedMailBtn.isHidden = !(showClassicCollapsed && (mailUnreadCount > 0 || activeMailAlert != nil))

        // Pet hover dialogue quick-controls (auto-positioned around her without ever pushing her off edges)
        petQuickLauncherBtn.isHidden = !showPetHoverMicroBar
        petQuickChatBtn.isHidden = !showPetHoverMicroBar
        petQuickNoteBtn.isHidden = !showPetHoverMicroBar
        petQuickRecBtn.isHidden = !showPetHoverMicroBar
        petQuickMailBtn.isHidden = !showPetHoverMicroBar
        petQuickRestBtn.isHidden = !showPetHoverMicroBar
        petQuickExpandBtn.isHidden = !showPetHoverMicroBar

        // Expanded primary controls
        launcherBtn.isHidden = !showExpanded
        quickChatBtn.isHidden = !showExpanded
        quickNoteBtn.isHidden = !showExpanded
        dividerA.isHidden = !showExpanded

        // Recording controls (idle vs active)
        startRecBtn.isHidden = !(showExpanded && !isRecording)
        modeBtn.isHidden = !(showExpanded && !isRecording)
        modeBtn.title = selectedMode.label
        modeBtn.invalidateIntrinsicContentSize()

        let showActiveRecordingStrip = isRecording && (showExpanded || showPetCollapsedRecordingPill)
        stopRecBtn.isHidden = !showActiveRecordingStrip
        pauseRecBtn.isHidden = !showActiveRecordingStrip
        timerLabel.isHidden = !showActiveRecordingStrip
        micMeter.isHidden = !(showExpanded && isRecording && snapshot.mode != .system)
        sysMeter.isHidden = !(showExpanded && isRecording && snapshot.mode != .mic)
        markerBtn.isHidden = !(showExpanded && isRecording)
        openMeetingBtn.isHidden = !showExpanded

        if isRecording {
            timerLabel.stringValue = formatTimer(snapshot.elapsedMs)
            micMeter.update(level: snapshot.micLevel)
            sysMeter.update(level: snapshot.systemLevel)
            pauseRecBtn.configure(
                title: "",
                symbol: isPaused ? "play.fill" : "pause.fill",
                symbolSize: 10.5,
                tooltip: isPaused ? "继续录音" : "暂停录音",
                style: .ghost,
                height: 26,
                horizontalPadding: 6
            )
        }

        restTimerBtn.isHidden = !(showExpanded && petMode)
        mailBtn.isHidden = !showExpanded
        collapseBtn.isHidden = !(showExpanded || showClassicCollapsed)

        updateMailButtonsAppearance()
        updateRestTimerControlsAppearance(force: true)

        dropHintWidthConstraint?.constant = collapsed ? 220 : 340
        mailAlertSnippetWidthConstraint?.constant = collapsed ? 370 : 475
        dropHintRow.isHidden = (activeDropHint == nil)
        mailAlertRow.isHidden = (activeMailAlert == nil)
        mailAlertDivider.isHidden = !showMainRow
        markerRow.isHidden = !(showExpanded && isRecording && markerInputOpen)
        restTimerRow.isHidden = !restTimerDrawerOpen
        restTimerDivider.isHidden = !showMainRow

        dockGlassSurface.cornerRadius = (hasInlineDrawer || showStatusRow) ? 15 : 16
        if !centerStageChoreographer.isActive && !centerStageCanvasExpanded {
            resizeToFit(force: forceResize)
        }
        syncDecoupledBubblePanel(shouldShow: petMode && showGlassDock && !centerStageChoreographer.isActive)
    }

    func syncDecoupledBubblePanel(shouldShow: Bool) {
        guard petPref.enabled else {
            hideBubblePanel(animated: false)
            return
        }
        if !shouldShow || !panel.isVisible || isTrackingInteraction || centerStageChoreographer.isActive {
            let allowFade = panel.isVisible && !isTrackingInteraction && !centerStageChoreographer.isActive
            hideBubblePanel(animated: allowFade)
            return
        }
        positionAndShowBubblePanel(animated: true)
    }

    func positionAndShowBubblePanel(animated: Bool) {
        guard petPref.enabled, panel.isVisible, !dockGlassSurface.isHidden else { return }
        guard let screen = bestScreen(for: panel.frame) else { return }

        dockRootStack.layoutSubtreeIfNeeded()
        let rawBodySize = dockRootStack.fittingSize
        let bodySize = CGSize(
            width: max(68, ceil(rawBodySize.width)),
            height: max(28, ceil(rawBodySize.height))
        )

        containerView.layoutSubtreeIfNeeded()
        let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
        let petRectOnScreen = panel.convertToScreen(petRectInWin)

        let layout = PetBubbleLayoutCalculator.computeLayout(
            petRect: petRectOnScreen,
            bubbleBodySize: bodySize,
            visibleFrame: screen.visibleFrame,
            dockedEdge: dockedEdge,
            tailHeight: dockGlassSurface.tailHeight,
            tailWidth: dockGlassSurface.tailWidth,
            cornerRadius: dockGlassSurface.cornerRadius
        )

        dockGlassSurface.setSpeechTail(edge: layout.tailEdge, offset: layout.tailOffsetFromLeading)

        let panelFrame = layout.frame.insetBy(dx: -bubbleShadowPad, dy: -bubbleShadowPad)
        if !bubblePanel.frame.equalTo(panelFrame) {
            bubblePanel.setFrame(panelFrame, display: true, animate: false)
        }
        bubbleContainerView.layoutSubtreeIfNeeded()
        dockGlassSurface.layoutSubtreeIfNeeded()

        bubbleVisibilityToken += 1
        let wasVisible = bubblePanel.isVisible && bubblePanel.alphaValue > 0.9 && isBubbleDesiredVisible
        isBubbleDesiredVisible = true

        if !wasVisible {
            if !bubblePanel.isVisible {
                bubblePanel.alphaValue = animated ? 0.0 : 1.0
            }
            bubblePanel.order(.above, relativeTo: panel.windowNumber)
            if animated {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.14
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    bubblePanel.animator().alphaValue = 1.0
                }
            } else {
                bubblePanel.alphaValue = 1.0
            }
        } else {
            bubblePanel.order(.above, relativeTo: panel.windowNumber)
        }
    }

    func hideBubblePanel(animated: Bool) {
        bubbleVisibilityToken += 1
        let token = bubbleVisibilityToken
        isBubbleDesiredVisible = false
        guard bubblePanel.isVisible else {
            bubblePanel.alphaValue = 0.0
            return
        }
        if !animated {
            bubblePanel.alphaValue = 0.0
            bubblePanel.orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.18
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            bubblePanel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.bubbleVisibilityToken == token, !self.isBubbleDesiredVisible else { return }
                self.bubblePanel.orderOut(nil)
            }
        })
    }

    func currentPetAnchorOnScreen() -> NSPoint {
        if petPref.enabled && !petStageContainer.isHidden {
            containerView.layoutSubtreeIfNeeded()
            let feetInWin = petStageContainer.convert(NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY), to: nil)
            return panel.convertPoint(toScreen: feetInWin)
        }
        return NSPoint(x: panel.frame.minX, y: panel.frame.maxY)
    }

    func resizeToFit(force: Bool = false) {
        if isTrackingInteraction {
            pendingResizeAfterTracking = true
            return
        }

        let anchor = savedAnchorPoint ?? currentPetAnchorOnScreen()

        containerView.layoutSubtreeIfNeeded()
        let fitting = containerView.fittingSize
        let newWidth = max(96, ceil(fitting.width))
        let newHeight = max(46, ceil(fitting.height))

        // Resize first in a temporary frame to measure exact post-layout pet offset
        let current = panel.frame
        if !force && abs(newWidth - current.width) <= 1 && abs(newHeight - current.height) <= 1 {
            return
        }

        var nextOrigin = current.origin
        if petPref.enabled && !petStageContainer.isHidden {
            // Compute where the pet's feet sit inside the resized container so her position stays 100% locked
            let tempFrame = NSRect(origin: current.origin, size: NSSize(width: newWidth, height: newHeight))
            panel.setFrame(tempFrame, display: false, animate: false)
            containerView.layoutSubtreeIfNeeded()
            let feetInWin = petStageContainer.convert(NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY), to: nil)
            nextOrigin = NSPoint(x: anchor.x - feetInWin.x, y: anchor.y - feetInWin.y)
        } else {
            // Keep top-left anchored in classic mode
            nextOrigin = NSPoint(x: current.origin.x, y: current.maxY - newHeight)
        }

        let targetFrame = NSRect(origin: nextOrigin, size: NSSize(width: newWidth, height: newHeight))
        panel.setFrame(targetFrame, display: true, animate: false)
        ensureOnScreen()
    }
}
