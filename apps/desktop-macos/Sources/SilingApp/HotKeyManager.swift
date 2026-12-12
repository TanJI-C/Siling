import AppKit
import ApplicationServices
import Carbon
import Foundation
import SilingCore

enum HotKeyAction {
    case clipSelection           // ⌥C（Option + C）：静默收集当前划词
    case summonWorkbench         // ⌥X（Option + X）或授权后 ⌘X×2：唤出 Web 工作台
    case clipClipboard           // ⌥V（Option + V）：零权限直接收集当前剪贴板
    case quickChatWithSelection  // ⌥S（Option + S）：唤出随心聊并附带当前划词
    case toggleLauncher          // ⌥Space（Option + Space）：唤出/收起 Siling 快捷启动器
    case openClipboardHistory    // ⌥A（Option + A）：直达剪贴板历史
    case captureScreenshot       // F1：低延迟框选截屏（自动识别窗口/UI/视觉区块框）
    case pinClipboardImage       // F3：从剪贴板最新一条贴图置顶（截屏编辑态按 F3 直接贴出当前选区）
}

/// Global shortcut manager combining zero-permission Carbon hotkeys
/// (`F1`, `F3`, `⌥C`, `⌥X`, `⌥V`, `⌥S`, `⌥Space`, `⌥A`)
/// with optional `⌘X × 2` double-tap detection when Accessibility permission is granted.
final class HotKeyManager {
    private static let carbonSignature: OSType = 0x4C51434C // 'LQCL'
    private static let carbonOptionCID: UInt32 = 1
    private static let carbonOptionXID: UInt32 = 2
    private static let carbonOptionVID: UInt32 = 3
    private static let carbonOptionSID: UInt32 = 4
    private static let carbonOptionSpaceID: UInt32 = 5
    private static let carbonOptionAID: UInt32 = 6
    private static let carbonF1ID: UInt32 = 7
    private static let carbonF3ID: UInt32 = 8

    private let detector: DoubleTapDetector
    private let onAction: (HotKeyAction) -> Void
    private let onStatusChange: ((Bool, String) -> Void)?

    private var carbonHandler: EventHandlerRef?
    private var carbonHotKeyRefs: [EventHotKeyRef] = []
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var permissionRetryTimer: Timer?
    private var clipHotkeysEnabled = false
    private var launcherHotkeysEnabled = false
    private var screenshotHotkeysEnabled = false
    private var wasTrusted = false

    private var anyEnabled: Bool { clipHotkeysEnabled || launcherHotkeysEnabled || screenshotHotkeysEnabled }
    var isTapActive: Bool { eventTap != nil }
    var isCarbonActive: Bool { !carbonHotKeyRefs.isEmpty }

    var statusDescription: String {
        guard anyEnabled else { return "已暂停" }
        var parts: [String] = []
        if screenshotHotkeysEnabled {
            parts.append("F1 截屏 · F3 贴图")
        }
        if launcherHotkeysEnabled {
            parts.append("⌥Space 启动器 · ⌥A 剪贴板历史")
        }
        if clipHotkeysEnabled {
            if AXIsProcessTrusted() {
                parts.append(isTapActive ? "⌥C 划词 · ⌥S 随心聊 · ⌥X / ⌘X×2 工作台 · ⌥V 剪贴板" : "⌥C · ⌥S · ⌥X · ⌥V")
            } else {
                parts.append("⌥S / ⌥X / ⌥V 零权限可用（⌥C 划词与自动粘贴需辅助功能）")
            }
        }
        return parts.joined(separator: "；")
    }

    init(
        thresholdMs: Int = 420,
        onStatusChange: ((Bool, String) -> Void)? = nil,
        onAction: @escaping (HotKeyAction) -> Void
    ) {
        self.detector = DoubleTapDetector(thresholdMs: thresholdMs)
        self.onStatusChange = onStatusChange
        self.onAction = onAction
        installCarbonHandler()
    }

