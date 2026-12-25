/**
 * Shared single-source-of-truth definitions, validation, conflict detection,
 * formatting, and browser key-event capture for Siling's customizable global shortcuts.
 *
 * Mirrors `apps/desktop-macos/Sources/SilingCore/HotKeyBindings.swift` (`~/.siling.json` -> `hotkeyBindings`).
 */

export const MODIFIER_ORDER = Object.freeze(['control', 'option', 'shift', 'command'])
const ALLOWED_MODIFIERS = new Set(MODIFIER_ORDER)

export const ALLOWED_HOTKEY_KEYS = new Set([
  ...'abcdefghijklmnopqrstuvwxyz'.split(''),
  ...'0123456789'.split(''),
  ...Array.from({ length: 20 }, (_, i) => `f${i + 1}`),
  'space', 'return', 'tab', 'escape', 'delete', 'forwarddelete',
  'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown',
  'minus', 'equal', 'leftbracket', 'rightbracket', 'backslash',
  'semicolon', 'quote', 'comma', 'period', 'slash', 'grave',
])

const RESERVED_CMD_ONLY_KEYS = new Set([
  'q', 'w', 'h', 'm', 'tab', 'space', 'c', 'v', 'x', 'z', 'a', 's', 'comma',
])

export const SHORTCUT_GROUPS = Object.freeze([
  {
    id: 'clip',
    title: '随手剪藏与浮窗工具',
    toggleKey: 'hotkeysEnabled',
    desc: '跨软件抓取划词/剪贴板、打开随心聊、随手记与随手剪藏页（原易误触的 ⌘X×2 已移除）。',
  },
  {
    id: 'launcher',
    title: '快捷启动器与剪贴板历史',
    toggleKey: 'launcherEnabled',
    desc: '纯原生毫秒级检索面板与剪贴板历史直达热键。',
  },
  {
    id: 'screenshot',
    title: '视觉上游 · 框选截屏与贴图',
    toggleKey: 'screenshotHotkeysEnabled',
    desc: '低延迟定格截屏与 Snipaste 风格置顶贴图热键。',
  },
])

export const SHORTCUT_ACTIONS = Object.freeze([
  {
    id: 'clipSelection',
    group: 'clip',
    label: '静默收集当前划词',
    desc: '在任意软件中抓取当前选区并静默收入随手剪藏。',
    defaultBinding: Object.freeze({ key: 'c', modifiers: Object.freeze(['option']), disabled: false }),
    permission: 'accessibility',
  },
  {
    id: 'clipClipboard',
    group: 'clip',
    label: '收集当前剪贴板内容',
    desc: '免权限直接将系统剪贴板当前内容收入随手剪藏。',
    defaultBinding: Object.freeze({ key: 'v', modifiers: Object.freeze(['option']), disabled: false }),
    permission: '',
  },
  {
    id: 'summonWorkbench',
    group: 'clip',
    label: '打开随手剪藏工作台',
    desc: '按当前「唤出方式」打开随手剪藏（原生 Mac 窗口模式会切到主窗口）。',
    defaultBinding: Object.freeze({ key: 'x', modifiers: Object.freeze(['option']), disabled: false }),
    permission: '',
  },
  {
    id: 'quickChatWithSelection',
    group: 'clip',
    label: '随心聊（可带当前划词）',
    desc: '弹出置顶随心聊浮窗；已授辅助功能时自动附带当前划词。',
    defaultBinding: Object.freeze({ key: 's', modifiers: Object.freeze(['option']), disabled: false }),
    permission: 'accessibility_optional',
  },
  {
    id: 'toggleQuickNote',
    group: 'clip',
    label: '随手记浮窗',
    desc: '呼出或收起多标签临时便签（热退出自动保存）。',
    defaultBinding: Object.freeze({ key: 'n', modifiers: Object.freeze(['option']), disabled: false }),
    permission: '',
  },
  {
    id: 'toggleLauncher',
    group: 'launcher',
    label: '快捷启动器',
    desc: '呼出或收起应用 / 本地文件 / 计算器 / 快捷动作检索面板。',
    defaultBinding: Object.freeze({ key: 'space', modifiers: Object.freeze(['option']), disabled: false }),
    permission: '',
  },
  {
    id: 'openClipboardHistory',
    group: 'launcher',
    label: '剪贴板历史',
    desc: '直接打开启动器的剪贴板历史标签页。',
    defaultBinding: Object.freeze({ key: 'a', modifiers: Object.freeze(['option']), disabled: false }),
    permission: 'accessibility_optional',
  },
  {
    id: 'captureScreenshot',
    group: 'screenshot',
    label: '框选截屏',
    desc: '冻结屏幕并自动识别窗口、UI 元素与视觉区块。',
    defaultBinding: Object.freeze({ key: 'f1', modifiers: Object.freeze([]), disabled: false }),
    permission: 'screen_recording',
  },
  {
    id: 'pinClipboardImage',
    group: 'screenshot',
    label: '贴图置顶剪贴板',
    desc: '将剪贴板最新图片或文本置顶贴图；截屏编辑态按此键可直接贴出选区。',
    defaultBinding: Object.freeze({ key: 'f3', modifiers: Object.freeze([]), disabled: false }),
    permission: '',
  },
])

