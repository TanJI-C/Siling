import AppKit
import ApplicationServices
import SilingCore

extension AppDelegate {
    // MARK: - Native macOS Application Menu Bar (for WKWebView Editing & Shortcuts)

    func setupApplicationMenuBar() {
        let mainMenu = NSMenu(title: "MainMenu")

        // 1. App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Siling")
        appMenu.addItem(withTitle: "关于 Siling", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let prefsItem = NSMenuItem(title: "Siling 设置…", action: #selector(openPreferencesAction), keyEquivalent: ",")
        prefsItem.target = self
        appMenu.addItem(prefsItem)
        appMenu.addItem(.separator())
        let restartSvcAppItem = NSMenuItem(title: "重启后台服务（API + DSH）", action: #selector(restartBackendMenuAction), keyEquivalent: "")
        restartSvcAppItem.target = self
        appMenu.addItem(restartSvcAppItem)
        let openInBrowserAppItem = NSMenuItem(title: "在默认浏览器中打开当前页", action: #selector(openCurrentInBrowserAction), keyEquivalent: "B")
        openInBrowserAppItem.keyEquivalentModifierMask = [.command, .shift]
        openInBrowserAppItem.target = self
        appMenu.addItem(openInBrowserAppItem)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Siling", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthersItem = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthersItem)
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let quitAppItem = NSMenuItem(title: "退出 Siling", action: #selector(quitAction), keyEquivalent: "q")
        quitAppItem.target = self
        appMenu.addItem(quitAppItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // 2. File / Workspace Menu
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "工作区")
        let wsAgents = NSMenuItem(title: "Agent 工作台", action: #selector(switchToAgentsMenuAction), keyEquivalent: "1")
        wsAgents.target = self
        fileMenu.addItem(wsAgents)
        let wsLibrary = NSMenuItem(title: "Library（研究与知识库）", action: #selector(switchToLibraryMenuAction), keyEquivalent: "2")
        wsLibrary.target = self
        fileMenu.addItem(wsLibrary)
        let wsPersonal = NSMenuItem(title: "个人管家", action: #selector(switchToPersonalMenuAction), keyEquivalent: "3")
        wsPersonal.target = self
        fileMenu.addItem(wsPersonal)
        let wsMail = NSMenuItem(title: "邮件工作台", action: #selector(switchToMailMenuAction), keyEquivalent: "4")
        wsMail.target = self
        fileMenu.addItem(wsMail)
        fileMenu.addItem(.separator())
        let hibernateItem = NSMenuItem(title: "休眠主窗口（释放 WebKit 内存）", action: #selector(hibernateWorkspaceAction), keyEquivalent: "w")
        hibernateItem.keyEquivalentModifierMask = [.command, .option]
        hibernateItem.target = self
        fileMenu.addItem(hibernateItem)
        fileMenu.addItem(withTitle: "关闭窗口（保留后台）", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // 3. Edit Menu (essential for native Cmd+C/V/X/A/Z in WKWebView, Milkdown & CodeMirror)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pastePlainItem = NSMenuItem(title: "粘贴并匹配样式", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "V")
        pastePlainItem.keyEquivalentModifierMask = [.command, .option, .shift]
        editMenu.addItem(pastePlainItem)
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // 4. View Menu
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        let reloadItem = NSMenuItem(title: "刷新页面", action: #selector(reloadWorkspaceAction), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        let forceReloadItem = NSMenuItem(title: "强制重新认证并刷新", action: #selector(forceReloadWorkspaceAction), keyEquivalent: "R")
        forceReloadItem.keyEquivalentModifierMask = [.command, .shift]
        forceReloadItem.target = self
        viewMenu.addItem(forceReloadItem)
        viewMenu.addItem(.separator())
        let zoomInItem = NSMenuItem(title: "放大", action: #selector(zoomInWorkspaceAction), keyEquivalent: "+")
        zoomInItem.target = self
        viewMenu.addItem(zoomInItem)
        let zoomOutItem = NSMenuItem(title: "缩小", action: #selector(zoomOutWorkspaceAction), keyEquivalent: "-")
        zoomOutItem.target = self
        viewMenu.addItem(zoomOutItem)
        let zoomResetItem = NSMenuItem(title: "实际大小", action: #selector(resetZoomWorkspaceAction), keyEquivalent: "0")
        zoomResetItem.target = self
        viewMenu.addItem(zoomResetItem)
        viewMenu.addItem(.separator())
        let fullScreenItem = NSMenuItem(title: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fullScreenItem)
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        // 5. Window Menu
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        let showMainItem = NSMenuItem(title: "显示主工作台窗口", action: #selector(openWorkspaceWindowAction), keyEquivalent: "")
        showMainItem.target = self
        windowMenu.addItem(showMainItem)
        windowMenu.addItem(withTitle: "前置全部窗口", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    // MARK: - Status Bar Menu

    func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "waveform.and.mic", accessibilityDescription: "Library 助手")
                ?? NSImage(systemSymbolName: "scissors", accessibilityDescription: "Library 助手") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "Lib"
            }
            button.toolTip = "Library 桌面悬浮助手（会议双轨录音 + 随手剪藏）"
        }

        let menu = NSMenu()

        statusInfoItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        statusInfoItem.isEnabled = false
        menu.addItem(statusInfoItem)

        menu.addItem(.separator())

        workspaceWindowMenuItem = NSMenuItem(title: "打开 Siling 主窗口", action: #selector(openWorkspaceWindowAction), keyEquivalent: "")
        workspaceWindowMenuItem.target = self
        menu.addItem(workspaceWindowMenuItem)

        let statusPrefsItem = NSMenuItem(title: "Siling 设置…（通用 / 桌宠 / 快捷键 / 服务）", action: #selector(openPreferencesAction), keyEquivalent: ",")
        statusPrefsItem.target = self
        menu.addItem(statusPrefsItem)

        let statusShortcutsItem = NSMenuItem(title: "快捷键管理…", action: #selector(openShortcutsSettingsAction), keyEquivalent: "")
        statusShortcutsItem.target = self
        menu.addItem(statusShortcutsItem)

        let statusRestartItem = NSMenuItem(title: "重启后台服务（API + DSH）", action: #selector(restartBackendMenuAction), keyEquivalent: "")
        statusRestartItem.target = self
        menu.addItem(statusRestartItem)

        menu.addItem(.separator())

        dockToggleItem = NSMenuItem(title: "显示桌面悬浮栏（宠物 + 录音 + 划词）", action: #selector(toggleFloatingDockAction), keyEquivalent: "")
        dockToggleItem.target = self
        menu.addItem(dockToggleItem)

        let petSubmenu = NSMenu(title: "桌面宠物")
        petEnabledMenuItem = NSMenuItem(title: "启用桌面宠物（乐正绫 / Codex 规范）", action: #selector(togglePetEnabledFromMenu), keyEquivalent: "")
        petEnabledMenuItem.target = self
        petSubmenu.addItem(petEnabledMenuItem)

        petFollowCursorMenuItem = NSMenuItem(title: "视线跟随鼠标（16 方向）", action: #selector(togglePetFollowCursorFromMenu), keyEquivalent: "")
        petFollowCursorMenuItem.target = self
        petSubmenu.addItem(petFollowCursorMenuItem)

        petRoamMenuItem = NSMenuItem(title: "桌面自由巡逻", action: #selector(togglePetRoamFromMenu), keyEquivalent: "")
        petRoamMenuItem.target = self
        petSubmenu.addItem(petRoamMenuItem)

        petEdgeSnapMenuItem = NSMenuItem(title: "拖到屏幕边缘自动吸附", action: #selector(togglePetEdgeSnapFromMenu), keyEquivalent: "")
        petEdgeSnapMenuItem.target = self
        petSubmenu.addItem(petEdgeSnapMenuItem)

        petIdleActionsMenuItem = NSMenuItem(title: "空闲偶发趣味动作", action: #selector(togglePetIdleActionsFromMenu), keyEquivalent: "")
        petIdleActionsMenuItem.target = self
        petSubmenu.addItem(petIdleActionsMenuItem)

        let restSubmenu = NSMenu(title: "定时休息提醒")
        petRestReminderMenuItem = NSMenuItem(title: "开启定时休息提醒", action: #selector(togglePetRestReminderFromMenu), keyEquivalent: "")
        petRestReminderMenuItem.target = self
        restSubmenu.addItem(petRestReminderMenuItem)
        let openRestDrawerMenuItem = NSMenuItem(title: "在悬浮窗设置倒计时…", action: #selector(openPetRestDrawerFromMenu), keyEquivalent: "")
        openRestDrawerMenuItem.target = self
        restSubmenu.addItem(openRestDrawerMenuItem)
        restSubmenu.addItem(.separator())
        petRestModeMenuItems.removeAll()
        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let title = (mode == .aggressive)
                ? "模式：居中督促（桌面中央 + 倒计时弹窗）"
                : "模式：轻量气泡（原位动画提示）"
            let it = NSMenuItem(title: title, action: #selector(selectPetRestModeFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mode.rawValue
            restSubmenu.addItem(it)
            petRestModeMenuItems[mode.rawValue] = it
        }
        let breakSubmenu = NSMenu(title: "居中休息时长")
        petRestBreakDurationMenuItems.removeAll()
        for mins in PetRestReminderScheduler.presetBreakDurationMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestBreakDurationMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "休息 \(mins) 分钟\(suffix)", action: #selector(selectPetRestBreakDurationFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            breakSubmenu.addItem(it)
            petRestBreakDurationMenuItems[mins] = it
        }
        let breakRoot = NSMenuItem(title: "居中休息时长", action: nil, keyEquivalent: "")
        breakRoot.submenu = breakSubmenu
        restSubmenu.addItem(breakRoot)

        let aggActionSubmenu = NSMenu(title: "居中提醒动作")
        petRestActionMenuItems.removeAll()
        let autoActionItem = NSMenuItem(title: "跟随提醒风格（傲娇 / 温柔 / 随机）", action: #selector(selectPetRestAggressiveActionFromMenu(_:)), keyEquivalent: "")
        autoActionItem.target = self
        autoActionItem.representedObject = ClipperConfig.defaultPetRestAggressiveAction
        aggActionSubmenu.addItem(autoActionItem)
        petRestActionMenuItems[ClipperConfig.defaultPetRestAggressiveAction] = autoActionItem
        aggActionSubmenu.addItem(.separator())
        for (title, actionId) in [
            ("提醒休息（傲娇）", "rest-reminder-tsundere"),
            ("提醒休息（温柔）", "rest-reminder"),
            ("唱跳", "sing-dance"),
            ("弹吉他", "play-guitar"),
            ("写歌", "write-song"),
            ("给粉丝写信", "write-letter"),
            ("挥手打招呼", "waving"),
            ("开心跳", "jumping"),
        ] {
            let it = NSMenuItem(title: title, action: #selector(selectPetRestAggressiveActionFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = actionId
            aggActionSubmenu.addItem(it)
            petRestActionMenuItems[actionId] = it
        }
        let aggActionRoot = NSMenuItem(title: "居中提醒动作", action: nil, keyEquivalent: "")
        aggActionRoot.submenu = aggActionSubmenu
        restSubmenu.addItem(aggActionRoot)

        restSubmenu.addItem(.separator())
        petRestStyleMenuItems.removeAll()
        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let it = NSMenuItem(title: "风格：\(style.label)", action: #selector(selectPetRestStyleFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = style.rawValue
            restSubmenu.addItem(it)
            petRestStyleMenuItems[style.rawValue] = it
        }
        restSubmenu.addItem(.separator())
        petRestIntervalMenuItems.removeAll()
        for mins in PetRestReminderScheduler.presetIntervalMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestReminderIntervalMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "每隔 \(mins) 分钟\(suffix)", action: #selector(selectPetRestIntervalFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            restSubmenu.addItem(it)
            petRestIntervalMenuItems[mins] = it
        }
        restSubmenu.addItem(.separator())
        let previewAggressiveMenuItem = NSMenuItem(title: "立即试看：居中督促（过场动画 + 倒计时弹窗）", action: #selector(previewPetRestAggressiveFromMenu), keyEquivalent: "")
        previewAggressiveMenuItem.target = self
        restSubmenu.addItem(previewAggressiveMenuItem)
        let previewTsundereMenuItem = NSMenuItem(title: "立即试看：傲娇提醒休息", action: #selector(previewPetRestTsundereFromMenu), keyEquivalent: "")
        previewTsundereMenuItem.target = self
        restSubmenu.addItem(previewTsundereMenuItem)
        let previewGentleMenuItem = NSMenuItem(title: "立即试看：温柔端茶休息", action: #selector(previewPetRestGentleFromMenu), keyEquivalent: "")
        previewGentleMenuItem.target = self
        restSubmenu.addItem(previewGentleMenuItem)
        let resetRestMenuItem = NSMenuItem(title: "重新开始休息计时", action: #selector(resetPetRestReminderFromMenu), keyEquivalent: "")
        resetRestMenuItem.target = self
        restSubmenu.addItem(resetRestMenuItem)
        petRestReminderRootMenuItem = NSMenuItem(title: "定时休息提醒", action: nil, keyEquivalent: "")
        petRestReminderRootMenuItem.submenu = restSubmenu
        petSubmenu.addItem(petRestReminderRootMenuItem)

        petSubmenu.addItem(.separator())
        for (title, actionId) in [
            ("唱跳", "sing-dance"),
            ("弹吉他（释天）", "play-guitar"),
            ("写歌", "write-song"),
            ("给粉丝写信", "write-letter"),
            ("提醒休息（傲娇）", "rest-reminder-tsundere"),
            ("提醒休息（温柔）", "rest-reminder"),
        ] {
            let item = NSMenuItem(title: title, action: #selector(triggerPetExtraActionFromMenu(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = actionId
            petSubmenu.addItem(item)
        }
        petSubmenu.addItem(.separator())
        let dockLeftItem = NSMenuItem(title: "吸附到左边缘", action: #selector(dockPetLeftFromMenu), keyEquivalent: "")
        dockLeftItem.target = self
        petSubmenu.addItem(dockLeftItem)
        let dockRightItem = NSMenuItem(title: "吸附到右边缘", action: #selector(dockPetRightFromMenu), keyEquivalent: "")
        dockRightItem.target = self
        petSubmenu.addItem(dockRightItem)
        let undockItem = NSMenuItem(title: "离开边缘回到桌面", action: #selector(undockPetFromMenu), keyEquivalent: "")
        undockItem.target = self
        petSubmenu.addItem(undockItem)

        petSubmenu.addItem(.separator())
        let waveItem = NSMenuItem(title: "挥手打招呼", action: #selector(triggerPetWaveFromMenu), keyEquivalent: "")
        waveItem.target = self
        petSubmenu.addItem(waveItem)
        let jumpItem = NSMenuItem(title: "开心跳一下", action: #selector(triggerPetJumpFromMenu), keyEquivalent: "")
        jumpItem.target = self
        petSubmenu.addItem(jumpItem)
        let openPetsDirItem = NSMenuItem(title: "打开自定义宠物目录（~/.siling-pets）…", action: #selector(openCustomPetsFolderFromMenu), keyEquivalent: "")
        openPetsDirItem.target = self
        petSubmenu.addItem(openPetsDirItem)

        let petRootItem = NSMenuItem(title: "桌面宠物", action: nil, keyEquivalent: "")
        petRootItem.submenu = petSubmenu
        menu.addItem(petRootItem)

        recordMenuItem = NSMenuItem(title: "开始会议双轨录音", action: #selector(toggleRecordMenuAction), keyEquivalent: "")
        recordMenuItem.target = self
        menu.addItem(recordMenuItem)

        let openMeetingItem = NSMenuItem(title: "打开工作台 · 会议语音页", action: #selector(openMeetingTabMenuAction), keyEquivalent: "")
        openMeetingItem.target = self
        menu.addItem(openMeetingItem)

        mailMenuItem = NSMenuItem(title: "打开工作台 · 邮件", action: #selector(openMailMenuAction), keyEquivalent: "")
        mailMenuItem.target = self
        menu.addItem(mailMenuItem)

        quickChatMenuItem = NSMenuItem(title: "打开随心聊浮窗", action: #selector(openQuickChatMenuAction), keyEquivalent: "")
        quickChatMenuItem.target = self
        menu.addItem(quickChatMenuItem)

        quickNoteMenuItem = NSMenuItem(title: "打开随手记浮窗", action: #selector(openQuickNoteMenuAction), keyEquivalent: "")
        quickNoteMenuItem.target = self
        menu.addItem(quickNoteMenuItem)

        launcherActionMenuItem = NSMenuItem(title: "打开快捷启动器：应用 / 文件 / 剪贴板", action: #selector(openLauncherMenuAction), keyEquivalent: "")
        launcherActionMenuItem.target = self
        menu.addItem(launcherActionMenuItem)

        clipHistActionMenuItem = NSMenuItem(title: "打开剪贴板历史", action: #selector(openClipboardHistoryMenuAction), keyEquivalent: "")
        clipHistActionMenuItem.target = self
        menu.addItem(clipHistActionMenuItem)

        screenshotActionMenuItem = NSMenuItem(title: "截屏直问 / 贴图置顶", action: #selector(captureScreenshotMenuAction), keyEquivalent: "")
        screenshotActionMenuItem.target = self
        menu.addItem(screenshotActionMenuItem)

        pinClipboardActionMenuItem = NSMenuItem(title: "贴图置顶剪贴板最新内容", action: #selector(pinClipboardMenuAction), keyEquivalent: "")
        pinClipboardActionMenuItem.target = self
        menu.addItem(pinClipboardActionMenuItem)

        menu.addItem(.separator())

        summonClipMenuItem = NSMenuItem(title: "打开工作台 · 随手剪藏", action: #selector(summonWorkbenchAction), keyEquivalent: "")
        summonClipMenuItem.target = self
        menu.addItem(summonClipMenuItem)

        clipSelMenuItem = NSMenuItem(title: "静默收集当前划词", action: #selector(clipSelectionAction), keyEquivalent: "")
        clipSelMenuItem.target = self
        menu.addItem(clipSelMenuItem)

        clipBoardMenuItem = NSMenuItem(title: "收集当前剪贴板内容（免权限）", action: #selector(clipClipboardAction), keyEquivalent: "")
        clipBoardMenuItem.target = self
        menu.addItem(clipBoardMenuItem)

        menu.addItem(.separator())

        let modeMenu = NSMenu(title: "唤出方式")
        openNativeModeItem = NSMenuItem(title: "原生 Mac 窗口（系统 WebKit，省内存）", action: #selector(selectNativeMode), keyEquivalent: "")
        openNativeModeItem.target = self
        modeMenu.addItem(openNativeModeItem)
        openWebModeItem = NSMenuItem(title: "默认浏览器 Web 工作台（复用已有标签页）", action: #selector(selectWebMode), keyEquivalent: "")
        openWebModeItem.target = self
        modeMenu.addItem(openWebModeItem)
        openPanelModeItem = NSMenuItem(title: "独立轻量悬浮窗（仅剪藏，可跨全屏）", action: #selector(selectPanelMode), keyEquivalent: "")
        openPanelModeItem.target = self
        modeMenu.addItem(openPanelModeItem)

        let modeRoot = NSMenuItem(title: "唤出方式", action: nil, keyEquivalent: "")
        modeRoot.submenu = modeMenu
        menu.addItem(modeRoot)

        hotkeysMenuItem = NSMenuItem(title: "启用剪藏全局快捷键（⌥S 随心聊 / ⌥C / ⌥X / ⌥V）", action: #selector(toggleHotkeys), keyEquivalent: "")
        hotkeysMenuItem.target = self
        menu.addItem(hotkeysMenuItem)

        launcherEnabledMenuItem = NSMenuItem(title: "启用快捷启动器热键（⌥Space 检索 / ⌥A 剪贴板）", action: #selector(toggleLauncherEnabled), keyEquivalent: "")
        launcherEnabledMenuItem.target = self
        menu.addItem(launcherEnabledMenuItem)

        screenshotHotkeysMenuItem = NSMenuItem(title: "启用截屏与贴图热键（F1 截屏 / F3 贴图）", action: #selector(toggleScreenshotHotkeysEnabled), keyEquivalent: "")
        screenshotHotkeysMenuItem.target = self
        menu.addItem(screenshotHotkeysMenuItem)

        clipboardHistoryMenuItem = NSMenuItem(title: "开启后台剪贴板历史记录", action: #selector(toggleClipboardHistoryEnabled), keyEquivalent: "")
        clipboardHistoryMenuItem.target = self
        menu.addItem(clipboardHistoryMenuItem)

        mailNotifyMenuItem = NSMenuItem(title: "悬浮栏新邮件提醒", action: #selector(toggleMailNotifications), keyEquivalent: "")
        mailNotifyMenuItem.target = self
        menu.addItem(mailNotifyMenuItem)

        followDshMenuItem = NSMenuItem(title: "跟随 DeepSeek Harness 退出（关闭工作台自动退出）", action: #selector(toggleFollowDsh), keyEquivalent: "")
        followDshMenuItem.target = self
        menu.addItem(followDshMenuItem)

        onTopMenuItem = NSMenuItem(title: "独立悬浮窗置顶显示", action: #selector(toggleAlwaysOnTop), keyEquivalent: "")
        onTopMenuItem.target = self
        menu.addItem(onTopMenuItem)

        menu.addItem(.separator())

        let portMenu = NSMenu(title: "连接工作台端口")
        port3081Item = NSMenuItem(title: "3081（主工作台）", action: #selector(selectPort3081), keyEquivalent: "")
        port3081Item.target = self
        portMenu.addItem(port3081Item)
        port3082Item = NSMenuItem(title: "3082（工作树工作台）", action: #selector(selectPort3082), keyEquivalent: "")
        port3082Item.target = self
        portMenu.addItem(port3082Item)

        let portRoot = NSMenuItem(title: "连接工作台端口", action: nil, keyEquivalent: "")
        portRoot.submenu = portMenu
        menu.addItem(portRoot)

        let openPanelNowItem = NSMenuItem(title: "临时打开独立剪藏浮窗", action: #selector(openFloatingPanelAction), keyEquivalent: "")
        openPanelNowItem.target = self
        menu.addItem(openPanelNowItem)

        menu.addItem(.separator())

        permissionMenuItem = NSMenuItem(title: "辅助功能权限检查…", action: #selector(requestAccessibilityPermission), keyEquivalent: "")
        permissionMenuItem.target = self
        menu.addItem(permissionMenuItem)

        resetPermissionMenuItem = NSMenuItem(title: "修复辅助功能失效（清除旧签名缓存并重授权）…", action: #selector(resetAndRequestAccessibilityPermission), keyEquivalent: "")
        resetPermissionMenuItem.target = self
        menu.addItem(resetPermissionMenuItem)

        let revealAppItem = NSMenuItem(title: "在访达中显示 Siling.app", action: #selector(revealAppInFinderAction), keyEquivalent: "")
        revealAppItem.target = self
        menu.addItem(revealAppItem)

        let audioPermItem = NSMenuItem(title: "打开系统音频 / 麦克风权限设置 ↗", action: #selector(openAudioPrivacySettings), keyEquivalent: "")
        audioPermItem.target = self
        menu.addItem(audioPermItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 Siling", action: #selector(quitAction), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        menu.delegate = self
        statusItem.menu = menu
    }

    func logDiagnostic(_ message: String, sync: Bool = false) {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let line = "[\(timestamp)] \(message)\n"
        let writeBlock = {
            // Write under ~/Library/Logs rather than ~/Documents/... so diagnostic logging
            // never triggers a blocking macOS Documents-folder TCC prompt on the main thread.
            let logURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/Siling/siling.log")
            try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard let data = line.data(using: .utf8) else { return }
            let fm = FileManager.default
            if let attrs = try? fm.attributesOfItem(atPath: logURL.path),
               let size = attrs[.size] as? NSNumber,
               size.int64Value >= 1_048_576 {
                let prevURL = logURL.deletingLastPathComponent().appendingPathComponent("siling.log.prev")
                try? fm.removeItem(at: prevURL)
                try? fm.moveItem(at: logURL, to: prevURL)
            }
            if fm.fileExists(atPath: logURL.path),
               let handle = try? FileHandle(forWritingTo: logURL) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                try? data.write(to: logURL)
            }
        }
        if sync {
            diagnosticLogQueue.sync(execute: writeBlock)
        } else {
            diagnosticLogQueue.async(execute: writeBlock)
        }
    }

    func refreshMenuStates() {
        let snap = recorder.snapshot()
        let isRec = snap.state != .idle
        let modeDesc = config.followDshLifecycle ? "跟随工作台退出" : (config.launchAtLogin ? "独立应用 · 开机自启" : "独立桌面应用")
        statusInfoItem.title = isRec
            ? "● 正在会议录音 · 127.0.0.1:\(config.port)"
            : "Siling · 127.0.0.1:\(config.port) · \(modeDesc)"
        workspaceWindowMenuItem?.title = workspaceWindowController.isVisible
            ? "前置 Siling 主窗口"
            : "打开 Siling 主窗口"
        dockToggleItem.state = dockController.isVisible ? .on : .off
        petEnabledMenuItem?.state = config.petEnabled ? .on : .off
        petFollowCursorMenuItem?.state = config.petFollowCursor ? .on : .off
        petRoamMenuItem?.state = config.petRoamEnabled ? .on : .off
        petEdgeSnapMenuItem?.state = config.petEdgeSnapEnabled ? .on : .off
        petIdleActionsMenuItem?.state = config.petIdleActionsEnabled ? .on : .off
        petRestReminderMenuItem?.state = config.petRestReminderEnabled ? .on : .off
        petRestReminderRootMenuItem?.title = config.petRestReminderEnabled
            ? "定时休息提醒（每 \(config.petRestReminderIntervalMinutes) 分钟 · \(PetRestReminderMode.parse(config.petRestReminderMode).shortLabel)）"
            : "定时休息提醒（已关闭）"
        for (mins, item) in petRestIntervalMenuItems {
            item.state = (config.petRestReminderEnabled && config.petRestReminderIntervalMinutes == mins) ? .on : .off
        }
        for (rawStyle, item) in petRestStyleMenuItems {
            item.state = (config.petRestReminderStyle == rawStyle) ? .on : .off
        }
        for (rawMode, item) in petRestModeMenuItems {
            item.state = (config.petRestReminderMode == rawMode) ? .on : .off
        }
        for (mins, item) in petRestBreakDurationMenuItems {
            item.state = (config.petRestBreakDurationMinutes == mins) ? .on : .off
        }
        let normAggAction = ClipperConfig.normalizeRestAggressiveAction(config.petRestAggressiveAction)
        for (rawAct, item) in petRestActionMenuItems {
            item.state = (normAggAction == rawAct) ? .on : .off
        }
        recordMenuItem.title = isRec ? "■ 停止当前会议录音" : "● 开始会议双轨录音"
        mailMenuItem?.title = mailUnreadCount > 0 ? "打开工作台 · 邮件（\(mailUnreadCount) 封未读）" : "打开工作台 · 邮件"
        openNativeModeItem?.state = config.openMode == "native" ? .on : .off
        openWebModeItem.state = config.openMode == "web" ? .on : .off
        openPanelModeItem.state = config.openMode == "panel" ? .on : .off
        hotkeysMenuItem.state = config.hotkeysEnabled ? .on : .off
        launcherEnabledMenuItem?.state = config.launcherEnabled ? .on : .off
        screenshotHotkeysMenuItem?.state = config.screenshotHotkeysEnabled ? .on : .off
        let fmtHint: (HotKeyActionID, String) -> String = { [config] id, base in
            let hint = config!.hotKeyHint(for: id)
            return hint.isEmpty ? base : "\(base)（\(hint)）"
        }
        quickChatMenuItem?.title = fmtHint(.quickChatWithSelection, "打开随心聊浮窗")
        quickNoteMenuItem?.title = fmtHint(.toggleQuickNote, "打开随手记浮窗")
        launcherActionMenuItem?.title = fmtHint(.toggleLauncher, "打开快捷启动器：应用 / 文件 / 剪贴板")
        clipHistActionMenuItem?.title = fmtHint(.openClipboardHistory, "打开剪贴板历史")
        screenshotActionMenuItem?.title = fmtHint(.captureScreenshot, "截屏直问 / 贴图置顶")
        pinClipboardActionMenuItem?.title = fmtHint(.pinClipboardImage, "贴图置顶剪贴板最新内容")
        summonClipMenuItem?.title = fmtHint(.summonWorkbench, "打开工作台 · 随手剪藏")
        clipSelMenuItem?.title = fmtHint(.clipSelection, "静默收集当前划词")
        let clipBoardHint = config.hotKeyHint(for: .clipClipboard)
        clipBoardMenuItem?.title = clipBoardHint.isEmpty ? "收集当前剪贴板内容（免权限）" : "收集当前剪贴板内容（\(clipBoardHint)，免权限）"
        hotkeysMenuItem.title = "启用剪藏全局快捷键"
        launcherEnabledMenuItem?.title = "启用快捷启动器全局热键"
        screenshotHotkeysMenuItem?.title = "启用截屏与贴图全局热键"
        clipboardHistoryMenuItem?.state = config.clipboardHistoryEnabled ? .on : .off
        mailNotifyMenuItem?.state = config.mailNotificationsEnabled ? .on : .off
        followDshMenuItem.state = config.followDshLifecycle ? .on : .off
        onTopMenuItem.state = config.alwaysOnTop ? .on : .off
        port3081Item.state = config.port == 3081 ? .on : .off
        port3082Item.state = config.port == 3082 ? .on : .off

        let trusted = AXIsProcessTrusted()
        lastKnownAccessibilityTrusted = trusted
        if let button = statusItem?.button {
            if isRec {
                button.title = " ●"
            } else if mailUnreadCount > 0 {
                button.title = mailUnreadCount > 99 ? " 99+" : " \(mailUnreadCount)"
            } else {
                button.title = ""
            }
        }
        permissionMenuItem.title = trusted
            ? "辅助功能权限：已授权 ✓（一键划词可用）"
            : "打开「辅助功能」设置勾选 Siling（解锁一键划词）↗"
        resetPermissionMenuItem?.isHidden = trusted
    }

    func persistConfig() {
        client.updateConfig(config)
        try? config.save()
        refreshMenuStates()
    }

    // MARK: - Menu Actions

    @objc func toggleFloatingDockAction() {
        if dockController.isVisible {
            dockController.hide()
            config.showFloatingDock = false
        } else {
            dockController.show()
            config.showFloatingDock = true
        }
        persistConfig()
    }

    @objc func togglePetEnabledFromMenu() {
        config.petEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig(), catalog: discoverPetCatalog())
        persistConfig()
        toast.show(config.petEnabled ? "✓ 已开启桌面宠物" : "已切换为极简悬浮胶囊")
    }

    @objc func togglePetFollowCursorFromMenu() {
        config.petFollowCursor.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc func togglePetRoamFromMenu() {
        config.petRoamEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc func togglePetEdgeSnapFromMenu() {
        config.petEdgeSnapEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc func togglePetIdleActionsFromMenu() {
        config.petIdleActionsEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc func togglePetRestReminderFromMenu() {
        config.petRestReminderEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show(
            config.petRestReminderEnabled
                ? "✓ 已开启休息提醒（每 \(config.petRestReminderIntervalMinutes) 分钟）"
                : "已关闭定时休息提醒"
        )
    }

    @objc func selectPetRestIntervalFromMenu(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        config.petRestReminderEnabled = true
        config.petRestReminderIntervalMinutes = ClipperConfig.clampRestReminderIntervalMinutes(mins)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已设为每 \(config.petRestReminderIntervalMinutes) 分钟提醒休息")
    }

    @objc func previewPetRestReminderFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false)
    }

    @objc func previewPetRestAggressiveFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, modeOverride: .aggressive)
    }

    @objc func selectPetRestModeFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestReminderMode = ClipperConfig.normalizeRestReminderMode(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        let parsed = PetRestReminderMode.parse(config.petRestReminderMode)
        toast.show("✓ 已切换休息提醒模式：\(parsed.label)")
    }

    @objc func selectPetRestBreakDurationFromMenu(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        config.petRestBreakDurationMinutes = ClipperConfig.clampRestBreakDurationMinutes(mins)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已设居中休息倒计时为 \(config.petRestBreakDurationMinutes) 分钟")
    }

    @objc func selectPetRestAggressiveActionFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已更新居中提醒动作：\(sender.title)")
    }

    @objc func previewPetRestTsundereFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, styleOverride: .tsundere)
    }

    @objc func previewPetRestGentleFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, styleOverride: .gentle)
    }

    @objc func openPetRestDrawerFromMenu() {
        dockController.openRestTimerDrawer()
    }

    @objc func selectPetRestStyleFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestReminderStyle = ClipperConfig.normalizeRestReminderStyle(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已切换休息提醒风格：\(PetRestReminderStyle.parse(config.petRestReminderStyle).label)")
    }

    @objc func resetPetRestReminderFromMenu() {
        dockController.resetRestReminderTimer()
        toast.show("✓ 已重新开始休息提醒计时（\(config.petRestReminderIntervalMinutes) 分钟）")
    }

    @objc func triggerPetExtraActionFromMenu(_ sender: NSMenuItem) {
        guard let actionId = sender.representedObject as? String, !actionId.isEmpty else { return }
        if !dockController.isVisible {
            dockController.show()
        }
        _ = dockController.triggerExtraAction(id: actionId)
    }

    @objc func dockPetLeftFromMenu() {
        if !dockController.isVisible { dockController.show() }
        dockController.setDockedEdge(.left)
    }

    @objc func dockPetRightFromMenu() {
        if !dockController.isVisible { dockController.show() }
        dockController.setDockedEdge(.right)
    }

    @objc func undockPetFromMenu() {
        dockController.setDockedEdge(.none)
    }

    @objc func triggerPetWaveFromMenu() {
        dockController.triggerPetReaction(.waving, cycles: 2)
    }

    @objc func triggerPetJumpFromMenu() {
        dockController.triggerPetReaction(.jumping, cycles: 2)
    }

    @objc func openCustomPetsFolderFromMenu() {
        openCustomPetsFolder()
    }

    @objc func toggleRecordMenuAction() {
        if recorder.snapshot().state == .idle {
            startRecordingFromDock(mode: .dual)
        } else {
            stopRecordingFromDock()
        }
    }

    @objc func openMeetingTabMenuAction() { summonMeetingTab() }
    @objc func openMailMenuAction() { summonMailWorkspace(threadId: latestUnreadMail?.threadId ?? "") }
    @objc func openQuickChatMenuAction() { openQuickChatFromDock() }
    @objc func openQuickNoteMenuAction() { openQuickNoteFromTrigger() }
    @objc func openLauncherMenuAction() { openQuickLauncher(tab: .all, source: .menu) }
    @objc func openClipboardHistoryMenuAction() { openQuickLauncher(tab: .clipboard, source: .menu) }
    @objc func captureScreenshotMenuAction() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            self?.startScreenshotCapture()
        }
    }
    @objc func pinClipboardMenuAction() { pinClipboardImageAction() }
    @objc func openShortcutsSettingsAction() {
        workspaceWindowController.openUnifiedSettings(tab: "shortcuts")
    }

    @objc func summonWorkbenchAction() { summonWorkbench() }
    @objc func clipSelectionAction() { captureSelectionAndSend() }
    @objc func clipClipboardAction() { captureClipboardNow() }

    @objc func openPreferencesAction() {
        workspaceWindowController.openUnifiedSettings(tab: "general")
    }

    @objc func restartBackendMenuAction() {
        restartBackendServices(completion: nil)
    }

    func openLauncherLogAction() {
        let logURL = LocalStackManager.launcherLogURL
        if FileManager.default.fileExists(atPath: logURL.path) {
            NSWorkspace.shared.open(logURL)
        } else {
            let dir = logURL.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            NSWorkspace.shared.open(dir)
        }
    }

    func restartBackendServices(completion: (() -> Void)?) {
        if recorder.snapshot().state != .idle {
            toast.show("当前正在会议录音中，请先停止录音后再重启后台服务", duration: 3.0)
            completion?()
            return
        }
        let cfg = config!
        toast.show("正在重启本地 API 与工作台后端…", duration: 2.8)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            LocalStackManager.stopBackendServices(config: cfg, stopApi: true)
            let result = LocalStackManager.runBackendLauncher(config: cfg, restartDsh: false)
            DispatchQueue.main.async {
                guard let self else {
                    completion?()
                    return
                }
                self.client.clearCookies()
                self.boundDshPid = self.config.discoverDshPid()
                self.missedHealthChecks = 0
                if result.exitCode == 0 {
                    self.everObservedWorkspaceAlive = true
                    if self.workspaceWindowController.isVisible {
                        self.workspaceWindowController.reload(forceReauth: true)
                    }
                    self.panelController.reload()
                    self.quickChatController.reload()
                    self.quickNoteController.reload()
                    Task { [weak self] in
                        await self?.refreshMailBadgeFromServer()
                        await self?.refreshAgentActivityFromServer()
                    }
                    self.toast.show("✓ 本地后端服务已重启并重新连接", duration: 2.6)
                } else {
                    self.toast.show("后台重启失败（退出码 \(result.exitCode)），可在偏好设置查看日志", duration: 3.6)
                }
                self.settingsWindowController?.refreshServiceStatus()
                completion?()
            }
        }
    }

    func stopBackendServicesManually(completion: (() -> Void)?) {
        if recorder.snapshot().state != .idle {
            toast.show("当前正在会议录音中，请先停止录音后再停止后台服务", duration: 3.0)
            completion?()
            return
        }
        let cfg = config!
        toast.show("正在停止本地 API 与工作台后端…", duration: 2.2)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            LocalStackManager.stopBackendServices(config: cfg, stopApi: true)
            DispatchQueue.main.async {
                guard let self else {
                    completion?()
                    return
                }
                self.client.clearCookies()
                self.boundDshPid = nil
                self.toast.show("✓ 已停止本地 API 与工作台后端", duration: 2.4)
                self.settingsWindowController?.refreshServiceStatus()
                completion?()
            }
        }
    }

    @objc func openWorkspaceWindowAction() {
        workspaceWindowController.show()
    }

    @objc func hibernateWorkspaceAction() {
        workspaceWindowController.hibernateAndHide()
    }

    @objc func openCurrentInBrowserAction() {
        workspaceWindowController.openCurrentInDefaultBrowser()
    }

    @objc func switchToAgentsMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=agents")
    }

    @objc func switchToLibraryMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=library")
    }

    @objc func switchToPersonalMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=personal")
    }

    @objc func switchToMailMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=mail")
    }

    @objc func reloadWorkspaceAction() {
        workspaceWindowController.reload(forceReauth: false)
    }

    @objc func forceReloadWorkspaceAction() {
        workspaceWindowController.reload(forceReauth: true)
    }

    @objc func zoomInWorkspaceAction() {
        workspaceWindowController.zoomIn()
    }

    @objc func zoomOutWorkspaceAction() {
        workspaceWindowController.zoomOut()
    }

    @objc func resetZoomWorkspaceAction() {
        workspaceWindowController.resetZoom()
    }

    @objc func selectNativeMode() {
        config.openMode = "native"
        syncActivationPolicy()
        persistConfig()
        workspaceWindowController.show()
        toast.show("已切换：原生 Mac 窗口模式（WebKit）")
    }

    @objc func selectWebMode() {
        config.openMode = "web"
        syncActivationPolicy()
        persistConfig()
        toast.show("已切换：唤出默认浏览器 Web 工作台")
    }

    @objc func selectPanelMode() {
        config.openMode = "panel"
        syncActivationPolicy()
        persistConfig()
        toast.show("已切换：唤出独立悬浮窗")
    }

    @objc func openFloatingPanelAction() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        panelController.show(returningFocusTo: frontApp)
    }

    func reconfigureHotKeys() {
        hotKeyManager.configure(
            clipHotkeysEnabled: config.hotkeysEnabled,
            launcherHotkeysEnabled: config.launcherEnabled,
            screenshotHotkeysEnabled: config.screenshotHotkeysEnabled,
            customBindings: config.hotkeyBindings
        )
    }

    @objc func toggleHotkeys() {
        config.hotkeysEnabled.toggle()
        reconfigureHotKeys()
        if config.hotkeysEnabled {
            toast.show("已启用剪藏全局快捷键")
        } else {
            toast.show("已暂停剪藏全局快捷键（仍可通过悬浮栏按钮操作）")
        }
        persistConfig()
    }

    @objc func toggleLauncherEnabled() {
        config.launcherEnabled.toggle()
        reconfigureHotKeys()
        toast.show(config.launcherEnabled ? "已启用快捷启动器全局热键" : "已暂停快捷启动器全局热键（仍可从悬浮栏与菜单打开）")
        persistConfig()
    }

    @objc func toggleScreenshotHotkeysEnabled() {
        config.screenshotHotkeysEnabled.toggle()
        reconfigureHotKeys()
        toast.show(config.screenshotHotkeysEnabled ? "已启用截屏与贴图全局热键" : "已暂停截屏与贴图全局热键")
        persistConfig()
    }

    @objc func toggleClipboardHistoryEnabled() {
        config.clipboardHistoryEnabled.toggle()
        if config.clipboardHistoryEnabled {
            clipboardMonitor.start()
            toast.show("已开启后台剪贴板历史记录")
        } else {
            clipboardMonitor.stop()
            toast.show("已暂停后台剪贴板历史记录")
        }
        persistConfig()
    }

    @objc func toggleMailNotifications() {
        config.mailNotificationsEnabled.toggle()
        if !config.mailNotificationsEnabled {
            dockController.dismissMailAlert()
            toast.show("已暂停桌面悬浮栏新邮件弹窗提醒（仍保留未读角标）")
        } else {
            toast.show("已开启桌面悬浮栏新邮件提醒")
        }
        persistConfig()
    }

    @objc func toggleFollowDsh() {
        config.followDshLifecycle.toggle()
        config.autoStartWorkspace = !config.followDshLifecycle
        missedHealthChecks = 0
        persistConfig()
        toast.show(config.followDshLifecycle ? "已开启：关闭 DeepSeek Harness 时自动退出" : "已切换为独立常驻模式")
    }

    @objc func toggleAlwaysOnTop() {
        config.alwaysOnTop.toggle()
        panelController.applyAlwaysOnTop(config.alwaysOnTop)
        persistConfig()
    }

    @objc func selectPort3081() {
        config.port = 3081
        boundDshPid = config.discoverDshPid()
        missedHealthChecks = 0
        persistConfig()
        if workspaceWindowController.isVisible {
            workspaceWindowController.reload(forceReauth: true)
        }
        panelController.reload()
        quickChatController.reload()
        quickNoteController.reload()
        Task { [weak self] in await self?.refreshMailBadgeFromServer() }
        toast.show("已切换至主工作台端口 3081")
    }

    @objc func selectPort3082() {
        config.port = 3082
        boundDshPid = config.discoverDshPid()
        missedHealthChecks = 0
        persistConfig()
        if workspaceWindowController.isVisible {
            workspaceWindowController.reload(forceReauth: true)
        }
        panelController.reload()
        quickChatController.reload()
        quickNoteController.reload()
        Task { [weak self] in await self?.refreshMailBadgeFromServer() }
        toast.show("已切换至工作树端口 3082")
    }

    @objc func requestAccessibilityPermission() {
        if AXIsProcessTrusted() {
            refreshMenuStates()
            toast.show("辅助功能权限已授权 ✓（\(hotKeyManager.statusDescription)）")
        } else {
            hotKeyManager.ensurePermissionMonitoring()
            hasPromptedAccessibilityThisSession = true
            promptAccessibilityIfNeeded()
            openAccessibilityPrivacySettings()
        }
    }

    @objc func resetAndRequestAccessibilityPermission() {
        performResetAndReauthorizeAccessibility()
    }

    @objc func revealAppInFinderAction() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    @objc func openAudioPrivacySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc func quitAction() {
        NSApp.terminate(nil)
    }
}

extension NSPanel {
    /// Routes standard editing shortcuts (⌘A/C/V/X/Z/⇧⌘Z) down the key panel's responder chain
    /// so non-activating utility panels keep editing & clipboard shortcuts working while Siling stays inactive.
    func handleStandardEditKeyEquivalent(_ event: NSEvent) -> Bool {
        guard !NSApp.isActive else { return false }
        if let inputClient = firstResponder as? NSTextInputClient, inputClient.hasMarkedText() {
            return false
        }
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let chars = (event.charactersIgnoringModifiers ?? "").lowercased()
        let action: Selector?
        if mods == .command {
            switch chars {
            case "a": action = #selector(NSResponder.selectAll(_:))
            case "c": action = #selector(NSText.copy(_:))
            case "v": action = #selector(NSText.paste(_:))
            case "x": action = #selector(NSText.cut(_:))
            case "z": action = Selector(("undo:"))
            default: action = nil
            }
        } else if mods == [.command, .shift], chars == "z" {
            action = Selector(("redo:"))
        } else {
            action = nil
        }
        guard let action else { return false }
        if let responder = firstResponder, responder.tryToPerform(action, with: nil) {
            return true
        }
        return NSApp.sendAction(action, to: nil, from: self)
    }
}

extension NSApplication {
    /// Activates temporarily for a system modal dialog (`NSSavePanel` / `NSAlert`) triggered from a utility feature
    /// while pushing any visible on-Space normal windows (e.g. the main workspace window) back down and restoring
    /// focus to the previously frontmost external app on dismissal.
    func withModalActivationKeepingBackgroundWindowsDown<T>(
        shouldRestoreFocus: (T) -> Bool = { _ in true },
        _ body: () -> T
    ) -> T {
        let wasActive = isActive
        let previousApp: NSRunningApplication?
        let backgroundNormalWindows: [NSWindow]
        if !wasActive {
            let front = NSWorkspace.shared.frontmostApplication
            previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
            backgroundNormalWindows = windows.filter { win in
                win.isVisible && !win.isMiniaturized && win.level == .normal && !(win is NSPanel) && win.isOnActiveSpace
            }
        } else {
            previousApp = nil
            backgroundNormalWindows = []
        }

        var modalActive = true
        let pushBack = {
            guard modalActive else { return }
            for win in backgroundNormalWindows where win.isVisible && !win.isMiniaturized {
                win.orderBack(nil)
            }
        }

        if !wasActive {
            activate(ignoringOtherApps: true)
            pushBack()
            CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
                pushBack()
            }
            CFRunLoopWakeUp(CFRunLoopGetMain())
        }

        let result = body()
        modalActive = false

        if !wasActive, shouldRestoreFocus(result), let prev = previousApp, !prev.isTerminated {
            for win in backgroundNormalWindows where win.isVisible && !win.isMiniaturized {
                win.orderBack(nil)
            }
            if #available(macOS 14.0, *) {
                yieldActivation(to: prev)
            }
            prev.activate()
        }
        return result
    }
}

extension AppDelegate: NSMenuDelegate {
    func menuWillOpen(_ menu: NSMenu) {
        refreshMenuStates()
    }
}
