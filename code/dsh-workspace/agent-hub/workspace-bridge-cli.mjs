#!/usr/bin/env node
/**
 * Loopback Workspace Bridge CLI for external AgentHub runtimes (Codex / Antigravity).
 *
 * Usage:
 *   UAW_BRIDGE_FILE=/path/to/bridge.json node code/dsh-workspace/agent-hub/workspace-bridge-cli.mjs <workspace> <action> [--session <id>] [--json '<payload>']
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--session' && argv[i + 1]) {
      flags.session = argv[++i]
    } else if (token === '--json' && argv[i + 1]) {
      flags.json = argv[++i]
    } else if (token === '--bridge-file' && argv[i + 1]) {
      flags.bridgeFile = argv[++i]
    } else {
      positional.push(token)
    }
  }
  return { workspace: positional[0] || '', action: positional[1] || '', flags }
}

async function main() {
  const { workspace, action, flags } = parseArgs(process.argv.slice(2))
  if (!workspace || !action) {
    console.error('Usage: workspace-bridge-cli.mjs <workspace> <action> [--session <id>] [--json <json>]')
    process.exit(2)
  }
  const bridgeFile =
    flags.bridgeFile ||
    process.env.UAW_BRIDGE_FILE ||
    (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'uaw', 'bridge.json') : '')
  if (!bridgeFile) {
    console.error('Missing UAW_BRIDGE_FILE or DSH_HOME environment variable.')
    process.exit(2)
  }
  const raw = await readFile(bridgeFile, 'utf8')
  const desc = JSON.parse(raw)
  if (!desc?.baseUrl || !desc?.token) {
    console.error('Invalid bridge descriptor file.')
    process.exit(2)
  }
  const args = flags.json ? JSON.parse(flags.json) : {}
  const body =
    action === 'context'
      ? { op: 'context', workspace, sessionId: flags.session || '', ...args }
      : { workspace, action, args, sessionId: flags.session || '' }

  const res = await fetch(`${desc.baseUrl.replace(/\/+$/, '')}/api/uaw.workspace-bridge`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${desc.token}`,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    console.error(`Bridge error (${res.status}): ${text}`)
    process.exit(1)
  }
  process.stdout.write(text + '\n')
}

main().catch((err) => {
  console.error(err?.message || String(err))
  process.exit(1)
})
