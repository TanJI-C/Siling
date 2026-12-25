/**
 * Process-Step Grouping & Verbosity Policy for UAW Conversation Timeline.
 *
 * Modeled directly on DeepSeek Harness `ui-chat/src/client/presentation-policy.ts`
 * and `ChatGroupSeat.tsx`:
 * - Supports 4 user-selectable detail levels:
 *   - `compact`:  Folds all process runs (1+ steps) on completed turns; only final answers stay flat
 *   - `standard`: (Default) Folds consecutive tool/command/reasoning runs (2+ steps) into one summary row
 *   - `detailed`: Keeps the latest turn flat so live execution stays visible; folds historical turns' runs
 *   - `verbose`:  Shows every reasoning/tool/command item flat without grouping
 */

export const DETAIL_MODES = [
  { id: 'compact', name: '精简', description: '已完成轮次折叠全部思考与工具步骤' },
  { id: 'standard', name: '标准', description: '自动折叠连续工具调用与思考过程（默认）' },
  { id: 'detailed', name: '详细', description: '当前轮次平铺展开，历史轮次折叠连续步骤' },
  { id: 'verbose', name: '完整展开', description: '逐条平铺显示所有思考、命令与工具调用' },
]

const PROCESS_ITEM_TYPES = new Set([
  'reasoning',
  'command_execution',
  'tool_call',
  'file_change',
  'web_search',
  'plan',
])

const ACTIVE_ITEM_STATUSES = new Set(['running', 'in_progress', 'pending'])
const STREAMING_ONLY_TYPES = new Set(['reasoning', 'assistant_message'])
const STREAMING_BARRIER_TYPES = new Set([
  'user_message',
  'assistant_message',
  'reasoning',
  'command_execution',
  'tool_call',
  'file_change',
  'web_search',
])
const TOOL_BARRIER_TYPES = new Set([
  'user_message',
  'assistant_message',
  'reasoning',
])

export function isProcessItem(item) {
  return Boolean(item && PROCESS_ITEM_TYPES.has(item.type))
}

export function isActiveItemStatus(status) {
  if (typeof status !== 'string') return false
  return ACTIVE_ITEM_STATUSES.has(status.trim().toLowerCase())
}

export function isItemActive(item) {
  if (!item || typeof item !== 'object') return false
  if (item.streaming) return true
  return isActiveItemStatus(item.status)
}

/**
 * Determine whether `items[index]` is genuinely running/generating right now.
 *
 * - Never true once the enclosing turn is no longer running (`!isTurnRunning`).
 * - A `reasoning` or `assistant_message` item can only still be streaming if no
 *   later substantive turn item (message, thought, or tool step) started after it.
 * - A tool/command/file_change item can only still be running if no later
 *   `user_message`, `assistant_message`, or `reasoning` step started after it
 *   (parallel tool calls in the same trailing batch can remain active together).
 */
export function isItemEffectivelyRunning(items = [], index = -1, isTurnRunning = false) {
  if (!isTurnRunning) return false
  const list = Array.isArray(items) ? items : []
  if (index < 0 || index >= list.length) return false
  const item = list[index]
  if (!isItemActive(item)) return false

  const barriers = STREAMING_ONLY_TYPES.has(item.type) ? STREAMING_BARRIER_TYPES : TOOL_BARRIER_TYPES
  for (let j = index + 1; j < list.length; j++) {
    if (barriers.has(list[j]?.type)) return false
  }
  return true
}

/**
 * Find the id of the final assistant message in a turn that should host the
 * turn-end action row (Copy / Clip / Branch / footer meta).
 *
 * Prefers the last assistant_message with non-empty text so a trailing empty
 * placeholder item does not hide the copy action, falling back to the last
 * assistant_message if all of them are empty.
 */
export function findLastAssistantItemId(items = []) {
  const list = Array.isArray(items) ? items : []
  let fallbackId = null
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i]
    if (it?.type !== 'assistant_message') continue
    if (fallbackId === null) fallbackId = it.id ?? null
    if (String(it.text || '').trim()) return it.id ?? null
  }
  return fallbackId
}

/**
 * Assistant reply action bar (Copy / Clip / Branch / meta) is only rendered
 * once on the final assistant message after the turn has finished answering,
 * never on intermediate commentary segments or while the turn is still running.
 */
