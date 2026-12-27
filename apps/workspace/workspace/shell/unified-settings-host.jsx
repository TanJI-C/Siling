/**
 * Global Unified Settings Host (`UnifiedSettingsHost`).
 *
 * Mounted once in DSH `shell.overlay` so EVERY workspace (`Agent 工作台`, `Library`,
 * `个人管家`, `邮件`, and Legacy Library) opens the EXACT SAME settings dialog
 * directly over the active workspace without jumping tabs or losing state, backed
 * by one shared logic & live-sync layer plus per-workspace extra settings tabs.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  readSharedDetailMode,
  readSharedRuntime,
  subscribeSharedDetailMode,
  subscribeSharedRuntime,
  writeSharedDetailMode,
  writeSharedRuntime,
} from '../../agent-chat-window/contract.mjs'
import { mailRpc, prefetchMailBootstrap } from '../mail/mail-api.mjs'
import {
  getCachedBootstrap,
  patchCachedBootstrap,
  prefetchUawBootstrap,
  subscribeUawStream,
  uawGetCompanionInfo,
  uawGetConsultLog,
  uawImportChatGpt,
  uawRpc,
} from '../agents/uaw-api.mjs'
import { UawSettingsModal } from '../agents/uaw-settings-modal.jsx'

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`)
  return data
}

function readThemeSnapshot(ctx) {
  try {
    const themeSvc = ctx?.get?.('theme') || ctx?.theme
    if (themeSvc && typeof themeSvc.getTheme === 'function') {
      const snap = themeSvc.getTheme()
      if (snap) return snap
    }
  } catch {
    // ignore
  }
  return null
}

const DSH_SECTION_FALLBACK_LABELS = {
  models: '模型与 API',
  general: 'DSH 通用与快捷键',
  account: 'DSH 账号',
  'agent-presets': 'Agent 预设',
  plugins: 'DSH 插件',
  'archived-sessions': '归档会话',
}

function resolveSlotEntryLabel(rawLabel, fallback) {
  try {
    const val = typeof rawLabel === 'function' ? rawLabel() : rawLabel
    if (typeof val === 'string' && val.trim()) return val.trim()
  } catch {
    // ignore
  }
  return fallback
}

function readDshSettingsSections(ctx) {
  try {
    const entries = ctx?.slots?.entries?.('settings.section')
    if (!Array.isArray(entries)) return []
    return entries
      .map((e) => {
        const id = e?.options?.id || ''
        if (!id || id === 'remote-connection') return null
        const order = typeof e?.options?.order === 'number' ? e.options.order : 0
        const raw = resolveSlotEntryLabel(e?.options?.label, DSH_SECTION_FALLBACK_LABELS[id] || id)
        const label =
          id === 'general' && (raw === '通用' || raw === 'General' || raw === '通用设置')
            ? 'DSH 通用与快捷键'
            : raw
        return { id, order, label }
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (a.id === 'models' && b.id !== 'models') return -1
        if (b.id === 'models' && a.id !== 'models') return 1
        return a.order - b.order
      })
  } catch {
    return []
  }
}

function hasRemoteConnectionSection(ctx) {
  try {
    const entries = ctx?.slots?.entries?.('settings.section')
    return Array.isArray(entries) && entries.some((e) => e?.options?.id === 'remote-connection')
  } catch {
    return false
  }
}

export function UnifiedSettingsHost({
  ctx,
  guest,
  renderFactorySlot,
  getCurrentWorkspace,
  onOpenAgents,
}) {
  const [open, setOpen] = useState(false)
  const [activeWorkspace, setActiveWorkspace] = useState('agents')
  const [initialTab, setInitialTab] = useState('general')
  const [initialSection, setInitialSection] = useState('')
  const [openNonce, setOpenNonce] = useState(0)
  const [initialMailEditor, setInitialMailEditor] = useState(null)

  // Shared UAW state (hydrated from cache + refreshed on open + live SSE)
  const [providers, setProviders] = useState(() => getCachedBootstrap()?.providers || [])
  const [targets, setTargets] = useState(() => getCachedBootstrap()?.targets || [])
  const [targetRuntimes, setTargetRuntimes] = useState(() => getCachedBootstrap()?.targetRuntimes || {})
  const [hiddenWorkspaces, setHiddenWorkspaces] = useState(() => getCachedBootstrap()?.hiddenWorkspaces || [])
  const [companionInfo, setCompanionInfo] = useState(() => getCachedBootstrap()?.companion || null)
  const [consultLog, setConsultLog] = useState(() => getCachedBootstrap()?.consultLog || [])
  const [diagnostics, setDiagnostics] = useState(null)
  const [sseStatus, setSseStatus] = useState('connected')
  const [detailMode, setDetailMode] = useState(() => readSharedDetailMode())
  const [defaultProviderId, setDefaultProviderId] = useState(() =>
    readSharedRuntime(getCachedBootstrap()?.preferences?.defaultProviderId || 'dsh'),
  )

  // DSH native theme snapshot (`light` | `dark` | `system` + fontSizes)
  const [themeState, setThemeState] = useState(() => readThemeSnapshot(ctx))
  // DSH native settings sections (`models`, `general`, `account`, `plugins`, etc.) & `remote-connection`
  const [remoteConnectionAvailable, setRemoteConnectionAvailable] = useState(() =>
    hasRemoteConnectionSection(ctx),
  )
  const [dshSections, setDshSections] = useState(() => readDshSettingsSections(ctx))

  // macOS Desktop Floating Assistant (`Siling`) state
  const [clipperState, setClipperState] = useState({
    status: null,
    loading: false,
    busy: false,
    error: '',
    notice: '',
  })

  // Per-workspace extra settings state
  const [wsState, setWsState] = useState({
    loading: false,
    saving: false,
    error: '',
    savedMsg: '',
    library: { clipConfig: null, clipModelSources: null, clipModelsLoading: false, meetingConfig: null },
    personal: { settings: null },
    mail: { accounts: [], presets: [], credentialBackend: 'keychain' },
  })

  const openRef = useRef(open)
  openRef.current = open
  const wsSeqRef = useRef(0)

  // Subscribe to DSH theme service live
  useEffect(() => {
    setThemeState(readThemeSnapshot(ctx))
    const off = ctx?.on?.('theme/change', (snap) => {
      if (snap) setThemeState(snap)
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [ctx])

  // Track DSH native settings sections (`models`, `general`, `remote-connection`, etc.) reactively
  useEffect(() => {
    const sync = () => {
      setRemoteConnectionAvailable(hasRemoteConnectionSection(ctx))
      setDshSections(readDshSettingsSections(ctx))
    }
    sync()
    const offSlots = ctx?.slots?.subscribe?.('settings.section', sync)
    let offLocale = null
    try {
      const localeSvc = ctx?.get?.('locale')
      offLocale = localeSvc?.subscribe?.(sync)
    } catch {
      // locale service is optional
    }
    return () => {
      if (typeof offSlots === 'function') offSlots()
      if (typeof offLocale === 'function') offLocale()
    }
  }, [ctx])

  // Subscribe to shared detailMode & preferred runtime
  useEffect(() => subscribeSharedDetailMode(setDetailMode), [])
  useEffect(() => subscribeSharedRuntime(setDefaultProviderId), [])

  const applyUawSnapshot = useCallback((data) => {
    if (!data || typeof data !== 'object') return
    if (Array.isArray(data.providers)) setProviders(data.providers)
    if (Array.isArray(data.targets)) setTargets(data.targets)
    if (data.targetRuntimes && typeof data.targetRuntimes === 'object') {
      setTargetRuntimes(data.targetRuntimes)
    }
    if (Array.isArray(data.hiddenWorkspaces)) setHiddenWorkspaces(data.hiddenWorkspaces)
    if (data.companion && typeof data.companion === 'object') {
      setCompanionInfo((prev) => ({ ...(prev || {}), ...data.companion }))
    }
    if (Array.isArray(data.consultLog)) setConsultLog(data.consultLog)
    if (data.preferences?.defaultProviderId) {
      setDefaultProviderId((prev) => prev || data.preferences.defaultProviderId)
    }
  }, [])

  const refreshUawBootstrap = useCallback(async () => {
    const cached = getCachedBootstrap()
    if (cached) applyUawSnapshot(cached)
    try {
      const fresh = await prefetchUawBootstrap()
      applyUawSnapshot(fresh)
    } catch {
      // Keep cached data if UAW is still warming
    }
  }, [applyUawSnapshot])

  const refreshClipper = useCallback(async () => {
    setClipperState((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const status = await postJson('api/siling.clipper', { op: 'status' })
      setClipperState((prev) => ({ ...prev, status, loading: false }))
      return status
    } catch (err) {
      setClipperState((prev) => ({
        ...prev,
        loading: false,
        error: err?.message || '检测桌面悬浮助手状态失败',
      }))
      return null
    }
  }, [])

  const runClipperOp = useCallback(async (payload, fallbackNotice = '') => {
    setClipperState((prev) => ({ ...prev, busy: true, error: '', notice: '' }))
    try {
      const res = await postJson('api/siling.clipper', payload)
      setClipperState((prev) => ({
        ...prev,
        status: res,
        busy: false,
        notice: res.notice || fallbackNotice || '',
      }))
      try {
        window.dispatchEvent(new CustomEvent('siling:clipper-updated', { detail: res }))
      } catch {
        // ignore
      }
      return res
    } catch (err) {
      setClipperState((prev) => ({
        ...prev,
        busy: false,
        error: err?.message || '操作桌面悬浮助手失败',
      }))
      return null
    }
  }, [])

  const refreshWorkspaceSettings = useCallback(
    async (wsKind) => {
      if (!wsKind || wsKind === 'agents') return
      const seq = ++wsSeqRef.current
      setWsState((prev) => ({ ...prev, loading: true, error: '' }))
      try {
        if (wsKind === 'library') {
          const [clipRes, clipModelsRes, meetingRes] = await Promise.all([
            postJson('api/siling.clip', { session: guest, op: 'view' }).catch(() => null),
            postJson('api/siling.clip', { session: guest, op: 'listModels' }).catch(() => null),
            postJson('api/siling.meeting', { session: guest, op: 'view' }).catch(() => null),
          ])
          if (wsSeqRef.current !== seq) return
          setWsState((prev) => ({
            ...prev,
            loading: false,
            library: {
              clipConfig: clipRes?.config || prev.library.clipConfig,
              clipModelSources: clipModelsRes?.sources || prev.library.clipModelSources,
              clipModelsLoading: false,
              meetingConfig: meetingRes?.config || prev.library.meetingConfig,
            },
          }))
        } else if (wsKind === 'personal') {
          const res = await postJson('api/siling.personal', { session: guest, op: 'view' })
          if (wsSeqRef.current !== seq) return
          setWsState((prev) => ({
            ...prev,
            loading: false,
            personal: { settings: res?.settings || null },
          }))
        } else if (wsKind === 'mail') {
          const res = await prefetchMailBootstrap({ force: true })
          if (wsSeqRef.current !== seq) return
          setWsState((prev) => ({
            ...prev,
            loading: false,
            mail: {
              accounts: Array.isArray(res?.accounts) ? res.accounts : [],
              presets: Array.isArray(res?.presets) ? res.presets : prev.mail.presets || [],
              credentialBackend: res?.credentialBackend || prev.mail.credentialBackend || 'keychain',
            },
          }))
        }
      } catch (err) {
        if (wsSeqRef.current !== seq) return
        setWsState((prev) => ({
          ...prev,
          loading: false,
          error: err?.message || '读取工作区设置失败',
        }))
      }
    },
    [guest],
  )

  // Listen to global settings open triggers from ANY workspace, legacy events, native macOS, and ⌥⌘, shortcut
  useEffect(() => {
    const handleOpen = (e) => {
      const detail = e?.detail || {}
      const resolvedWs =
        (typeof detail.workspace === 'string' && detail.workspace) ||
        (typeof getCurrentWorkspace === 'function' ? getCurrentWorkspace() : '') ||
        'agents'
      const requestedTab = typeof detail.tab === 'string' && detail.tab ? detail.tab : 'general'
      const requestedSection = typeof detail.section === 'string' ? detail.section : ''
      const requestedMailEditor = detail.mailEditor && typeof detail.mailEditor === 'object' ? detail.mailEditor : null
      setActiveWorkspace(resolvedWs)
      setInitialTab(requestedTab)
      setInitialSection(requestedSection)
      setInitialMailEditor(requestedMailEditor)
      setOpenNonce((n) => n + 1)
      setThemeState(readThemeSnapshot(ctx))
      setDshSections(readDshSettingsSections(ctx))
      setWsState((prev) => ({ ...prev, error: '', savedMsg: '' }))
      setClipperState((prev) => ({ ...prev, error: '', notice: '' }))
      setOpen(true)
      void refreshUawBootstrap()
      void refreshClipper()
      const targetWsToLoad =
        requestedTab === 'ws-library'
          ? 'library'
          : requestedTab === 'ws-personal'
            ? 'personal'
            : requestedTab === 'ws-mail'
              ? 'mail'
              : requestedTab === 'workspace' && resolvedWs !== 'agents'
                ? resolvedWs
                : ''
      if (targetWsToLoad) {
        void refreshWorkspaceSettings(targetWsToLoad)
      }
    }

    const handleLegacyUawOpen = (e) => {
      handleOpen({
        detail: {
          workspace: e?.detail?.workspace || (typeof getCurrentWorkspace === 'function' ? getCurrentWorkspace() : 'agents'),
          tab: e?.detail?.tab || 'runtimes',
        },
      })
    }

    const handleLegacyTargetsOpen = () => {
      handleOpen({
        detail: {
          workspace: typeof getCurrentWorkspace === 'function' ? getCurrentWorkspace() : 'agents',
          tab: 'ws-agents',
          section: 'targets',
        },
      })
    }

    const handleLegacyMailAccountOpen = (e) => {
      const account = e?.detail?.account || null
      const presetId = typeof e?.detail?.presetId === 'string' ? e.detail.presetId : ''
      handleOpen({
        detail: {
          workspace: 'mail',
          tab: 'ws-mail',
          mailEditor: account
            ? { mode: 'edit', account, presetId: account.presetId || presetId }
            : { mode: 'add', account: null, presetId: presetId || 'gmail' },
        },
      })
    }

    // Intercept `Mod+,` (Unified Siling Settings) and `Mod+Alt+,` (DSH native tab) globally
    const handleShortcutCapture = (e) => {
      if (e.repeat) return
      const isComma = e.code === 'Comma' || e.key === ','
      if (!isComma) return
      const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
      const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!primary || e.shiftKey) return
      if (e.altKey) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (openRef.current) {
          setOpen(false)
        } else {
          handleOpen({
            detail: {
              tab: 'dsh-native',
              section: 'models',
            },
          })
        }
        return
      }
      e.preventDefault()
      e.stopImmediatePropagation()
      if (openRef.current) {
        setOpen(false)
      } else {
        handleOpen({
          detail: {
            tab: 'general',
          },
        })
      }
    }

    window.addEventListener('workspace:open-settings', handleOpen)
    window.addEventListener('uaw:open-settings', handleLegacyUawOpen)
    window.addEventListener('uaw:open-targets', handleLegacyTargetsOpen)
    window.addEventListener('mail:open-account-modal', handleLegacyMailAccountOpen)
    window.addEventListener('keydown', handleShortcutCapture, true)

    // Consume pending settings request injected by native macOS Siling.app (`⌘,`) before React mounted
    if (typeof window.__SILING_PENDING_SETTINGS_TAB__ === 'string' && window.__SILING_PENDING_SETTINGS_TAB__) {
      const pendingTab = window.__SILING_PENDING_SETTINGS_TAB__
      delete window.__SILING_PENDING_SETTINGS_TAB__
      handleOpen({ detail: { tab: pendingTab } })
    }

    return () => {
      window.removeEventListener('workspace:open-settings', handleOpen)
      window.removeEventListener('uaw:open-settings', handleLegacyUawOpen)
      window.removeEventListener('uaw:open-targets', handleLegacyTargetsOpen)
      window.removeEventListener('mail:open-account-modal', handleLegacyMailAccountOpen)
      window.removeEventListener('keydown', handleShortcutCapture, true)
    }
  }, [ctx, getCurrentWorkspace, refreshClipper, refreshUawBootstrap, refreshWorkspaceSettings])

  // Subscribe to shared UAW SSE stream while modal is open so statuses/quotas stay live
  useEffect(() => {
    if (!open) return
    return subscribeUawStream({
      onStatus: (st) => setSseStatus(st),
      onEvent: (ev) => {
        if (!ev) return
        const { type, payload } = ev
        if (type === 'provider.status' && payload?.providerId) {
          if (payload.targetId && payload.targetId !== 'local') {
            setTargetRuntimes((prev) => ({
              ...prev,
              [payload.targetId]: {
                ...(prev[payload.targetId] || {}),
                [payload.providerId]: {
                  ...(prev[payload.targetId]?.[payload.providerId] || {}),
                  status: payload.status,
                },
              },
            }))
          } else {
            setProviders((prev) =>
              prev.map((p) => (p.id === payload.providerId ? { ...p, status: payload.status } : p)),
            )
          }
        } else if (type === 'provider.quota' && payload?.providerId) {
          setProviders((prev) =>
            prev.map((p) => (p.id === payload.providerId ? { ...p, quota: payload.quota } : p)),
          )
        } else if (type === 'targets.updated' && Array.isArray(payload?.targets)) {
          setTargets(payload.targets)
        } else if (type === 'workspaces.updated' && Array.isArray(payload?.hiddenWorkspaces)) {
          setHiddenWorkspaces(payload.hiddenWorkspaces)
        } else if (type === 'consult.logged' && payload?.record) {
          const rec = payload.record
          setConsultLog((prev) => [rec, ...prev.filter((r) => r.id !== rec.id)].slice(0, 20))
        }
      },
    })
  }, [open])

  const handleThemeChange = useCallback(
    (nextPref) => {
      try {
        const themeSvc = ctx?.get?.('theme') || ctx?.theme
        if (themeSvc && typeof themeSvc.setTheme === 'function') {
          themeSvc.setTheme(nextPref)
          setThemeState(readThemeSnapshot(ctx))
        }
      } catch {
        // ignore
      }
    },
    [ctx],
  )

  const handleFontSizeChange = useCallback(
    (role, px) => {
      try {
        const themeSvc = ctx?.get?.('theme') || ctx?.theme
        if (themeSvc && typeof themeSvc.setFontSize === 'function') {
          themeSvc.setFontSize(role, px)
          setThemeState(readThemeSnapshot(ctx))
        }
      } catch {
        // ignore
      }
    },
    [ctx],
  )

  const handleDetailModeChange = useCallback((nextMode) => {
    const clean = writeSharedDetailMode(nextMode)
    setDetailMode(clean)
    void uawRpc('preferences.update', { detailMode: clean }).catch(() => {})
  }, [])

  const handleDefaultProviderChange = useCallback((providerId) => {
    const clean = writeSharedRuntime(providerId)
    setDefaultProviderId(clean)
    void uawRpc('preferences.update', { defaultProviderId: clean }).catch(() => {})
  }, [])

  const handleRefreshStatus = useCallback(async (pid) => {
    const st = await uawRpc('providers.status', { providerId: pid, targetId: 'local' })
    setProviders((prev) => prev.map((p) => (p.id === pid ? { ...p, status: st } : p)))
    patchCachedBootstrap((prev) => ({
      ...prev,
      providers: (prev.providers || []).map((p) => (p.id === pid ? { ...p, status: st } : p)),
    }))
  }, [])

  const handleRefreshQuota = useCallback(async (pid) => {
    const q = await uawRpc('providers.quota', { providerId: pid, targetId: 'local' })
    if (q) {
      setProviders((prev) => prev.map((p) => (p.id === pid ? { ...p, quota: q } : p)))
      patchCachedBootstrap((prev) => ({
        ...prev,
        providers: (prev.providers || []).map((p) => (p.id === pid ? { ...p, quota: q } : p)),
      }))
    }
  }, [])

  const handleLoadDiagnostics = useCallback(async () => {
    try {
      const d = await uawRpc('diagnostics.get')
      setDiagnostics(d)
    } catch {
      // ignore
    }
  }, [])

  const handleRefreshCompanion = useCallback(async () => {
    try {
      const [info, logRes] = await Promise.all([
        uawGetCompanionInfo(),
        uawGetConsultLog(50).catch(() => null),
      ])
      if (info) setCompanionInfo(info)
      if (Array.isArray(logRes?.items)) setConsultLog(logRes.items)
      return info
    } catch {
      return null
    }
  }, [])

  const handleImportChatGpt = useCallback(
    async (payload) => {
      const res = await uawImportChatGpt(payload)
      void handleRefreshCompanion()
      const importedKey = res?.session?.sessionKey || res?.synced?.[0]?.sessionKey
      if (importedKey) {
        setOpen(false)
        onOpenAgents?.({ sessionKey: importedKey })
      }
      return res
    },
    [handleRefreshCompanion, onOpenAgents],
  )

  const handleRestoreWorkspace = useCallback(async (wsPath) => {
    const res = await uawRpc('workspaces.restore', { path: wsPath })
    if (Array.isArray(res?.hiddenWorkspaces)) setHiddenWorkspaces(res.hiddenWorkspaces)
    return res
  }, [])

  // Workspace-specific save handlers
  const handleLoadClipModels = useCallback(async () => {
    setWsState((prev) => ({
      ...prev,
      library: { ...prev.library, clipModelsLoading: true },
    }))
    try {
      const res = await postJson('api/siling.clip', { session: guest, op: 'listModels' })
      setWsState((prev) => ({
        ...prev,
        library: {
          ...prev.library,
          clipModelSources: res?.sources || prev.library.clipModelSources,
          clipModelsLoading: false,
        },
      }))
    } catch {
      setWsState((prev) => ({
        ...prev,
        library: { ...prev.library, clipModelsLoading: false },
      }))
    }
  }, [guest])

  const handleTestClipAutoBucket = useCallback(
    async (autoBucketDraft) =>
      postJson('api/siling.clip', {
        session: guest,
        op: 'testAutoBucketSource',
        autoBucket: autoBucketDraft,
      }),
    [guest],
  )

  const handleSaveClipConfig = useCallback(
    async (patch) => {
      wsSeqRef.current += 1
      setWsState((prev) => ({ ...prev, saving: true, error: '', savedMsg: '' }))
      try {
        const res = await postJson('api/siling.clip', { session: guest, op: 'config', config: patch })
        setWsState((prev) => ({
          ...prev,
          saving: false,
          savedMsg: '随手剪藏设置已保存',
          library: { ...prev.library, clipConfig: res.config || prev.library.clipConfig },
        }))
        try {
          window.dispatchEvent(new CustomEvent('siling:clip-config-changed', { detail: res.config }))
        } catch {
          // ignore
        }
      } catch (err) {
        setWsState((prev) => ({ ...prev, saving: false, error: err?.message || '保存剪藏设置失败' }))
      }
    },
    [guest],
  )

  const handleSaveMeetingConfig = useCallback(
    async (patch) => {
      wsSeqRef.current += 1
      setWsState((prev) => ({ ...prev, saving: true, error: '', savedMsg: '' }))
      try {
        const res = await postJson('api/siling.meeting', { session: guest, op: 'config', config: patch })
        setWsState((prev) => ({
          ...prev,
          saving: false,
          savedMsg: '会议转写与外置盘归档设置已保存',
          library: { ...prev.library, meetingConfig: res.config || prev.library.meetingConfig },
        }))
        try {
          window.dispatchEvent(new CustomEvent('siling:meeting-config-changed', { detail: res.config }))
        } catch {
          // ignore
        }
      } catch (err) {
        setWsState((prev) => ({ ...prev, saving: false, error: err?.message || '保存会议设置失败' }))
      }
    },
    [guest],
  )

  const handleSavePersonalSettings = useCallback(
    async (patch) => {
      wsSeqRef.current += 1
      setWsState((prev) => ({ ...prev, saving: true, error: '', savedMsg: '' }))
      try {
        const res = await postJson('api/siling.personal', {
          session: guest,
          op: 'updateSettings',
          settings: patch,
        })
        const nextSettings = res?.snapshot?.settings || res?.settings || patch
        setWsState((prev) => ({
          ...prev,
          saving: false,
          savedMsg: '个人管家设置已保存',
          personal: { settings: nextSettings },
        }))
        try {
          window.dispatchEvent(new CustomEvent('siling:personal-settings-changed', { detail: nextSettings }))
        } catch {
          // ignore
        }
      } catch (err) {
        setWsState((prev) => ({ ...prev, saving: false, error: err?.message || '保存个人管家设置失败' }))
      }
    },
    [guest],
  )

  const handleSyncAllMail = useCallback(async () => {
    setWsState((prev) => ({ ...prev, saving: true, error: '', savedMsg: '' }))
    try {
      await mailRpc('sync.all')
      const boot = await prefetchMailBootstrap({ force: true })
      setWsState((prev) => ({
        ...prev,
        saving: false,
        savedMsg: '已触发全部邮箱账号同步',
        mail: {
          ...prev.mail,
          accounts: Array.isArray(boot?.accounts) ? boot.accounts : prev.mail.accounts,
          presets: Array.isArray(boot?.presets) ? boot.presets : prev.mail.presets,
          credentialBackend: boot?.credentialBackend || prev.mail.credentialBackend,
        },
      }))
    } catch (err) {
      setWsState((prev) => ({ ...prev, saving: false, error: err?.message || '同步邮箱失败' }))
    }
  }, [])

  const handleSyncMailAccount = useCallback(async (accountId) => {
    setWsState((prev) => ({ ...prev, saving: true, error: '', savedMsg: '' }))
    try {
      await mailRpc('sync.account', { accountId })
      const boot = await prefetchMailBootstrap({ force: true })
      setWsState((prev) => ({
        ...prev,
        saving: false,
        savedMsg: '已触发单账号同步',
        mail: {
          ...prev.mail,
          accounts: Array.isArray(boot?.accounts) ? boot.accounts : prev.mail.accounts,
          presets: Array.isArray(boot?.presets) ? boot.presets : prev.mail.presets,
          credentialBackend: boot?.credentialBackend || prev.mail.credentialBackend,
        },
      }))
    } catch (err) {
      setWsState((prev) => ({ ...prev, saving: false, error: err?.message || '同步账号失败' }))
    }
  }, [])

  const handleMailAccountSaved = useCallback(async (account, opts = {}) => {
    try {
      const boot = await prefetchMailBootstrap({ force: true })
      setWsState((prev) => ({
        ...prev,
        saving: false,
        error: '',
        savedMsg: account?.name ? `已保存邮箱「${account.name}」` : '邮箱账号已保存',
        mail: {
          accounts: Array.isArray(boot?.accounts) ? boot.accounts : prev.mail.accounts,
          presets: Array.isArray(boot?.presets) ? boot.presets : prev.mail.presets,
          credentialBackend: boot?.credentialBackend || prev.mail.credentialBackend,
        },
      }))
      window.dispatchEvent(
        new CustomEvent('siling:mail-accounts-changed', {
          detail: { op: 'saved', account, triggerSync: Boolean(opts?.triggerSync) },
        }),
      )
    } catch {
      // ignore refresh error
    }
  }, [])

  const handleMailAccountDeleted = useCallback(async (accountId) => {
    try {
      const boot = await prefetchMailBootstrap({ force: true })
      setWsState((prev) => ({
        ...prev,
        saving: false,
        error: '',
        savedMsg: '已移除邮箱账号',
        mail: {
          accounts: Array.isArray(boot?.accounts) ? boot.accounts : prev.mail.accounts,
          presets: Array.isArray(boot?.presets) ? boot.presets : prev.mail.presets,
          credentialBackend: boot?.credentialBackend || prev.mail.credentialBackend,
        },
      }))
      window.dispatchEvent(
        new CustomEvent('siling:mail-accounts-changed', {
          detail: { op: 'deleted', accountId },
        }),
      )
    } catch {
      // ignore refresh error
    }
  }, [])

  const handleTargetsSaved = useCallback(async () => {
    await refreshUawBootstrap()
    try {
      window.dispatchEvent(new CustomEvent('siling:uaw-targets-changed'))
    } catch {
      // ignore
    }
  }, [refreshUawBootstrap])

  const handleSyncTarget = useCallback(
    async (targetId) => {
      const res = await uawRpc('targets.sync', { targetId, force: true })
      await refreshUawBootstrap()
      try {
        window.dispatchEvent(new CustomEvent('siling:uaw-targets-changed', { detail: { targetId } }))
      } catch {
        // ignore
      }
      return res
    },
    [refreshUawBootstrap],
  )

  const handleClose = useCallback(() => {
    setOpen(false)
    setInitialMailEditor(null)
  }, [])

  const renderRemoteConnection = useCallback(() => {
    if (typeof renderFactorySlot !== 'function') return null
    return renderFactorySlot('settings.section.view', {
      id: 'remote-connection',
      close: handleClose,
    })
  }, [renderFactorySlot, handleClose])

  const renderDshSection = useCallback(
    (sectionId) => {
      if (typeof renderFactorySlot !== 'function' || !sectionId) return null
      return renderFactorySlot('settings.section.view', {
        id: sectionId,
        close: handleClose,
      })
    },
    [renderFactorySlot, handleClose],
  )

  if (!open) return null

  const portalNode = (
    <div
      className="unified-settings-portal"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 950,
        pointerEvents: 'auto',
      }}
    >
      <UawSettingsModal
        open={open}
        openNonce={openNonce}
        initialTab={initialTab}
        initialSection={initialSection}
        initialMailEditor={initialMailEditor}
        activeWorkspace={activeWorkspace}
        providers={providers}
        targets={targets}
        targetRuntimes={targetRuntimes}
        diagnostics={diagnostics}
        sseStatus={sseStatus}
        detailMode={detailMode}
        defaultProviderId={defaultProviderId}
        hiddenWorkspaces={hiddenWorkspaces}
        companionInfo={companionInfo}
        consultLog={consultLog}
        themeState={themeState}
        onThemeChange={handleThemeChange}
        onFontSizeChange={handleFontSizeChange}
        clipperState={clipperState}
        onRefreshClipper={refreshClipper}
        onStartClipper={(opts) => runClipperOp({ op: 'start', ...(opts || {}) }, '桌面悬浮助手已启动')}
        onStopClipper={(opts) => runClipperOp({ op: 'stop', ...(opts || {}) }, '桌面悬浮助手已退出')}
        onUpdateClipperConfig={(patch) => runClipperOp({ op: 'config', config: patch })}
        onClipperAction={(action, payload) => runClipperOp({ op: 'action', action, payload })}
        onBuildClipper={(opts) =>
          runClipperOp({ op: 'build', restart: true, ...(opts || {}) }, '已重新构建并启动桌面悬浮助手')
        }
        remoteConnectionAvailable={remoteConnectionAvailable}
        renderRemoteConnection={renderRemoteConnection}
        dshSections={dshSections}
        renderDshSection={renderDshSection}
        workspaceSettingsState={wsState}
        onRefreshWorkspaceSettings={refreshWorkspaceSettings}
        onSaveClipConfig={handleSaveClipConfig}
        onLoadClipModels={handleLoadClipModels}
        onTestClipAutoBucket={handleTestClipAutoBucket}
        onSaveMeetingConfig={handleSaveMeetingConfig}
        onSavePersonalSettings={handleSavePersonalSettings}
        onSyncAllMail={handleSyncAllMail}
        onSyncMailAccount={handleSyncMailAccount}
        onMailAccountSaved={handleMailAccountSaved}
        onMailAccountDeleted={handleMailAccountDeleted}
        onTargetsSaved={handleTargetsSaved}
        onSyncTarget={handleSyncTarget}
        onDefaultProviderChange={handleDefaultProviderChange}
        onDetailModeChange={handleDetailModeChange}
        onRefreshStatus={handleRefreshStatus}
        onRefreshQuota={handleRefreshQuota}
        onLoadDiagnostics={handleLoadDiagnostics}
        onRefreshCompanion={handleRefreshCompanion}
        onImportChatGpt={handleImportChatGpt}
        onOpenConsult={() => {
          setOpen(false)
          if (activeWorkspace !== 'agents') onOpenAgents?.({ remember: false })
          setTimeout(() => {
            try {
              window.dispatchEvent(new CustomEvent('uaw:open-consult'))
            } catch {}
          }, 40)
        }}
        onRestoreWorkspace={handleRestoreWorkspace}
        onClose={handleClose}
      />
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(portalNode, document.body) : portalNode
}