    deinit {
        stop()
        if let h = carbonHandler {
            RemoveEventHandler(h)
        }
    }

    func configure(
        clipHotkeysEnabled: Bool,
        launcherHotkeysEnabled: Bool,
        screenshotHotkeysEnabled: Bool = true
    ) {
        self.clipHotkeysEnabled = clipHotkeysEnabled
        self.launcherHotkeysEnabled = launcherHotkeysEnabled
        self.screenshotHotkeysEnabled = screenshotHotkeysEnabled
        wasTrusted = AXIsProcessTrusted()
        detector.reset()
        registerCarbonDefaults()
        if clipHotkeysEnabled {
            let ok = installTapIfPossible()
            if !ok || !wasTrusted {
                schedulePermissionRetry()
            }
        } else {
            teardownTap()
            if !launcherHotkeysEnabled && !screenshotHotkeysEnabled {
                permissionRetryTimer?.invalidate()
                permissionRetryTimer = nil
            }
        }
        onStatusChange?(anyEnabled && (wasTrusted || isCarbonActive), statusDescription)
    }

    func start() {
        configure(
            clipHotkeysEnabled: true,
            launcherHotkeysEnabled: launcherHotkeysEnabled,
            screenshotHotkeysEnabled: screenshotHotkeysEnabled
        )
    }

    func ensurePermissionMonitoring() {
        if AXIsProcessTrusted() {
            if clipHotkeysEnabled { _ = installTapIfPossible() }
            if !wasTrusted {
                wasTrusted = true
                onStatusChange?(true, statusDescription)
            }
            return
        }
        wasTrusted = false
        if permissionRetryTimer == nil {
            schedulePermissionRetry()
        }
    }

    func stop() {
        clipHotkeysEnabled = false
        launcherHotkeysEnabled = false
        screenshotHotkeysEnabled = false
        permissionRetryTimer?.invalidate()
        permissionRetryTimer = nil
        detector.reset()
        unregisterCarbonAll()
        teardownTap()
        onStatusChange?(false, "已暂停")
    }

    // MARK: - Zero-Permission Carbon Global HotKeys (⌥C / ⌥X / ⌥V / ⌥S)

