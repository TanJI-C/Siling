/**
 * AgentHub Session Branching/Forking, Edit-and-Resend, Migration & Handoff Prompt Builders.
 */

import {
  BRANCH_CONTEXT_END,
  BRANCH_CONTEXT_START,
  inferWorkspaceOrigin,
  makeSessionKey,
  normalizeSessionSummary,
  normalizeTurn,
  normalizeWorkspaceOrigin,
  parseSessionKey,
  stripInjectedPromptEnvelopes,
} from './contract.mjs'
import {
  isUnifiedPermissionProvider,
  normalizeUnifiedPermissionProfile,
  resolveUnifiedPermissionPatch,
  toNativePermission,
} from './permissions.mjs'
import { normalizeQuoteList } from './quotes.mjs'
import { normalizeWorkspacePath } from './store.mjs'
import { inspectGitWorkspace } from './hub-shared.mjs'

class _hubHistoryMethods {
  _lookupSessionCwd(sessionKey) {
    if (!sessionKey) return ''
    const live = this.liveSessions.get(sessionKey)
    if (live?.cwd) return live.cwd
    for (const cached of this.providerSessionsCache.values()) {
      const hit = cached?.rows?.find?.((r) => r?.sessionKey === sessionKey)
      if (hit?.cwd) return hit.cwd
    }
    return ''
  }

  _resolveSessionWorktreeKey(sessionKey) {
    if (!sessionKey) return ''
    const meta = this.store.data?.sessions?.[sessionKey] || {}
    if (meta.worktreePath) return normalizeWorkspacePath(meta.worktreePath)
    const cwd = this._lookupSessionCwd(sessionKey)
    if (cwd) {
      const m = /^(.+?\/\.worktrees\/[^/]+)(?:\/.*)?$/.exec(normalizeWorkspacePath(cwd))
      if (m?.[1]) return m[1]
    }
    return ''
  }

  /**
   * Resolve the top-most active root session for a lineage group so newly branched
   * sessions / subtopics / worktree workers attach directly at one flat level (max 2 tiers)
   * instead of recursively nesting under derived child sessions.
   */
  _resolveGroupRootSessionKey(sessionKey) {
    if (!sessionKey) return null
    const sessions = this.store.data?.sessions || {}
    const startWt = this._resolveSessionWorktreeKey(sessionKey)
    let cur = sessionKey
    const visited = new Set([cur])
    while (cur) {
      const parent = sessions[cur]?.parentSessionKey
      if (!parent || visited.has(parent)) break
      const parentMeta = sessions[parent]
      if (parentMeta?.archived || parentMeta?.supersededBy) break
      if (this._resolveSessionWorktreeKey(parent) !== startWt) break
      visited.add(parent)
      cur = parent
    }
    return cur
  }

