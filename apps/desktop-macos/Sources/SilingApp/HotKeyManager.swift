import AppKit
import ApplicationServices
import Carbon
import Foundation
import SilingCore

enum HotKeyAction: String, CaseIterable {
    case clipSelection
    case summonWorkbench
    case clipClipboard
    case quickChatWithSelection
    case toggleQuickNote
    case toggleLauncher
    case openClipboardHistory
    case captureScreenshot
    case pinClipboardImage

    var actionID: HotKeyActionID {
        HotKeyActionID(rawValue: rawValue)!
    }

    fileprivate var carbonID: UInt32 {
        switch self {
        case .clipSelection: return 1
        case .summonWorkbench: return 2
        case .clipClipboard: return 3
        case .quickChatWithSelection: return 4
        case .toggleLauncher: return 5
        case .openClipboardHistory: return 6
        case .captureScreenshot: return 7
        case .pinClipboardImage: return 8
        case .toggleQuickNote: return 9
        }
    }

    fileprivate static func fromCarbonID(_ id: UInt32) -> HotKeyAction? {
        allCases.first { $0.carbonID == id }
    }
}

struct HotKeyRegistrationStatus {
    let actionID: HotKeyActionID
    let binding: HotKeyBinding
    let isDefault: Bool
    let groupEnabled: Bool
    let active: Bool
    let registrationFailed: Bool
    let conflictWith: String?

    func toDictionary() -> [String: Any] {
        var dict: [String: Any] = [
            "id": actionID.rawValue,
            "group": actionID.group,
            "label": actionID.displayName,
            "binding": binding.toDictionary(),
            "display": binding.displayString,
            "defaultBinding": actionID.defaultBinding.toDictionary(),
            "defaultDisplay": actionID.defaultBinding.displayString,
            "isDefault": isDefault,
            "isDisabled": binding.disabled,
            "groupEnabled": groupEnabled,
            "active": active,
            "registrationFailed": registrationFailed,
            "requiresAccessibility": actionID.requiresAccessibility,
            "requiresScreenRecording": actionID.requiresScreenRecording,
        ]
        if let conflictWith, !conflictWith.isEmpty {
            dict["conflictWith"] = conflictWith
        }
        return dict
    }
}

/// Global shortcut manager backed purely by Carbon `RegisterEventHotKey`.
/// Supports user-customizable bindings, explicit deletion (unbinding), conflict detection,
/// and live registration-failure reporting. (`⌘X × 2` double-tap has been removed.)
final class HotKeyManager {
    private static let carbonSignature: OSType = 0x4C51434C // 'LQCL'

    private let onAction: (HotKeyAction) -> Void
    private let onStatusChange: ((Bool, String) -> Void)?

    private var carbonHandler: EventHandlerRef?
    private var carbonHotKeyRefs: [HotKeyAction: EventHotKeyRef] = [:]
    private var permissionRetryTimer: Timer?
    private var clipHotkeysEnabled = false
    private var launcherHotkeysEnabled = false
    private var screenshotHotkeysEnabled = false
    private var customBindings: [String: HotKeyBinding] = [:]
    private var registrationStatuses: [String: HotKeyRegistrationStatus] = [:]
    private var wasTrusted = false

    private var anyEnabled: Bool { clipHotkeysEnabled || launcherHotkeysEnabled || screenshotHotkeysEnabled }
    var isCarbonActive: Bool { !carbonHotKeyRefs.isEmpty }

    var statusDescription: String {
        guard anyEnabled else { return "已暂停" }
        var parts: [String] = []
        let activeForGroup: (String) -> [String] = { group in
            HotKeyActionID.allCases.compactMap { aid in
                guard aid.group == group,
                      let st = self.registrationStatuses[aid.rawValue],
                      st.active,
                      !st.binding.displayString.isEmpty else { return nil }
                return "\(st.binding.displayString) \(Self.shortLabel(for: aid))"
            }
        }
        let shot = activeForGroup("screenshot")
        if !shot.isEmpty { parts.append(shot.joined(separator: " · ")) }
        let launch = activeForGroup("launcher")
        if !launch.isEmpty { parts.append(launch.joined(separator: " · ")) }
        let clip = activeForGroup("clip")
        if !clip.isEmpty { parts.append(clip.joined(separator: " · ")) }
        if parts.isEmpty {
            return "当前无已激活的全局快捷键"
        }
        if !AXIsProcessTrusted() && (registrationStatuses[HotKeyActionID.clipSelection.rawValue]?.active == true) {
            parts.append("划词与自动粘贴需辅助功能")
        }
        return parts.joined(separator: "；")
    }

    func statusesDictionary() -> [String: [String: Any]] {
        var out: [String: [String: Any]] = [:]
        for (k, v) in registrationStatuses {
            out[k] = v.toDictionary()
        }
        return out
    }