export const SHORTCUT_ACTION_MAP = new Map(SHORTCUT_ACTIONS.map((item) => [item.id, item]))
export const ALLOWED_HOTKEY_ACTION_IDS = new Set(SHORTCUT_ACTIONS.map((item) => item.id))

export const BUILTIN_SHORTCUT_GROUPS = Object.freeze([
  {
    id: 'app-window',
    title: '主窗口与菜单快捷键（固定内置）',
    desc: '仅在 Siling 主窗口处于当前焦点时生效。',
    items: [
      { keys: '⌘,', label: '打开 Siling 设置' },
      { keys: '⌥⌘,', label: '打开模型与底层设置' },
      { keys: '⌘1 – ⌘4', label: '切换 Agent / Library / 个人管家 / 邮件' },
      { keys: '⌘W', label: '隐藏主窗口（保留后台热状态）' },
      { keys: '⌥⌘W', label: '休眠主窗口并释放 WebKit 内存' },
      { keys: '⌘R / ⇧⌘R', label: '刷新页面 / 强制重连认证' },
      { keys: '⌘+ / ⌘- / ⌘0', label: '放大 / 缩小 / 实际大小' },
      { keys: '⇧⌘B', label: '在默认浏览器打开当前页' },
      { keys: '⌃⌘F', label: '进入或退出全屏' },
      { keys: '⌘Q', label: '退出 Siling' },
    ],
  },
  {
    id: 'launcher-panel',
    title: '快捷启动器面板内（固定内置）',
    desc: '仅在快捷启动器处于打开状态时生效。',
    items: [
      { keys: '⌘1 – ⌘4', label: '直达 全部 / 应用 / 文件 / 剪贴板' },
      { keys: 'Tab / ⇧Tab', label: '循环切换标签页' },
      { keys: '↑ / ↓ · ⌃P / ⌃N', label: '上下移动选中项' },
      { keys: '⌘↩', label: '次要动作（文件显示所在位置 / 剪贴板送入剪藏）' },
      { keys: '⌥↩', label: '文件送入剪藏 / 剪贴板带内容问随心聊' },
      { keys: '⇧↩', label: '复制文件路径 / 剪贴板纯文本粘贴' },
      { keys: '⌘C', label: '复制选中结果或文件路径' },
      { keys: '⌘P', label: '将选中剪贴板条目贴图置顶' },
      { keys: '⌘⌫', label: '删除选中剪贴板条目' },
      { keys: 'Esc', label: '先清空搜索词，再收起面板' },
    ],
  },
  {
    id: 'screenshot-pin',
    title: '截屏与贴图浮窗内（固定内置）',
    desc: '仅在框选截屏遮罩或置顶贴图处于焦点时生效。',
    items: [
      { keys: 'Tab / 滚轮', label: '悬停时切换智能识别选区层级' },
      { keys: '1 – 7', label: '切换标注工具（矩形 / 箭头 / 画笔 / 马赛克 / 文字 / 橡皮擦等）' },
      { keys: '⌘Z / ⇧⌘Z', label: '撤销 / 重做标注' },
      { keys: 'C', label: '复制鼠标处像素十六进制色值' },
      { keys: '⌘C / ⌘S', label: '复制图片 / 保存为 PNG' },
      { keys: '滚轮 / ⌥+滚轮', label: '贴图上缩放 / 调整透明度' },
      { keys: '⌘0 / ⌘= / ⌘-', label: '贴图还原大小 / 放大 / 缩小' },
      { keys: '双击 / Esc', label: '关闭当前贴图或退出截屏' },
    ],
  },
])

