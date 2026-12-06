#!/usr/bin/env node
/**
 * Lightweight Local Control CLI for Unified Agent Workspace (`uaw-cli.mjs`).
 *
 * Allows running native coding agents (Codex, Antigravity, Bots) or power users
 * to interact with the live UAW AgentHub over its local HTTP RPC endpoint:
 * - Manage Git Worktrees (`worktree list | create | set-status`)
 * - Create nested Sub-topics (`subtopic create`)
 * - Manage tracked Work Items & Needs-You decision gates (`item list | add | set | comment | done`)
 * - Manage Bot memory (`memory forget`)
 *
 * Uses `UAW_RPC_URL` (default http://127.0.0.1:3081/api/uaw.rpc), `UAW_AUTH_COOKIE` (optional),
 * `UAW_SESSION_KEY`, and `UAW_BOT_ID` from environment when omitted on the command line.
 */

const argv = process.argv.slice(2)

function parseFlags(args) {
  const pos = []
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]
    if (tok.startsWith('--')) {
      const key = tok.slice(2)
      const next = args[i + 1]
      if (!next || next.startsWith('--')) {
        flags[key] = true
      } else {
        if (flags[key] !== undefined) {
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], next] : [flags[key], next]
        } else {
          flags[key] = next
        }
        i += 1
      }
    } else {
      pos.push(tok)
    }
  }
  return { pos, flags }
}

async function callRpc(op, payload = {}, flags = {}) {
  const url = String(flags.rpc || process.env.UAW_RPC_URL || 'http://127.0.0.1:3081/api/uaw.rpc')
  const headers = { 'Content-Type': 'application/json' }
  if (process.env.UAW_AUTH_COOKIE) headers.Cookie = process.env.UAW_AUTH_COOKIE
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ op, ...payload }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || `UAW RPC error (HTTP ${res.status})`)
  }
  return data
}

function usage() {
  console.log(`Usage: node uaw-cli.mjs <group> <action> [options]

Groups:
  worktree list [--cwd <path>]
  worktree create --repo <path> --name <name> [--branch <br>] [--base <ref>] [--status <st>] [--comment <text>] [--bind] [--session <key>]
  worktree bind <path> [--session <key>]
  worktree set-status <path> [--status todo|in-progress|in-review|completed] [--comment <text>]

  subtopic create --title <title> [--parent <sessionKey>] [--bot <botId>] [--mode clean|fork|handoff_summary|worktree_worker] [--prompt <text>]

  item list [--bot <botId>] [--all]
  item add --title <title> [--done-means <text>] [--description <text>] [--bot <botId>] [--status working|planned|needs_you]
  item set <idOrNum> [--status <st>] [--comment <text>] [--ask <question>] [--option <opt>] [--recommended <idx>] [--expected-version <v>]
  item done <idOrNum> [--comment <text>]

  memory forget --bot <botId> --fact <queryOrRef>
`)
}

async function main() {
  const { pos, flags } = parseFlags(argv)
  const [group, action, ...rest] = pos
  if (!group || group === 'help' || flags.help) {
    usage()
    return
  }

  let result
  if (group === 'worktree') {
    if (action === 'list') {
      result = await callRpc('git.worktrees.list', { cwd: flags.cwd || process.cwd() }, flags)
    } else if (action === 'create') {
      const bindKey = flags.session || (flags.bind ? process.env.UAW_SESSION_KEY || '' : '')
      result = await callRpc(
        'git.worktrees.create',
        {
          repoPath: flags.repo || process.cwd(),
          name: flags.name || '',
          branch: flags.branch || '',
          baseRef: flags.base || '',
          status: flags.status || 'in-progress',
          comment: flags.comment || '',
          ...(bindKey ? { bindSessionKey: bindKey } : {}),
        },
        flags,
      )
    } else if (action === 'bind') {
      const sessionKey = flags.session || process.env.UAW_SESSION_KEY || ''
      if (!sessionKey) throw new Error('缺少 --session <sessionKey> 或 UAW_SESSION_KEY')
      result = await callRpc(
        'sessions.bindWorktree',
        {
          sessionKey,
          worktreePath: rest[0] || flags.path || '',
          source: 'manual',
        },
        flags,
      )
    } else if (action === 'set-status') {
      result = await callRpc(
        'git.worktrees.updateMeta',
        {
          worktreePath: rest[0] || flags.path || process.cwd(),
          ...(flags.status ? { status: flags.status } : {}),
          ...(flags.comment !== undefined ? { comment: String(flags.comment) } : {}),
          ...(flags.name ? { displayName: String(flags.name) } : {}),
        },
        flags,
      )
    } else {
      throw new Error(`Unknown worktree action: ${action}`)
    }
  } else if (group === 'subtopic' && action === 'create') {
    result = await callRpc(
      'sessions.createSubtopic',
      {
        parentSessionKey: flags.parent || process.env.UAW_SESSION_KEY || null,
        botId: flags.bot || process.env.UAW_BOT_ID || null,
        title: flags.title || '新子话题',
        mode: flags.mode || 'clean',
        providerId: flags.provider || undefined,
        cwd: flags.cwd || undefined,
        initialPrompt: flags.prompt || '',
        autoSend: Boolean(flags.prompt),
      },
      flags,
    )
  } else if (group === 'item') {
    if (action === 'list') {
      result = await callRpc(
        'items.list',
        {
          ownerBotId: flags.bot || process.env.UAW_BOT_ID || null,
          includeClosed: Boolean(flags.all),
        },
        flags,
      )
    } else if (action === 'add') {
      result = await callRpc(
        'items.create',
        {
          ownerBotId: flags.bot || process.env.UAW_BOT_ID || null,
          sessionKey: flags.session || process.env.UAW_SESSION_KEY || null,
          title: flags.title || rest.join(' '),
          description: flags.description || '',
          doneMeans: flags['done-means'] || '',
          status: flags.status || 'working',
        },
        flags,
      )
    } else if (action === 'set' || action === 'comment' || action === 'done') {
      const target = rest[0]
      const options = flags.option
        ? Array.isArray(flags.option)
          ? flags.option
          : [flags.option]
        : []
      const question = flags.ask
        ? {
            prompt: String(flags.ask),
            options,
            recommended: flags.recommended != null ? Number(flags.recommended) : null,
          }
        : undefined
      result = await callRpc(
        'items.update',
        {
          itemId: target,
          status: action === 'done' ? 'done' : flags.status || undefined,
          comment: flags.comment || flags.text || '',
          expectedVersion: flags['expected-version'] != null ? Number(flags['expected-version']) : null,
          ...(question ? { question } : {}),
        },
        flags,
      )
    } else {
      throw new Error(`Unknown item action: ${action}`)
    }
  } else if (group === 'memory' && action === 'forget') {
    result = await callRpc(
      'bots.memory.forget',
      {
        botId: flags.bot || process.env.UAW_BOT_ID || '',
        fact: flags.fact || rest.join(' '),
      },
      flags,
    )
  } else {
    throw new Error(`Unknown command: ${group} ${action || ''}`)
  }

  console.log(JSON.stringify(result, null, 2))
}

main().catch((err) => {
  console.error(err?.message || String(err))
  process.exit(1)
})
