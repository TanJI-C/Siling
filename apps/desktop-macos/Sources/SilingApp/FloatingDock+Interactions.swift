import AppKit
import CoreGraphics
import SilingCore

extension FloatingDockController {
    // MARK: - Drag-and-Drop to Clip

    func handleDragEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        guard !content.isEmpty else {
            clearDropHoverState()
            return []
        }
        let summary = DockDropParser.previewSummary(for: content)
        let wasTargeted = dockGlassSurface.isDropTargeted
        activeDropHint = summary.isEmpty ? "松手剪藏" : summary
        dropHintLabel.stringValue = activeDropHint ?? ""
        if case .missingFiles = content {
            dropHintIcon.contentTintColor = .systemOrange
        } else {
            dropHintIcon.contentTintColor = .systemTeal
        }
        dockGlassSurface.isDropTargeted = true
        petSpriteView.isDropTargeted = true
        petStateController.isDropTargeted = true
        refreshLayout()
        if !wasTargeted {
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
        return .copy
    }

    func handleDragUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        dockGlassSurface.isDropTargeted ? .copy : handleDragEntered(sender)
    }

    func clearDropHoverState() {
        let hadHover = activeDropHint != nil || dockGlassSurface.isDropTargeted || petSpriteView.isDropTargeted
        activeDropHint = nil
        dockGlassSurface.isDropTargeted = false
        petSpriteView.isDropTargeted = false
        petStateController.isDropTargeted = false
        if hadHover {
            refreshLayout()
        }
    }

    func handlePerformDrop(_ sender: NSDraggingInfo) -> Bool {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        clearDropHoverState()
        guard !content.isEmpty else { return false }
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .now)
        triggerPetReaction(.jumping)
        callbacks.onDropContent(content)
        return true
    }

    func openMarkerInput() {
        let front = NSWorkspace.shared.frontmostApplication
        previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
        collapsed = false
        markerInputOpen = true
        refreshLayout()
        let host = speechBubbleHostPanel
        host.allowsKeyFocus = true
        host.makeKeyAndOrderFront(nil)
        host.makeFirstResponder(markerField)
    }

    func closeMarkerInput(restoreFocus: Bool) {
        markerInputOpen = false
        markerField.stringValue = ""
        panel.allowsKeyFocus = false
        bubblePanel.allowsKeyFocus = false
        refreshLayout()
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    // MARK: - Actions

    @objc func toggleCollapseAction() {
        collapsed.toggle()
        UserDefaults.standard.set(collapsed, forKey: Self.collapsedDefaultsKey)
        if !collapsed && petPref.enabled && dockedEdge == .none {
            triggerPetReaction(.waving)
        }
        if collapsed && markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            refreshLayout()
        }
    }

    @objc func statusBubbleClickedAction() {
        if activeStatusBubbleTone.isRestReminder {
            let ackStyle: PetRestReminderStyle = (activeStatusBubbleTone == .restTsundere) ? .tsundere : .gentle
            let now = ProcessInfo.processInfo.systemUptime
            restReminderScheduler.reset(now: now)
            updateRestTimerControlsAppearance(force: true)
            petStateController.clearOneShot()
            triggerPetReaction(
                .jumping,
                cycles: 1,
                holdSeconds: 1.2,
                statusText: PetRestReminderScheduler.acknowledgeMessage(style: ackStyle),
                statusTone: .neutral,
                allowWhileDocked: true
            )
            return
        }
        if activeStatusBubbleTone == .neutral && petStateController.activeExtraActionId != nil {
            stopActivePetAction()
            return
        }
        let sk = activeAgentSessionKey
        petStateController.clearTransientAgentStatus()
        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        syncStatusBubble(from: frame)
        callbacks.onOpenAgentSession(sk)
    }

    @objc func cycleModeAction() {
        selectedMode = selectedMode.next
        refreshLayout()
    }

    @objc func startRecAction() { callbacks.onStartRecording(selectedMode) }
    @objc func pauseRecAction() { callbacks.onPauseToggle() }
    @objc func stopRecAction() {
        closeMarkerInput(restoreFocus: false)
        callbacks.onStopRecording()
    }

    @objc func toggleMarkerInputAction() {
        if markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            openMarkerInput()
        }
    }

    @objc func submitMarkerAction() {
        let text = markerField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        closeMarkerInput(restoreFocus: true)
        if !text.isEmpty {
            triggerPetReaction(.jumping)
            callbacks.onSubmitMarker(text)
        }
    }

    @objc func cancelMarkerAction() { closeMarkerInput(restoreFocus: true) }
    @objc func clipSelectionAction() { callbacks.onClipSelection() }
    @objc func clipClipboardAction() { callbacks.onClipClipboard() }
    @objc func openMeetingTabAction() { callbacks.onOpenMeetingTab() }
    @objc func openQuickChatAction() { callbacks.onOpenQuickChat() }
    @objc func openQuickNoteAction() { callbacks.onOpenQuickNote() }
    @objc func openLauncherAction() { callbacks.onOpenLauncher() }
    @objc func openClipboardHistoryAction() { callbacks.onOpenClipboardHistory() }
    @objc func captureScreenshotAction() { callbacks.onCaptureScreenshot() }
    @objc func pinClipboardImageAction() { callbacks.onPinClipboardImage() }

    @objc func mailBadgeButtonAction() {
        if mailUnreadCount > 0 && activeMailAlert == nil {
            callbacks.onRequestMailPreview()
            return
        }
        openMailAction()
    }

    @objc func openMailAction() {
        let tid = activeMailAlert?.threadId ?? latestMail?.threadId ?? ""
        dismissMailAlert()
        callbacks.onOpenMail(tid)
    }

    @objc func markMailAlertReadAction() {
        guard let notice = activeMailAlert, !isMarkingMailRead else { return }
        callbacks.onMarkMailRead(notice)
    }

    @objc func dismissMailAlertAction() { dismissMailAlert() }
    @objc func previewLatestMailMenuAction() { callbacks.onRequestMailPreview() }

    @objc func markLatestMailReadMenuAction() {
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

    @objc func openMailWorkspaceMenuAction() { openMailAction() }

    // MARK: - Pet Context Menu

    func presentPetContextMenu(event: NSEvent) {
        menuNeedsUpdate(petContextMenu)
        NSMenu.popUpContextMenu(petContextMenu, with: event, for: petSpriteView)
    }

    @objc func petReactionWaveAction() { triggerPetReaction(.waving, cycles: 2, allowWhileDocked: true) }
    @objc func petReactionJumpAction() { triggerPetReaction(.jumping, cycles: 2, allowWhileDocked: true) }
    @objc func petReactionWorkAction() {
        triggerPetReaction(.running, cycles: 3, statusText: "认真工作中…", statusTone: .running, allowWhileDocked: true)
    }
    @objc func petReactionReviewAction() {
        triggerPetReaction(.review, cycles: 3, statusText: "检查成果中", statusTone: .review, allowWhileDocked: true)
    }
    @objc func petExtraActionMenuAction(_ sender: NSMenuItem) {
        guard let actionId = sender.representedObject as? String, !actionId.isEmpty else { return }
        _ = triggerExtraAction(id: actionId)
    }
    @objc func petStopActionMenuAction() {
        stopActivePetAction()
    }
    @objc func dockPetLeftMenuAction() { setDockedEdge(.left) }
    @objc func dockPetRightMenuAction() { setDockedEdge(.right) }
    @objc func undockPetMenuAction() { setDockedEdge(.none) }

    @objc func togglePetEdgeSnapMenuAction() {
        var next = petPref
        next.edgeSnapEnabled.toggle()
        petPref = next
        if !next.edgeSnapEnabled && dockedEdge != .none {
            setDockedEdge(.none)
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func togglePetIdleActionsMenuAction() {
        var next = petPref
        next.idleActionsEnabled.toggle()
        petPref = next
        if !next.idleActionsEnabled {
            nextIdleActionUptime = 0
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func togglePetRestReminderMenuAction() {
        var next = petPref
        next.restReminderEnabled.toggle()
        petPref = next
        restReminderScheduler.configure(
            enabled: next.restReminderEnabled,
            intervalMinutes: next.restReminderIntervalMinutes,
            now: ProcessInfo.processInfo.systemUptime
        )
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectPetRestIntervalMenuAction(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        startRestCountdown(minutes: mins)
    }

    func startRestCountdown(minutes: Int) {
        let clamped = ClipperConfig.clampRestReminderIntervalMinutes(minutes)
        var next = petPref
        next.restReminderEnabled = true
        next.restReminderIntervalMinutes = clamped
        petPref = next
        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.configure(enabled: true, intervalMinutes: clamped, now: now)
        restReminderScheduler.reset(now: now)
        restTimerField.stringValue = "\(clamped)"
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectPetRestStyleMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        applyRestReminderStyle(PetRestReminderStyle.parse(raw))
    }

    @objc func selectRestStyleFromDrawerAction(_ sender: NSButton) {
        guard let matched = restTimerStyleBtns.first(where: { $0.button === sender }) else { return }
        applyRestReminderStyle(matched.style)
    }

    func applyRestReminderStyle(_ style: PetRestReminderStyle) {
        var next = petPref
        next.restReminderStyle = style
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectRestModeFromDrawerAction(_ sender: NSButton) {
        guard let matched = restTimerModeBtns.first(where: { $0.button === sender }) else { return }
        applyRestReminderMode(matched.mode)
    }

    @objc func selectPetRestModeMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        applyRestReminderMode(PetRestReminderMode.parse(raw))
    }

    func applyRestReminderMode(_ mode: PetRestReminderMode) {
        var next = petPref
        next.restReminderMode = mode
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectRestBreakDurationFromDrawerAction(_ sender: NSButton) {
        guard sender.tag > 0 else { return }
        applyRestBreakDuration(minutes: sender.tag)
    }

    @objc func selectPetRestBreakDurationMenuAction(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        applyRestBreakDuration(minutes: mins)
    }

    func applyRestBreakDuration(minutes: Int) {
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(minutes)
        var next = petPref
        next.restBreakDurationMinutes = clamped
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectPetRestAggressiveActionMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        var next = petPref
        next.restAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(raw)
        petPref = next
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func previewPetRestAggressiveMenuAction() {
        triggerRestReminder(isScheduled: false, modeOverride: .aggressive)
    }

    @objc func dismissCenterStageBreakMenuAction() {
        dismissCenterStageBreak(snoozeMinutes: nil)
    }

    @objc func toggleRestTimerDrawerAction() {
        if restTimerDrawerOpen {
            closeRestTimerDrawer(restoreFocus: true)
        } else {
            openRestTimerDrawer()
        }
    }

    @objc func openRestTimerDrawerMenuAction() {
        openRestTimerDrawer()
    }

    @objc func closeRestTimerDrawerAction() {
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc func restTimerQuickPresetAction(_ sender: NSButton) {
        let mins = sender.tag
        guard mins > 0 else { return }
        startRestCountdown(minutes: mins)
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc func applyRestTimerCustomInputAction() {
        let raw = restTimerField.integerValue
        let target = raw > 0 ? raw : petPref.restReminderIntervalMinutes
        startRestCountdown(minutes: target)
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc func previewPetRestReminderMenuAction() {
        triggerRestReminder(isScheduled: false)
    }

    @objc func previewPetRestGentleMenuAction() {
        triggerRestReminder(isScheduled: false, styleOverride: .gentle)
    }

    @objc func previewPetRestTsundereMenuAction() {
        triggerRestReminder(isScheduled: false, styleOverride: .tsundere)
    }

    @objc func snoozePetRestReminderMenuAction() {
        snoozeRestReminder(minutes: 5)
    }

    @objc func resetPetRestReminderMenuAction() {
        resetRestReminderTimer()
    }

    @objc func selectPetMenuAction(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, !id.isEmpty else { return }
        var next = petPref
        next.enabled = true
        next.petId = id
        petPref = next
        loadSelectedPet()
        triggerPetReaction(.waving)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func selectPetSizeMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        var next = petPref
        next.size = PetSizePreset.parse(raw)
        petPref = next
        loadSelectedPet()
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func togglePetFollowCursorMenuAction() {
        var next = petPref
        next.followCursor.toggle()
        petPref = next
        if !next.followCursor {
            petStateController.lookDirectionIndex = nil
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func togglePetRoamMenuAction() {
        var next = petPref
        next.roamEnabled.toggle()
        petPref = next
        if !next.roamEnabled {
            petStateController.roamDirection = 0
            roamTargetCenterX = nil
        } else {
            roamNextChangeUptime = ProcessInfo.processInfo.systemUptime + 1.2
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func togglePetEnabledMenuAction() {
        var next = petPref
        next.enabled.toggle()
        petPref = next
        if next.enabled {
            loadSelectedPet()
            startAnimationLoop()
            triggerPetReaction(.waving)
        } else {
            stopAnimationLoop()
        }
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc func openCustomPetsFolderMenuAction() {
        callbacks.onOpenCustomPetsFolder()
    }

    @objc func hideDockMenuAction() {
        callbacks.onHideDock()
    }

    // MARK: - NSMenuDelegate

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === mailContextMenu {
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
            return
        }

        guard menu === petContextMenu else { return }
        menu.removeAllItems()

        let petName = activePet?.displayName ?? "桌面伙伴"
        let header = NSMenuItem(title: "\(petName) · Library 桌面伙伴", action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        menu.addItem(.separator())

        let toggleBar = NSMenuItem(
            title: collapsed ? "展开悬浮工具栏" : "收起工具栏（仅保留宠物）",
            action: #selector(toggleCollapseAction),
            keyEquivalent: ""
        )
        toggleBar.target = self
        menu.addItem(toggleBar)

        let launcherItem = NSMenuItem(title: "打开快捷启动器：应用 / 文件 / 剪贴板（⌥Space）", action: #selector(openLauncherAction), keyEquivalent: "")
        launcherItem.target = self
        menu.addItem(launcherItem)

        let clipHistItem = NSMenuItem(title: "打开剪贴板历史（⌥A）", action: #selector(openClipboardHistoryAction), keyEquivalent: "")
        clipHistItem.target = self
        menu.addItem(clipHistItem)

        let chatItem = NSMenuItem(title: "打开随心聊浮窗（⌥S）", action: #selector(openQuickChatAction), keyEquivalent: "")
        chatItem.target = self
        menu.addItem(chatItem)

        let noteItem = NSMenuItem(title: "打开随手记浮窗（⌥N）", action: #selector(openQuickNoteAction), keyEquivalent: "")
        noteItem.target = self
        menu.addItem(noteItem)

        let screenshotItem = NSMenuItem(title: "截屏直问 / 贴图置顶（F1）", action: #selector(captureScreenshotAction), keyEquivalent: "")
        screenshotItem.target = self
        menu.addItem(screenshotItem)

        let pinItem = NSMenuItem(title: "贴图置顶剪贴板最新内容（F3）", action: #selector(pinClipboardImageAction), keyEquivalent: "")
        pinItem.target = self
        menu.addItem(pinItem)

        let recTitle = snapshot.state == .idle ? "开始会议双轨录音" : "停止当前会议录音"
        let recItem = NSMenuItem(
            title: recTitle,
            action: snapshot.state == .idle ? #selector(startRecAction) : #selector(stopRecAction),
            keyEquivalent: ""
        )
        recItem.target = self
        menu.addItem(recItem)

        let clipSelItem = NSMenuItem(title: "静默划词剪藏（⌥C）", action: #selector(clipSelectionAction), keyEquivalent: "")
        clipSelItem.target = self
        menu.addItem(clipSelItem)

        let clipBoardItem = NSMenuItem(title: "收集剪贴板内容（⌥V）", action: #selector(clipClipboardAction), keyEquivalent: "")
        clipBoardItem.target = self
        menu.addItem(clipBoardItem)

        menu.addItem(.separator())

        // Interactive reactions submenu
        let reactMenu = NSMenu(title: "互动动作")
        let customActions = activePet?.interactiveExtraActions ?? []
        if !customActions.isEmpty {
            for act in customActions {
                let it = NSMenuItem(title: act.label, action: #selector(petExtraActionMenuAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = act.id
                it.state = (petStateController.activeExtraActionId == act.id) ? .on : .off
                reactMenu.addItem(it)
            }
            reactMenu.addItem(.separator())
        }
        if activePet?.supportsEdgeDock == true {
            let leftItem = NSMenuItem(title: "吸附到左边缘", action: #selector(dockPetLeftMenuAction), keyEquivalent: "")
            leftItem.target = self
            leftItem.state = (dockedEdge == .left) ? .on : .off
            reactMenu.addItem(leftItem)

            let rightItem = NSMenuItem(title: "吸附到右边缘", action: #selector(dockPetRightMenuAction), keyEquivalent: "")
            rightItem.target = self
            rightItem.state = (dockedEdge == .right) ? .on : .off
            reactMenu.addItem(rightItem)

            if dockedEdge != .none {
                let undockItem = NSMenuItem(title: "离开边缘回到桌面", action: #selector(undockPetMenuAction), keyEquivalent: "")
                undockItem.target = self
                reactMenu.addItem(undockItem)
            }
            reactMenu.addItem(.separator())
        }
        for (title, sel) in [
            ("挥手打招呼", #selector(petReactionWaveAction)),
            ("开心跳一下", #selector(petReactionJumpAction)),
            ("预览：工作中", #selector(petReactionWorkAction)),
            ("预览：待查看", #selector(petReactionReviewAction)),
        ] {
            let it = NSMenuItem(title: title, action: sel, keyEquivalent: "")
            it.target = self
            reactMenu.addItem(it)
        }
        if petStateController.hasActiveOneShot {
            reactMenu.addItem(.separator())
            let stopItem = NSMenuItem(title: "停止当前动作", action: #selector(petStopActionMenuAction), keyEquivalent: "")
            stopItem.target = self
            reactMenu.addItem(stopItem)
        }
        let reactRoot = NSMenuItem(title: "互动动作", action: nil, keyEquivalent: "")
        reactRoot.submenu = reactMenu
        menu.addItem(reactRoot)

        // Pet switcher submenu (supports built-in + ~/.siling-pets + ~/.codex/pets)
        let petsMenu = NSMenu(title: "切换宠物")
        for pkg in petCatalog {
            let suffix = pkg.source == .codex ? "（Codex）" : (pkg.source == .userLibrary ? "（自定义）" : "")
            let it = NSMenuItem(title: "\(pkg.displayName)\(suffix)", action: #selector(selectPetMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = pkg.id
            it.state = (petPref.enabled && petPref.petId == pkg.id) ? .on : .off
            petsMenu.addItem(it)
        }
        petsMenu.addItem(.separator())
        let openFolderItem = NSMenuItem(title: "打开自定义宠物目录（~/.siling-pets）…", action: #selector(openCustomPetsFolderMenuAction), keyEquivalent: "")
        openFolderItem.target = self
        petsMenu.addItem(openFolderItem)
        let petsRoot = NSMenuItem(title: "切换宠物", action: nil, keyEquivalent: "")
        petsRoot.submenu = petsMenu
        menu.addItem(petsRoot)

        // Size submenu
        let sizeMenu = NSMenu(title: "宠物大小")
        for preset in PetSizePreset.allCases {
            let it = NSMenuItem(title: preset.label, action: #selector(selectPetSizeMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = preset.rawValue
            it.state = (petPref.size == preset) ? .on : .off
            sizeMenu.addItem(it)
        }
        let sizeRoot = NSMenuItem(title: "宠物大小", action: nil, keyEquivalent: "")
        sizeRoot.submenu = sizeMenu
        menu.addItem(sizeRoot)

        let gazeItem = NSMenuItem(title: "视线跟随鼠标（16 方向）", action: #selector(togglePetFollowCursorMenuAction), keyEquivalent: "")
        gazeItem.target = self
        gazeItem.state = petPref.followCursor ? .on : .off
        menu.addItem(gazeItem)

        let roamItem = NSMenuItem(title: "桌面自由巡逻（偶发走动）", action: #selector(togglePetRoamMenuAction), keyEquivalent: "")
        roamItem.target = self
        roamItem.state = petPref.roamEnabled ? .on : .off
        menu.addItem(roamItem)

        let edgeSnapItem = NSMenuItem(title: "拖到屏幕边缘自动吸附", action: #selector(togglePetEdgeSnapMenuAction), keyEquivalent: "")
        edgeSnapItem.target = self
        edgeSnapItem.state = petPref.edgeSnapEnabled ? .on : .off
        menu.addItem(edgeSnapItem)

        let idleActionsItem = NSMenuItem(title: "空闲偶发趣味动作", action: #selector(togglePetIdleActionsMenuAction), keyEquivalent: "")
        idleActionsItem.target = self
        idleActionsItem.state = petPref.idleActionsEnabled ? .on : .off
        menu.addItem(idleActionsItem)

        // Rest reminder submenu
        let restMenu = NSMenu(title: "定时休息提醒")
        if centerStageChoreographer.isActive {
            let dismissNowItem = NSMenuItem(title: "结束当前居中休息并返回原位", action: #selector(dismissCenterStageBreakMenuAction), keyEquivalent: "")
            dismissNowItem.target = self
            restMenu.addItem(dismissNowItem)
            restMenu.addItem(.separator())
        }
        let restToggleItem = NSMenuItem(title: "开启定时休息提醒", action: #selector(togglePetRestReminderMenuAction), keyEquivalent: "")
        restToggleItem.target = self
        restToggleItem.state = petPref.restReminderEnabled ? .on : .off
        restMenu.addItem(restToggleItem)

        let openDrawerItem = NSMenuItem(title: "在悬浮窗设置倒计时…", action: #selector(openRestTimerDrawerMenuAction), keyEquivalent: "")
        openDrawerItem.target = self
        restMenu.addItem(openDrawerItem)

        if petPref.restReminderEnabled, let remSec = restReminderRemainingSeconds {
            let formatted = PetRestReminderScheduler.formatCountdown(seconds: TimeInterval(remSec))
            let statusItem = NSMenuItem(title: "剩余倒计时：\(formatted)", action: nil, keyEquivalent: "")
            statusItem.isEnabled = false
            restMenu.addItem(statusItem)
        }
        restMenu.addItem(.separator())

        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let title = (mode == .aggressive)
                ? "模式：居中督促（移至中央 + 休息倒计时弹窗）"
                : "模式：轻量气泡（原位动画提示）"
            let it = NSMenuItem(title: title, action: #selector(selectPetRestModeMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mode.rawValue
            it.state = (petPref.restReminderMode == mode) ? .on : .off
            restMenu.addItem(it)
        }

        // Break duration submenu (for aggressive center-stage popup)
        let breakDurMenu = NSMenu(title: "每次休息时长")
        for mins in PetRestReminderScheduler.presetBreakDurationMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestBreakDurationMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "休息 \(mins) 分钟\(suffix)", action: #selector(selectPetRestBreakDurationMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            it.state = (petPref.restBreakDurationMinutes == mins) ? .on : .off
            breakDurMenu.addItem(it)
        }
        if !PetRestReminderScheduler.presetBreakDurationMinutes.contains(petPref.restBreakDurationMinutes) {
            let customBreakIt = NSMenuItem(
                title: "当前自定义：休息 \(petPref.restBreakDurationMinutes) 分钟",
                action: #selector(selectPetRestBreakDurationMenuAction(_:)),
                keyEquivalent: ""
            )
            customBreakIt.target = self
            customBreakIt.representedObject = petPref.restBreakDurationMinutes
            customBreakIt.state = .on
            breakDurMenu.addItem(customBreakIt)
        }
        let breakDurRoot = NSMenuItem(title: "居中休息时长（当前 \(petPref.restBreakDurationMinutes) 分钟）", action: nil, keyEquivalent: "")
        breakDurRoot.submenu = breakDurMenu
        restMenu.addItem(breakDurRoot)

        // Center-stage reminder action submenu
        let aggActionMenu = NSMenu(title: "居中提醒动作")
        let normalizedAction = ClipperConfig.normalizeRestAggressiveAction(petPref.restAggressiveAction)
        let autoActItem = NSMenuItem(title: "跟随提醒风格（傲娇 / 温柔 / 随机）", action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
        autoActItem.target = self
        autoActItem.representedObject = ClipperConfig.defaultPetRestAggressiveAction
        autoActItem.state = (normalizedAction == ClipperConfig.defaultPetRestAggressiveAction) ? .on : .off
        aggActionMenu.addItem(autoActItem)
        let interactiveActs = activePet?.interactiveExtraActions ?? []
        if !interactiveActs.isEmpty {
            aggActionMenu.addItem(.separator())
            for act in interactiveActs {
                let it = NSMenuItem(title: act.label, action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = act.id
                it.state = (normalizedAction == act.id.lowercased()) ? .on : .off
                aggActionMenu.addItem(it)
            }
        }
        aggActionMenu.addItem(.separator())
        for (title, rawId) in [("挥手打招呼", PetAnimationState.waving.rawValue), ("开心跳", PetAnimationState.jumping.rawValue)] {
            let it = NSMenuItem(title: title, action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = rawId
            it.state = (normalizedAction == rawId) ? .on : .off
            aggActionMenu.addItem(it)
        }
        let aggActionRoot = NSMenuItem(title: "居中提醒动作", action: nil, keyEquivalent: "")
        aggActionRoot.submenu = aggActionMenu
        restMenu.addItem(aggActionRoot)
        restMenu.addItem(.separator())

        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let it = NSMenuItem(title: "风格：\(style.label)", action: #selector(selectPetRestStyleMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = style.rawValue
            it.state = (petPref.restReminderStyle == style) ? .on : .off
            restMenu.addItem(it)
        }
        restMenu.addItem(.separator())

        let presets = PetRestReminderScheduler.presetIntervalMinutes
        for mins in presets {
            let suffix = (mins == ClipperConfig.defaultPetRestReminderIntervalMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "每隔 \(mins) 分钟\(suffix)", action: #selector(selectPetRestIntervalMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            it.state = (petPref.restReminderEnabled && petPref.restReminderIntervalMinutes == mins) ? .on : .off
            restMenu.addItem(it)
        }
        if !presets.contains(petPref.restReminderIntervalMinutes) {
            let customIt = NSMenuItem(
                title: "当前自定义：每隔 \(petPref.restReminderIntervalMinutes) 分钟",
                action: #selector(selectPetRestIntervalMenuAction(_:)),
                keyEquivalent: ""
            )
            customIt.target = self
            customIt.representedObject = petPref.restReminderIntervalMinutes
            customIt.state = petPref.restReminderEnabled ? .on : .off
            restMenu.addItem(customIt)
        }
        restMenu.addItem(.separator())

        let previewAggressiveItem = NSMenuItem(title: "立即试看：居中督促（过场动画 + 倒计时弹窗）", action: #selector(previewPetRestAggressiveMenuAction), keyEquivalent: "")
        previewAggressiveItem.target = self
        restMenu.addItem(previewAggressiveItem)

        let previewTsundereItem = NSMenuItem(title: "立即试看：傲娇提醒休息", action: #selector(previewPetRestTsundereMenuAction), keyEquivalent: "")
        previewTsundereItem.target = self
        restMenu.addItem(previewTsundereItem)

        let previewGentleItem = NSMenuItem(title: "立即试看：温柔端茶休息", action: #selector(previewPetRestGentleMenuAction), keyEquivalent: "")
        previewGentleItem.target = self
        restMenu.addItem(previewGentleItem)

        if petPref.restReminderEnabled {
            let snoozeRestItem = NSMenuItem(title: "稍后 5 分钟提醒", action: #selector(snoozePetRestReminderMenuAction), keyEquivalent: "")
            snoozeRestItem.target = self
            restMenu.addItem(snoozeRestItem)

            let resetRestItem = NSMenuItem(title: "重新开始计时", action: #selector(resetPetRestReminderMenuAction), keyEquivalent: "")
            resetRestItem.target = self
            restMenu.addItem(resetRestItem)
        }

        let restRootTitle = petPref.restReminderEnabled
            ? "定时休息提醒（每 \(petPref.restReminderIntervalMinutes) 分钟 · \(petPref.restReminderMode.shortLabel)）"
            : "定时休息提醒（已关闭）"
        let restRoot = NSMenuItem(title: restRootTitle, action: nil, keyEquivalent: "")
        restRoot.submenu = restMenu
        menu.addItem(restRoot)

        let classicItem = NSMenuItem(title: "关闭宠物形象（切回极简胶囊）", action: #selector(togglePetEnabledMenuAction), keyEquivalent: "")
        classicItem.target = self
        menu.addItem(classicItem)

        menu.addItem(.separator())

        let hideItem = NSMenuItem(title: "隐藏桌面悬浮助手", action: #selector(hideDockMenuAction), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)
    }

    // MARK: - NSTextFieldDelegate

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if control === restTimerField {
            if commandSelector == #selector(NSResponder.insertNewline(_:)) {
                applyRestTimerCustomInputAction()
                return true
            }
            if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
                closeRestTimerDrawer(restoreFocus: true)
                return true
            }
            return false
        }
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

    // MARK: - Press vs Long-Press Drag Handling (with Codex Directional Run!)

    func setDragVisualState(_ active: Bool, cursorPushed: inout Bool, haptic: Bool = false) {
        dockGlassSurface.isDragging = active
        petSpriteView.isDraggingVisual = active
        petStateController.isDragging = active
        if !active {
            petStateController.dragHorizontalVelocity = 0
            smoothedDragVx = 0
        }
        dockGlassSurface.alphaValue = active ? 0.90 : 1.0
        if active {
            if petPref.enabled {
                hoverExitWork?.cancel()
                hoverExitWork = nil
                isPointerHoveringCompanion = false
                hideBubblePanel(animated: false)
            }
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

    func updateDragLocomotion(cursor: NSPoint, timestamp: TimeInterval) {
        let dt = timestamp - lastDragSampleTime
        if dt > 0.008 {
            let instantVx = (cursor.x - lastDragSamplePoint.x) / CGFloat(dt)
            smoothedDragVx = smoothedDragVx * 0.55 + instantVx * 0.45
            petStateController.dragHorizontalVelocity = smoothedDragVx
            lastDragSamplePoint = cursor
            lastDragSampleTime = timestamp
        }
        if petPref.enabled {
            let stepDt = min(0.08, max(0, timestamp - lastTickUptime))
            lastTickUptime = timestamp
            let frame = petStateController.step(
                dt: stepDt,
                now: timestamp,
                supportsLookDirections: false
            )
            petSpriteView.update(frame: frame)

            // Tactile haptic feedback when crossing into an outer screen edge magnetic snap zone
            if petPref.edgeSnapEnabled && activePet?.supportsEdgeDock == true {
                let candidate = detectCurrentDragEdgeSnap()
                if candidate != lastDragEdgeCandidate {
                    if candidate != .none {
                        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                    }
                    lastDragEdgeCandidate = candidate
                }
            }
        }
    }

    func detectCurrentDragEdgeSnap() -> PetDockedEdge {
        guard petPref.enabled,
              petPref.edgeSnapEnabled,
              activePet?.supportsEdgeDock == true,
              let screen = bestScreen(for: panel.frame) else {
            return .none
        }
        let allFrames = NSScreen.screens.map(\.frame)
        let allowLeft = (activePet?.dockAction(for: .left) != nil)
            && !PetEdgeSnapCalculator.hasAdjacentScreen(to: .left, of: screen.frame, allScreenFrames: allFrames)
        let allowRight = (activePet?.dockAction(for: .right) != nil)
            && !PetEdgeSnapCalculator.hasAdjacentScreen(to: .right, of: screen.frame, allScreenFrames: allFrames)
        let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
        let petRectOnScreen = panel.convertToScreen(petRectInWin)
        return PetEdgeSnapCalculator.detectEdgeSnap(
            petRect: petRectOnScreen,
            visibleFrame: screen.visibleFrame,
            currentEdge: dockedEdge,
            allowLeft: allowLeft,
            allowRight: allowRight
        )
    }

    func isDescendant(_ view: NSView, of ancestor: NSView) -> Bool {
        var cur: NSView? = view
        while let node = cur {
            if node === ancestor { return true }
            cur = node.superview
        }
        return false
    }

    func enclosingEnabledButton(from view: NSView) -> NSButton? {
        var cur: NSView? = view
        while let node = cur {
            if let btn = node as? NSButton {
                return (btn.isEnabled && !btn.isHidden) ? btn : nil
            }
            cur = node.superview
        }
        return nil
    }

    func handleLeftMouseDown(_ event: NSEvent) -> Bool {
        if isTrackingInteraction {
            return true
        }
        if centerStageChoreographer.needsHighFrameRate {
            return true
        }
        if event.modifierFlags.contains(.control) {
            return false
        }

        let pointInContainerSuper: NSPoint
        if let superV = containerView.superview {
            pointInContainerSuper = superV.convert(event.locationInWindow, from: nil)
        } else {
            pointInContainerSuper = event.locationInWindow
        }
        guard let hitView = containerView.hitTest(pointInContainerSuper) else {
            return false
        }

        if markerInputOpen && isDescendant(hitView, of: markerField) {
            return false
        }
        if restTimerDrawerOpen && isDescendant(hitView, of: restTimerField) {
            return false
        }

        let hitPet = !petStageContainer.isHidden && isDescendant(hitView, of: petSpriteView)
        let targetButton: NSButton?
        let isPetClickToggle: Bool
        if let btn = enclosingEnabledButton(from: hitView) {
            targetButton = btn
            isPetClickToggle = false
        } else if hitPet {
            targetButton = nil
            isPetClickToggle = true
        } else if collapsed && collapseBtn.isEnabled && !collapseBtn.isHidden {
            targetButton = collapseBtn
            isPetClickToggle = false
        } else {
            targetButton = nil
            isPetClickToggle = false
        }

        isTrackingInteraction = true
        roamTargetCenterX = nil
        petStateController.roamDirection = 0

        var activePressedButton: DockPillButton?
        var dragVisualActive = false
        var didPushDragCursor = false

        func cleanupTrackingVisuals(runPendingRefresh: Bool) {
            if let btn = activePressedButton {
                btn.isExternallyPressed = false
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
            if runPendingRefresh && pendingResizeAfterTracking {
                pendingResizeAfterTracking = false
                refreshLayout()
            }
        }

        defer {
            cleanupTrackingVisuals(runPendingRefresh: true)
        }

        var tracker = DockDragGestureTracker(policy: dragPolicy)
        let startCursor = NSEvent.mouseLocation
        let startOrigin = panel.frame.origin
        let startTime = ProcessInfo.processInfo.systemUptime
        let hardwareButtonWasDown = (NSEvent.pressedMouseButtons & 1) != 0
        lastDragSamplePoint = startCursor
        lastDragSampleTime = startTime
        smoothedDragVx = 0
        lastDragEdgeCandidate = dockedEdge

        let hasActionTarget = (targetButton != nil) || isPetClickToggle
        let initialUpdate = tracker.beginPress(
            at: startCursor,
            windowOrigin: startOrigin,
            timestamp: startTime,
            hasActionTarget: hasActionTarget
        )
        switch initialUpdate {
        case .enteredDrag:
            dragVisualActive = true
            setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: false)
        case .unchanged, .moved:
            if let btn = targetButton as? DockPillButton {
                activePressedButton = btn
                btn.isExternallyPressed = true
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
                untilDate = Date(timeIntervalSinceNow: 0.035)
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
                        btn.isExternallyPressed = false
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                } else if tracker.phase == .dragging {
                    // Decay horizontal velocity smoothly when pointer pauses mid-drag
                    smoothedDragVx *= 0.6
                    petStateController.dragHorizontalVelocity = smoothedDragVx
                    if case .moved(let newOrigin) = tracker.handleDrag(to: cursor, timestamp: tickNow),
                       panel.frame.origin != newOrigin {
                        panel.setFrameOrigin(newOrigin)
                    }
                    updateDragLocomotion(cursor: cursor, timestamp: tickNow)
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
                        btn.isExternallyPressed = false
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                    updateDragLocomotion(cursor: cursor, timestamp: eventNow)
                case .moved(let newOrigin):
                    panel.setFrameOrigin(newOrigin)
                    updateDragLocomotion(cursor: cursor, timestamp: eventNow)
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

        cleanupTrackingVisuals(runPendingRefresh: false)
        pendingResizeAfterTracking = false

        switch outcome {
        case .finishedDrag(let finalOrigin):
            panel.setFrameOrigin(finalOrigin)
            if centerStageChoreographer.isActive {
                cancelCenterStageImmediately(restoreHomePosition: false)
            }
            // Update anchor immediately to the released drop coordinates before any layout pass.
            savedAnchorPoint = currentPetAnchorOnScreen()
            if petPref.enabled && petPref.edgeSnapEnabled && activePet?.supportsEdgeDock == true {
                let targetEdge = detectCurrentDragEdgeSnap()
                if targetEdge != dockedEdge {
                    setDockedEdge(targetEdge, nudgeInwardOnUndock: false)
                } else {
                    ensureOnScreen()
                    saveAnchorAndOrigin()
                    refreshLayout()
                }
            } else {
                ensureOnScreen()
                saveAnchorAndOrigin()
                refreshLayout()
            }
        case .triggerShortPressAction:
            if centerStageChoreographer.isShowingPopup {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                if restBreakPopup.isVisible {
                    panel.order(.above, relativeTo: restBreakPopup.windowNumber)
                }
            } else if isPetClickToggle {
                toggleCollapseAction()
            } else if let btn = targetButton, btn.isEnabled, !btn.isHidden, let action = btn.action {
                NSApp.sendAction(action, to: btn.target, from: btn)
            }
        case .none:
            if petPref.enabled {
                refreshLayout()
            }
        }

        return true
    }

    // MARK: - Frame & Anchor Persistence

    func windowDidMove(_ notification: Notification) {
        if !isTrackingInteraction && petStateController.roamDirection == 0 && !centerStageChoreographer.isActive && !centerStageCanvasExpanded {
            saveAnchorAndOrigin()
            if petPref.enabled && bubblePanel.isVisible {
                positionAndShowBubblePanel(animated: false)
            }
        }
    }

    func saveAnchorAndOrigin() {
        let anchor = currentPetAnchorOnScreen()
        savedAnchorPoint = anchor
        UserDefaults.standard.set(NSStringFromPoint(anchor), forKey: Self.anchorDefaultsKey)
        UserDefaults.standard.set(NSStringFromPoint(panel.frame.origin), forKey: Self.originDefaultsKey)
    }

    func restorePositionOrDefault() {
        if let anchorStr = UserDefaults.standard.string(forKey: Self.anchorDefaultsKey) {
            let anchor = NSPointFromString(anchorStr)
            savedAnchorPoint = anchor
            if let origStr = UserDefaults.standard.string(forKey: Self.originDefaultsKey) {
                panel.setFrameOrigin(NSPointFromString(origStr))
                ensureOnScreen()
                return
            }
        } else if let str = UserDefaults.standard.string(forKey: Self.originDefaultsKey) {
            let pt = NSPointFromString(str)
            panel.setFrameOrigin(pt)
            ensureOnScreen()
            savedAnchorPoint = currentPetAnchorOnScreen()
            return
        }
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = screen.maxX - panel.frame.width - 28
        let y = screen.minY + 36
        panel.setFrameOrigin(NSPoint(x: x, y: y))
        savedAnchorPoint = currentPetAnchorOnScreen()
    }

    func bestScreen(for frame: NSRect) -> NSScreen? {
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

    func ensureOnScreen() {
        guard let screen = bestScreen(for: panel.frame) else {
            return
        }
        let vis = screen.visibleFrame
        if petPref.enabled && !petStageContainer.isHidden {
            containerView.layoutSubtreeIfNeeded()
            let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
            if dockedEdge != .none {
                // Dialogue bubble lives in its own panel, so the docked pet stays 100% flush on the edge.
                let targetOrigin = PetEdgeSnapCalculator.dockedPanelOrigin(
                    panelFrame: panel.frame,
                    petRectInWindow: petRectInWin,
                    visibleFrame: vis,
                    edge: dockedEdge,
                    hasInteractiveOverlay: false
                )
                panel.setFrameOrigin(targetOrigin)
                return
            }
            // Clamp by the character's visual sprite rect (never pushed inward by any bubble/dock).
            var origin = panel.frame.origin
            let petMaxX = origin.x + petRectInWin.maxX
            let petMinX = origin.x + petRectInWin.minX
            let petMaxY = origin.y + petRectInWin.maxY
            let petMinY = origin.y + petRectInWin.minY
            if petMaxX > vis.maxX { origin.x -= (petMaxX - vis.maxX) }
            if petMinX < vis.minX { origin.x += (vis.minX - petMinX) }
            if petMaxY > vis.maxY { origin.y -= (petMaxY - vis.maxY) }
            if petMinY < vis.minY { origin.y += (vis.minY - petMinY) }
            panel.setFrameOrigin(origin)
            return
        }
        var origin = panel.frame.origin
        if origin.x + panel.frame.width > vis.maxX { origin.x = vis.maxX - panel.frame.width - 4 }
        if origin.x < vis.minX { origin.x = vis.minX + 4 }
        if origin.y + panel.frame.height > vis.maxY { origin.y = vis.maxY - panel.frame.height - 4 }
        if origin.y < vis.minY { origin.y = vis.minY + 4 }
        panel.setFrameOrigin(origin)
    }
}
