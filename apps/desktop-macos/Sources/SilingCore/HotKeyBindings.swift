import Foundation

/// Canonical identifier for every global macOS shortcut managed by Siling.
public enum HotKeyActionID: String, CaseIterable, Codable, Sendable {
    case clipSelection
    case clipClipboard
    case summonWorkbench
    case quickChatWithSelection
    case toggleQuickNote
    case toggleLauncher
    case openClipboardHistory
    case captureScreenshot
    case pinClipboardImage

    public var group: String {
        switch self {
        case .clipSelection, .clipClipboard, .summonWorkbench, .quickChatWithSelection, .toggleQuickNote:
            return "clip"
        case .toggleLauncher, .openClipboardHistory:
            return "launcher"
        case .captureScreenshot, .pinClipboardImage:
            return "screenshot"
        }
    }

    public var displayName: String {
        switch self {
        case .clipSelection: return "静默收集当前划词"
        case .clipClipboard: return "收集当前剪贴板内容"
        case .summonWorkbench: return "打开随手剪藏工作台"
        case .quickChatWithSelection: return "随心聊（可带当前划词）"
        case .toggleQuickNote: return "随手记浮窗"
        case .toggleLauncher: return "快捷启动器"
        case .openClipboardHistory: return "剪贴板历史"
        case .captureScreenshot: return "框选截屏"
        case .pinClipboardImage: return "贴图置顶剪贴板"
        }
    }

    public var defaultBinding: HotKeyBinding {
        switch self {
        case .clipSelection: return HotKeyBinding(key: "c", modifiers: ["option"])
        case .clipClipboard: return HotKeyBinding(key: "v", modifiers: ["option"])
        case .summonWorkbench: return HotKeyBinding(key: "x", modifiers: ["option"])
        case .quickChatWithSelection: return HotKeyBinding(key: "s", modifiers: ["option"])
        case .toggleQuickNote: return HotKeyBinding(key: "n", modifiers: ["option"])
        case .toggleLauncher: return HotKeyBinding(key: "space", modifiers: ["option"])
        case .openClipboardHistory: return HotKeyBinding(key: "a", modifiers: ["option"])
        case .captureScreenshot: return HotKeyBinding(key: "f1", modifiers: [])
        case .pinClipboardImage: return HotKeyBinding(key: "f3", modifiers: [])
        }
    }

    public var requiresAccessibility: Bool {
        self == .clipSelection
    }

    public var requiresScreenRecording: Bool {
        self == .captureScreenshot
    }
}

/// Portable, validated description of a single global shortcut (or an explicit unbound/deleted override).
/// Stored inside `~/.siling.json` under `hotkeyBindings[<actionId>]`.
/// Absence of an action ID means "use defaultBinding"; `disabled == true` means explicitly deleted/unbound.
public struct HotKeyBinding: Codable, Equatable, Hashable, Sendable {
    public var key: String
    public var modifiers: [String]
    public var disabled: Bool

    public static let canonicalModifierOrder = ["control", "option", "shift", "command"]
    public static let allowedModifiers = Set(canonicalModifierOrder)

    public static let allowedKeys: Set<String> = {
        var keys = Set<String>()
        for code in 97...122 { keys.insert(String(UnicodeScalar(code)!)) } // a..z
        for code in 48...57 { keys.insert(String(UnicodeScalar(code)!)) }  // 0..9
        for i in 1...20 { keys.insert("f\(i)") }
        keys.formUnion([
            "space", "return", "tab", "escape", "delete", "forwarddelete",
            "left", "right", "up", "down", "home", "end", "pageup", "pagedown",
            "minus", "equal", "leftbracket", "rightbracket", "backslash",
            "semicolon", "quote", "comma", "period", "slash", "grave",
        ])
        return keys
    }()

    public static let reservedCommandOnlyKeys: Set<String> = [
        "q", "w", "h", "m", "tab", "space", "c", "v", "x", "z", "a", "s", "comma",
    ]

    public static let unbound = HotKeyBinding(key: "", modifiers: [], disabled: true)

    public init(key: String, modifiers: [String], disabled: Bool = false) {
        if disabled {
            self.key = ""
            self.modifiers = []
            self.disabled = true
        } else {
            self.key = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let set = Set(modifiers.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
            self.modifiers = Self.canonicalModifierOrder.filter { set.contains($0) }
            self.disabled = false
        }
    }

    private enum CodingKeys: String, CodingKey {
        case key, modifiers, disabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let disabled = try c.decodeIfPresent(Bool.self, forKey: .disabled) ?? false
        let rawKey = try c.decodeIfPresent(String.self, forKey: .key) ?? ""
        let rawMods = try c.decodeIfPresent([String].self, forKey: .modifiers) ?? []
        if disabled || rawKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self = .unbound
        } else {
            self.init(key: rawKey, modifiers: rawMods, disabled: false)
        }
    }

