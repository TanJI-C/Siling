#!/usr/bin/env node
/**
 * Loopback Workspace Bridge CLI for external AgentHub runtimes (Codex / Antigravity).
 *
 * Usage:
 *   node code/dsh-workspace/agent-hub/workspace-bridge-cli.mjs list
 *   node code/dsh-workspace/agent-hub/workspace-bridge-cli.mjs describe <workspace>
 *   node code/dsh-workspace/agent-hub/workspace-bridge-cli.mjs <workspace> <action> [--session <id>] [--json '<payload>' | --json-file <path> | --stdin]
 */

import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const WORKTREE_ROOT = resolve(__dirname, '../../..')

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--session' && argv[i + 1]) {
      flags.session = argv[++i]
    } else if (token === '--json' && argv[i + 1]) {
      flags.json = argv[++i]
    } else if (token === '--json-file' && argv[i + 1]) {
      flags.jsonFile = argv[++i]
    } else if (token === '--stdin') {
      flags.stdin = true
    } else if (token === '--bridge-file' && argv[i + 1]) {
      flags.bridgeFile = argv[++i]
    } else if (token === '--help' || token === '-h') {
      flags.help = true
    } else {
      positional.push(token)
    }
  }
  return { workspace: positional[0] || '', action: positional[1] || '', flags }
}

function isPidAlive(pid) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return null
  try {
    process.kill(num, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM' ? true : false
  }
}

async function readBridgeCandidate(filePath, priority) {
  try {
    const [raw, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
    const desc = JSON.parse(raw)
    if (!desc?.baseUrl || !desc?.token) return null
    return {
      filePath,
      baseUrl: String(desc.baseUrl).replace(/\/+$/, ''),
      token: String(desc.token),
      alive: isPidAlive(desc.pid),
      updatedMs: Date.parse(desc.updatedAt || '') || info.mtimeMs || 0,
      priority,
    }
  } catch {
    return null
  }
}

export async function discoverBridgeDescriptor(explicitFile = '', env = process.env) {
  if (explicitFile) {
    const direct = await readBridgeCandidate(resolve(explicitFile), 0)
    if (!direct) throw new Error(`Invalid or missing bridge descriptor: ${explicitFile}`)
    return direct
  }
  if (env.UAW_BRIDGE_FILE) {
    const direct = await readBridgeCandidate(resolve(env.UAW_BRIDGE_FILE), 1)
    if (!direct) throw new Error(`Invalid or missing UAW_BRIDGE_FILE: ${env.UAW_BRIDGE_FILE}`)
    return direct
  }

  const candidates = []
  const seen = new Set()
  const add = (p, priority) => {
    if (!p) return
    const r = resolve(p)
    if (seen.has(r)) return
    seen.add(r)
    candidates.push({ path: r, priority })
  }

  if (env.UAW_DATA_DIR) add(join(env.UAW_DATA_DIR, 'bridge.json'), 2)
  if (env.DSH_HOME) {
    add(join(env.DSH_HOME, 'uaw', 'bridge.json'), 2)
    add(join(env.DSH_HOME, 'harness', 'uaw', 'bridge.json'), 2)
  }

  const runtimeDir = join(WORKTREE_ROOT, 'data', 'runtime')
  if (existsSync(runtimeDir)) {
    try {
      const entries = await readdir(runtimeDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name.startsWith('dsh-') || entry.name === 'uaw')) {
          add(join(runtimeDir, entry.name, 'uaw', 'bridge.json'), 3)
          add(join(runtimeDir, entry.name, 'harness', 'uaw', 'bridge.json'), 3)
          add(join(runtimeDir, entry.name, 'bridge.json'), 3)
        }
      }
    } catch {}
  }
  add(join(homedir(), '.dsh', 'uaw', 'bridge.json'), 4)

  const loaded = []
  for (const c of candidates) {
    const item = await readBridgeCandidate(c.path, c.priority)
    if (item) loaded.push(item)
  }
  if (!loaded.length) {
    throw new Error('Missing UAW_BRIDGE_FILE and no running workspace bridge.json found.')
  }
  loaded.sort((a, b) => {
    const rank = (v) => (v === true ? 2 : v === null ? 1 : 0)
    const ar = rank(a.alive)
    const br = rank(b.alive)
    if (ar !== br) return br - ar
    if (a.priority !== b.priority) return a.priority - b.priority
    return b.updatedMs - a.updatedMs
  })
  return loaded[0]
}

async function readAllStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function loadJsonPayload(flags) {
  if (flags.jsonFile) {
    const raw = await readFile(resolve(flags.jsonFile), 'utf8')
    return raw.trim() ? JSON.parse(raw) : {}
  }
  if (flags.stdin) {
    const raw = await readAllStdin()
    return raw.trim() ? JSON.parse(raw) : {}
  }
  if (flags.json) {
    return JSON.parse(flags.json)
  }
  return {}
}

async function callBridge(desc, body) {
  const res = await fetch(`${desc.baseUrl}/api/uaw.workspace-bridge`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${desc.token}`,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Bridge error (${res.status}): ${text}`)
  }
  return text
}

async function main() {
  const { workspace, action, flags } = parseArgs(process.argv.slice(2))
  if (flags.help || !workspace) {
    console.error(
      'Usage:\n' +
        '  workspace-bridge-cli.mjs list\n' +
        '  workspace-bridge-cli.mjs describe <workspace>\n' +
        '  workspace-bridge-cli.mjs <workspace> <action> [--session <id>] [--json <json> | --json-file <path> | --stdin]',
    )
    process.exit(flags.help ? 0 : 2)
  }

  const desc = await discoverBridgeDescriptor(flags.bridgeFile || '')

  if (workspace === 'list') {
    const text = await callBridge(desc, { op: 'list' })
    process.stdout.write(text + '\n')
    return
  }

  if (workspace === 'describe') {
    const text = await callBridge(desc, { op: 'list' })
    const parsed = JSON.parse(text)
    const target = String(action || '').trim().toLowerCase()
    const match = (parsed.workspaces || []).find((w) => w.workspace === target)
    if (!match) {
      throw new Error(`Workspace not found: ${target || '(empty)'}`)
    }
    process.stdout.write(JSON.stringify(match, null, 2) + '\n')
    return
  }

  if (!action) {
    console.error('Missing <action>. Run "workspace-bridge-cli.mjs describe ' + workspace + '" to inspect actions.')
    process.exit(2)
  }

  const args = await loadJsonPayload(flags)
  const body =
    action === 'context'
      ? { op: 'context', workspace, sessionId: flags.session || '', ...args }
      : { workspace, action, args, sessionId: flags.session || '' }

  const text = await callBridge(desc, body)
  process.stdout.write(text + '\n')
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(__filename)
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message || String(err))
    process.exit(1)
  })
}