export function isFunctionKey(key) {
  if (typeof key !== 'string' || !/^f([1-9]|1\d|20)$/.test(key)) return false
  return true
}

export function isReservedSystemBinding(binding) {
  if (!binding || binding.disabled) return false
  const mods = Array.isArray(binding.modifiers) ? binding.modifiers : []
  return mods.length === 1 && mods[0] === 'command' && RESERVED_CMD_ONLY_KEYS.has(binding.key)
}

export function normalizeHotKeyBinding(raw) {
  if (raw === null) return { key: '', modifiers: [], disabled: true }
  if (!raw || typeof raw !== 'object') return null
  if (raw.disabled === true) return { key: '', modifiers: [], disabled: true }
  const key = typeof raw.key === 'string' ? raw.key.trim().toLowerCase() : ''
  if (!key) return { key: '', modifiers: [], disabled: true }
  if (!ALLOWED_HOTKEY_KEYS.has(key)) return null
  const rawMods = Array.isArray(raw.modifiers) ? raw.modifiers : []
  const modSet = new Set()
  for (const m of rawMods) {
    if (typeof m !== 'string') return null
    const clean = m.trim().toLowerCase()
    if (!ALLOWED_MODIFIERS.has(clean)) return null
    modSet.add(clean)
  }
  const modifiers = MODIFIER_ORDER.filter((m) => modSet.has(m))
  if (modifiers.length === 0 && !isFunctionKey(key)) return null
  const out = { key, modifiers, disabled: false }
  if (isReservedSystemBinding(out)) return null
  return out
}

export function sanitizeHotKeyBindings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [actionId, value] of Object.entries(raw)) {
    if (!ALLOWED_HOTKEY_ACTION_IDS.has(actionId)) continue
    const normalized = normalizeHotKeyBinding(value)
    if (normalized) {
      out[actionId] = normalized
    }
  }
  return out
}

export function canonicalHotKeyCombo(binding) {
  if (!binding || binding.disabled || !binding.key) return ''
  const mods = Array.isArray(binding.modifiers) ? binding.modifiers : []
  return mods.length > 0 ? `${mods.join('+')}+${binding.key}` : binding.key
}

export function resolveEffectiveBinding(actionId, hotkeyBindings = {}) {
  const action = SHORTCUT_ACTION_MAP.get(actionId)
  if (!action) return { key: '', modifiers: [], disabled: true }
  const override = hotkeyBindings && typeof hotkeyBindings === 'object' ? hotkeyBindings[actionId] : undefined
  if (override !== undefined) {
    const normalized = normalizeHotKeyBinding(override)
    if (normalized) return normalized
  }
  return {
    key: action.defaultBinding.key,
    modifiers: [...action.defaultBinding.modifiers],
    disabled: false,
  }
}

export function isBindingSameAsDefault(actionId, hotkeyBindings = {}) {
  const action = SHORTCUT_ACTION_MAP.get(actionId)
  if (!action) return true
  const override = hotkeyBindings && typeof hotkeyBindings === 'object' ? hotkeyBindings[actionId] : undefined
  if (override === undefined) return true
  const effective = resolveEffectiveBinding(actionId, hotkeyBindings)
  if (effective.disabled) return false
  return canonicalHotKeyCombo(effective) === canonicalHotKeyCombo(action.defaultBinding)
}

export function findHotKeyConflict(actionId, candidateBinding, hotkeyBindings = {}) {
  const combo = canonicalHotKeyCombo(candidateBinding)
  if (!combo) return null
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id === actionId) continue
    const other = resolveEffectiveBinding(action.id, hotkeyBindings)
    if (other.disabled) continue
    if (canonicalHotKeyCombo(other) === combo) {
      return action
    }
  }
  return null
}