    private static func shortLabel(for id: HotKeyActionID) -> String {
        switch id {
        case .captureScreenshot: return "截屏"
        case .pinClipboardImage: return "贴图"
        case .toggleLauncher: return "启动器"
        case .openClipboardHistory: return "剪贴板历史"
        case .toggleQuickNote: return "随手记"
        case .clipSelection: return "划词"
        case .quickChatWithSelection: return "随心聊"
        case .summonWorkbench: return "剪藏页"
        case .clipClipboard: return "剪贴板"
        }
    }

    init(
        onStatusChange: ((Bool, String) -> Void)? = nil,
        onAction: @escaping (HotKeyAction) -> Void
    ) {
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
        screenshotHotkeysEnabled: Bool = true,
        customBindings: [String: HotKeyBinding] = [:]
    ) {
        self.clipHotkeysEnabled = clipHotkeysEnabled
        self.launcherHotkeysEnabled = launcherHotkeysEnabled
        self.screenshotHotkeysEnabled = screenshotHotkeysEnabled
        self.customBindings = customBindings
        wasTrusted = AXIsProcessTrusted()
        registerCarbonAll()
        if anyEnabled && !wasTrusted {
            schedulePermissionRetry()
        } else if !anyEnabled {
            permissionRetryTimer?.invalidate()
            permissionRetryTimer = nil
        }
        onStatusChange?(anyEnabled && isCarbonActive, statusDescription)
    }

