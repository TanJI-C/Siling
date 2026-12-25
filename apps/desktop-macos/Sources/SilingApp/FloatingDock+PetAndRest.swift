import AppKit
import CoreGraphics
import SilingCore

extension FloatingDockController {
    // MARK: - Pet Loading & Animation Loop

    func loadSelectedPet() {
        if let pkg = PetCatalog.resolvePet(id: petPref.petId, in: petCatalog) {
            petPref.petId = pkg.id
            _ = petSpriteView.load(package: pkg)
            petStateController.availableExtraActions = pkg.extraActions
            if dockedEdge != .none && (!petPref.enabled || !petPref.edgeSnapEnabled || pkg.dockAction(for: dockedEdge) == nil) {
                dockedEdge = .none
                UserDefaults.standard.set(PetDockedEdge.none.rawValue, forKey: Self.dockedEdgeDefaultsKey)
            }
            petStateController.dockedEdge = dockedEdge
        } else {
            petStateController.availableExtraActions = []
            petStateController.dockedEdge = .none
        }
        let ptSize = petPref.size.pointSize
        if centerStageCanvasExpanded {
            let stageMult: CGFloat = 1.44
            petSpriteView.spriteBaseSize = ptSize
            petWidthConstraint?.constant = ceil(ptSize.width * stageMult)
            petHeightConstraint?.constant = ceil(ptSize.height * stageMult)
        } else {
            petSpriteView.spriteBaseSize = nil
            petSpriteView.spriteRenderScale = 1.0
            petWidthConstraint?.constant = ptSize.width
            petHeightConstraint?.constant = ptSize.height
        }
    }

