/**
 * AgentHub Workspaces, Git/Worktree Lifecycle, Filesystem Tools, PTY Terminals & Remote Targets.
 */

import { open, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { normalizeRemoteWorkspacePath, normalizeWorkspacePath } from './store.mjs'
import {
  WORKTREE_STATUSES,
  _pty,
  createGitWorktree,
  detectWorktreeFromTurns,
  execWorkspaceCommand,
  compareGitRefs,
  getGitCommitDetail,
  getGitCompareFileDiff,
  getGitFileDiff,
  gitCheckoutBranch,
  gitCommitStaged,
  gitDiscardFiles,
  gitStageFiles,
  gitUnstageFiles,
  grepWorkspaceFiles,
  inspectGitWorkspace,
  isCwdWithinWorkspace,
  isRemoteCwdWithinWorkspace,
  listRepoWorktrees,
  listRepoWorktreesLight,
  listSshConfigHosts,
  listWorkspaceDirs,
  listWorkspaceEntries,
  matchSignalsToLinkedWorktrees,
  openInExternalApp,
  preflightRemoveWorktree,
  probeRemoteTarget,
  MAX_REMOTE_ASSET_BYTES,
  readFilePreview,
  removeGitWorktree,
  resolveRemoteWorkspaceDir,
  revealInFileManager,
  searchWorkspaceFiles,
} from './hub-shared.mjs'

class _hubWorkspacesToolsMethods {
  async _getCachedRepoWorktreesLight(cwd, { force = false } = {}) {
    const key = normalizeWorkspacePath(cwd)
    if (!key) return null
    const cached = this._repoWorktreesLightCache.get(key)
    if (!force && cached && Date.now() - cached.updatedAt < 30_000) {
      return cached.result
    }
    const fullCached = this._repoWorktreesCache.get(key)
    if (!force && fullCached && Date.now() - fullCached.updatedAt < 30_000) {
      return fullCached.result
    }
    try {
      const result = await listRepoWorktreesLight(key)
      const stamp = { result, updatedAt: Date.now() }
      this._repoWorktreesLightCache.set(key, stamp)
      if (result?.repoRoot) {
        this._repoWorktreesLightCache.set(normalizeWorkspacePath(result.repoRoot), stamp)
      }
      return result
    } catch {
      this._repoWorktreesLightCache.set(key, { result: null, updatedAt: Date.now() })
      return null
    }
  }

  async _getCachedRepoWorktrees(cwd, { force = false } = {}) {
    const key = normalizeWorkspacePath(cwd)
    if (!key) return null
    const cached = this._repoWorktreesCache.get(key)
    if (!force && cached && Date.now() - cached.updatedAt < 8_000) {
      return cached.result
    }
    try {
      const result = await listRepoWorktrees(key, this.store.getWorktreeMetaMap())
      const stamp = { result, updatedAt: Date.now() }
      this._repoWorktreesCache.set(key, stamp)
      if (result?.repoRoot) {
        this._repoWorktreesCache.set(normalizeWorkspacePath(result.repoRoot), stamp)
      }
      return result
    } catch {
      this._repoWorktreesCache.set(key, { result: null, updatedAt: Date.now() })
      return null
    }
  }

  _invalidateRepoWorktreesCache(repoPath = '') {
    if (!repoPath) {
      this._repoWorktreesCache.clear()
      this._repoWorktreesLightCache.clear()
      return
    }
    const norm = normalizeWorkspacePath(repoPath)
    for (const map of [this._repoWorktreesCache, this._repoWorktreesLightCache]) {
      for (const k of [...map.keys()]) {
        if (k === norm || k.startsWith(`${norm}/`) || norm.startsWith(`${k}/`)) {
          map.delete(k)
        }
      }
    }
  }

  _scheduleAutoBindWorktree(sessionKey, baseCwd, signals) {
    const prev = this._sessionWorktreeDetectQueue.get(sessionKey) || Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => this._evaluateAutoBindWorktree(sessionKey, baseCwd, signals))
      .catch(() => {})
    this._sessionWorktreeDetectQueue.set(sessionKey, next)
    void next.finally(() => {
      if (this._sessionWorktreeDetectQueue.get(sessionKey) === next) {
        this._sessionWorktreeDetectQueue.delete(sessionKey)
      }
    })
  }

  async _evaluateAutoBindWorktree(sessionKey, baseCwd, signals) {
    if (this.disposed) return null
    await this.store.load()
    const meta = this.store.getSessionMeta(sessionKey) || {}
    const normBase = normalizeWorkspacePath(baseCwd)
    const hasExplicitCreate = Array.isArray(signals?.createdPaths) && signals.createdPaths.length > 0

    // If session is already bound to a worktree, only a new explicit `git worktree add` may re-bind it.
    if (meta.worktreePath && !hasExplicitCreate) return null

    const repoInfo = await this._getCachedRepoWorktrees(baseCwd, { force: hasExplicitCreate })
    if (!repoInfo?.worktrees?.length) return null

    // If the session natively started inside a linked worktree, no overlay redirect is needed
    // unless the user explicitly created a brand-new sibling worktree via `git worktree add`.
    const nativeLinked = repoInfo.worktrees.find(
      (w) => !w.isPrimary && w.path && (normBase === w.path || normBase.startsWith(`${w.path}/`)),
    )
    if (nativeLinked && !hasExplicitCreate) return null

    const match = matchSignalsToLinkedWorktrees(signals, repoInfo.worktrees, {
      dismissedPaths: meta.worktreeDismissedPaths || [],
    })
    if (!match?.worktree?.path) return null

    const targetPath = normalizeWorkspacePath(match.worktree.path)
    if (!targetPath || targetPath === normBase || targetPath === normalizeWorkspacePath(meta.worktreePath || '')) {
      return null
    }
    if (meta.worktreePath && match.reason !== 'worktree_add') return null

    const patch = {
      worktreePath: targetPath,
      worktreeBindSource: 'auto',
      worktreeBindReason: match.reason,
      worktreeBranch: match.worktree.branch || '',
    }
    await this.store.patchSessionMeta(sessionKey, patch)
    this.emitEvent('session.updated', { sessionKey, patch })
    if (match.reason === 'worktree_add') {
      this.emitEvent('worktrees.updated', {
        repoRoot: repoInfo.repoRoot,
        worktreePath: targetPath,
        worktreeMeta: this.store.getWorktreeMetaMap(),
      })
    }
    return patch
  }

  async _reconcileSessionWorktreeOnLoad(sessionKey, full) {
    if (!full || full.targetId !== 'local' || !full.cwd) return
    await this.store.load()
    const meta = this.store.getSessionMeta(sessionKey) || {}
    const normBase = normalizeWorkspacePath(full.cwd)

    // 1. Self-heal stale worktree bindings if the directory was removed outside UAW
    if (meta.worktreePath) {
      const exists = await stat(meta.worktreePath)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (!exists) {
        const clearPatch = {
          worktreePath: '',
          worktreeBindSource: '',
          worktreeBindReason: '',
          worktreeBranch: '',
        }
        await this.store.patchSessionMeta(sessionKey, clearPatch)
        this.emitEvent('session.updated', { sessionKey, patch: clearPatch })
      } else {
        return
      }
    }

    // 2. Auto-detect linked worktree created or edited inside historical turns
    if (!Array.isArray(full.turns) || full.turns.length === 0) return
    const repoInfo = await this._getCachedRepoWorktreesLight(full.cwd)
    if (!repoInfo?.worktrees?.length || repoInfo.worktrees.length <= 1) return

    const nativeLinked = repoInfo.worktrees.find(
      (w) => !w.isPrimary && w.path && (normBase === w.path || normBase.startsWith(`${w.path}/`)),
    )
    if (nativeLinked) return

    const match = detectWorktreeFromTurns(full.turns, full.cwd, repoInfo.worktrees, {
      dismissedPaths: meta.worktreeDismissedPaths || [],
    })
    if (!match?.worktree?.path) return
    const targetPath = normalizeWorkspacePath(match.worktree.path)
    if (!targetPath || targetPath === normBase) return

    const patch = {
      worktreePath: targetPath,
      worktreeBindSource: 'auto',
      worktreeBindReason: match.reason,
      worktreeBranch: match.worktree.branch || '',
    }
    await this.store.patchSessionMeta(sessionKey, patch)
    this.emitEvent('session.updated', { sessionKey, patch })
  }

  async bindSessionWorktree({
    sessionKey,
    worktreePath = '',
    source = 'manual', // 'manual' | 'auto' | 'created'
    dismissPath = '',
  } = {}) {
    if (!sessionKey || typeof sessionKey !== 'string') {
      throw new Error('缺少 sessionKey')
    }
    await this.store.load()
    const prev = this.store.getSessionMeta(sessionKey) || {}
    const prevDismissed = Array.isArray(prev.worktreeDismissedPaths) ? prev.worktreeDismissedPaths : []
    const normTarget = worktreePath ? normalizeWorkspacePath(worktreePath) : ''
    const normDismiss = dismissPath ? normalizeWorkspacePath(dismissPath) : ''

    if (!normTarget) {
      const nextDismissed = normDismiss
        ? [...new Set([...prevDismissed, normDismiss])]
        : prevDismissed
      const patch = {
        worktreePath: '',
        worktreeBindSource: '',
        worktreeBindReason: '',
        worktreeBranch: '',
        worktreeDismissedPaths: nextDismissed,
      }
      await this.store.patchSessionMeta(sessionKey, patch)
      this.emitEvent('session.updated', { sessionKey, patch })
      return { sessionKey, ...patch }
    }

    let branch = ''
    try {
      const repoInfo = await this._getCachedRepoWorktrees(normTarget, { force: true })
      const hit = repoInfo?.worktrees?.find((w) => normalizeWorkspacePath(w.path) === normTarget)
      if (hit?.branch) branch = hit.branch
    } catch {
      // Non-fatal: keep empty branch fallback
    }

    const nextDismissed = prevDismissed.filter((p) => normalizeWorkspacePath(p) !== normTarget)
    const patch = {
      worktreePath: normTarget,
      worktreeBindSource: source || 'manual',
      worktreeBindReason: source === 'manual' ? 'manual' : prev.worktreeBindReason || source || '',
      worktreeBranch: branch || prev.worktreeBranch || '',
      worktreeDismissedPaths: nextDismissed,
    }
    await this.store.patchSessionMeta(sessionKey, patch)
    this.emitEvent('session.updated', { sessionKey, patch })
    return { sessionKey, ...patch }
  }

  async addWorkspace({ path, targetId = 'local' } = {}) {
    await this.store.load()
    const cleanTargetId = String(targetId || 'local').trim() || 'local'

    if (cleanTargetId !== 'local') {
      const target = this.store.getTarget(cleanTargetId)
      if (!target) throw new Error(`未找到目标主机: ${cleanTargetId}`)
      let resolvedPath = ''
      if (target.kind === 'ssh') {
        resolvedPath = await resolveRemoteWorkspaceDir(target, path || target.remoteCwd || '~')
      } else {
        resolvedPath = normalizeRemoteWorkspacePath(path || target.remoteCwd || '')
        if (!resolvedPath) throw new Error('远程工作区路径不能为空')
      }
      const res = await this.store.addRemoteWorkspace(cleanTargetId, resolvedPath)
      const customWorkspaces = this.store.listCustomWorkspaces()
      const hiddenWorkspaces = this.store.listHiddenWorkspaces()
      const recentCwds = this._getVisibleRecentCwds(hiddenWorkspaces)
      this.emitEvent('workspaces.updated', {
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
      })
      if (this.providers.size > 0) {
        await Promise.race([
          this.syncTarget({ targetId: cleanTargetId, force: true }),
          this._sleep(1200),
        ]).catch(() => {})
      }
      return {
        targetId: cleanTargetId,
        path: resolvedPath,
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
      }
    }

    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    let info
    try {
      info = await stat(norm)
    } catch {
      throw new Error(`工作区目录不存在或无法访问: ${norm}`)
    }
    if (!info.isDirectory()) {
      throw new Error(`指定路径不是目录: ${norm}`)
    }
    const res = await this.store.addCustomWorkspace(norm)
    const customRemoteWorkspaces = this.store.listCustomRemoteWorkspaces()
    const hiddenRemoteWorkspaces = this.store.listHiddenRemoteWorkspaces()
    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      recentCwds,
    })
    if (this.providers.size > 0) {
      await Promise.race([
        this.syncSessions({ targetId: 'local', force: true, onlyIfChanged: false }),
        this._sleep(800),
      ]).catch(() => {})
    }
    return { ...res, customRemoteWorkspaces, hiddenRemoteWorkspaces, recentCwds }
  }

  async removeWorkspace({ path, targetId = 'local', archiveSessions = false } = {}) {
    await this.store.load()
    const cleanTargetId = String(targetId || 'local').trim() || 'local'

    if (cleanTargetId !== 'local') {
      const norm = normalizeRemoteWorkspacePath(path)
      if (!norm) throw new Error('远程工作区路径不能为空')
      const res = await this.store.removeRemoteWorkspace(cleanTargetId, norm)
      let archivedCount = 0

      if (archiveSessions) {
        const listed = this._buildMergedSessions({ targetId: cleanTargetId, includeArchived: true })
        const targetsToArchive = listed.sessions.filter(
          (s) => !s.archived && s.targetId === cleanTargetId && isRemoteCwdWithinWorkspace(s.cwd, norm),
        )
        for (const s of targetsToArchive) {
          try {
            await this.archiveSession(s.sessionKey, true)
            archivedCount += 1
          } catch {
            await this.store.patchSessionMeta(s.sessionKey, { archived: true })
            this.emitEvent('session.updated', {
              sessionKey: s.sessionKey,
              patch: { archived: true, archiveMode: 'overlay' },
            })
            archivedCount += 1
          }
        }
        if (archivedCount > 0) {
          const synced = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
          this.emitEvent('sessions.synced', {
            targetId: cleanTargetId,
            sessions: synced.sessions,
            warnings: synced.warnings,
          })
        }
      }

      const customWorkspaces = this.store.listCustomWorkspaces()
      const hiddenWorkspaces = this.store.listHiddenWorkspaces()
      const recentCwds = this._getVisibleRecentCwds(hiddenWorkspaces)
      this.emitEvent('workspaces.updated', {
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
      })
      return {
        targetId: cleanTargetId,
        path: res.path,
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
        archivedCount,
      }
    }

    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    const res = await this.store.removeWorkspace(norm)
    let archivedCount = 0

    if (archiveSessions) {
      const listed =
        this.providerSessionsCache.size === 0 && this.providers.size > 0
          ? await this.listAllSessions({ includeArchived: true })
          : this._buildMergedSessions({ targetId: 'local', includeArchived: true })

      const targetsToArchive = listed.sessions.filter(
        (s) => !s.archived && (s.targetId || 'local') === 'local' && isCwdWithinWorkspace(s.cwd, norm),
      )
      for (const s of targetsToArchive) {
        try {
          await this.archiveSession(s.sessionKey, true)
          archivedCount += 1
        } catch (err) {
          if (s.providerId === 'chatgpt-web') throw err
          await this.store.patchSessionMeta(s.sessionKey, { archived: true })
          this.emitEvent('session.updated', {
            sessionKey: s.sessionKey,
            patch: { archived: true, archiveMode: 'overlay' },
          })
          archivedCount += 1
        }
      }
      if (archivedCount > 0) {
        const synced = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
        this.emitEvent('sessions.synced', {
          targetId: 'local',
          sessions: synced.sessions,
          warnings: synced.warnings,
        })
      }
    }

    const customRemoteWorkspaces = this.store.listCustomRemoteWorkspaces()
    const hiddenRemoteWorkspaces = this.store.listHiddenRemoteWorkspaces()
    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      recentCwds,
    })
    if (this.providers.size > 0) {
      void this.syncSessions({ targetId: 'local', force: true, onlyIfChanged: true }).catch(() => {})
    }
    return {
      path: res.path,
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      recentCwds,
      archivedCount,
    }
  }

  async restoreWorkspace({ path, targetId = 'local', unarchiveSessions = false } = {}) {
    await this.store.load()
    const cleanTargetId = String(targetId || 'local').trim() || 'local'

    if (cleanTargetId !== 'local') {
      const norm = normalizeRemoteWorkspacePath(path)
      if (!norm) throw new Error('远程工作区路径不能为空')
      const res = await this.store.restoreRemoteWorkspace(cleanTargetId, norm)
      let unarchivedCount = 0

      if (unarchiveSessions) {
        const listed = this._buildMergedSessions({ targetId: cleanTargetId, includeArchived: true })
        const targetsToRestore = listed.sessions.filter(
          (s) => s.archived && s.targetId === cleanTargetId && isRemoteCwdWithinWorkspace(s.cwd, norm),
        )
        for (const s of targetsToRestore) {
          try {
            await this.archiveSession(s.sessionKey, false)
            unarchivedCount += 1
          } catch {
            await this.store.patchSessionMeta(s.sessionKey, { archived: false })
            this.emitEvent('session.updated', {
              sessionKey: s.sessionKey,
              patch: { archived: false, archiveMode: 'overlay' },
            })
            unarchivedCount += 1
          }
        }
        if (unarchivedCount > 0) {
          const synced = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
          this.emitEvent('sessions.synced', {
            targetId: cleanTargetId,
            sessions: synced.sessions,
            warnings: synced.warnings,
          })
        }
      }

      const customWorkspaces = this.store.listCustomWorkspaces()
      const hiddenWorkspaces = this.store.listHiddenWorkspaces()
      const recentCwds = this._getVisibleRecentCwds(hiddenWorkspaces)
      this.emitEvent('workspaces.updated', {
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
      })
      if (this.providers.size > 0 && this.store.getTarget(cleanTargetId)) {
        void this.syncTarget({ targetId: cleanTargetId, force: true }).catch(() => {})
      }
      return {
        targetId: cleanTargetId,
        path: res.path,
        customWorkspaces,
        hiddenWorkspaces,
        customRemoteWorkspaces: res.customRemoteWorkspaces,
        hiddenRemoteWorkspaces: res.hiddenRemoteWorkspaces,
        recentCwds,
        unarchivedCount,
      }
    }

    const norm = normalizeWorkspacePath(path)
    if (!norm) throw new Error('工作区路径不能为空')
    const res = await this.store.restoreWorkspace(norm)
    let unarchivedCount = 0

    if (unarchiveSessions) {
      const listed =
        this.providerSessionsCache.size === 0 && this.providers.size > 0
          ? await this.listAllSessions({ includeArchived: true })
          : this._buildMergedSessions({ targetId: 'local', includeArchived: true })

      const targetsToRestore = listed.sessions.filter(
        (s) => s.archived && (s.targetId || 'local') === 'local' && isCwdWithinWorkspace(s.cwd, norm),
      )
      for (const s of targetsToRestore) {
        try {
          await this.archiveSession(s.sessionKey, false)
          unarchivedCount += 1
        } catch (err) {
          if (s.providerId === 'chatgpt-web') throw err
          await this.store.patchSessionMeta(s.sessionKey, { archived: false })
          this.emitEvent('session.updated', {
            sessionKey: s.sessionKey,
            patch: { archived: false, archiveMode: 'overlay' },
          })
          unarchivedCount += 1
        }
      }
      if (unarchivedCount > 0) {
        const synced = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
        this.emitEvent('sessions.synced', {
          targetId: 'local',
          sessions: synced.sessions,
          warnings: synced.warnings,
        })
      }
    }

    const customRemoteWorkspaces = this.store.listCustomRemoteWorkspaces()
    const hiddenRemoteWorkspaces = this.store.listHiddenRemoteWorkspaces()
    const recentCwds = this._getVisibleRecentCwds(res.hiddenWorkspaces)
    this.emitEvent('workspaces.updated', {
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      recentCwds,
    })
    if (this.providers.size > 0) {
      await Promise.race([
        this.syncSessions({ targetId: 'local', force: true, onlyIfChanged: false }),
        this._sleep(800),
      ]).catch(() => {})
    }
    return {
      path: res.path,
      customWorkspaces: res.customWorkspaces,
      hiddenWorkspaces: res.hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      recentCwds,
      unarchivedCount,
    }
  }

  async inspectGit(cwd, targetId = 'local', options = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    const info = await inspectGitWorkspace(cwd || this.defaultCwd, target, options)
    if (info?.isGitRepo && Array.isArray(info.worktrees)) {
      const wtMeta = this.store.getWorktreeMetaMap()
      info.worktrees = info.worktrees.map((w, idx) => {
        const normPath = normalizeWorkspacePath(w.path)
        const meta = wtMeta[normPath] || {}
        return {
          ...w,
          isPrimary: idx === 0,
          displayName: meta.displayName || w.branch || w.path.split('/').filter(Boolean).pop() || '',
          status: WORKTREE_STATUSES.includes(meta.status) ? meta.status : 'in-progress',
          comment: meta.comment || '',
          baseRef: meta.baseRef || '',
          parentWorktreePath: meta.parentWorktreePath || '',
          preserveBranchOnDelete: Boolean(meta.preserveBranchOnDelete),
        }
      })
    }
    return info
  }

  /* ==========================================================================
   * Native Git Worktree Lifecycle (list / create / preflight / remove / meta)
   * ======================================================================== */

  async listWorktrees({ cwd = '', targetId = 'local' } = {}) {
    await this.store.load()
    if (targetId !== 'local') {
      throw new Error('远程 SSH 主机暂仅支持只读 inspectGit，本机支持完整 Worktree 管理')
    }
    const targetCwd = cwd || this.defaultCwd
    const result = await listRepoWorktrees(targetCwd, this.store.getWorktreeMetaMap())
    return result
  }

  async createWorktree({
    repoPath = '',
    name = '',
    branch = '',
    baseRef = '',
    checkoutExistingBranch = false,
    customPath = '',
    parentWorktreePath = '',
    displayName = '',
    comment = '',
    status = 'in-progress',
    runSetup = false,
    autoCreateSession = false,
    providerId = '',
    initialPrompt = '',
    botId = null,
    parentSessionKey = null,
    bindSessionKey = null,
    itemId = null,
  } = {}) {
    await this.store.load()
    const created = await createGitWorktree({
      repoPath: repoPath || this.defaultCwd,
      name,
      branch,
      baseRef,
      checkoutExistingBranch: Boolean(checkoutExistingBranch),
      customPath,
      parentWorktreePath,
      displayName,
      comment,
      status,
      runSetup: Boolean(runSetup),
    })

    const wt = created.worktree
    this._invalidateRepoWorktreesCache(wt.repoRoot)
    await this.store.upsertWorktreeMeta(wt.path, {
      repoRoot: wt.repoRoot,
      displayName: wt.displayName,
      status: wt.status,
      comment: wt.comment,
      baseRef: wt.baseRef,
      parentWorktreePath: wt.parentWorktreePath,
      preserveBranchOnDelete: wt.preserveBranchOnDelete,
      createdAt: wt.createdAt,
      createdByBotId: botId || null,
    })

    if (bindSessionKey && typeof bindSessionKey === 'string') {
      await this.bindSessionWorktree({
        sessionKey: bindSessionKey,
        worktreePath: wt.path,
        source: 'created',
      }).catch(() => {})
    }

    let session = null
    if (autoCreateSession) {
      const pid = providerId || this.store.data.preferences.defaultProviderId || [...this.providers.keys()][0]
      if (pid && this.providers.has(pid)) {
        session = await this.createSession({
          providerId: pid,
          targetId: 'local',
          cwd: wt.path,
          title: wt.displayName || wt.branch,
        })
        const effectiveParentKey = this._resolveGroupRootSessionKey(parentSessionKey)
        await this.store.patchSessionMeta(session.sessionKey, {
          parentSessionKey: effectiveParentKey,
          topicKind: effectiveParentKey || botId ? 'worker' : 'normal',
          botId: botId || null,
          worktreePath: wt.path,
        })
        session = this._decorateDetail(this.liveSessions.get(session.sessionKey) || session)
        this.emitEvent('session.updated', {
          sessionKey: session.sessionKey,
          patch: {
            parentSessionKey: effectiveParentKey,
            topicKind: effectiveParentKey || botId ? 'worker' : 'normal',
            botId: botId || null,
            worktreePath: wt.path,
          },
        })
        if (initialPrompt && String(initialPrompt).trim()) {
          await this.sendPrompt(session.sessionKey, { text: String(initialPrompt).trim() })
        }
      }
    }

    if (itemId) {
      await this.store
        .updateItem(itemId, {
          addLink: { kind: 'worktree', ref: wt.path, label: wt.branch || wt.displayName },
        })
        .catch(() => {})
      if (session) {
        await this.store
          .updateItem(itemId, {
            addLink: { kind: 'session', ref: session.sessionKey, label: session.title },
          })
          .catch(() => {})
      }
      this.emitEvent('items.updated', { items: this.store.listItems({ includeClosed: true }) })
    }

    this.emitEvent('worktrees.updated', {
      repoRoot: wt.repoRoot,
      worktreeMeta: this.store.getWorktreeMetaMap(),
    })

    return { ...created, session }
  }

  async preflightRemoveWorktree({ repoPath = '', worktreePath = '' } = {}) {
    await this.store.load()
    if (!worktreePath) throw new Error('缺少工作树路径')
    const meta = this.store.getWorktreeMeta(worktreePath) || {}
    return preflightRemoveWorktree({
      repoPath: repoPath || worktreePath,
      worktreePath,
      worktreeMeta: meta,
    })
  }

  async removeWorktree({
    repoPath = '',
    worktreePath = '',
    deleteBranch = false,
    force = false,
    archiveSessions = true,
  } = {}) {
    await this.store.load()
    if (!worktreePath) throw new Error('缺少工作树路径')
    const meta = this.store.getWorktreeMeta(worktreePath) || {}
    const res = await removeGitWorktree({
      repoPath: repoPath || worktreePath,
      worktreePath,
      deleteBranch: Boolean(deleteBranch),
      force: Boolean(force),
      worktreeMeta: meta,
    })
    await this.store.deleteWorktreeMeta(res.worktreePath)
    this._invalidateRepoWorktreesCache(res.repoRoot)

    // Unbind any session that was dynamically bound to the removed worktree so it falls back cleanly
    const normRemoved = normalizeWorkspacePath(res.worktreePath)
    for (const [sKey, sMeta] of Object.entries(this.store.data.sessions || {})) {
      if (sMeta?.worktreePath && normalizeWorkspacePath(sMeta.worktreePath) === normRemoved) {
        const clearPatch = {
          worktreePath: '',
          worktreeBindSource: '',
          worktreeBindReason: '',
          worktreeBranch: '',
        }
        await this.store.patchSessionMeta(sKey, clearPatch)
        this.emitEvent('session.updated', { sessionKey: sKey, patch: clearPatch })
      }
    }

    let archivedCount = 0
    if (archiveSessions) {
      const merged = this._buildMergedSessions({ targetId: 'local', includeArchived: true })
      const affected = merged.sessions.filter(
        (s) => !s.archived && isCwdWithinWorkspace(s.cwd, res.worktreePath),
      )
      for (const s of affected) {
        try {
          await this.archiveSession(s.sessionKey, true)
          archivedCount += 1
        } catch {
          await this.store.patchSessionMeta(s.sessionKey, { archived: true })
          this.emitEvent('session.updated', {
            sessionKey: s.sessionKey,
            patch: { archived: true, archiveMode: 'overlay' },
          })
          archivedCount += 1
        }
      }
    }

    this.emitEvent('worktrees.updated', {
      repoRoot: res.repoRoot,
      worktreeMeta: this.store.getWorktreeMetaMap(),
    })
    return { ...res, archivedCount }
  }

  async updateWorktreeMeta({ worktreePath, displayName, status, comment, parentWorktreePath } = {}) {
    await this.store.load()
    if (!worktreePath) throw new Error('缺少工作树路径')
    const patch = {}
    if (typeof displayName === 'string') patch.displayName = displayName.trim().slice(0, 120)
    if (typeof status === 'string' && WORKTREE_STATUSES.includes(status)) patch.status = status
    if (typeof comment === 'string') patch.comment = comment.trim().slice(0, 400)
    if (typeof parentWorktreePath === 'string') {
      patch.parentWorktreePath = parentWorktreePath ? normalizeWorkspacePath(parentWorktreePath) : ''
    }
    const saved = await this.store.upsertWorktreeMeta(worktreePath, patch)
    this.emitEvent('worktrees.updated', {
      worktreePath: saved.path,
      worktreeMeta: this.store.getWorktreeMetaMap(),
    })
    return saved
  }

  /* ==========================================================================
   * Native Sub-topics (clean / fork / handoff_summary / worktree_worker)
   * ======================================================================== */

  async getGitFileDiff({ cwd = '', filePath = '', staged = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return getGitFileDiff({
      cwd: cwd || this.defaultCwd,
      filePath,
      staged: Boolean(staged),
      target,
    })
  }

  async getGitCommitDetail({ cwd = '', hash = '', targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return getGitCommitDetail({
      cwd: cwd || this.defaultCwd,
      hash,
      target,
    })
  }

  async stageGitFiles({ cwd = '', paths = [], all = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return gitStageFiles({ cwd: cwd || this.defaultCwd, paths, all: Boolean(all), target })
  }

  async unstageGitFiles({ cwd = '', paths = [], all = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return gitUnstageFiles({ cwd: cwd || this.defaultCwd, paths, all: Boolean(all), target })
  }

  async discardGitFiles({ cwd = '', paths = [], untracked = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return gitDiscardFiles({ cwd: cwd || this.defaultCwd, paths, untracked: Boolean(untracked), target })
  }

  async commitGitStaged({ cwd = '', message = '', targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return gitCommitStaged({ cwd: cwd || this.defaultCwd, message, target })
  }

  async checkoutGitBranch({ cwd = '', branch = '', targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return gitCheckoutBranch({ cwd: cwd || this.defaultCwd, branch, target })
  }

  async listDirs({ path = '', targetId = 'local' } = {}) {
    await this.store.load()
    const cleanTargetId = String(targetId || 'local').trim() || 'local'
    const target = cleanTargetId !== 'local' ? this.store.getTarget(cleanTargetId) : null
    if (cleanTargetId !== 'local' && !target) {
      throw new Error(`未找到目标主机: ${cleanTargetId}`)
    }
    return listWorkspaceDirs(path, { target })
  }

  async listEntries({ path = '', showHidden = false, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return listWorkspaceEntries(path || this.defaultCwd, { showHidden: Boolean(showHidden), target })
  }

  async searchFiles(cwd, query = '', targetId = 'local') {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return searchWorkspaceFiles(cwd || this.defaultCwd, query, { target })
  }

  async grepFiles({
    cwd = '',
    query = '',
    caseSensitive = false,
    wholeWord = false,
    regex = false,
    include = '',
    exclude = '',
    limit = 400,
    targetId = 'local',
  } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return grepWorkspaceFiles({
      cwd: cwd || this.defaultCwd,
      query,
      caseSensitive: Boolean(caseSensitive),
      wholeWord: Boolean(wholeWord),
      regex: Boolean(regex),
      include: String(include || ''),
      exclude: String(exclude || ''),
      limit,
      target,
    })
  }

  async previewFile({ filePath, cwd = '', line = null, endLine = null, targetId = 'local' }) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    const preview = await readFilePreview({ filePath, cwd: cwd || this.defaultCwd, line, endLine, target })
    if (preview && preview.previewKind && preview.previewKind !== 'text') {
      const isRemoteSsh = Boolean(target && target.kind === 'ssh')
      if (isRemoteSsh && preview.size > MAX_REMOTE_ASSET_BYTES) {
        return {
          ...preview,
          assetUrl: '',
          downloadUrl: '',
          assetTooLarge: true,
          assetMaxBytes: MAX_REMOTE_ASSET_BYTES,
        }
      }
      const assetUrl = this._registerWorkspaceFileAsset({
        filePath: preview.path,
        mimeType: preview.mimeType,
        size: preview.size,
        target: isRemoteSsh ? target : null,
      })
      return {
        ...preview,
        assetUrl,
        downloadUrl: assetUrl ? `${assetUrl}&download=1` : '',
      }
    }
    return preview
  }

  async compareGit({
    cwd,
    baseRef = '',
    targetRef = '',
    baseWorktreePath = '',
    targetWorktreePath = '',
    mode = 'merge-base',
    includeUncommitted = false,
    targetId = 'local',
  } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return compareGitRefs({
      cwd: cwd || this.defaultCwd,
      baseRef,
      targetRef,
      baseWorktreePath,
      targetWorktreePath,
      mode,
      includeUncommitted: Boolean(includeUncommitted),
      target,
    })
  }

  async getCompareFileDiff({ cwd, leftRef, rightRef, filePath, oldPath = '', targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return getGitCompareFileDiff({
      cwd: cwd || this.defaultCwd,
      leftRef,
      rightRef,
      filePath,
      oldPath,
      target,
    })
  }

  async revealFile({ filePath = '', cwd = '', targetId = 'local' } = {}) {
    if (targetId && targetId !== 'local') {
      throw new Error('仅支持在本地工作区定位文件')
    }
    return revealInFileManager({ filePath, cwd: cwd || this.defaultCwd })
  }

  async openExternal({ filePath = '', cwd = '', app = 'auto', targetId = 'local' } = {}) {
    if (targetId && targetId !== 'local') {
      throw new Error('仅支持在本地打开外部 Git 工具或编辑器')
    }
    return openInExternalApp({ filePath, cwd: cwd || this.defaultCwd, app })
  }

  async execTerminalCommand({ command = '', cwd = '', timeoutMs = 30_000, targetId = 'local' } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    return execWorkspaceCommand({
      command,
      cwd: cwd || this.defaultCwd,
      timeoutMs,
      target,
    })
  }

  _getTerminalPtyManager() {
    if (!this._terminalPtyManager) {
      const { WorkspaceTerminalManager } = _pty()
      this._terminalPtyManager = new WorkspaceTerminalManager()
    }
    return this._terminalPtyManager
  }

  async openTerminalPty({
    targetId = 'local',
    cwd = '',
    cols = 96,
    rows = 28,
    reuseKey = '',
    forceNew = false,
  } = {}) {
    await this.store.load()
    const target = this.store.getTarget(targetId)
    const effectiveCwd = cwd || (target && target.kind === 'ssh' ? '' : this.defaultCwd)
    return this._getTerminalPtyManager().open({
      targetId,
      cwd: effectiveCwd,
      target,
      cols,
      rows,
      reuseKey,
      forceNew: Boolean(forceNew),
    })
  }

  listTerminalPtys({ targetId = '', cwd = '' } = {}) {
    if (!this._terminalPtyManager) return []
    return this._terminalPtyManager.list({ targetId, cwd })
  }

  getTerminalPty(ptyId) {
    if (!this._terminalPtyManager) return null
    return this._terminalPtyManager.get(ptyId)
  }

  writeTerminalPty({ ptyId = '', data = '' } = {}) {
    return this._getTerminalPtyManager().write(ptyId, data)
  }

  resizeTerminalPty({ ptyId = '', cols, rows } = {}) {
    return this._getTerminalPtyManager().resize(ptyId, cols, rows)
  }

  closeTerminalPty({ ptyId = '' } = {}) {
    if (!this._terminalPtyManager) return { ok: true, closed: false }
    return this._terminalPtyManager.close(ptyId)
  }

  snapshotTerminalPty({ ptyId = '', maxLines = 120 } = {}) {
    return this._getTerminalPtyManager().snapshot(ptyId, { maxLines })
  }

  subscribeTerminalPty(ptyId, listener, opts = {}) {
    return this._getTerminalPtyManager().subscribe(ptyId, listener, opts)
  }

  async listTargets() {
    await this.store.load()
    return this.store.listTargets()
  }

  async listSshConfigHosts() {
    return listSshConfigHosts()
  }

  async saveTarget(target) {
    const saved = await this.store.upsertTarget(target)
    for (const { provider } of this.providers.values()) {
      try {
        provider.invalidateTarget?.(saved.id)
      } catch {}
    }
    const suffix = `:${saved.id}`
    for (const k of this.statusCache.keys()) {
      if (k.endsWith(suffix)) this.statusCache.delete(k)
    }
    for (const k of this.quotaCache.keys()) {
      if (k.endsWith(suffix)) this.quotaCache.delete(k)
    }
    this.emitEvent('targets.updated', { targets: this.store.listTargets() })
    return saved
  }

  async removeTarget(targetId) {
    for (const { provider } of this.providers.values()) {
      try {
        provider.invalidateTarget?.(targetId)
      } catch {}
    }
    await this.store.deleteTarget(targetId)
    const suffix = `:${targetId}`
    for (const k of this.statusCache.keys()) {
      if (k.endsWith(suffix)) this.statusCache.delete(k)
    }
    for (const k of this.quotaCache.keys()) {
      if (k.endsWith(suffix)) this.quotaCache.delete(k)
    }
    for (const k of this.providerSessionsCache.keys()) {
      if (k.endsWith(suffix)) this.providerSessionsCache.delete(k)
    }
    this._scheduleRuntimeCacheSave()
    this.emitEvent('targets.updated', { targets: this.store.listTargets() })
    const hiddenWorkspaces = this.store.listHiddenWorkspaces()
    this.emitEvent('workspaces.updated', {
      customWorkspaces: this.store.listCustomWorkspaces(),
      hiddenWorkspaces,
      customRemoteWorkspaces: this.store.listCustomRemoteWorkspaces(),
      hiddenRemoteWorkspaces: this.store.listHiddenRemoteWorkspaces(),
      recentCwds: this._getVisibleRecentCwds(hiddenWorkspaces),
    })
    const merged = this._buildMergedSessions({ targetId: 'all', includeArchived: true })
    this.emitEvent('sessions.synced', {
      targetId: 'all',
      sessions: merged.sessions,
      warnings: merged.warnings,
    })
    return { ok: true }
  }

  async testTarget(target) {
    return probeRemoteTarget(target)
  }

}

export const hubWorkspacesToolsMethods = Object.fromEntries(
  Object.getOwnPropertyNames(_hubWorkspacesToolsMethods.prototype)
    .filter((k) => k !== 'constructor')
    .map((k) => [k, _hubWorkspacesToolsMethods.prototype[k]]),
)