  async forkSession(sessionKey, { turnId = null, turnIndex = null, title = '' } = {}) {
    await this.store.load()
    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (meta.capabilities.readOnly) {
      throw new Error('只读会话不支持直接分支，请使用「迁移 Agent」继续')
    }
    const source = this.liveSessions.get(sessionKey) || (await this.loadSession(sessionKey))
    const sourceMeta = this.store.getSessionMeta(sessionKey) || {}
    const parentOrigin =
      normalizeWorkspaceOrigin(sourceMeta.workspaceOrigin) ||
      normalizeWorkspaceOrigin(source?.workspaceOrigin) ||
      inferWorkspaceOrigin(nativeSessionId)
    const sourceTurns = this._hydrateTurnQuotes(
      sessionKey,
      this._hydrateTurnAttachments(
        sessionKey,
        Array.isArray(source.turns) ? source.turns : [],
        { includePending: true },
      ),
      { includePending: true },
    )
    const sourceInherited = await this.store.getInheritedTurns(sessionKey)

    let resolvedIdx = null
    let resolvedInheritedIdx = null
    if (turnId) {
      const found = sourceTurns.findIndex((t) => t.id === turnId)
      if (found >= 0) {
        resolvedIdx = found
      } else {
        const inhFound = sourceInherited.findIndex((t) => t.id === turnId)
        if (inhFound < 0) throw new Error(`未找到指定的回复轮次: ${turnId}`)
        resolvedInheritedIdx = inhFound
      }
    } else if (typeof turnIndex === 'number' && Number.isInteger(turnIndex)) {
      if (turnIndex < 0 || turnIndex >= sourceTurns.length) {
        throw new Error(`指定的轮次索引越界: ${turnIndex}`)
      }
      resolvedIdx = turnIndex
    }

    if (resolvedIdx !== null && sourceTurns[resolvedIdx]?.status === 'running') {
      throw new Error('当前回复仍在生成中，请等待完成后再分支')
    }

    const isTail = resolvedInheritedIdx === null && (resolvedIdx === null || resolvedIdx === sourceTurns.length - 1)
    const baseTitle =
      String(source.title || '新会话')
        .replace(/^\[分支(?:\s*#\d+)?\]\s*/, '')
        .trim() || '会话'
    const branchTurnNum =
      resolvedInheritedIdx !== null
        ? resolvedInheritedIdx + 1
        : resolvedIdx !== null
          ? sourceInherited.length + resolvedIdx + 1
          : null
    const branchTitle = (
      String(title || '').trim() ||
      (!isTail && branchTurnNum !== null ? `[分支 #${branchTurnNum}] ${baseTitle}` : `[分支] ${baseTitle}`)
    ).slice(0, 120)

    let branchMode = ''
    let full = null
    let newKey = ''
    let alreadyCreatedEvent = false
    let inheritedTurns = []
    let pendingBranchContext = ''

    // 1. Native mid-turn fork (e.g. Codex thread/fork with lastTurnId)
    if (!isTail && resolvedInheritedIdx === null && meta.capabilities.sessionForkAtTurn && typeof provider.forkSession === 'function') {
      try {
        const detail = await provider.forkSession(nativeSessionId, {
          targetId,
          lastTurnId: sourceTurns[resolvedIdx].id,
        })
        newKey = makeSessionKey(providerId, targetId, detail.nativeSessionId)
        full = {
          ...detail,
          sessionKey: newKey,
          providerId,
          targetId,
          workspaceOrigin: parentOrigin,
          turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
        }
        branchMode = 'native_turn'
      } catch (err) {
        this.recordDiagnostic(
          providerId,
          'warn',
          `Native turn-level fork failed for ${nativeSessionId}, falling back to context-prefix branch: ${err?.message || err}`,
        )
      }
    }

    // 2. Native full-session fork at tail (Codex & Antigravity)
    if (!full && isTail && meta.capabilities.sessionFork && typeof provider.forkSession === 'function') {
      const detail = await provider.forkSession(nativeSessionId, { targetId })
      newKey = makeSessionKey(providerId, targetId, detail.nativeSessionId)
      full = {
        ...detail,
        sessionKey: newKey,
        providerId,
        targetId,
        workspaceOrigin: parentOrigin,
        turns: Array.isArray(detail.turns) ? detail.turns.map(normalizeTurn) : [],
      }
      branchMode = 'native_full'
      // If the source session itself had overlay inherited turns, carry them forward too
      if (sourceInherited.length > 0) {
        inheritedTurns = sourceInherited
      }
    }

    // 3. Universal context-prefix branch fallback (e.g. Antigravity mid-conversation fork or runtimes without native fork)
    if (!full) {
      const combinedTurns =
        resolvedInheritedIdx !== null
          ? sourceInherited.slice(0, resolvedInheritedIdx + 1)
          : [
              ...sourceInherited,
              ...(resolvedIdx !== null
                ? sourceTurns.slice(0, resolvedIdx + 1)
                : sourceTurns),
            ]
      const created = await this.createSession({
        providerId,
        targetId,
        cwd: source.cwd || this.defaultCwd,
        model: source.model || undefined,
        effort: source.effort || undefined,
        mode: source.mode || undefined,
        sandbox: source.sandbox || undefined,
        title: branchTitle,
        workspaceOrigin: parentOrigin,
      })
      newKey = created.sessionKey
      full = this.liveSessions.get(newKey) || created
      alreadyCreatedEvent = true
      branchMode = 'context_prefix'
      inheritedTurns = sanitizeTurnsForOverlay(combinedTurns)
      pendingBranchContext =
        combinedTurns.length > 0
          ? buildBranchContextPrompt({
              source,
              sourceProviderName: meta.name,
              turns: combinedTurns,
              reason: 'branch',
            })
          : ''
    }

    const inheritedTurnCount =
      branchMode === 'context_prefix'
        ? inheritedTurns.length
        : sourceInherited.length + (resolvedIdx !== null ? resolvedIdx + 1 : full.turns.length)
    const branchedFrom = {
      sessionKey,
      providerId,
      title: source.title || '',
      turnId: resolvedIdx !== null ? sourceTurns[resolvedIdx]?.id || null : sourceTurns.at(-1)?.id || null,
      turnIndex: resolvedIdx !== null ? resolvedIdx : Math.max(0, sourceTurns.length - 1),
      totalTurns: sourceTurns.length,
      inheritedTurnCount,
      mode: branchMode,
      reason: 'branch',
      createdAt: new Date().toISOString(),
    }

    const inheritedTurnAttachments =
      branchMode !== 'context_prefix' && Array.isArray(sourceMeta.turnAttachments) && sourceMeta.turnAttachments.length > 0
        ? sourceMeta.turnAttachments
            .filter((rec) => {
              if (resolvedIdx === null) return true
              const keptUserMsgs = this._countUserMessages(sourceTurns.slice(0, resolvedIdx + 1))
              if (typeof rec.userMsgIndex === 'number') return rec.userMsgIndex < keptUserMsgs
              if (typeof rec.turnIndex === 'number') return rec.turnIndex <= resolvedIdx
              return true
            })
            .map((rec) => ({ ...rec }))
        : []

    const groupParentKey = this._resolveGroupRootSessionKey(sessionKey)
    const metaPatch = {
      parentSessionKey: groupParentKey,
      topicKind: 'branch',
      branchedFrom,
      ...(providerId !== 'chatgpt-web' && (sourceMeta.model || source.model) ? { model: sourceMeta.model || source.model } : {}),
      ...(providerId !== 'chatgpt-web' && (sourceMeta.effort || source.effort) ? { effort: sourceMeta.effort || source.effort } : {}),
      ...(providerId !== 'chatgpt-web' && sourceMeta.modelEfforts && typeof sourceMeta.modelEfforts === 'object'
        ? { modelEfforts: { ...sourceMeta.modelEfforts } }
        : {}),
      ...(sourceMeta.botId ? { botId: sourceMeta.botId } : {}),
      ...(sourceMeta.worktreePath
        ? {
            worktreePath: sourceMeta.worktreePath,
            worktreeBranch: sourceMeta.worktreeBranch || '',
            worktreeBindSource: sourceMeta.worktreeBindSource || 'manual',
          }
        : {}),
      ...(inheritedTurnAttachments.length > 0 ? { turnAttachments: inheritedTurnAttachments } : {}),
      ...(inheritedTurns.length > 0 ? { inheritedTurns } : {}),
      ...(pendingBranchContext ? { pendingBranchContext, branchContextInjected: false } : {}),
    }

    // Apply branch title natively when supported, otherwise via overlay alias
    if (branchMode !== 'context_prefix') {
      if (meta.capabilities.sessionRename === 'native' && typeof provider.renameSession === 'function') {
        await provider.renameSession(full.nativeSessionId, branchTitle, { targetId }).catch(() => {
          metaPatch.alias = branchTitle
        })
        full.title = branchTitle
      } else {
        metaPatch.alias = branchTitle
      }
    } else {
      metaPatch.alias = branchTitle
    }

    await this.store.patchSessionMeta(newKey, metaPatch)
    this._setLiveSession(newKey, full)
    if (parentOrigin) {
      await this.store.patchSessionMeta(newKey, { workspaceOrigin: parentOrigin })
    }
    const merged = this._decorateDetail(full)

    if (alreadyCreatedEvent) {
      this.emitEvent('session.updated', {
        sessionKey: newKey,
        patch: {
          title: merged.title,
          parentSessionKey: groupParentKey,
          topicKind: 'branch',
          branchedFrom,
        },
      })
    } else {
      this.emitEvent('session.created', { session: merged })
    }
    return { ...merged, branchMode }
  }

  /**
   * Edit a previously sent user message and resend in-place, overwriting the edited
   * turn and every later turn.
   *
   * Strategy cascade by provider capability:
   * 1. Native in-place revert (`turnRevert` + `revertTurn()`): rewinds thread history
   *    to before the edited turn and sends the edited prompt in the same session.
   * 2. Seamless in-place replacement (`replace_in_place`): for runtimes without native
   *    turn revert (e.g. Antigravity ACP, DSH) or when native revert fails, creates a
   *    clean replacement underlying session (using native mid-turn fork if supported,
   *    otherwise fresh session + transparent prior-turn context), transfers all session
   *    metadata, supersedes/hides the old snapshot, emits `session.replaced`, and sends
   *    the edited prompt so the old turn is overwritten both visually and in model context.
   */
  async editAndResendTurn(
    sessionKey,
    {
      turnId = null,
      turnIndex = null,
      turnSource = null,
      text = '',
      attachments = [],
      references = [],
      quotes = [],
      model,
      effort,
      mode,
      sandbox,
    } = {},
  ) {
    await this.store.load()
    const cleanText = String(text || '').trim()
    const safeAttachments = Array.isArray(attachments) ? attachments : []
    const safeReferences = Array.isArray(references) ? references : []
    const safeQuotes = normalizeQuoteList(quotes)
    if (!cleanText && safeAttachments.length === 0 && safeReferences.length === 0 && safeQuotes.length === 0) {
      throw new Error('消息内容不能为空')
    }

    const { providerId, targetId, nativeSessionId } = parseSessionKey(sessionKey)
    const { provider, meta } = this._getProvider(providerId)
    if (meta.capabilities.readOnly) {
      throw new Error('只读会话不支持编辑消息重发')
    }
    if (this.activeRuns.has(sessionKey)) {
      throw new Error('当前会话正在执行中，请先停止后再编辑重发')
    }

    const source = this.liveSessions.get(sessionKey) || (await this.loadSession(sessionKey))
    if (source.status === 'running') {
      throw new Error('当前会话正在执行中，请先停止后再编辑重发')
    }

    const sourceMeta = this.store.getSessionMeta(sessionKey) || {}
    const sourceInherited = await this.store.getInheritedTurns(sessionKey)
    const sourceTurns = this._hydrateTurnQuotes(
      sessionKey,
      this._hydrateTurnAttachments(
        sessionKey,
        Array.isArray(source.turns) ? source.turns : [],
        { includePending: true },
      ),
      { includePending: true },
    )

    let targetInInherited = turnSource === 'inherited'
    let targetIdx = -1
    if (targetInInherited) {
      if (turnId) {
        targetIdx = sourceInherited.findIndex((t) => t.id === turnId)
      } else if (typeof turnIndex === 'number' && Number.isInteger(turnIndex)) {
        if (turnIndex >= 0 && turnIndex < sourceInherited.length) targetIdx = turnIndex
      }
    } else {
      if (turnId) {
        targetIdx = sourceTurns.findIndex((t) => t.id === turnId)
      } else if (typeof turnIndex === 'number' && Number.isInteger(turnIndex)) {
        if (turnIndex >= 0 && turnIndex < sourceTurns.length) targetIdx = turnIndex
      }
      if (targetIdx < 0 && turnId && sourceInherited.length > 0) {
        const inhIdx = sourceInherited.findIndex((t) => t.id === turnId)
        if (inhIdx >= 0) {
          targetInInherited = true
          targetIdx = inhIdx
        }
      }
    }
    if (targetIdx < 0) {
      throw new Error('未找到要编辑的消息轮次')
    }
    const targetTurn = targetInInherited ? sourceInherited[targetIdx] : sourceTurns[targetIdx]

    // Strategy 1: Native in-place revert + resend (e.g. Codex thread/revert)
    if (!targetInInherited && meta.capabilities.turnRevert && typeof provider.revertTurn === 'function') {
      try {
        const reverted = await provider.revertTurn(nativeSessionId, targetTurn.id, { targetId })
        const fullReverted = {
          ...reverted,
          sessionKey,
          providerId,
          targetId,
          turns: Array.isArray(reverted.turns) ? reverted.turns.map(normalizeTurn) : [],
        }
        const existingMeta = this.store.getSessionMeta(sessionKey) || {}
        if (Array.isArray(existingMeta.turnAttachments) && existingMeta.turnAttachments.length > 0) {
          const keptUserMsgs = this._countUserMessages(fullReverted.turns)
          const keptTurnIds = new Set(fullReverted.turns.map((t) => t.id))
          const pruned = existingMeta.turnAttachments.filter((rec) => {
            if (rec.turnId && keptTurnIds.has(rec.turnId)) return true
            if (typeof rec.userMsgIndex === 'number') return rec.userMsgIndex < keptUserMsgs
            if (typeof rec.turnIndex === 'number') return rec.turnIndex < fullReverted.turns.length
            return false
          })
          if (pruned.length !== existingMeta.turnAttachments.length) {
            await this.store.patchSessionMeta(sessionKey, { turnAttachments: pruned })
          }
        }
        if (fullReverted.turns.length === 0 && existingMeta.workspacePromptState) {
          await this.store.patchSessionMeta(sessionKey, { workspacePromptState: null }).catch(() => {})
        }
        this._setLiveSession(sessionKey, fullReverted)
        const reloadedDetail = this._decorateDetail(fullReverted)
        this.emitEvent('session.reloaded', { sessionKey, session: reloadedDetail })

        const sendRes = await this.sendPrompt(sessionKey, {
          text: cleanText,
          displayText: cleanText,
          attachments: safeAttachments,
          references: safeReferences,
          quotes: safeQuotes,
          model,
          effort,
          mode,
          sandbox,
          ...(existingMeta.workspaceOrigin ? { workspaceOrigin: existingMeta.workspaceOrigin } : {}),
        })
        const afterSend = this._decorateDetail(this.liveSessions.get(sessionKey) || fullReverted)
        return {
          mode: 'revert_in_place',
          sessionKey,
          previousSessionKey: sessionKey,
          session: afterSend,
          turnId: sendRes.turnId || null,
        }
      } catch (err) {
        this.recordDiagnostic(
          providerId,
          'warn',
          `Native revertTurn failed for ${nativeSessionId}, falling back to in-place session replacement: ${err?.message || err}`,
        )
      }
    }

    // Strategy 2: Seamless in-place replacement (overwrite edited turn & later turns without opening a visible extra session)
    const priorTurns = targetInInherited
      ? sourceInherited.slice(0, targetIdx)
      : [...sourceInherited, ...sourceTurns.slice(0, targetIdx)]

    const GENERIC_TITLES = new Set(['新会话', '新 Antigravity 会话', 'Antigravity 会话', '新 Codex 会话', 'Codex 会话'])
    const promptFirstLine = cleanText.split(/\r?\n/)[0].trim().slice(0, 90)
    const preservedAlias = sourceMeta.alias
      ? String(sourceMeta.alias).trim()
      : priorTurns.length > 0 && source.title && !GENERIC_TITLES.has(String(source.title).trim())
        ? String(source.title).trim()
        : ''
    const displayTitle = preservedAlias || promptFirstLine || source.title || '新会话'
    const sourceOrigin =
      normalizeWorkspaceOrigin(sourceMeta.workspaceOrigin) ||
      normalizeWorkspaceOrigin(source.workspaceOrigin) ||
      inferWorkspaceOrigin(nativeSessionId)

    let replacementFull = null
    let replacementKey = ''
    let usedNativeFork = false

    // 2a. Prefer native mid-turn fork before targetTurn when supported (lossless native history)
    if (
      !targetInInherited &&
      targetIdx > 0 &&
      sourceInherited.length === 0 &&
      meta.capabilities.sessionForkAtTurn &&
      typeof provider.forkSession === 'function'
    ) {
      try {
        const prevTurn = sourceTurns[targetIdx - 1]
        const forkedDetail = await provider.forkSession(nativeSessionId, {
          targetId,
          lastTurnId: prevTurn.id,
        })
        replacementKey = makeSessionKey(providerId, targetId, forkedDetail.nativeSessionId)
        replacementFull = {
          ...forkedDetail,
          sessionKey: replacementKey,
          providerId,
          targetId,
          cwd: forkedDetail.cwd || source.cwd || this.defaultCwd,
          workspaceOrigin: sourceOrigin,
          title: preservedAlias || forkedDetail.title || displayTitle,
          turns: Array.isArray(forkedDetail.turns) ? forkedDetail.turns.map(normalizeTurn) : [],
        }
        usedNativeFork = true
      } catch (err) {
        this.recordDiagnostic(
          providerId,
          'warn',
          `Native mid-turn fork fallback failed for ${nativeSessionId}, creating clean replacement session: ${err?.message || err}`,
        )
      }
    }

    // 2b. Create a clean underlying native session without emitting a separate visible `session.created` row
    let effectivePermissionProfile = sourceMeta.permissionProfile || undefined
    if (!replacementFull) {
      let createMode = mode || source.mode || undefined
      let createSandbox = sandbox || source.sandbox || undefined
      if (isUnifiedPermissionProvider(providerId)) {
        const defaultProfile = normalizeUnifiedPermissionProfile(
          this.store.data?.preferences?.defaultPermissionProfile || 'default',
          'default',
        )
        const baseProfile = sourceMeta.permissionProfile || defaultProfile
        const { changed, profile } = resolveUnifiedPermissionPatch({ mode, sandbox }, baseProfile)
        const resolvedProfile = changed ? profile : baseProfile
        const nativePerm = toNativePermission(providerId, resolvedProfile)
        effectivePermissionProfile = resolvedProfile
        createMode = nativePerm.mode
        createSandbox = nativePerm.sandbox ?? createSandbox
      }
      const createdDetail = await provider.createSession({
        targetId,
        cwd: source.cwd || this.defaultCwd,
        model: model || source.model || undefined,
        effort: effort || source.effort || undefined,
        mode: createMode,
        sandbox: createSandbox,
        permissionProfile: effectivePermissionProfile,
        title: displayTitle,
      })
      replacementKey = makeSessionKey(providerId, targetId, createdDetail.nativeSessionId)
      replacementFull = {
        ...createdDetail,
        sessionKey: replacementKey,
        providerId,
        targetId,
        cwd: createdDetail.cwd || source.cwd || this.defaultCwd,
        workspaceOrigin: sourceOrigin,
        title: displayTitle,
        turns: Array.isArray(createdDetail.turns) ? createdDetail.turns.map(normalizeTurn) : [],
      }
    }

    const inheritedTurns = !usedNativeFork && priorTurns.length > 0 ? sanitizeTurnsForOverlay(priorTurns) : []
    const replacementMetaPatch = {
      ...(preservedAlias ? { alias: preservedAlias } : {}),
      ...(sourceMeta.pinned ? { pinned: true } : {}),
      ...(Array.isArray(sourceMeta.tags) && sourceMeta.tags.length > 0 ? { tags: [...sourceMeta.tags] } : {}),
      ...(sourceOrigin ? { workspaceOrigin: sourceOrigin } : {}),
      ...(effectivePermissionProfile ? { permissionProfile: effectivePermissionProfile } : {}),
      ...(providerId !== 'chatgpt-web' && (model || sourceMeta.model || source.model)
        ? { model: model || sourceMeta.model || source.model }
        : {}),
      ...(providerId !== 'chatgpt-web' && (effort || sourceMeta.effort || source.effort)
        ? { effort: effort || sourceMeta.effort || source.effort }
        : {}),
      ...(providerId !== 'chatgpt-web' && sourceMeta.modelEfforts && typeof sourceMeta.modelEfforts === 'object'
        ? { modelEfforts: { ...sourceMeta.modelEfforts } }
        : {}),
      ...(sourceMeta.botId ? { botId: sourceMeta.botId } : {}),
      ...(sourceMeta.botId && priorTurns.length > 0 && sourceMeta.preambleInjected ? { preambleInjected: true } : {}),
      ...(sourceMeta.parentSessionKey ? { parentSessionKey: sourceMeta.parentSessionKey } : {}),
      ...(sourceMeta.topicKind ? { topicKind: sourceMeta.topicKind } : {}),
      ...(sourceMeta.branchedFrom ? { branchedFrom: sourceMeta.branchedFrom } : {}),
      ...(sourceMeta.handoffFrom ? { handoffFrom: sourceMeta.handoffFrom } : {}),
      ...(sourceMeta.worktreePath
        ? {
            worktreePath: sourceMeta.worktreePath,
            worktreeBranch: sourceMeta.worktreeBranch || '',
            worktreeBindSource: sourceMeta.worktreeBindSource || 'manual',
            ...(sourceMeta.worktreeBindReason ? { worktreeBindReason: sourceMeta.worktreeBindReason } : {}),
          }
        : {}),
      ...(Array.isArray(sourceMeta.worktreeDismissedPaths) && sourceMeta.worktreeDismissedPaths.length > 0
        ? { worktreeDismissedPaths: [...sourceMeta.worktreeDismissedPaths] }
        : {}),
      ...(inheritedTurns.length > 0
        ? {
            inheritedTurns,
            inheritedTurnsKind: sourceMeta.branchedFrom ? 'branch' : 'rewound',
            branchContextInjected: true,
            pendingBranchContext: '',
          }
        : {
            branchContextInjected: true,
            pendingBranchContext: '',
          }),
    }

    if (usedNativeFork && Array.isArray(sourceMeta.turnAttachments) && sourceMeta.turnAttachments.length > 0) {
      const keptUserMsgs = this._countUserMessages(replacementFull.turns)
      const keptTurnIds = new Set(replacementFull.turns.map((t) => t.id))
      const pruned = sourceMeta.turnAttachments.filter((rec) => {
        if (rec.turnId && keptTurnIds.has(rec.turnId)) return true
        if (typeof rec.userMsgIndex === 'number') return rec.userMsgIndex < keptUserMsgs
        if (typeof rec.turnIndex === 'number') return rec.turnIndex < replacementFull.turns.length
        return false
      })
      if (pruned.length > 0) replacementMetaPatch.turnAttachments = pruned
    }

    if (Object.keys(replacementMetaPatch).length > 0) {
      await this.store.patchSessionMeta(replacementKey, replacementMetaPatch)
    }

    // Reparent any child sessions/branches pointing to the replaced sessionKey
    for (const [otherKey, otherMeta] of Object.entries(this.store.data.sessions || {})) {
      if (otherKey !== sessionKey && otherKey !== replacementKey && otherMeta?.parentSessionKey === sessionKey) {
        await this.store.patchSessionMeta(otherKey, { parentSessionKey: replacementKey })
      }
    }

    // Supersede & hide the replaced underlying snapshot (non-destructive on disk);
    // drop duplicate inheritedTurns from the hidden snapshot so store.json doesn't bloat across re-edits.
    await this.store.patchSessionMeta(sessionKey, {
      archived: true,
      supersededBy: replacementKey,
      supersededAt: new Date().toISOString(),
      inheritedTurns: undefined,
    })
    if (meta.capabilities.sessionArchive === 'native' && typeof provider.archiveSession === 'function') {
      await provider.archiveSession(nativeSessionId, true, { targetId }).catch(() => {})
    }

    // Clear stale runtime state for the superseded snapshot
    this.liveSessions.delete(sessionKey)
    this._pendingSentAttachments.delete(sessionKey)
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.sessionKey === sessionKey) this.pendingRequests.delete(reqId)
    }

    this._setLiveSession(replacementKey, replacementFull)
    const decoratedReplacement = this._decorateDetail(replacementFull)

    // Atomically swap old row -> replacement row in providerSessionsCache
    const cacheKey = `${providerId}:${targetId}`
    const cached = this.providerSessionsCache.get(cacheKey)
    const replacementSummary = normalizeSessionSummary(providerId, targetId, decoratedReplacement)
    if (cached && Array.isArray(cached.rows) && replacementSummary) {
      const oldIdx = cached.rows.findIndex((r) => r.sessionKey === sessionKey)
      const withoutDupes = cached.rows.filter((r) => r.sessionKey !== sessionKey && r.sessionKey !== replacementKey)
      if (oldIdx >= 0) {
        withoutDupes.splice(Math.min(oldIdx, withoutDupes.length), 0, replacementSummary)
        cached.rows = withoutDupes
      } else {
        cached.rows = [replacementSummary, ...withoutDupes]
      }
    }

    // Notify clients BEFORE sendPrompt so active clients switch to replacementKey before streaming begins
    this.emitEvent('session.replaced', {
      previousSessionKey: sessionKey,
      sessionKey: replacementKey,
      session: decoratedReplacement,
    })

    const contextPrefix =
      !usedNativeFork && priorTurns.length > 0
        ? buildBranchContextPrompt({
            source,
            sourceProviderName: meta.name,
            turns: priorTurns,
            reason: 'edit_resend',
          })
        : ''
    const promptToSend = contextPrefix ? `${contextPrefix}\n\n${cleanText}` : cleanText
    const sendRes = await this.sendPrompt(replacementKey, {
      text: promptToSend,
      displayText: cleanText,
      attachments: safeAttachments,
      references: safeReferences,
      quotes: safeQuotes,
      model,
      effort,
      mode,
      sandbox,
      ...(sourceMeta.workspaceOrigin ? { workspaceOrigin: sourceMeta.workspaceOrigin } : {}),
    })
    const afterSend = this._decorateDetail(this.liveSessions.get(replacementKey) || replacementFull)
    return {
      mode: 'replace_in_place',
      sessionKey: replacementKey,
      previousSessionKey: sessionKey,
      session: afterSend,
      turnId: sendRes.turnId || null,
    }
  }

  async migrateSession({
    sourceSessionKey,
    targetProviderId,
    targetTargetId = 'local',
    targetCwd = '',
    mode = 'full_recent', // 'full_recent' | 'summary_brief' | 'custom'
    recentTurns = 6,
    customPrompt = '',
    customNote = '',
    autoSend = false,
  }) {
    const source = await this.loadSession(sourceSessionKey)
    const { meta: srcMeta } = this._getProvider(source.providerId)
    const { meta: dstMeta } = this._getProvider(targetProviderId)

    const cwd = targetCwd || source.cwd || this.defaultCwd
    const git = await inspectGitWorkspace(cwd, this.store.getTarget(targetTargetId)).catch(() => null)
    const handoffPrompt =
      mode === 'custom' && customPrompt.trim()
        ? customPrompt.trim()
        : buildHandoffPrompt({
            source,
            sourceProviderName: srcMeta.name,
            targetProviderName: dstMeta.name,
            git,
            mode,
            recentTurns: Math.max(1, Math.min(20, Number(recentTurns) || 6)),
            customNote,
          })

    const newTitle = `[交接自 ${srcMeta.shortName}] ${source.title}`.slice(0, 120)
    const targetSession = await this.createSession({
      providerId: targetProviderId,
      targetId: targetTargetId,
      cwd,
      title: newTitle,
      workspaceOrigin: source.workspaceOrigin || undefined,
    })

    await this.store.recordHandoff({
      fromSessionKey: sourceSessionKey,
      fromProviderId: source.providerId,
      fromTitle: source.title,
      toSessionKey: targetSession.sessionKey,
      toProviderId: targetProviderId,
      toTitle: newTitle,
      mode,
    })

    const updatedTarget = this._decorateDetail(this.liveSessions.get(targetSession.sessionKey) || targetSession)
    this.emitEvent('session.handoff', {
      fromSessionKey: sourceSessionKey,
      toSessionKey: updatedTarget.sessionKey,
      targetSession: updatedTarget,
    })

    if (autoSend) {
      await this.sendPrompt(updatedTarget.sessionKey, { text: handoffPrompt })
    }

    return {
      session: updatedTarget,
      handoffPrompt,
      autoSent: Boolean(autoSend),
    }
  }

}

export const hubHistoryMethods = Object.fromEntries(
  Object.getOwnPropertyNames(_hubHistoryMethods.prototype)
    .filter((k) => k !== 'constructor')
    .map((k) => [k, _hubHistoryMethods.prototype[k]]),
)

export function sanitizeTurnsForOverlay(turns = [], maxTurns = 30) {
  const list = Array.isArray(turns) ? turns.slice(-maxTurns) : []
  return list.map((turn, idx) => ({
    id: String(turn?.id || `inherited-${idx + 1}`),
    status: turn?.status || 'completed',
    startedAt: turn?.startedAt || null,
    completedAt: turn?.completedAt || null,
    durationMs: typeof turn?.durationMs === 'number' ? turn.durationMs : null,
    usage: turn?.usage || null,
    items: (Array.isArray(turn?.items) ? turn.items : [])
      .map((it) => {
        if (!it || typeof it !== 'object') return null
        if (it.type === 'user_message') {
          const quotes = normalizeQuoteList(it.quotes)
          return {
            id: it.id,
            type: 'user_message',
            text: stripInjectedPromptEnvelopes(it.text || ''),
            attachments: Array.isArray(it.attachments) ? it.attachments.slice(0, 12) : [],
            ...(quotes.length > 0 ? { quotes } : {}),
            createdAt: it.createdAt || null,
          }
        }
        if (it.type === 'assistant_message') {
          return {
            id: it.id,
            type: 'assistant_message',
            text: String(it.text || ''),
            streaming: false,
            createdAt: it.createdAt || null,
          }
        }
        if (it.type === 'reasoning') {
          return {
            id: it.id,
            type: 'reasoning',
            summary: String(it.summary || ''),
            text: String(it.text || ''),
            streaming: false,
          }
        }
        if (it.type === 'command_execution') {
          return {
            id: it.id,
            type: 'command_execution',
            command: String(it.command || ''),
            cwd: it.cwd || '',
            status: it.status || 'completed',
            exitCode: typeof it.exitCode === 'number' ? it.exitCode : null,
            output: String(it.output || ''),
            durationMs: typeof it.durationMs === 'number' ? it.durationMs : null,
          }
        }
        if (it.type === 'file_change') {
          return {
            id: it.id,
            type: 'file_change',
            status: it.status || 'completed',
            changes: (Array.isArray(it.changes) ? it.changes : []).map((c) => ({
              path: String(c.path || ''),
              kind: c.kind || 'modify',
              diff: String(c.diff || ''),
              additions: c.additions || 0,
              deletions: c.deletions || 0,
            })),
          }
        }
        if (it.type === 'tool_call') {
          return {
            id: it.id,
            type: 'tool_call',
            name: it.name || 'tool',
            server: it.server || undefined,
            title: it.title || it.name || 'Tool',
            status: it.status || 'completed',
            arguments: it.arguments ?? undefined,
            output: String(it.output || ''),
          }
        }
        if (it.type === 'plan' || it.type === 'web_search' || it.type === 'system_notice') {
          return it
        }
        return null
      })
      .filter(Boolean),
  }))
}

export function buildBranchContextPrompt({
  source,
  sourceProviderName = 'Agent',
  turns = null,
  upToTurnIndex = null,
  reason = 'branch',
}) {
  const allTurns = Array.isArray(turns)
    ? turns
    : Array.isArray(source?.turns)
      ? typeof upToTurnIndex === 'number'
        ? source.turns.slice(0, upToTurnIndex + 1)
        : source.turns
      : []

  const slice = allTurns.slice(-16)
  const modifiedFiles = new Set()
  for (const turn of slice) {
    for (const item of turn.items || []) {
      if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (ch.path) modifiedFiles.add(`${ch.kind || 'modify'}: ${ch.path}`)
        }
      }
    }
  }

  const heading =
    reason === 'edit_resend'
      ? `# Prior Conversation Context (Edited Message Resend)`
      : `# Branched Conversation Context`

  const lines = [
    BRANCH_CONTEXT_START,
    heading,
    '',
    `- **Source Session**: ${source?.title || source?.nativeSessionId || 'Previous Session'}`,
    ...(source?.cwd ? [`- **Working Directory**: \`${source.cwd}\``] : []),
    `- **Inherited Turns**: ${slice.length} turn(s) prior to this point`,
  ]

  if (modifiedFiles.size > 0) {
    lines.push('', '## Files Modified Before Branch Point')
    for (const f of [...modifiedFiles].slice(0, 30)) lines.push(`- \`${f}\``)
  }

  lines.push('', '## Prior Conversation Transcript')
  for (const [idx, turn] of slice.entries()) {
    lines.push('', `### Turn ${idx + 1}`)
    for (const item of turn.items || []) {
      if (item.type === 'user_message' && item.text?.trim()) {
        lines.push(`**User**:\n${stripInjectedPromptEnvelopes(item.text).trim().slice(0, 3000)}`)
      } else if (item.type === 'assistant_message' && item.text?.trim()) {
        lines.push(`**${sourceProviderName}**:\n${item.text.trim().slice(0, 4000)}`)
      }
    }
  }

  lines.push(
    '',
    'Above is a bounded excerpt of prior conversation, not a complete transcript. Use it as context; follow the current user request and verify consequential state before acting.',
    BRANCH_CONTEXT_END,
  )
  return lines.join('\n')
}

