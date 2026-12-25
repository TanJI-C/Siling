/**
 * Lightweight RPC client for Siling Scratchpad (`随手记`).
 * Separated from `scratchpad-view.jsx` so lightweight consumers (like ResearchDesk)
 * do not eagerly pull Milkdown/CodeMirror into the core bundle.
 */

export async function scratchpadApi(session, op, payload = {}) {
  const res = await fetch('api/siling.scratchpad', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '随手记服务不可用')
  return data
}