export function shouldShowAssistantActions({
  item = null,
  isLastAssistantInTurn = false,
  isTurnRunning = false,
  canBranch = false,
  hasFooterMeta = false,
} = {}) {
  if (!isLastAssistantInTurn || isTurnRunning || item?.streaming) return false
  const hasText = Boolean(String(item?.text || '').trim())
  return hasText || Boolean(canBranch) || Boolean(hasFooterMeta)
}

/**
 * Partition a turn's items into segments of `{ kind: 'item', item, running }` and
 * `{ kind: 'process_group', id, items, summary, running, runningLabel, runningFlags }`.
 */
export function segmentTurnItems(items = [], { detailMode = 'standard', isTurnRunning = false, isLatestTurn = false } = {}) {
  const list = Array.isArray(items) ? items : []
  const itemRunningFlags = list.map((_, idx) => isItemEffectivelyRunning(list, idx, isTurnRunning))

  if (detailMode === 'verbose') {
    return list.map((item, idx) => ({ kind: 'item', item, running: itemRunningFlags[idx] }))
  }

  // `detailed` keeps the latest turn completely flat while folding historical turns
  const keepFlat = detailMode === 'detailed' && (isTurnRunning || isLatestTurn)
  if (keepFlat) {
    return list.map((item, idx) => ({ kind: 'item', item, running: itemRunningFlags[idx] }))
  }

  // Minimum run length to group:
  // - compact: even 1 process item in a completed turn folds behind a summary toggle
  // - standard / detailed(history): 2+ consecutive process items fold into a single group
  const minGroupSize = detailMode === 'compact' && !isTurnRunning ? 1 : 2

  const segments = []
  let buffer = []
  let bufferFlags = []

  const flush = () => {
    if (!buffer.length) return
    if (buffer.length >= minGroupSize) {
      let runningItem = null
      for (let i = buffer.length - 1; i >= 0; i--) {
        if (bufferFlags[i]) {
          runningItem = buffer[i]
          break
        }
      }
      segments.push({
        kind: 'process_group',
        id: `grp-${buffer[0].id}-${buffer.length}`,
        items: buffer,
        runningFlags: bufferFlags,
        summary: summarizeProcessRun(buffer),
        running: Boolean(runningItem),
        runningLabel: runningItem ? describeRunningStep(runningItem) : '',
      })
    } else {
      for (let i = 0; i < buffer.length; i++) {
        segments.push({ kind: 'item', item: buffer[i], running: bufferFlags[i] })
      }
    }
    buffer = []
    bufferFlags = []
  }

  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (isProcessItem(item)) {
      buffer.push(item)
      bufferFlags.push(itemRunningFlags[i])
    } else {
      flush()
      segments.push({ kind: 'item', item, running: itemRunningFlags[i] })
    }
  }
  flush()
  return segments
}

function describeRunningStep(item) {
  if (item.type === 'reasoning') return '正在思考…'
  if (item.type === 'command_execution') return `执行命令 · ${(item.command || '').slice(0, 60)}`
  if (item.type === 'file_change') return '修改文件…'
  if (item.type === 'web_search') return `网络检索 · ${(item.query || '').slice(0, 50)}`
  if (item.type === 'plan') return '更新执行计划…'
  return item.title || item.name || '调用工具…'
}

export function summarizeProcessRun(items = []) {
  let commands = 0
  let tools = 0
  let edits = 0
  let searches = 0
  let thoughts = 0
  let plans = 0

  for (const it of items) {
    if (it.type === 'command_execution') commands++
    else if (it.type === 'tool_call') tools++
    else if (it.type === 'file_change') edits += Array.isArray(it.changes) ? Math.max(1, it.changes.length) : 1
    else if (it.type === 'web_search') searches++
    else if (it.type === 'reasoning') thoughts++
    else if (it.type === 'plan') plans++
  }

  const parts = []
  if (commands > 0) parts.push(`${commands} 次命令`)
  if (tools > 0) parts.push(`${tools} 次工具`)
  if (edits > 0) parts.push(`${edits} 处文件修改`)
  if (searches > 0) parts.push(`${searches} 次检索`)
  if (thoughts > 0) parts.push(`${thoughts} 次思考`)
  if (plans > 0) parts.push(`${plans} 次计划`)

  const detail = parts.join('、')
  const total = items.length
  return {
    title: `已执行 ${total} 个步骤`,
    detail,
    total,
    primaryKind:
      commands >= tools && commands >= edits && commands > 0
        ? 'command_execution'
        : edits > 0
          ? 'file_change'
          : tools > 0
            ? 'tool_call'
            : searches > 0
              ? 'web_search'
              : 'reasoning',
  }
}
