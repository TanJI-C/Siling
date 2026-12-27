/**
 * AgentHub Persistent Bots Studio, Subtopics, Items & Standalone Automations Scheduler.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseSessionKey } from './contract.mjs'
import { normalizeWorkspacePath } from './store.mjs'
import { buildHandoffPrompt } from './hub-history.mjs'
import {
  allocateUniqueBotSlug,
  appendBotJournalEntry,
  applyMemoryTidyUp,
  botHomeDir,
  cronMatchesDate,
  discoverCodexAutomations,
  ensureBotHome,
  forgetBotMemoryFact,
  getBotTemplate,
  getNextCronRun,
  normalizeAccent,
  normalizeAutomation,
  normalizeSchedule,
  parseMemoryFactLines,
  planMemoryTidyUp,
  readBotHomeBundle,
  readBotHomeFile,
  removeBotHomeFolder,
  validateCronExpr,
  writeBotHomeFile,
} from './hub-shared.mjs'

class _hubBotsAutomationsMethods {
  async createSubtopic({
    parentSessionKey = null,
    botId = null,
    title = '',
    mode = 'clean', // 'clean' | 'fork' | 'handoff_summary' | 'worktree_worker'
    providerId = '',
    targetId = 'local',
    cwd = '',
    initialPrompt = '',
    autoSend = false,
    worktree = null, // { repoPath, name, branch, baseRef, comment, status }
    itemId = null,
  } = {}) {
    await this.store.load()
    const parentMeta = parentSessionKey ? this.store.getSessionMeta(parentSessionKey) || {} : {}
    let parentDetail = null
    if (parentSessionKey) {
      parentDetail =
        this.liveSessions.get(parentSessionKey) ||
        (mode === 'handoff_summary' ? await this.loadSession(parentSessionKey).catch(() => null) : null) ||
        this._buildMergedSessions({ targetId, includeArchived: true }).sessions.find(
          (s) => s.sessionKey === parentSessionKey,
        ) ||
        null
    }

    const effectiveBotId = botId || parentMeta.botId || null
    const bot = effectiveBotId ? this.store.getBot(effectiveBotId) : null
    const effectiveProviderId =
      providerId ||
      parentDetail?.providerId ||
      bot?.providerId ||
      this.store.data.preferences.defaultProviderId ||
      [...this.providers.keys()][0]
    if (!effectiveProviderId) throw new Error('没有可用的 Agent 运行时')

    const cleanTitle = String(title || '').trim() || (mode === 'worktree_worker' ? 'Worktree 子任务' : '新子话题')
    const groupParentKey = this._resolveGroupRootSessionKey(parentSessionKey)

    // Mode 4: Spawn isolated Worktree + Worker session
    if (mode === 'worktree_worker') {
      const repoPath =
        worktree?.repoPath || cwd || parentDetail?.cwd || bot?.defaultCwd || this.defaultCwd
      const created = await this.createWorktree({
        repoPath,
        name: worktree?.name || cleanTitle,
        branch: worktree?.branch || '',
        baseRef: worktree?.baseRef || '',
        displayName: cleanTitle,
        comment: worktree?.comment || '',
        status: worktree?.status || 'in-progress',
        autoCreateSession: true,
        providerId: effectiveProviderId,
        initialPrompt: autoSend ? initialPrompt : '',
        botId: effectiveBotId,
        parentSessionKey: groupParentKey,
        itemId,
      })
      return {
        session: created.session,
        worktree: created.worktree,
        draftPrompt: autoSend ? '' : initialPrompt,
        autoSent: Boolean(autoSend && initialPrompt),
      }
    }

    // Mode 2: Native Fork (falls back to handoff_summary if provider does not support native fork)
    let createdSession = null
    let draftPrompt = String(initialPrompt || '').trim()

    if (
      mode === 'fork' &&
      parentSessionKey &&
      parentDetail?.providerId === effectiveProviderId &&
      this.providers.get(effectiveProviderId)?.meta?.capabilities?.sessionFork
    ) {
      createdSession = await this.forkSession(parentSessionKey)
      if (cleanTitle) {
        await this.renameSession(createdSession.sessionKey, cleanTitle).catch(() => {})
      }
    } else {
      const effectiveCwd =
        cwd ||
        (bot ? botHomeDir(this.botsRoot, bot.slug) : '') ||
        parentDetail?.cwd ||
        this.defaultCwd

      createdSession = await this.createSession({
        providerId: effectiveProviderId,
        targetId: targetId || parentDetail?.targetId || 'local',
        cwd: effectiveCwd,
        title: cleanTitle,
      })

      if (mode === 'handoff_summary' && parentDetail) {
        const srcName = this.providers.get(parentDetail.providerId)?.meta?.name || parentDetail.providerId
        const dstName = this.providers.get(effectiveProviderId)?.meta?.name || effectiveProviderId
        const summaryPrompt = buildHandoffPrompt({
          source: parentDetail,
          sourceProviderName: srcName,
          targetProviderName: dstName,
          git: null,
          mode: 'summary_brief',
          recentTurns: 4,
          customNote: draftPrompt || `围绕子话题「${cleanTitle}」继续独立推进，不要影响父会话主线。`,
        })
        draftPrompt = summaryPrompt
      }
    }

    const topicKind = mode === 'worktree_worker' ? 'worker' : 'subtopic'
    await this.store.patchSessionMeta(createdSession.sessionKey, {
      parentSessionKey: groupParentKey,
      topicKind,
      botId: effectiveBotId,
      worktreePath: null,
      ...(cleanTitle ? { alias: cleanTitle } : {}),
    })

    const decorated = this._decorateDetail(this.liveSessions.get(createdSession.sessionKey) || createdSession)
    this.emitEvent('session.updated', {
      sessionKey: decorated.sessionKey,
      patch: {
        title: decorated.title,
        parentSessionKey: groupParentKey,
        topicKind,
        botId: effectiveBotId,
      },
    })

    if (itemId) {
      await this.store
        .updateItem(itemId, {
          addLink: { kind: 'session', ref: decorated.sessionKey, label: decorated.title },
        })
        .catch(() => {})
      this.emitEvent('items.updated', { items: this.store.listItems({ includeClosed: true }) })
    }

    let sent = false
    if (autoSend && draftPrompt) {
      await this.sendPrompt(decorated.sessionKey, { text: draftPrompt })
      sent = true
    }

    return {
      session: decorated,
      draftPrompt: sent ? '' : draftPrompt,
      autoSent: sent,
    }
  }

  /* ==========================================================================
   * Structured Work Items (`items.*`) + Auto Journal on Close
   * ======================================================================== */

  async listItems({ ownerBotId = null, sessionKey = null, includeClosed = true } = {}) {
    await this.store.load()
    return this.store.listItems({ ownerBotId, sessionKey, includeClosed })
  }

  async createItem(payload = {}) {
    await this.store.load()
    const item = await this.store.createItem(payload)
    const items = this.store.listItems({ includeClosed: true })
    this.emitEvent('items.updated', { items, item })
    if (item.ownerBotId) {
      this.emitEvent('bots.updated', { bots: await this.listBots() })
    }
    return { item, items }
  }

  async updateItem({ itemId, expectedVersion = null, comment = '', actor = { kind: 'owner' }, ...patch } = {}) {
    await this.store.load()
    const { item, justClosed } = await this.store.updateItem(itemId, patch, {
      expectedVersion,
      actor,
      comment,
    })

    let journalEntry = null
    if (justClosed && item.ownerBotId) {
      const bot = this.store.getBot(item.ownerBotId)
      if (bot) {
        journalEntry = await appendBotJournalEntry(this.botsRoot, bot, item).catch(() => null)
      }
    }

    const items = this.store.listItems({ includeClosed: true })
    this.emitEvent('items.updated', { items, item })
    if (item.ownerBotId) {
      this.emitEvent('bots.updated', { bots: await this.listBots() })
    }
    return { item, items, journalEntry }
  }

  async answerItem({ itemId, answerText = '', optionIndex = null, sendToSession = true } = {}) {
    await this.store.load()
    const existing = this.store.getItem(itemId)
    if (!existing) throw new Error(`未找到工作项: ${itemId}`)
    const chosenOption =
      optionIndex != null && Array.isArray(existing.question?.options)
        ? existing.question.options[Number(optionIndex)] || ''
        : ''
    const finalAnswer = String(answerText || chosenOption || '').trim()
    if (!finalAnswer) throw new Error('请填写回复内容或选择一个方案')

    const { item } = await this.store.updateItem(
      existing.id,
      {
        status: 'working',
        answer: {
          text: finalAnswer,
          optionIndex: optionIndex != null ? Number(optionIndex) : null,
          answeredAt: new Date().toISOString(),
        },
      },
      {
        actor: { kind: 'owner' },
        comment: `已回复决策：${finalAnswer}`,
      },
    )

    let delivered = false
    if (sendToSession && item.sessionKey) {
      const replyPrompt = [
        `[工作项 #${item.number} 决策回复：${item.title}]`,
        existing.question?.prompt ? `原问题：${existing.question.prompt}` : '',
        `用户决定：${finalAnswer}`,
        '请按此决定继续推进。',
      ]
        .filter(Boolean)
        .join('\n')
      try {
        await this.sendPrompt(item.sessionKey, { text: replyPrompt })
        delivered = true
      } catch {
        delivered = false
      }
    }

    const items = this.store.listItems({ includeClosed: true })
    this.emitEvent('items.updated', { items, item })
    if (item.ownerBotId) {
      this.emitEvent('bots.updated', { bots: await this.listBots() })
    }
    return { item, items, delivered }
  }

  async deleteItem({ itemId } = {}) {
    await this.store.load()
    const ok = await this.store.deleteItem(itemId)
    const items = this.store.listItems({ includeClosed: true })
    this.emitEvent('items.updated', { items })
    return { ok, items }
  }

  /* ==========================================================================
   * Persistent Bots (`bots.*`): Home dir, SOUL/MEMORY, Chat Tree, Schedules
   * ======================================================================== */

  async _enrichBot(bot) {
    const bundle = await readBotHomeBundle(this.botsRoot, bot).catch(() => ({
      homeDir: botHomeDir(this.botsRoot, bot.slug),
      soulDescription: bot.purpose || '',
      memoryLineCount: 0,
      topicFiles: [],
      journalFiles: [],
    }))
    const botItems = this.store.listItems({ ownerBotId: bot.id, includeClosed: false })
    const needsYouCount = botItems.filter((it) => it.status === 'needs_you').length
    const allSessions = this._buildMergedSessions({ targetId: bot.targetId || 'local', includeArchived: false }).sessions
    const botSessions = allSessions.filter((s) => s.botId === bot.id)
    const runningCount = botSessions.filter((s) => s.status === 'running').length
    const waitingSessionCount = botSessions.filter(
      (s) => s.status === 'waiting_approval' || s.status === 'waiting_input',
    ).length
    return {
      ...bot,
      homeDir: bundle.homeDir,
      soulDescription: bundle.soulDescription || bot.purpose || '',
      memoryLineCount: bundle.memoryLineCount,
      topicFiles: bundle.topicFiles,
      journalFiles: bundle.journalFiles,
      openItemCount: botItems.length,
      needsYouCount: needsYouCount + waitingSessionCount,
      runningCount,
      sessionCount: botSessions.length,
    }
  }

  async listBots() {
    await this.store.load()
    const list = this.store.listBots()
    return Promise.all(list.map((b) => this._enrichBot(b)))
  }

  async createBot({
    name = '',
    purpose = '',
    templateId = '',
    providerId = '',
    targetId = 'local',
    defaultCwd = '',
    accent = '',
    icon = '',
    soul = '',
  } = {}) {
    await this.store.load()
    const tpl = templateId ? getBotTemplate(templateId) : null
    const cleanName = String(name || tpl?.name || '新常驻 Bot').trim().slice(0, 60)
    if (!cleanName) throw new Error('Bot 名称不能为空')

    const slug = await allocateUniqueBotSlug(this.botsRoot, cleanName)
    const pid =
      providerId || this.store.data.preferences.defaultProviderId || [...this.providers.keys()][0] || 'codex'
    const id = `bot-${randomUUID().slice(0, 8)}`
    const schedules = (tpl?.schedules || []).map((s) => normalizeSchedule({ ...s, enabled: false }))

    const record = {
      id,
      slug,
      name: cleanName,
      purpose: String(purpose || tpl?.shortDesc || '').trim().slice(0, 240),
      accent: normalizeAccent(accent || tpl?.accent || 'indigo'),
      icon: String(icon || tpl?.icon || 'bot'),
      providerId: pid,
      targetId: targetId || 'local',
      defaultCwd: defaultCwd ? normalizeWorkspacePath(defaultCwd) : this.defaultCwd,
      templateId: tpl?.id || null,
      paused: false,
      homeSessionKey: null,
      schedules,
    }

    await ensureBotHome(this.botsRoot, record, { initialSoul: soul || tpl?.soul || '' })
    const saved = await this.store.upsertBot(record)
    const enriched = await this._enrichBot(saved)
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots, bot: enriched })
    return { bot: enriched, bots }
  }

  async updateBot({ botId, name, purpose, providerId, targetId, defaultCwd, accent, icon, paused } = {}) {
    await this.store.load()
    const existing = this.store.getBot(botId)
    if (!existing) throw new Error(`未找到 Bot: ${botId}`)

    const next = {
      ...existing,
      ...(typeof name === 'string' && name.trim() ? { name: name.trim().slice(0, 60) } : {}),
      ...(typeof purpose === 'string' ? { purpose: purpose.trim().slice(0, 240) } : {}),
      ...(typeof providerId === 'string' && providerId ? { providerId } : {}),
      ...(typeof targetId === 'string' && targetId ? { targetId } : {}),
      ...(typeof defaultCwd === 'string'
        ? { defaultCwd: defaultCwd.trim() ? normalizeWorkspacePath(defaultCwd) : '' }
        : {}),
      ...(typeof accent === 'string' && accent ? { accent: normalizeAccent(accent) } : {}),
      ...(typeof icon === 'string' && icon ? { icon } : {}),
      ...(typeof paused === 'boolean' ? { paused } : {}),
    }

    await ensureBotHome(this.botsRoot, next)
    const saved = await this.store.upsertBot(next)
    const enriched = await this._enrichBot(saved)
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots, bot: enriched })
    return { bot: enriched, bots }
  }

  async deleteBot({ botId, removeFiles = false } = {}) {
    await this.store.load()
    const existing = this.store.getBot(botId)
    if (!existing) throw new Error(`未找到 Bot: ${botId}`)
    await this.store.deleteBot(botId)
    if (removeFiles) {
      await removeBotHomeFolder(this.botsRoot, existing)
    }
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return { ok: true, bots }
  }

  /**
   * Ensure and return a Bot's persistent Home Chat session.
   * Mirrors Orca's `bot-home-lifecycle.ts`: if the Bot's runtime provider changed,
   * gracefully rotates to a new Home Chat on the new runtime.
   */
  async openBotHome({ botId } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const homeDir = await ensureBotHome(this.botsRoot, bot)

    if (bot.homeSessionKey) {
      try {
        const parsed = parseSessionKey(bot.homeSessionKey)
        if (parsed.providerId === bot.providerId && this.providers.has(bot.providerId)) {
          const loaded = await this.loadSession(bot.homeSessionKey, { cwd: homeDir })
          return { bot: await this._enrichBot(bot), session: loaded, created: false }
        }
      } catch {
        // Home session missing or provider changed — rotate below
      }
    }

    const created = await this.createSession({
      providerId: bot.providerId,
      targetId: bot.targetId || 'local',
      cwd: homeDir,
      title: `${bot.name} · 主对话`,
    })
    await this.store.patchSessionMeta(created.sessionKey, {
      botId: bot.id,
      topicKind: 'home',
      pinned: true,
      alias: `${bot.name} · 主对话`,
    })
    await this.store.upsertBot({ ...bot, homeSessionKey: created.sessionKey })
    const decorated = this._decorateDetail(this.liveSessions.get(created.sessionKey) || created)
    this.emitEvent('session.updated', {
      sessionKey: decorated.sessionKey,
      patch: {
        title: decorated.title,
        botId: bot.id,
        topicKind: 'home',
        pinned: true,
      },
    })
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return { bot: await this._enrichBot(this.store.getBot(bot.id)), session: decorated, created: true }
  }

  /**
   * Orca-style prioritized Bot chat tree (`Home > Needs You > Replying > Recent > Archived`)
   * with nested child workers under each chat.
   */
  async getBotChatTree({ botId } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)

    const merged = this._buildMergedSessions({ targetId: bot.targetId || 'local', includeArchived: true }).sessions
    const botSessions = merged.filter((s) => s.botId === bot.id)
    const byKey = new Map(botSessions.map((s) => [s.sessionKey, s]))
    const rootSet = new Set()
    const childrenByParent = new Map()
    const topChats = []

    for (const s of botSessions) {
      const parentKey = s.parentSessionKey
      if (!parentKey || parentKey === s.sessionKey || !byKey.has(parentKey)) {
        rootSet.add(s.sessionKey)
        topChats.push(s)
      }
    }
    for (const s of botSessions) {
      if (rootSet.has(s.sessionKey)) continue
      const visited = new Set([s.sessionKey])
      let cur = s.parentSessionKey
      let resolvedRoot = ''
      while (cur && byKey.has(cur)) {
        if (rootSet.has(cur)) {
          resolvedRoot = cur
          break
        }
        if (visited.has(cur)) break
        visited.add(cur)
        cur = byKey.get(cur)?.parentSessionKey
      }
      if (resolvedRoot) {
        if (!childrenByParent.has(resolvedRoot)) childrenByParent.set(resolvedRoot, [])
        childrenByParent.get(resolvedRoot).push(s)
      } else {
        rootSet.add(s.sessionKey)
        topChats.push(s)
      }
    }

    const rankOf = (chat, kids) => {
      if (chat.sessionKey === bot.homeSessionKey && !chat.archived) return 0
      if (chat.archived) return 4
      const waiting =
        chat.status === 'waiting_approval' ||
        chat.status === 'waiting_input' ||
        kids.some((k) => k.status === 'waiting_approval' || k.status === 'waiting_input')
      if (waiting) return 1
      if (chat.status === 'running' || kids.some((k) => k.status === 'running')) return 2
      return 3
    }

    const rows = topChats
      .map((chat) => {
        const workers = (childrenByParent.get(chat.sessionKey) || []).sort(
          (a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0),
        )
        const runningWorkers = workers.filter((w) => w.status === 'running').length
        const waitingWorkers = workers.filter(
          (w) => w.status === 'waiting_approval' || w.status === 'waiting_input',
        ).length
        return {
          ...chat,
          isHome: chat.sessionKey === bot.homeSessionKey || chat.topicKind === 'home',
          workers,
          runningWorkers,
          waitingWorkers,
          _rank: rankOf(chat, workers),
        }
      })
      .sort((a, b) => {
        if (a._rank !== b._rank) return a._rank - b._rank
        return Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0)
      })

    return {
      bot: await this._enrichBot(bot),
      chats: rows,
      items: this.store.listItems({ ownerBotId: bot.id, includeClosed: true }),
    }
  }

  async readBotFiles({ botId } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    await ensureBotHome(this.botsRoot, bot)
    const bundle = await readBotHomeBundle(this.botsRoot, bot)
    const facts = parseMemoryFactLines(bundle.memory)
    return { ...bundle, facts }
  }

  async readBotFile({ botId, path } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    return readBotHomeFile(this.botsRoot, bot, path)
  }

  async writeBotFile({ botId, path, content } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const written = await writeBotHomeFile(this.botsRoot, bot, path, content)
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return written
  }

  async forgetBotMemory({ botId, fact } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const res = await forgetBotMemoryFact(this.botsRoot, bot, fact)
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return res
  }

  async previewBotMemoryTidy({ botId, ops = null } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const { content } = await readBotHomeFile(this.botsRoot, bot, 'MEMORY.md')
    return planMemoryTidyUp(content, ops)
  }

  async applyBotMemoryTidy({ botId, ops = null } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const { content } = await readBotHomeFile(this.botsRoot, bot, 'MEMORY.md')
    const plan = planMemoryTidyUp(content, ops)
    const applied = await applyMemoryTidyUp(this.botsRoot, bot, plan)
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return { ...applied, plan }
  }

  async saveBotSchedule({ botId, schedule } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const norm = normalizeSchedule(schedule || {})
    if (!norm.prompt) throw new Error('定时任务提示词不能为空')
    const prev = Array.isArray(bot.schedules) ? bot.schedules : []
    const idx = prev.findIndex((s) => s.id === norm.id)
    const nextSchedules = idx >= 0 ? prev.map((s, i) => (i === idx ? { ...s, ...norm } : s)) : [...prev, norm]
    await this.store.upsertBot({ ...bot, schedules: nextSchedules })
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return { schedule: norm, bots }
  }

  async deleteBotSchedule({ botId, scheduleId } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    const nextSchedules = (bot.schedules || []).filter((s) => s.id !== scheduleId)
    await this.store.upsertBot({ ...bot, schedules: nextSchedules })
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return { ok: true, bots }
  }

  async runBotScheduleNow({ botId, scheduleId } = {}) {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`未找到 Bot: ${botId}`)
    if (bot.paused) throw new Error(`Bot "${bot.name}" 当前已暂停`)
    const sch = (bot.schedules || []).find((s) => s.id === scheduleId)
    if (!sch) throw new Error(`未找到定时计划: ${scheduleId}`)
    const homeDir = await ensureBotHome(this.botsRoot, bot)

    const stamp = new Date().toISOString().slice(5, 16).replace('T', ' ')
    const session = await this.createSession({
      providerId: bot.providerId,
      targetId: bot.targetId || 'local',
      cwd: homeDir,
      title: `⏱ ${sch.name} (${stamp})`,
    })
    await this.store.patchSessionMeta(session.sessionKey, {
      botId: bot.id,
      parentSessionKey: bot.homeSessionKey || null,
      topicKind: 'automation',
      alias: `⏱ ${sch.name} (${stamp})`,
    })

    const now = new Date()
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`
    let status = 'running'
    try {
      await this.sendPrompt(session.sessionKey, { text: sch.prompt })
    } catch (err) {
      status = 'failed'
      this.recordDiagnostic('error', `Bot schedule "${sch.name}" failed: ${err?.message || err}`)
    }

    const nextSchedules = (bot.schedules || []).map((s) =>
      s.id === sch.id
        ? {
            ...s,
            lastRunAt: now.toISOString(),
            lastRunMinuteKey: minuteKey,
            lastSessionKey: session.sessionKey,
            lastStatus: status,
          }
        : s,
    )
    await this.store.upsertBot({ ...bot, schedules: nextSchedules })
    const bots = await this.listBots()
    this.emitEvent('bots.updated', { bots })
    return {
      session: this._decorateDetail(this.liveSessions.get(session.sessionKey) || session),
      bots,
    }
  }

  _enrichAutomation(auto) {
    if (!auto) return null
    const nextRunAt = auto.enabled && auto.cron ? getNextCronRun(auto.cron) : null
    return { ...auto, nextRunAt }
  }

  _listEnrichedAutomations() {
    return this.store.listAutomations().map((a) => this._enrichAutomation(a))
  }

  async listAutomations({ includeCodex = true, codexHome = '' } = {}) {
    await this.store.load()
    const automations = this._listEnrichedAutomations()
    const codexAutomations = includeCodex
      ? await discoverCodexAutomations({ codexHome }).catch(() => [])
      : []
    return { automations, codexAutomations }
  }

  async saveAutomation(raw = {}) {
    await this.store.load()
    const existing = raw?.id ? this.store.getAutomation(raw.id) : null
    const merged = {
      ...(existing || {}),
      ...raw,
      id: existing?.id || raw?.id || undefined,
    }
    const norm = normalizeAutomation(merged)
    if (!norm.name) throw new Error('自动化任务名称不能为空')
    if (!norm.prompt) throw new Error('自动化任务指令不能为空')
    const cronCheck = validateCronExpr(norm.cron)
    if (!cronCheck.valid) throw new Error(cronCheck.error || 'Cron 表达式无效')
    norm.cron = cronCheck.normalized
    if (!norm.providerId) {
      const firstRunnable = [...this.providers.values()].find(
        (p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
      )
      norm.providerId = firstRunnable?.id || 'codex'
    }
    if (norm.providerId === 'chatgpt-web') {
      throw new Error('自动化任务不支持网页伴随模式，请选择 Codex、Antigravity 或 DSH 内置')
    }
    const saved = await this.store.upsertAutomation(norm)
    const automations = this._listEnrichedAutomations()
    this.emitEvent('automations.updated', { automations })
    return { automation: this._enrichAutomation(saved), automations }
  }

  async toggleAutomation({ id, enabled } = {}) {
    await this.store.load()
    const existing = this.store.getAutomation(id)
    if (!existing) throw new Error(`未找到自动化任务: ${id}`)
    const nextEnabled = enabled === undefined ? !existing.enabled : Boolean(enabled)
    const saved = await this.store.upsertAutomation({ ...existing, enabled: nextEnabled })
    const automations = this._listEnrichedAutomations()
    this.emitEvent('automations.updated', { automations })
    return { automation: this._enrichAutomation(saved), automations }
  }

  async deleteAutomation({ id } = {}) {
    await this.store.load()
    const ok = await this.store.deleteAutomation(id)
    if (!ok) throw new Error(`未找到自动化任务: ${id}`)
    const automations = this._listEnrichedAutomations()
    this.emitEvent('automations.updated', { automations })
    return { ok: true, automations }
  }

  async runAutomationNow({ id } = {}) {
    await this.store.load()
    const auto = this.store.getAutomation(id)
    if (!auto) throw new Error(`未找到自动化任务: ${id}`)
    const providerId = auto.providerId
    if (!this.providers.has(providerId)) {
      throw new Error(`执行运行时 "${providerId}" 当前未注册或不可用`)
    }

    const now = new Date()
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`
    const stamp = now.toISOString().slice(5, 16).replace('T', ' ')
    const targetId = auto.targetId || 'local'
    const cwd = auto.cwd || ''

    let session = null
    if (auto.sessionMode === 'reuse' && auto.lastSessionKey) {
      try {
        const parsed = parseSessionKey(auto.lastSessionKey)
        if (parsed.providerId === providerId && (parsed.targetId || 'local') === targetId) {
          session = await this.loadSession(auto.lastSessionKey, { cwd })
        }
      } catch {
        session = null
      }
    }

    if (!session) {
      const title = `⏱ ${auto.name}${auto.sessionMode === 'reuse' ? '' : ` (${stamp})`}`
      session = await this.createSession({
        providerId,
        targetId,
        cwd,
        title,
      })
      await this.store.patchSessionMeta(session.sessionKey, {
        topicKind: 'automation',
        automationId: auto.id,
        alias: title,
      })
      this.emitEvent('session.updated', {
        sessionKey: session.sessionKey,
        patch: { title, topicKind: 'automation', automationId: auto.id },
      })
    }

    let status = 'running'
    let errMsg = null
    try {
      await this.sendPrompt(session.sessionKey, { text: auto.prompt })
    } catch (err) {
      status = 'failed'
      errMsg = err?.message || String(err)
      this.recordDiagnostic('error', `Automation "${auto.name}" failed: ${errMsg}`)
    }

    const runEntry = {
      id: `run-${randomUUID().slice(0, 8)}`,
      startedAt: now.toISOString(),
      status,
      sessionKey: session.sessionKey,
      error: errMsg,
    }
    const prevRuns = Array.isArray(auto.runs) ? auto.runs : []
    const nextAuto = await this.store.upsertAutomation({
      ...auto,
      lastRunAt: now.toISOString(),
      lastRunMinuteKey: minuteKey,
      lastSessionKey: session.sessionKey,
      lastStatus: status,
      runCount: (Number(auto.runCount) || 0) + 1,
      runs: [runEntry, ...prevRuns].slice(0, 20),
    })
    const automations = this._listEnrichedAutomations()
    this.emitEvent('automations.updated', { automations })
    return {
      automation: this._enrichAutomation(nextAuto),
      session: this._decorateDetail(this.liveSessions.get(session.sessionKey) || session),
      automations,
    }
  }

  async _tickBotSchedules() {
    await this.store.load()
    const now = new Date()
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`
    for (const bot of this.store.listBots()) {
      if (bot.paused || !this.providers.has(bot.providerId)) continue
      for (const sch of bot.schedules || []) {
        if (!sch.enabled || !sch.cron || sch.lastRunMinuteKey === minuteKey) continue
        if (cronMatchesDate(sch.cron, now)) {
          await this.runBotScheduleNow({ botId: bot.id, scheduleId: sch.id }).catch(() => {})
        }
      }
    }
    for (const auto of this.store.listAutomations()) {
      if (!auto.enabled || !auto.cron || !this.providers.has(auto.providerId)) continue
      if (auto.lastRunMinuteKey === minuteKey) continue
      if (cronMatchesDate(auto.cron, now)) {
        await this.runAutomationNow({ id: auto.id }).catch(() => {})
      }
    }
  }

}

export const hubBotsAutomationsMethods = Object.fromEntries(
  Object.getOwnPropertyNames(_hubBotsAutomationsMethods.prototype)
    .filter((k) => k !== 'constructor')
    .map((k) => [k, _hubBotsAutomationsMethods.prototype[k]]),
)