    private func installCarbonHandler() {
        var spec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let userData = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return noErr }
                var hotKeyID = EventHotKeyID()
                let status = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hotKeyID
                )
                guard status == noErr,
                      hotKeyID.signature == HotKeyManager.carbonSignature else {
                    return noErr
                }
                let manager = Unmanaged<HotKeyManager>.fromOpaque(userData).takeUnretainedValue()
                let action: HotKeyAction?
                switch hotKeyID.id {
                case HotKeyManager.carbonOptionCID: action = .clipSelection
                case HotKeyManager.carbonOptionXID: action = .summonWorkbench
                case HotKeyManager.carbonOptionVID: action = .clipClipboard
                case HotKeyManager.carbonOptionSID: action = .quickChatWithSelection
                case HotKeyManager.carbonOptionSpaceID: action = .toggleLauncher
                case HotKeyManager.carbonOptionAID: action = .openClipboardHistory
                case HotKeyManager.carbonF1ID: action = .captureScreenshot
                case HotKeyManager.carbonF3ID: action = .pinClipboardImage
                default: action = nil
                }
                if let action {
                    DispatchQueue.main.async {
                        let allowed: Bool
                        switch action {
                        case .toggleLauncher, .openClipboardHistory:
                            allowed = manager.launcherHotkeysEnabled
                        case .captureScreenshot, .pinClipboardImage:
                            allowed = manager.screenshotHotkeysEnabled
                        case .clipSelection, .summonWorkbench, .clipClipboard, .quickChatWithSelection:
                            allowed = manager.clipHotkeysEnabled
                        }
                        if allowed {
                            manager.onAction(action)
                        }
                    }
                }
                return noErr
            },
            1,
            &spec,
            userData,
            &carbonHandler
        )
    }

    private func registerCarbonDefaults() {
        unregisterCarbonAll()
        let opt = UInt32(optionKey)
        if clipHotkeysEnabled {
            registerCarbon(id: Self.carbonOptionCID, keyCode: UInt32(kVK_ANSI_C), modifiers: opt)
            registerCarbon(id: Self.carbonOptionXID, keyCode: UInt32(kVK_ANSI_X), modifiers: opt)
            registerCarbon(id: Self.carbonOptionVID, keyCode: UInt32(kVK_ANSI_V), modifiers: opt)
            registerCarbon(id: Self.carbonOptionSID, keyCode: UInt32(kVK_ANSI_S), modifiers: opt)
        }
        if launcherHotkeysEnabled {
            registerCarbon(id: Self.carbonOptionSpaceID, keyCode: UInt32(kVK_Space), modifiers: opt)
            registerCarbon(id: Self.carbonOptionAID, keyCode: UInt32(kVK_ANSI_A), modifiers: opt)
        }
        if screenshotHotkeysEnabled {
            registerCarbon(id: Self.carbonF1ID, keyCode: UInt32(kVK_F1), modifiers: 0)
            registerCarbon(id: Self.carbonF3ID, keyCode: UInt32(kVK_F3), modifiers: 0)
        }
    }

    private func registerCarbon(id: UInt32, keyCode: UInt32, modifiers: UInt32) {
        let hotKeyID = EventHotKeyID(signature: Self.carbonSignature, id: id)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &ref)
        if status == noErr, let ref {
            carbonHotKeyRefs.append(ref)
        }
    }

    private func unregisterCarbonAll() {
        for ref in carbonHotKeyRefs {
            UnregisterEventHotKey(ref)
        }
        carbonHotKeyRefs.removeAll()
    }

    // MARK: - Optional CGEventTap (enables ⌘X × 2 when Accessibility is granted)

    private func schedulePermissionRetry() {
        permissionRetryTimer?.invalidate()
        permissionRetryTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] timer in
            guard let self else {
                timer.invalidate()
                return
            }
            let trustedNow = AXIsProcessTrusted()
            if trustedNow {
                let tapReady = self.clipHotkeysEnabled ? self.installTapIfPossible() : true
                if !self.wasTrusted || tapReady {
                    self.wasTrusted = true
                    if tapReady {
                        timer.invalidate()
                        self.permissionRetryTimer = nil
                    }
                    self.onStatusChange?(true, self.statusDescription)
                }
            } else {
                self.wasTrusted = false
            }
        }
    }

    @discardableResult
    func installTapIfPossible() -> Bool {
        if eventTap != nil { return true }
        guard AXIsProcessTrusted() else { return false }

        let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo -> Unmanaged<CGEvent>? in
                guard let userInfo else { return Unmanaged.passUnretained(event) }
                let manager = Unmanaged<HotKeyManager>.fromOpaque(userInfo).takeUnretainedValue()
                return manager.handleTapEvent(type: type, event: event)
            },
            userInfo: userInfo
        ) else {
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.eventTap = tap
        self.runLoopSource = source
        return true
    }

    private func teardownTap() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
        eventTap = nil
        runLoopSource = nil
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = eventTap, clipHotkeysEnabled {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }
        guard type == .keyDown, clipHotkeysEnabled else {
            return Unmanaged.passUnretained(event)
        }

        let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
        let isAutoRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        let relevantModifiers: CGEventFlags = [.maskCommand, .maskAlternate, .maskControl, .maskShift]
        let commandOnly = event.flags.intersection(relevantModifiers) == .maskCommand
        let now = ProcessInfo.processInfo.systemUptime

        let trigger = detector.handleKeyDown(
            keyCode: keyCode,
            commandOnly: commandOnly,
            isAutoRepeat: isAutoRepeat,
            timestamp: now
        )

        if trigger == .doubleCommandX {
            DispatchQueue.main.async { [weak self] in
                self?.onAction(.summonWorkbench)
            }
            return nil
        }
        return Unmanaged.passUnretained(event)
    }
}