const KEY_DISPLAY_LABELS = {
  space: 'Space',
  return: '↩',
  tab: 'Tab',
  escape: 'Esc',
  delete: '⌫',
  forwarddelete: '⌦',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  home: 'Home',
  end: 'End',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  minus: '-',
  equal: '=',
  leftbracket: '[',
  rightbracket: ']',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  slash: '/',
  grave: '`',
}

export function formatHotKeyKeyLabel(key) {
  if (!key) return ''
  if (key.length === 1 || isFunctionKey(key)) return key.toUpperCase()
  return KEY_DISPLAY_LABELS[key] || key.toUpperCase()
}

export function formatHotKeyBinding(binding) {
  if (!binding || binding.disabled || !binding.key) return '未绑定'
  const mods = Array.isArray(binding.modifiers) ? binding.modifiers : []
  let prefix = ''
  for (const m of mods) {
    if (m === 'control') prefix += '⌃'
    else if (m === 'option') prefix += '⌥'
    else if (m === 'shift') prefix += '⇧'
    else if (m === 'command') prefix += '⌘'
  }
  return prefix + formatHotKeyKeyLabel(binding.key)
}

const CODE_TO_HOTKEY_KEY = {
  Space: 'space',
  Enter: 'return',
  NumpadEnter: 'return',
  Tab: 'tab',
  Escape: 'escape',
  Backspace: 'delete',
  Delete: 'forwarddelete',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Minus: 'minus',
  Equal: 'equal',
  BracketLeft: 'leftbracket',
  BracketRight: 'rightbracket',
  Backslash: 'backslash',
  Semicolon: 'semicolon',
  Quote: 'quote',
  Comma: 'comma',
  Period: 'period',
  Slash: 'slash',
  Backquote: 'grave',
}

const MODIFIER_ONLY_CODES = new Set([
  'ShiftLeft', 'ShiftRight',
  'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
  'CapsLock', 'Fn',
])

/**
 * Converts a browser `KeyboardEvent` captured during shortcut recording into a result object:
 * - `{ kind: 'cancel' }` for bare Escape
 * - `{ kind: 'ignore' }` when only modifier keys were pressed
 * - `{ kind: 'error', message }` for unsupported, modifier-less non-F keys, or reserved system combos
 * - `{ kind: 'binding', binding }` for a valid normalized shortcut
 */
export function parseKeyboardEventToHotKey(event) {
  if (!event) return { kind: 'ignore' }
  const code = String(event.code || '')
  if (MODIFIER_ONLY_CODES.has(code)) return { kind: 'ignore' }

  const mods = []
  if (event.ctrlKey) mods.push('control')
  if (event.altKey) mods.push('option')
  if (event.shiftKey) mods.push('shift')
  if (event.metaKey) mods.push('command')

  if (code === 'Escape' && mods.length === 0) {
    return { kind: 'cancel' }
  }

  let key = ''
  if (/^Key([A-Z])$/.test(code)) {
    key = code.slice(3).toLowerCase()
  } else if (/^Digit([0-9])$/.test(code)) {
    key = code.slice(5)
  } else if (/^F([1-9]|1\d|20)$/.test(code)) {
    key = code.toLowerCase()
  } else if (CODE_TO_HOTKEY_KEY[code]) {
    key = CODE_TO_HOTKEY_KEY[code]
  } else if (typeof event.key === 'string' && event.key.length === 1) {
    const lk = event.key.toLowerCase()
    if (/^[a-z0-9]$/.test(lk)) key = lk
  }

  if (!key || !ALLOWED_HOTKEY_KEYS.has(key)) {
    return { kind: 'error', message: '暂不支持该按键，请改用字母、数字、常用符号、方向键、空格或 F1–F20。' }
  }
  if (mods.length === 0 && !isFunctionKey(key)) {
    return { kind: 'error', message: '非功能键（F1–F20）必须搭配至少一个修饰键（⌃ / ⌥ / ⇧ / ⌘）。' }
  }
  const binding = { key, modifiers: mods, disabled: false }
  if (isReservedSystemBinding(binding)) {
    return {
      kind: 'error',
      message: `${formatHotKeyBinding(binding)} 为 macOS 系统常用快捷键，为避免全局冲突已阻止绑定，请加上 ⌥/⌃/⇧ 或更换其他组合。`,
    }
  }
  return { kind: 'binding', binding }
}