    func ensurePermissionMonitoring() {
        if AXIsProcessTrusted() {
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
        unregisterCarbonAll()
        registrationStatuses.removeAll()
        onStatusChange?(false, "已暂停")
    }

    private func isGroupEnabled(_ group: String) -> Bool {
        switch group {
        case "clip": return clipHotkeysEnabled
        case "launcher": return launcherHotkeysEnabled
        case "screenshot": return screenshotHotkeysEnabled
        default: return true
        }
    }

    private func resolvedBinding(for id: HotKeyActionID) -> HotKeyBinding {
        if let override = customBindings[id.rawValue], override.isValid {
            return override
        }
        return id.defaultBinding
    }

    // MARK: - Carbon Global HotKeys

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
                      hotKeyID.signature == HotKeyManager.carbonSignature,
                      let action = HotKeyAction.fromCarbonID(hotKeyID.id) else {
                    return noErr
                }
                let manager = Unmanaged<HotKeyManager>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    guard manager.isGroupEnabled(action.actionID.group) else { return }
                    guard let st = manager.registrationStatuses[action.rawValue], st.active else { return }
                    manager.onAction(action)
                }
                return noErr
            },
            1,
            &spec,
            userData,
            &carbonHandler
        )
    }

    private func registerCarbonAll() {
        unregisterCarbonAll()
        var nextStatuses: [String: HotKeyRegistrationStatus] = [:]
        var claimedCombos: [String: String] = [:] // canonicalCombo -> first actionId

        for action in HotKeyAction.allCases {
            let aid = action.actionID
            let binding = resolvedBinding(for: aid)
            let isDefault = (customBindings[aid.rawValue] == nil) || (binding == aid.defaultBinding && customBindings[aid.rawValue] == nil)
            let groupOn = isGroupEnabled(aid.group)

            if binding.disabled || !binding.isValid || binding.key.isEmpty {
                nextStatuses[aid.rawValue] = HotKeyRegistrationStatus(
                    actionID: aid,
                    binding: .unbound,
                    isDefault: false,
                    groupEnabled: groupOn,
                    active: false,
                    registrationFailed: false,
                    conflictWith: nil
                )
                continue
            }

            if !groupOn {
                nextStatuses[aid.rawValue] = HotKeyRegistrationStatus(
                    actionID: aid,
                    binding: binding,
                    isDefault: isDefault,
                    groupEnabled: false,
                    active: false,
                    registrationFailed: false,
                    conflictWith: nil
                )
                continue
            }

            let combo = binding.canonicalCombo
            if let existingOwner = claimedCombos[combo] {
                nextStatuses[aid.rawValue] = HotKeyRegistrationStatus(
                    actionID: aid,
                    binding: binding,
                    isDefault: isDefault,
                    groupEnabled: true,
                    active: false,
                    registrationFailed: true,
                    conflictWith: existingOwner
                )
                continue
            }

            guard let keyCode = Self.carbonKeyCode(for: binding.key) else {
                nextStatuses[aid.rawValue] = HotKeyRegistrationStatus(
                    actionID: aid,
                    binding: binding,
                    isDefault: isDefault,
                    groupEnabled: true,
                    active: false,
                    registrationFailed: true,
                    conflictWith: nil
                )
                continue
            }

            let modifiers = Self.carbonModifiers(for: binding.modifiers)
            let ok = registerCarbon(action: action, keyCode: keyCode, modifiers: modifiers)
            if ok {
                claimedCombos[combo] = aid.rawValue
            }
            nextStatuses[aid.rawValue] = HotKeyRegistrationStatus(
                actionID: aid,
                binding: binding,
                isDefault: isDefault,
                groupEnabled: true,
                active: ok,
                registrationFailed: !ok,
                conflictWith: nil
            )
        }

        registrationStatuses = nextStatuses
    }

    @discardableResult
    private func registerCarbon(action: HotKeyAction, keyCode: UInt32, modifiers: UInt32) -> Bool {
        let hotKeyID = EventHotKeyID(signature: Self.carbonSignature, id: action.carbonID)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &ref)
        if status == noErr, let ref {
            carbonHotKeyRefs[action] = ref
            return true
        }
        return false
    }

    private func unregisterCarbonAll() {
        for ref in carbonHotKeyRefs.values {
            UnregisterEventHotKey(ref)
        }
        carbonHotKeyRefs.removeAll()
    }

    // MARK: - Accessibility Permission Monitoring

    private func schedulePermissionRetry() {
        permissionRetryTimer?.invalidate()
        permissionRetryTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] timer in
            guard let self else {
                timer.invalidate()
                return
            }
            let trustedNow = AXIsProcessTrusted()
            if trustedNow {
                if !self.wasTrusted {
                    self.wasTrusted = true
                    timer.invalidate()
                    self.permissionRetryTimer = nil
                    self.onStatusChange?(true, self.statusDescription)
                }
            } else {
                self.wasTrusted = false
            }
        }
    }

    // MARK: - Carbon Keycode / Modifier Mapping

    private static func carbonModifiers(for names: [String]) -> UInt32 {
        var mask: UInt32 = 0
        for name in names {
            switch name {
            case "control": mask |= UInt32(controlKey)
            case "option": mask |= UInt32(optionKey)
            case "shift": mask |= UInt32(shiftKey)
            case "command": mask |= UInt32(cmdKey)
            default: break
            }
        }
        return mask
    }

    private static func carbonKeyCode(for key: String) -> UInt32? {
        guard let code = keyCodeMap[key] else { return nil }
        return UInt32(code)
    }

    private static let keyCodeMap: [String: Int] = [
        "a": kVK_ANSI_A,
        "b": kVK_ANSI_B,
        "c": kVK_ANSI_C,
        "d": kVK_ANSI_D,
        "e": kVK_ANSI_E,
        "f": kVK_ANSI_F,
        "g": kVK_ANSI_G,
        "h": kVK_ANSI_H,
        "i": kVK_ANSI_I,
        "j": kVK_ANSI_J,
        "k": kVK_ANSI_K,
        "l": kVK_ANSI_L,
        "m": kVK_ANSI_M,
        "n": kVK_ANSI_N,
        "o": kVK_ANSI_O,
        "p": kVK_ANSI_P,
        "q": kVK_ANSI_Q,
        "r": kVK_ANSI_R,
        "s": kVK_ANSI_S,
        "t": kVK_ANSI_T,
        "u": kVK_ANSI_U,
        "v": kVK_ANSI_V,
        "w": kVK_ANSI_W,
        "x": kVK_ANSI_X,
        "y": kVK_ANSI_Y,
        "z": kVK_ANSI_Z,
        "0": kVK_ANSI_0,
        "1": kVK_ANSI_1,
        "2": kVK_ANSI_2,
        "3": kVK_ANSI_3,
        "4": kVK_ANSI_4,
        "5": kVK_ANSI_5,
        "6": kVK_ANSI_6,
        "7": kVK_ANSI_7,
        "8": kVK_ANSI_8,
        "9": kVK_ANSI_9,
        "space": kVK_Space,
        "return": kVK_Return,
        "tab": kVK_Tab,
        "escape": kVK_Escape,
        "delete": kVK_Delete,
        "forwarddelete": kVK_ForwardDelete,
        "left": kVK_LeftArrow,
        "right": kVK_RightArrow,
        "up": kVK_UpArrow,
        "down": kVK_DownArrow,
        "home": kVK_Home,
        "end": kVK_End,
        "pageup": kVK_PageUp,
        "pagedown": kVK_PageDown,
        "minus": kVK_ANSI_Minus,
        "equal": kVK_ANSI_Equal,
        "leftbracket": kVK_ANSI_LeftBracket,
        "rightbracket": kVK_ANSI_RightBracket,
        "backslash": kVK_ANSI_Backslash,
        "semicolon": kVK_ANSI_Semicolon,
        "quote": kVK_ANSI_Quote,
        "comma": kVK_ANSI_Comma,
        "period": kVK_ANSI_Period,
        "slash": kVK_ANSI_Slash,
        "grave": kVK_ANSI_Grave,
        "f1": kVK_F1,
        "f2": kVK_F2,
        "f3": kVK_F3,
        "f4": kVK_F4,
        "f5": kVK_F5,
        "f6": kVK_F6,
        "f7": kVK_F7,
        "f8": kVK_F8,
        "f9": kVK_F9,
        "f10": kVK_F10,
        "f11": kVK_F11,
        "f12": kVK_F12,
        "f13": kVK_F13,
        "f14": kVK_F14,
        "f15": kVK_F15,
        "f16": kVK_F16,
        "f17": kVK_F17,
        "f18": kVK_F18,
        "f19": kVK_F19,
        "f20": kVK_F20,
    ]
}