export function buildHandoffPrompt({
  source,
  sourceProviderName,
  targetProviderName,
  git,
  mode = 'full_recent',
  recentTurns = 6,
  customNote = '',
}) {
  const turns = Array.isArray(source.turns) ? source.turns : []
  const slice = turns.slice(-recentTurns)
  const modifiedFiles = new Set()
  const executedCommands = []

  for (const turn of turns) {
    for (const item of turn.items || []) {
      if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (ch.path) modifiedFiles.add(`${ch.kind || 'modify'}: ${ch.path}`)
        }
      } else if (item.type === 'command_execution' && item.command) {
        executedCommands.push(`${item.command} (exit=${item.exitCode ?? '?'})`)
      }
    }
  }

  const lines = [
    `# Cross-Agent Session Handoff (${sourceProviderName} → ${targetProviderName})`,
    '',
    `- **Source Session**: ${source.title || source.nativeSessionId} (\`${source.sessionKey}\`)`,
    `- **Working Directory**: \`${source.cwd || 'unknown'}\``,
  ]
  if (git?.isGitRepo) {
    lines.push(`- **Git Branch**: \`${git.branch || 'detached'}\` (${git.dirtyCount} uncommitted changes)`)
  }
  if (modifiedFiles.size > 0) {
    lines.push('', '## Files Modified in Source Session')
    for (const f of [...modifiedFiles].slice(0, 30)) lines.push(`- \`${f}\``)
  }
  if (mode === 'summary_brief') {
    lines.push('', '## Conversation Summary (Recent Key Points)')
    for (const turn of slice) {
      const userMsg = stripInjectedPromptEnvelopes(
        (turn.items || []).find((i) => i.type === 'user_message')?.text || '',
      ).trim()
      const assistantMsgs = (turn.items || [])
        .filter((i) => i.type === 'assistant_message' && i.text?.trim())
        .map((i) => i.text.trim())
      if (userMsg) lines.push(`- **User**: ${userMsg.slice(0, 320)}`)
      if (assistantMsgs.length) {
        lines.push(`- **${sourceProviderName}**: ${assistantMsgs.at(-1).slice(0, 500)}`)
      }
    }
  } else {
    lines.push('', `## Recent Conversation Transcript (Last ${slice.length} Turn(s))`)
    for (const [idx, turn] of slice.entries()) {
      lines.push(``, `### Turn ${turns.length - slice.length + idx + 1}`)
      for (const item of turn.items || []) {
        if (item.type === 'user_message' && item.text?.trim()) {
          const cleanUser = stripInjectedPromptEnvelopes(item.text).trim()
          if (cleanUser) lines.push(`**User**:\n${cleanUser.slice(0, 2000)}`)
        } else if (item.type === 'assistant_message' && item.text?.trim()) {
          lines.push(`**${sourceProviderName}**:\n${item.text.trim().slice(0, 3000)}`)
        }
      }
    }
  }

  if (executedCommands.length) {
    lines.push('', '## Notable Commands Run')
    for (const cmd of executedCommands.slice(-8)) lines.push(`- \`${cmd.slice(0, 200)}\``)
  }
  if (customNote?.trim()) {
    lines.push('', '## User Handoff Instruction', customNote.trim())
  } else {
    lines.push('', '## Next Step', '根据交接恢复任务与未决问题；先核对当前工作区状态，按用户最新要求继续。不要把历史对话当成新授权。')
  }
  return lines.join('\n')
}