    public static func isFunctionKey(_ key: String) -> Bool {
        guard key.hasPrefix("f"), let n = Int(key.dropFirst()), n >= 1, n <= 20 else {
            return false
        }
        return true
    }

    public static func isReservedSystemCombo(key: String, modifiers: [String]) -> Bool {
        modifiers == ["command"] && reservedCommandOnlyKeys.contains(key)
    }

    /// Validates and normalizes a raw dictionary representation (e.g. from JSON patch / bridge).
    /// Returns `nil` when invalid so callers can ignore corrupt input safely.
    public static func parse(from raw: Any) -> HotKeyBinding? {
        if raw is NSNull {
            return .unbound
        }
        guard let dict = raw as? [String: Any] else {
            return nil
        }
        if let dis = dict["disabled"] as? Bool, dis {
            return .unbound
        }
        let rawKey = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if rawKey.isEmpty {
            return .unbound
        }
        guard allowedKeys.contains(rawKey) else {
            return nil
        }
        let rawMods = (dict["modifiers"] as? [String]) ?? []
        let normalizedSet = Set(rawMods.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
        guard normalizedSet.isSubset(of: allowedModifiers) else {
            return nil
        }
        let mods = canonicalModifierOrder.filter { normalizedSet.contains($0) }
        if mods.isEmpty && !isFunctionKey(rawKey) {
            return nil
        }
        if isReservedSystemCombo(key: rawKey, modifiers: mods) {
            return nil
        }
        return HotKeyBinding(key: rawKey, modifiers: mods, disabled: false)
    }

    /// Validates a `HotKeyBinding` instance decoded from disk.
    public var isValid: Bool {
        if disabled { return true }
        guard Self.allowedKeys.contains(key) else { return false }
        let modSet = Set(modifiers)
        guard modSet.isSubset(of: Self.allowedModifiers) else { return false }
        if modifiers.isEmpty && !Self.isFunctionKey(key) { return false }
        if Self.isReservedSystemCombo(key: key, modifiers: modifiers) { return false }
        return true
    }

    /// Canonical uniqueness key (e.g. `"option+space"`, `"f1"`), or `""` when unbound.
    public var canonicalCombo: String {
        guard !disabled, !key.isEmpty else { return "" }
        return modifiers.isEmpty ? key : (modifiers.joined(separator: "+") + "+" + key)
    }

    /// macOS display glyph string (e.g. `"⌥Space"`, `"⌃⇧K"`, `"F1"`), or `""` when unbound.
    public var displayString: String {
        guard !disabled, !key.isEmpty else { return "" }
        var out = ""
        for m in modifiers {
            switch m {
            case "control": out += "⌃"
            case "option": out += "⌥"
            case "shift": out += "⇧"
            case "command": out += "⌘"
            default: break
            }
        }
        out += Self.displayKeyLabel(key)
        return out
    }

    public static func displayKeyLabel(_ key: String) -> String {
        if key.count == 1 { return key.uppercased() }
        if isFunctionKey(key) { return key.uppercased() }
        switch key {
        case "space": return "Space"
        case "return": return "↩"
        case "tab": return "Tab"
        case "escape": return "Esc"
        case "delete": return "⌫"
        case "forwarddelete": return "⌦"
        case "left": return "←"
        case "right": return "→"
        case "up": return "↑"
        case "down": return "↓"
        case "home": return "Home"
        case "end": return "End"
        case "pageup": return "PgUp"
        case "pagedown": return "PgDn"
        case "minus": return "-"
        case "equal": return "="
        case "leftbracket": return "["
        case "rightbracket": return "]"
        case "backslash": return "\\"
        case "semicolon": return ";"
        case "quote": return "'"
        case "comma": return ","
        case "period": return "."
        case "slash": return "/"
        case "grave": return "`"
        default: return key.uppercased()
        }
    }

    public func toDictionary() -> [String: Any] {
        if disabled {
            return ["key": "", "modifiers": [String](), "disabled": true]
        }
        return ["key": key, "modifiers": modifiers, "disabled": false]
    }

    /// Sanitizes an arbitrary dictionary into a clean `[actionId: HotKeyBinding]` override map.
    public static func sanitizeMap(_ raw: [String: Any]) -> [String: HotKeyBinding] {
        var out: [String: HotKeyBinding] = [:]
        for (actionKey, value) in raw {
            guard HotKeyActionID(rawValue: actionKey) != nil else { continue }
            if let binding = parse(from: value), binding.isValid {
                out[actionKey] = binding
            }
        }
        return out
    }
}