    func updatePetPreference(_ next: PetPreference, catalog nextCatalog: [PetPackage]? = nil) {
        if let nextCatalog {
            petCatalog = nextCatalog
        }
        let wasEnabled = petPref.enabled
        petPref = next
        if !petPref.enabled && centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: true)
        }
        if !petPref.roamEnabled {
            petStateController.roamDirection = 0
            roamTargetCenterX = nil
        }
        if !petPref.edgeSnapEnabled && dockedEdge != .none {
            setDockedEdge(.none)
        }
        if !petPref.idleActionsEnabled {
            nextIdleActionUptime = 0
        }
        restReminderScheduler.configure(
            enabled: petPref.restReminderEnabled,
            intervalMinutes: petPref.restReminderIntervalMinutes,
            now: ProcessInfo.processInfo.systemUptime
        )
        loadSelectedPet()
        if !wasEnabled && petPref.enabled && dockedEdge == .none && !centerStageChoreographer.isActive {
            triggerPetReaction(.waving)
        }
        refreshLayout()
        if panel.isVisible && petPref.enabled {
            startAnimationLoop()
        } else if !petPref.enabled {
            stopAnimationLoop()
        }
    }

    func triggerPetReaction(
        _ state: PetAnimationState,
        cycles: Int = 1,
        holdSeconds: TimeInterval = 0,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        allowWhileDocked: Bool = false
    ) {
        guard petPref.enabled else { return }
        if dockedEdge != .none && !allowWhileDocked {
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        petStateController.triggerReaction(
            state,
            cycles: cycles,
            holdSeconds: holdSeconds,
            statusText: statusText,
            statusTone: statusTone,
            now: now
        )
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    @discardableResult
    func triggerExtraAction(
        id actionId: String,
        cycles: Int? = nil,
        statusText: String? = nil,
        statusTone: PetStatusTone = .neutral
    ) -> Bool {
        guard petPref.enabled, let action = activePet?.extraAction(id: actionId) else { return false }
        if action.dockEdge != .none {
            setDockedEdge(action.dockEdge)
            return true
        }
        let restStyle = PetRestReminderScheduler.style(forActionId: action.id)
        let resolvedTone: PetStatusTone = (restStyle != nil && statusTone == .neutral) ? (restStyle!.statusTone) : statusTone
        let resolvedText: String? = (restStyle != nil && statusText == nil)
            ? PetRestReminderScheduler.reminderMessage(
                intervalMinutes: petPref.restReminderIntervalMinutes,
                style: restStyle!,
                sequence: restReminderScheduler.reminderCount
            )
            : statusText
        let now = ProcessInfo.processInfo.systemUptime
        petStateController.triggerExtraAction(
            action,
            cycles: cycles,
            statusText: resolvedText,
            statusTone: resolvedTone,
            now: now
        )
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
        return true
    }

    func triggerRestReminder(
        isScheduled: Bool = false,
        styleOverride: PetRestReminderStyle? = nil,
        modeOverride: PetRestReminderMode? = nil
    ) {
        guard petPref.enabled else { return }
        let seq: Int
        if isScheduled {
            seq = max(0, restReminderScheduler.reminderCount - 1)
        } else {
            seq = restPreviewCycleCounter
            restPreviewCycleCounter += 1
        }
        let requestedStyle = styleOverride ?? petPref.restReminderStyle
        let effectiveMode = modeOverride ?? petPref.restReminderMode

        if effectiveMode == .aggressive {
            startAggressiveRestBreak(
                isScheduled: isScheduled,
                requestedStyle: requestedStyle,
                sequence: seq
            )
            return
        }

        let concreteStyle = requestedStyle.resolvedConcrete(sequence: seq)
        let message = PetRestReminderScheduler.reminderMessage(
            intervalMinutes: petPref.restReminderIntervalMinutes,
            style: concreteStyle,
            sequence: seq
        )
        let tone = concreteStyle.statusTone
        if isScheduled {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
        }
        // Prefer the matching style action; fall back to default rest-reminder, then waving.
        let primaryActionId = concreteStyle.extraActionId
        if triggerExtraAction(
            id: primaryActionId,
            cycles: isScheduled ? 8 : nil,
            statusText: message,
            statusTone: tone
        ) {
            return
        }
        if primaryActionId != PetRestReminderScheduler.defaultActionId,
           triggerExtraAction(
            id: PetRestReminderScheduler.defaultActionId,
            cycles: isScheduled ? 8 : nil,
            statusText: message,
            statusTone: tone
           ) {
            return
        }
        triggerPetReaction(
            .waving,
            cycles: 4,
            holdSeconds: 2.0,
            statusText: message,
            statusTone: tone,
            allowWhileDocked: true
        )
    }

    // MARK: - Aggressive Center-Stage Rest Choreography & Popup

    func centerStageTargetScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let underMouse = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return underMouse
        }
        return bestScreen(for: panel.frame) ?? NSScreen.main ?? NSScreen.screens.first
    }

    func centerStageAccentColor(for tone: PetStatusTone) -> NSColor {
        switch tone {
        case .restTsundere: return .silingTsundereRose
        case .rest: return .silingRestTeal
        default: return .silingTsundereRose
        }
    }

    func setPanelOrigin(forPetAnchor anchor: CGPoint) {
        containerView.layoutSubtreeIfNeeded()
        let feetInWin = petStageContainer.convert(
            NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY),
            to: nil
        )
        let nextOrigin = NSPoint(
            x: (anchor.x - feetInWin.x).rounded(),
            y: (anchor.y - feetInWin.y).rounded()
        )
        if panel.frame.origin != nextOrigin {
            panel.setFrameOrigin(nextOrigin)
        }
    }

    func setCenterStageCanvasExpanded(_ expanded: Bool, keepAnchor anchor: CGPoint) {
        let base = petPref.size.pointSize
        if expanded {
            if !centerStageCanvasExpanded {
                let stageMult: CGFloat = 1.44
                petSpriteView.spriteBaseSize = base
                petSpriteView.spriteRenderScale = centerStageChoreographer.currentScale
                petWidthConstraint?.constant = ceil(base.width * stageMult)
                petHeightConstraint?.constant = ceil(base.height * stageMult)
                centerStageCanvasExpanded = true
                panel.level = .statusBar

                containerView.layoutSubtreeIfNeeded()
                let fitting = containerView.fittingSize
                let newSize = NSSize(width: max(96, ceil(fitting.width)), height: max(46, ceil(fitting.height)))
                panel.setFrame(NSRect(origin: panel.frame.origin, size: newSize), display: false, animate: false)
                containerView.layoutSubtreeIfNeeded()
                setPanelOrigin(forPetAnchor: anchor)
            }
        } else if centerStageCanvasExpanded {
            petSpriteView.spriteBaseSize = nil
            petSpriteView.spriteRenderScale = 1.0
            petSpriteView.centerStageSpotlightAlpha = 0.0
            petWidthConstraint?.constant = base.width
            petHeightConstraint?.constant = base.height
            centerStageCanvasExpanded = false
            panel.level = .floating
            savedAnchorPoint = anchor
            resizeToFit(force: true)
        }
    }

    func startAggressiveRestBreak(
        isScheduled: Bool,
        requestedStyle: PetRestReminderStyle,
        sequence: Int
    ) {
        if !panel.isVisible {
            show()
        }
        guard petPref.enabled, let screen = centerStageTargetScreen() else { return }

        // Dismiss transient overlays/drawers cleanly so the center-stage scene is crisp & uncluttered
        hoverExitWork?.cancel()
        hoverExitWork = nil
        isPointerHoveringCompanion = false
        roamTargetCenterX = nil
        petStateController.roamDirection = 0
        if restTimerDrawerOpen {
            closeRestTimerDrawer(restoreFocus: false)
        }
        if markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        hideBubblePanel(animated: false)
        petStateController.clearOneShot()

        let resolved = PetRestReminderScheduler.resolveAggressiveAction(
            configuredAction: petPref.restAggressiveAction,
            style: requestedStyle,
            sequence: sequence,
            pet: activePet
        )
        let message = PetRestReminderScheduler.reminderMessage(
            intervalMinutes: petPref.restReminderIntervalMinutes,
            style: resolved.resolvedStyle,
            sequence: sequence
        )
        let layout = PetCenterStageLayout.compute(
            visibleFrame: screen.visibleFrame,
            petBaseSize: petPref.size.pointSize,
            cardSize: RestBreakPopupController.cardSize
        )

        centerStageActiveChoice = resolved.choice
        centerStageResolvedStyle = resolved.resolvedStyle
        centerStageTone = resolved.tone
        centerStageMessage = message
        centerStageLayout = layout

        let currentAnchor = currentPetAnchorOnScreen()
        let currentEdge = dockedEdge
        if currentEdge != .none && !centerStageChoreographer.isActive {
            // Visually release from edge while choreographer remembers `originDockedEdge` for the return trip.
            dockedEdge = .none
            petStateController.dockedEdge = .none
        }

        let wasAlreadyShowingPopup = centerStageChoreographer.isShowingPopup
        let breakSecs = TimeInterval(ClipperConfig.clampRestBreakDurationMinutes(petPref.restBreakDurationMinutes) * 60)

        setCenterStageCanvasExpanded(true, keepAnchor: currentAnchor)
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: resolved.tone)

        centerStageChoreographer.begin(
            originAnchor: currentAnchor,
            originDockedEdge: currentEdge,
            targetAnchor: layout.petTargetAnchor,
            heroScale: layout.heroScale,
            breakDurationSeconds: breakSecs,
            isPreview: !isScheduled
        )

        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        panel.orderFrontRegardless()

        if wasAlreadyShowingPopup {
            // Re-triggered while already perched at center stage: immediately refresh action & popup!
            applyCenterStagePresentingClip()
            setPanelOrigin(forPetAnchor: layout.petTargetAnchor)
            petSpriteView.spriteRenderScale = layout.heroScale
            petSpriteView.centerStageSpotlightAlpha = 1.0
            presentRestBreakPopup(animated: false)
        } else {
            // Apply initial launch pose right away and switch to silky 60fps loop.
            let initialOut = centerStageChoreographer.step(dt: 0)
            applyCenterStageOutput(initialOut, now: ProcessInfo.processInfo.systemUptime)
        }

        syncAnimationLoopRate()
    }

    func applyCenterStagePresentingClip() {
        switch centerStageActiveChoice {
        case .extra(let action):
            petStateController.setCenterStageExtra(
                action,
                statusText: "",
                statusTone: centerStageTone,
                liftProgress: 0
            )
        case .standard(let state):
            petStateController.setCenterStageStandard(
                state,
                statusText: "",
                statusTone: centerStageTone,
                liftProgress: 0
            )
        }
    }

    func presentRestBreakPopup(animated: Bool) {
        guard let layout = centerStageLayout else { return }
        let presentation = RestBreakPopupController.Presentation(
            actionLabel: centerStageActiveChoice.displayLabel,
            workIntervalMinutes: petPref.restReminderIntervalMinutes,
            message: centerStageMessage,
            style: centerStageResolvedStyle,
            actionChoice: centerStageActiveChoice,
            tone: centerStageTone,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            isPreview: centerStageChoreographer.isPreview
        )
        restBreakPopup.show(presentation: presentation, atCardFrame: layout.cardFrame, animated: animated)
        panel.order(.above, relativeTo: restBreakPopup.windowNumber)
    }

    func stepCenterStage(dt: TimeInterval, now: TimeInterval) {
        guard centerStageChoreographer.isActive else { return }
        let out = centerStageChoreographer.step(dt: dt)
        applyCenterStageOutput(out, now: now)
    }

    func applyCenterStageOutput(_ out: PetCenterStageStepOutput, now: TimeInterval) {
        if out.didJustFinishReturn {
            let returnAnchor = centerStageChoreographer.originAnchor
            let returnEdge = centerStageChoreographer.originDockedEdge
            let snoozeMins = centerStageChoreographer.snoozeMinutesOnReturn
            let wasPreview = centerStageChoreographer.isPreview

            petStateController.clearCenterStage()
            restBreakPopup.dismiss(animated: false)
            setCenterStageCanvasExpanded(false, keepAnchor: returnAnchor)

            if returnEdge != .none && petPref.edgeSnapEnabled && activePet?.dockAction(for: returnEdge) != nil {
                setDockedEdge(returnEdge, nudgeInwardOnUndock: false)
            } else {
                ensureOnScreen()
                saveAnchorAndOrigin()
                refreshLayout()
            }

            if let snoozeMins {
                restReminderScheduler.snooze(minutes: snoozeMins, now: now)
            } else if !wasPreview {
                restReminderScheduler.reset(now: now)
            }
            updateRestTimerControlsAppearance(force: true)
            syncAnimationLoopRate()
            return
        }

        setPanelOrigin(forPetAnchor: out.anchor)
        petSpriteView.spriteRenderScale = out.scale
        petSpriteView.centerStageSpotlightAlpha = out.spotlightAlpha

        if let motion = out.motionSprite {
            petStateController.setCenterStageStandard(
                motion,
                statusText: "",
                statusTone: .neutral,
                liftProgress: out.liftProgress
            )
        } else {
            applyCenterStagePresentingClip()
        }

        if out.didJustArriveAtCenter {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
            presentRestBreakPopup(animated: true)
            syncAnimationLoopRate()
        }

        if out.didJustCompleteBreak {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
            petSpriteView.centerStageSpotlightColor = NSColor(srgbRed: 0.14, green: 0.72, blue: 0.42, alpha: 1.0)
        }

        if out.didJustBeginReturn {
            restBreakPopup.dismiss(animated: true)
            syncAnimationLoopRate()
        }

        if centerStageChoreographer.isShowingPopup && restBreakPopup.isVisible {
            restBreakPopup.updateCountdown(
                remainingSeconds: out.breakRemainingSeconds,
                totalSeconds: out.breakTotalSeconds,
                progress: out.breakProgress,
                isPaused: out.isPaused,
                isCompleted: out.isCompleted,
                autoReturnRemainingSeconds: out.autoReturnRemainingSeconds
            )
            panel.order(.above, relativeTo: restBreakPopup.windowNumber)
        }
    }

    func dismissCenterStageBreak(snoozeMinutes: Int? = nil) {
        guard centerStageChoreographer.isActive else { return }
        restBreakPopup.dismiss(animated: true)
        centerStageChoreographer.beginReturn(snoozeMinutes: snoozeMinutes)
        syncAnimationLoopRate()
    }

    func selectLiveBreakDuration(minutes: Int) {
        guard centerStageChoreographer.isActive else { return }
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(minutes)
        centerStageChoreographer.setBreakDuration(seconds: TimeInterval(clamped * 60))
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: centerStageTone)
        applyCenterStagePresentingClip()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: false,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    func extendLiveBreak(bySeconds delta: TimeInterval) {
        guard centerStageChoreographer.isActive else { return }
        centerStageChoreographer.extendBreak(bySeconds: delta)
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: centerStageTone)
        applyCenterStagePresentingClip()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: false,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    func toggleLiveBreakPause() {
        guard centerStageChoreographer.isActive else { return }
        centerStageChoreographer.togglePause()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: centerStageChoreographer.phase == .completed,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    func cancelCenterStageImmediately(restoreHomePosition: Bool) {
        guard centerStageChoreographer.isActive || centerStageCanvasExpanded else { return }
        let homeAnchor = centerStageChoreographer.originAnchor
        let homeEdge = centerStageChoreographer.originDockedEdge
        let wasPreview = centerStageChoreographer.isPreview
        let currentAnchor = currentPetAnchorOnScreen()

        centerStageChoreographer.cancelImmediately()
        petStateController.clearCenterStage()
        restBreakPopup.dismiss(animated: false)
        setCenterStageCanvasExpanded(false, keepAnchor: restoreHomePosition ? homeAnchor : currentAnchor)

        if restoreHomePosition && homeEdge != .none && petPref.enabled && petPref.edgeSnapEnabled && activePet?.dockAction(for: homeEdge) != nil {
            setDockedEdge(homeEdge, nudgeInwardOnUndock: false)
        } else if !restoreHomePosition && !wasPreview {
            restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        }
        syncAnimationLoopRate()
    }

    func resetRestReminderTimer() {
        restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        updateRestTimerControlsAppearance(force: true)
    }

    func snoozeRestReminder(minutes: Int = 5) {
        if centerStageChoreographer.isActive {
            dismissCenterStageBreak(snoozeMinutes: minutes)
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.snooze(minutes: minutes, now: now)
        if activeStatusBubbleTone.isRestReminder {
            stopActivePetAction()
        }
        updateRestTimerControlsAppearance(force: true)
    }

    func openRestTimerDrawer() {
        if !panel.isVisible {
            show()
        }
        if centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: true)
        }
        if dockedEdge != .none {
            setDockedEdge(.none)
        }
        if markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        let front = NSWorkspace.shared.frontmostApplication
        previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
        restTimerDrawerOpen = true
        restTimerField.stringValue = "\(petPref.restReminderIntervalMinutes)"
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        let host = speechBubbleHostPanel
        host.allowsKeyFocus = true
        host.makeKeyAndOrderFront(nil)
        host.makeFirstResponder(restTimerField)
    }

    func closeRestTimerDrawer(restoreFocus: Bool) {
        guard restTimerDrawerOpen else { return }
        restTimerDrawerOpen = false
        if !markerInputOpen {
            panel.allowsKeyFocus = false
            bubblePanel.allowsKeyFocus = false
        }
        refreshLayout()
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    func stopActivePetAction() {
        if centerStageChoreographer.isActive {
            dismissCenterStageBreak(snoozeMinutes: nil)
            return
        }
        petStateController.clearOneShot()
        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    func setDockedEdge(_ edge: PetDockedEdge, nudgeInwardOnUndock: Bool = true) {
        if centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: false)
        }
        let target: PetDockedEdge
        if edge != .none && petPref.enabled && activePet?.dockAction(for: edge) != nil {
            target = edge
        } else {
            target = .none
        }

        let previous = dockedEdge
        dockedEdge = target
        petStateController.dockedEdge = target
        UserDefaults.standard.set(target.rawValue, forKey: Self.dockedEdgeDefaultsKey)

        if target != .none {
            roamTargetCenterX = nil
            petStateController.roamDirection = 0
            petStateController.clearOneShot()
            isPointerHoveringCompanion = false
            hoverExitWork?.cancel()
            hoverExitWork = nil
            collapsed = true
            UserDefaults.standard.set(true, forKey: Self.collapsedDefaultsKey)
            if markerInputOpen {
                closeMarkerInput(restoreFocus: false)
            }
            if restTimerDrawerOpen {
                closeRestTimerDrawer(restoreFocus: false)
            }
            if previous != target {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
            }
        } else if previous != .none {
            if nudgeInwardOnUndock, let screen = bestScreen(for: panel.frame) {
                let vis = screen.visibleFrame
                var origin = panel.frame.origin
                if previous == .right {
                    origin.x = max(vis.minX + 16, vis.maxX - panel.frame.width - 52)
                } else if previous == .left {
                    origin.x = min(vis.maxX - panel.frame.width - 16, vis.minX + 52)
                }
                panel.setFrameOrigin(origin)
            }
            // Always sync savedAnchorPoint to the pet's current (post-drag or nudged) screen position
            // before refreshLayout(forceResize: true) so resizeToFit never snaps her back to the old edge.
            savedAnchorPoint = currentPetAnchorOnScreen()
        }

        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
        refreshLayout(forceResize: true)
        saveAnchorAndOrigin()
    }

    func updateAgentActivity(_ activity: PetAgentActivity) {
        let now = ProcessInfo.processInfo.systemUptime
        activeAgentSessionKey = activity.sessionKey
        petStateController.updateAgentActivity(activity, now: now)
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    func startAnimationLoop() {
        let wantHighFPS = centerStageChoreographer.needsHighFrameRate
        if animationTimer != nil && isHighFrameRateLoop == wantHighFPS {
            return
        }
        animationTimer?.invalidate()
        animationTimer = nil
        isHighFrameRateLoop = wantHighFPS
        lastTickUptime = ProcessInfo.processInfo.systemUptime
        lastMouseScreenPoint = NSEvent.mouseLocation
        let interval: TimeInterval = wantHighFPS ? (1.0 / 60.0) : (1.0 / 20.0)
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            self?.tickPetAnimation()
        }
        RunLoop.main.add(timer, forMode: .common)
        animationTimer = timer
    }

    func syncAnimationLoopRate() {
        guard panel.isVisible && petPref.enabled else { return }
        startAnimationLoop()
    }

    func stopAnimationLoop() {
        animationTimer?.invalidate()
        animationTimer = nil
        isHighFrameRateLoop = false
    }

    func tickPetAnimation() {
        guard panel.isVisible, petPref.enabled else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let rawDt = max(0, now - lastTickUptime)
        let dt = min(0.2, rawDt)
        lastTickUptime = now

        let mouse = NSEvent.mouseLocation
        if hypot(mouse.x - lastMouseScreenPoint.x, mouse.y - lastMouseScreenPoint.y) > 1.5 {
            lastMouseScreenPoint = mouse
            lastMouseMoveUptime = now
        }

        // 0. Advance aggressive center-stage rest choreography & break countdown if active
        stepCenterStage(dt: rawDt, now: now)

        // 1. Track hover state cleanly for collapsed pet hover micro-bar (never gets stuck)
        updateHoverState(mouseLocation: mouse)

        // 2. Update Codex V2 16-direction cursor gaze when idle & pointer active (paused when edge-docked or center-stage)
        if petPref.followCursor && dockedEdge == .none && !centerStageChoreographer.isActive && petSpriteView.supportsLookDirections && !isTrackingInteraction && (now - lastMouseMoveUptime) < 3.6 {
            let headInWindow = petSpriteView.convert(petSpriteView.headCenterInView, to: nil)
            let headOnScreen = panel.convertPoint(toScreen: headInWindow)
            petStateController.lookDirectionIndex = PetLookCalculator.directionIndex(
                fromHeadCenter: headOnScreen,
                toCursor: mouse,
                deadzoneRadius: max(30, petPref.size.pointSize.width * 0.36),
                previousIndex: petStateController.lookDirectionIndex
            )
        } else {
            petStateController.lookDirectionIndex = nil
        }

        // 3. Optional gentle autonomous roam when explicitly enabled
        stepAutonomousRoam(dt: dt, now: now)

        // 3.5. Optional spontaneous idle performances (唱跳 / 弹吉他 / 写歌 / 给粉丝写信)
        stepIdlePerformances(now: now)

        // 3.6. Periodic rest reminder timer (reminds user to hydrate & stretch at configured interval)
        stepRestReminder(now: now)

        // 4. Advance sprite frame state machine
        petStateController.recordingState = snapshot.state
        petStateController.hasActiveMailAlert = (activeMailAlert != nil)
        petStateController.isDropTargeted = (activeDropHint != nil)
        let frame = petStateController.step(
            dt: dt,
            now: now,
            supportsLookDirections: petSpriteView.supportsLookDirections
        )
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    func updateHoverState(mouseLocation: NSPoint) {
        guard !isTrackingInteraction else { return }
        if centerStageChoreographer.isActive {
            hoverExitWork?.cancel()
            hoverExitWork = nil
            petSpriteView.isHoveredVisual = false
            if isPointerHoveringCompanion {
                isPointerHoveringCompanion = false
                refreshLayout()
            }
            return
        }

        let overPet: Bool
        if !petStageContainer.isHidden {
            let petWinRect = petSpriteView.convert(petSpriteView.interactiveHitRect.insetBy(dx: -8, dy: -8), to: nil)
            let petScreenRect = panel.convertToScreen(petWinRect)
            overPet = petScreenRect.contains(mouseLocation)
        } else {
            overPet = false
        }

        let overBubble: Bool
        if petPref.enabled && bubblePanel.isVisible && bubblePanel.alphaValue > 0.05 && !dockGlassSurface.isHidden {
            let bubbleWinRect = dockGlassSurface.convert(dockGlassSurface.bounds.insetBy(dx: -8, dy: -8), to: nil)
            let bubbleScreenRect = bubblePanel.convertToScreen(bubbleWinRect)
            overBubble = bubbleScreenRect.contains(mouseLocation)
        } else {
            overBubble = false
        }

        let bubbleHasKeyboardFocus = (markerInputOpen || restTimerDrawerOpen) && speechBubbleHostPanel.isKeyWindow

        petSpriteView.isHoveredVisual = overPet

        let shouldHover = overPet || (isPointerHoveringCompanion && overBubble) || bubbleHasKeyboardFocus || restTimerDrawerOpen
        if shouldHover {
            hoverExitWork?.cancel()
            hoverExitWork = nil
            if !isPointerHoveringCompanion {
                isPointerHoveringCompanion = true
                refreshLayout()
            }
        } else if isPointerHoveringCompanion && hoverExitWork == nil {
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.hoverExitWork = nil
                if self.isPointerHoveringCompanion {
                    self.isPointerHoveringCompanion = false
                    self.refreshLayout()
                }
            }
            hoverExitWork = work
            DispatchQueue.main.asyncAfter(
                deadline: .now() + PetBubbleLayoutCalculator.defaultHoverLingerSeconds,
                execute: work
            )
        }
    }

    func stepAutonomousRoam(dt: TimeInterval, now: TimeInterval) {
        let canRoam = petPref.roamEnabled
            && dockedEdge == .none
            && !centerStageChoreographer.isActive
            && collapsed
            && !isTrackingInteraction
            && !isPointerHoveringCompanion
            && activeMailAlert == nil
            && activeDropHint == nil
            && !restTimerDrawerOpen
            && snapshot.state == .idle
            && !petStateController.agentActivity.isActive
            && !petStateController.hasActiveOneShot

        guard canRoam else {
            if petStateController.roamDirection != 0 {
                petStateController.roamDirection = 0
                roamTargetCenterX = nil
            }
            return
        }

        if let targetX = roamTargetCenterX {
            let currentCenterX = currentPetAnchorOnScreen().x
            let delta = targetX - currentCenterX
            if abs(delta) < 3.0 {
                roamTargetCenterX = nil
                petStateController.roamDirection = 0
                roamNextChangeUptime = now + Double.random(in: 11.0...22.0)
                saveAnchorAndOrigin()
                return
            }
            let speed: CGFloat = 62.0
            let stepX = (delta > 0 ? 1.0 : -1.0) * min(abs(delta), speed * CGFloat(dt))
            petStateController.roamDirection = delta > 0 ? 1 : -1
            var origin = panel.frame.origin
            origin.x += stepX
            panel.setFrameOrigin(origin)
            ensureOnScreen()
            savedAnchorPoint = currentPetAnchorOnScreen()
            if bubblePanel.isVisible {
                positionAndShowBubblePanel(animated: false)
            }
        } else if now >= roamNextChangeUptime {
            if roamNextChangeUptime == 0 {
                roamNextChangeUptime = now + Double.random(in: 8.0...15.0)
                return
            }
            guard let screen = bestScreen(for: panel.frame) else { return }
            let vis = screen.visibleFrame
            let curX = currentPetAnchorOnScreen().x
            let margin: CGFloat = max(80, panel.frame.width * 0.5 + 24)
            let minX = vis.minX + margin
            let maxX = vis.maxX - margin
            guard maxX > minX + 40 else { return }
            let stride = CGFloat.random(in: 80...200) * (Bool.random() ? 1 : -1)
            let nextTarget = min(maxX, max(minX, curX + stride))
            if abs(nextTarget - curX) > 36 {
                roamTargetCenterX = nextTarget
            } else {
                roamNextChangeUptime = now + Double.random(in: 8.0...14.0)
            }
        }
    }

    func stepIdlePerformances(now: TimeInterval) {
        let eligible = activePet?.idleEligibleExtraActions ?? []
        let canPerform = petPref.enabled
            && petPref.idleActionsEnabled
            && !eligible.isEmpty
            && dockedEdge == .none
            && !centerStageChoreographer.isActive
            && collapsed
            && !isTrackingInteraction
            && !isPointerHoveringCompanion
            && activeMailAlert == nil
            && activeDropHint == nil
            && !restTimerDrawerOpen
            && snapshot.state == .idle
            && !petStateController.agentActivity.isActive
            && petStateController.roamDirection == 0
            && !petStateController.hasActiveOneShot

        guard canPerform else { return }

        if nextIdleActionUptime == 0 {
            nextIdleActionUptime = now + Double.random(in: 38.0...65.0)
            return
        }
        guard now >= nextIdleActionUptime else { return }

        let pool = eligible.count > 1
            ? eligible.filter { $0.id != lastIdleActionId }
            : eligible
        if let picked = pool.randomElement() {
            lastIdleActionId = picked.id
            let idleCycles = max(2, picked.defaultCycles / 2)
            petStateController.triggerExtraAction(picked, cycles: idleCycles, now: now)
        }
        nextIdleActionUptime = now + Double.random(in: 55.0...95.0)
    }

    func stepRestReminder(now: TimeInterval) {
        guard petPref.enabled, petPref.restReminderEnabled else { return }
        if centerStageChoreographer.isActive {
            return
        }
        if now - lastRestIdleProbeUptime >= 1.0 {
            lastRestIdleProbeUptime = now
            if let anyInput = CGEventType(rawValue: ~0) {
                let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
                if idle.isFinite && idle >= 0 {
                    cachedUserIdleSeconds = idle
                }
            }
        }
        let canTriggerNow = !isTrackingInteraction
            && activeDropHint == nil
            && snapshot.state != .recording
        if restReminderScheduler.evaluate(
            now: now,
            userIdleSeconds: cachedUserIdleSeconds,
            canTriggerNow: canTriggerNow
        ) {
            triggerRestReminder(isScheduled: true)
        }
        updateRestTimerControlsAppearance(force: false)
    }

    func updateRestTimerControlsAppearance(force: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        let enabled = petPref.restReminderEnabled
        let remSec: Int
        if enabled, let rem = restReminderScheduler.remainingSeconds(now: now) {
            remSec = Int(ceil(rem))
        } else {
            remSec = -1
        }
        if !force && remSec == lastRenderedRestCountdownSecond {
            return
        }
        lastRenderedRestCountdownSecond = remSec

        let accent: NSColor = (petPref.restReminderStyle == .tsundere) ? .silingTsundereRose : .silingRestTeal
        let countdownStr = (remSec >= 0) ? PetRestReminderScheduler.formatCountdown(seconds: TimeInterval(remSec)) : ""

        let tipMode = petPref.restReminderMode == .aggressive
            ? "居中督促（休息 \(petPref.restBreakDurationMinutes) 分钟）"
            : "轻量气泡"
        if enabled && !countdownStr.isEmpty {
            let tip = "休息倒计时剩余 \(countdownStr)（每 \(petPref.restReminderIntervalMinutes) 分钟 · \(petPref.restReminderStyle.label) · \(tipMode)）· 点击打开倒计时设置"
            petQuickRestBtn.configure(
                title: countdownStr,
                symbol: "timer",
                symbolSize: 10.5,
                tooltip: tip,
                style: .softAccent(accent),
                height: 24,
                horizontalPadding: 6
            )
            restTimerBtn.configure(
                title: countdownStr,
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .softAccent(accent),
                height: 26,
                horizontalPadding: 7
            )
            restTimerStatusBadge.stringValue = " ⏱ \(countdownStr) "
            restTimerStatusBadge.textColor = accent
            restTimerStatusBadge.layer?.backgroundColor = accent.withAlphaComponent(0.14).cgColor
            restTimerToggleBtn.title = "暂停"
            restTimerSnoozeBtn.isHidden = false
        } else {
            let tip = "定时休息提醒已关闭 · 点击在悬浮窗设置倒计时"
            petQuickRestBtn.configure(
                title: "",
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 24,
                horizontalPadding: 5
            )
            restTimerBtn.configure(
                title: "休息",
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 26,
                horizontalPadding: 7
            )
            restTimerStatusBadge.stringValue = " ⏱ 已暂停 "
            restTimerStatusBadge.textColor = .secondaryLabelColor
            restTimerStatusBadge.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
            restTimerToggleBtn.title = "开启"
            restTimerSnoozeBtn.isHidden = true
        }
        petQuickRestBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        restTimerBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)

        for (mins, btn) in restTimerPresetBtns {
            let active = enabled && petPref.restReminderIntervalMinutes == mins
            btn.configure(
                title: "\(mins)分",
                tooltip: "立即开始 \(mins) 分钟休息倒计时",
                style: active ? .softAccent(accent) : .ghost,
                height: 22,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        for (style, btn) in restTimerStyleBtns {
            let active = (petPref.restReminderStyle == style)
            let styleTint: NSColor
            switch style {
            case .tsundere: styleTint = .silingTsundereRose
            case .gentle: styleTint = .silingRestTeal
            case .random: styleTint = .systemPurple
            }
            let tip: String
            switch style {
            case .tsundere: tip = "傲娇督促：乐正绫鼓着脸指着你提醒休息"
            case .gentle: tip = "温柔端茶：乐正绫端着热茶温柔提醒休息"
            case .random: tip = "随机轮换：傲娇与温柔两种风格交替登场"
            }
            btn.configure(
                title: style.label,
                tooltip: tip,
                style: active ? .softAccent(styleTint) : .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        for (mode, btn) in restTimerModeBtns {
            let active = (petPref.restReminderMode == mode)
            let modeTint: NSColor = (mode == .aggressive) ? .silingCrimson : .silingRestTeal
            let tip = (mode == .aggressive)
                ? "居中督促：桌宠经动画过渡来到桌面中央执行提醒动作，并展开休息倒计时弹窗"
                : "轻量气泡：桌宠在原位播放动画并弹出提示气泡"
            btn.configure(
                title: mode.label,
                tooltip: tip,
                style: active ? .softAccent(modeTint) : .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        let isAggressive = (petPref.restReminderMode == .aggressive)
        restTimerBreakLabel.isHidden = !isAggressive
        for (mins, btn) in restTimerBreakBtns {
            btn.isHidden = !isAggressive
            let active = isAggressive && (petPref.restBreakDurationMinutes == mins)
            btn.configure(
                title: "\(mins)分",
                tooltip: "设置居中休息弹窗默认倒计时为 \(mins) 分钟",
                style: active ? .softAccent(.silingCrimson) : .ghost,
                height: 21,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        restTimerPreviewBtn.toolTip = isAggressive
            ? "立即试看居中督促过场动画与休息倒计时弹窗"
            : "立即播放当前风格的提醒休息动画"

        restTimerStartBtn.configure(
            title: "开始",
            tooltip: "按输入框分钟数启动或重置休息倒计时",
            style: .softAccent(accent),
            height: 22,
            horizontalPadding: 7
        )
        restTimerToggleBtn.invalidateIntrinsicContentSize()
    }

    func syncStatusBubble(from frame: PetRenderFrame) {
        let shouldShow = petPref.enabled && !frame.statusText.isEmpty && activeDropHint == nil
        let nextText = shouldShow ? frame.statusText : ""
        let nextTone = frame.statusTone
        if nextText == activeStatusBubbleText && nextTone == activeStatusBubbleTone && statusBubbleRow.isHidden == !shouldShow {
            return
        }
        activeStatusBubbleText = nextText
        activeStatusBubbleTone = nextTone

        if shouldShow {
            let dotColor: NSColor
            switch nextTone {
            case .waiting: dotColor = .systemOrange
            case .running: dotColor = .systemPurple
            case .review: dotColor = .systemGreen
            case .failed: dotColor = .systemRed
            case .recording: dotColor = .systemRed
            case .rest: dotColor = .silingRestTeal
            case .restTsundere: dotColor = .silingTsundereRose
            case .neutral: dotColor = .silingCrimson
            }
            statusBubbleDot.layer?.backgroundColor = dotColor.cgColor
            statusBubbleBtn.title = nextText
            switch nextTone {
            case .rest, .restTsundere:
                statusBubbleBtn.toolTip = "点击确认已收到休息提醒并重新开始计时"
            case .neutral:
                statusBubbleBtn.toolTip = "点击关闭当前动作提示"
            default:
                statusBubbleBtn.toolTip = "点击在 Agent 工作台查看详情"
            }
            statusBubbleBtn.invalidateIntrinsicContentSize()
            statusBubbleRow.isHidden = false
        } else {
            statusBubbleRow.isHidden = true
        }
        refreshLayout()
    }
}
