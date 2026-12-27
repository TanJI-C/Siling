/**
 * Dedicated Settings Modal for Unified Agent Workspace.
 *
 * Houses all Runtime Status, Real Quotas, Display/Verbosity Preferences,
 * Hidden Workspace Restoration, Native Sync Contract, Capability Discovery,
 * and Live Connection Diagnostics — keeping the Right Inspector purely
 * code-focused (Git & Files).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatDuration,
  formatRelativeTime,
  formatResetCountdown,
  formatTokens,
  shortCwd,
} from './uaw-api.mjs'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  CpuIcon,
  FolderIcon,
  GlobeIcon,
  KeyboardIcon,
  LayersIcon,
  RefreshIcon,
  RestoreIcon,
  ServerIcon,
  ShieldIcon,
  SlidersIcon,
  SparkleIcon,
  SwapIcon,
  TerminalIcon,
  RuntimeMark,
} from './uaw-icons.jsx'
import { DETAIL_MODES } from './uaw-timeline-groups.mjs'
import { WorkspaceIcon } from '../shell/workbench.jsx'
import {
  AppearanceSection,
  DesktopAssistantPanel,
  ShortcutsSettingsPanel,
  AgentsWorkspaceSettingsPanel,
  LibraryWorkspaceSettingsPanel,
  PersonalWorkspaceSettingsPanel,
  MailWorkspaceSettingsPanel,
} from '../shell/unified-settings-panels.jsx'
import { RemoteRelayPanel } from '../shell/remote-relay-panel.jsx'

const SYNC_MODE_LABELS = {
  read_only: { text: '原生只读', cls: 'is-ro' },
  live_read: { text: '实时推送', cls: 'is-live' },
  bidirectional: { text: '双向同步', cls: 'is-rw' },
  overlay: { text: '工作台叠加', cls: 'is-overlay' },
}

const CAPABILITY_LABELS = [
  ['sessionList', '原生历史会话发现'],
  ['sessionResume', '原生会话恢复'],
  ['sessionFork', '原生会话 Fork'],
  ['sessionForkAtTurn', '按回复轮次原生分支'],
  ['turnRevert', '原地回退编辑重发'],
  ['sessionRename', '会话重命名'],
  ['sessionArchive', '会话归档'],
  ['streaming', '流式输出'],
  ['interrupt', '任务中断 (Stop)'],
  ['steerWhileRunning', '运行中引导 (Steer)'],
  ['interactiveApproval', '交互权限审批'],
  ['userInputRequests', '结构化问答 (Ask User)'],
  ['reasoningStream', '实时思考流'],
  ['diffView', '结构化文件 Diff'],
  ['planView', '结构化执行计划'],
  ['imageAttachments', '图片附件上传'],
  ['slashCommands', '原生 Slash 命令'],
  ['quotaTracking', '实时订阅配额'],
  ['remoteSsh', '远程 SSH CLI'],
  ['remoteWs', '远程 WebSocket'],
]

function BridgePuzzleIcon({ size = 15, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <path d="M19.4 13.5a2 2 0 0 1 0 3l-2.9 2.9a2 2 0 0 1-3 0l-1.1-1.1a1.5 1.5 0 0 0-2.1 0 1.5 1.5 0 0 1-2.1-2.1 1.5 1.5 0 0 0 0-2.1l-1.1-1.1a2 2 0 0 1 0-3l2.9-2.9a2 2 0 0 1 3 0l1.1 1.1a1.5 1.5 0 0 0 2.1 0 1.5 1.5 0 0 1 2.1 2.1 1.5 1.5 0 0 0 0 2.1l1.1 1.1Z" />
      <path d="M4.5 19.5 8 16M16 8l3.5-3.5" />
    </svg>
  )
}

function EyeToggleIcon({ visible = false, size = 13 }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {visible ? (
        <>
          <path d="M3 3l18 18" />
          <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
          <path d="M9.4 5.3A10.7 10.7 0 0 1 12 5c5.5 0 9.3 4.5 10 7-.4 1.3-1.4 3.1-3.1 4.6" />
          <path d="M6.2 6.2C3.8 7.8 2.4 10.2 2 12c.7 2.5 4.5 7 10 7 1.7 0 3.2-.4 4.5-1" />
        </>
      ) : (
        <>
          <path d="M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7-10-7-10-7Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  )
}

const PURPOSE_LABELS = {
  optimize_prompt: '优化 Prompt',
  second_opinion: '第二意见',
  code_review: '代码审查',
  architecture: '架构评审',
}

const MCP_TOOL_NAMES = [
  'uaw_list_agents',
  'uaw_consult_agent',
  'uaw_search_chatgpt_sessions',
  'uaw_read_chatgpt_session',
]

function DesktopDockIcon({ size = 15, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <rect x="3" y="4.5" width="18" height="12.5" rx="2.5" />
      <rect x="6.5" y="13" width="11" height="3.2" rx="1.6" fill="currentColor" stroke="none" opacity="0.28" />
      <path d="M8.5 20h7" />
      <path d="M12 17v3" />
    </svg>
  )
}

function RemoteConnectionIcon({ size = 15, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
    >
      <rect x="3" y="4.5" width="13" height="9.5" rx="2" />
      <path d="M7 17.5h5" />
      <path d="M9.5 14v3.5" />
      <rect x="15.5" y="10" width="5.5" height="9.5" rx="1.4" />
      <path d="M18.25 17h.01" />
    </svg>
  )
}

const WORKSPACE_META = {
  agents: {
    id: 'agents',
    tabId: 'ws-agents',
    label: 'Agent 工作台',
    tabLabel: 'Agent 工作台',
    subtitle: '配置默认新建会话 Agent 运行时、远程服务器 CLI 目标与目录管理',
  },
  library: {
    id: 'library',
    tabId: 'ws-library',
    label: 'Library',
    tabLabel: 'Library 设置',
    subtitle: '管理随手剪藏开关、会议语音转写引擎与移动硬盘归档策略',
  },
  personal: {
    id: 'personal',
    tabId: 'ws-personal',
    label: '个人管家',
    tabLabel: '个人管家设置',
    subtitle: '配置基准币种、多币种汇率以及今日聚焦与防偏航提醒阈值',
  },
  mail: {
    id: 'mail',
    tabId: 'ws-mail',
    label: '邮件',
    tabLabel: '邮件工作台设置',
    subtitle: '管理已接入的多邮箱账号、后台同步周期与快速同步操作',
  },
}

const WORKSPACE_ORDER = ['agents', 'library', 'personal', 'mail']

const WORKSPACE_TABS = WORKSPACE_ORDER.map((id) => ({
  id: WORKSPACE_META[id].tabId,
  workspaceKind: id,
  label: WORKSPACE_META[id].tabLabel,
  subtitle: WORKSPACE_META[id].subtitle,
}))

const GLOBAL_NAV_TABS = [
  {
    id: 'general',
    label: '常规与外观',
    subtitle: '配置 Siling 开机自启、桌面客户端启动行为、外观主题、字号、工作细节与隐藏目录',
    Icon: SlidersIcon,
  },
  {
    id: 'desktop',
    label: 'Siling 桌面应用',
    subtitle: '管理 Siling.app 原生主窗口、开机自启、桌面伙伴桌宠、快捷启动器、端口、后台服务与权限',
    Icon: DesktopDockIcon,
  },
  {
    id: 'shortcuts',
    label: '快捷键',
    subtitle: '一览全部全局与内置快捷键，支持自定义录制、删除解绑、冲突检测与恢复默认',
    Icon: KeyboardIcon,
  },
  {
    id: 'dsh-native',
    label: '模型与底层设置',
    subtitle: '配置 DeepSeek Harness 模型提供商与 API Key、底层快捷键、会话默认权限与插件',
    Icon: SparkleIcon,
  },
  {
    id: 'remote-connection',
    label: '远程连接',
    subtitle: '复制带令牌的跨设备登录链接、生成一次性二维码，以及核对并批准其他浏览器的配对申请',
    Icon: RemoteConnectionIcon,
  },
  {
    id: 'runtimes',
    label: '运行时与额度',
    subtitle: '管理本地与远程 Agent 运行时、账号状态及订阅配额',
    Icon: CpuIcon,
  },
  {
    id: 'capabilities',
    label: '同步与能力',
    subtitle: '查看原生状态同步契约（真相源）与各运行时支持能力',
    Icon: LayersIcon,
  },
  {
    id: 'bridge',
    label: '协作与扩展',
    subtitle: '配置 ChatGPT 网页双向扩展桥接 (v0.4.0)、跨供应商 MCP 桥接与调用审计',
    Icon: BridgePuzzleIcon,
  },
  {
    id: 'diag',
    label: '连接与诊断',
    subtitle: '检查 SSE 事件流、已解析 CLI 进程与协议日志',
    Icon: TerminalIcon,
  },
]

function normalizeTabId(tab, workspaceTabId) {
  if (!tab || tab === 'display') return 'general'
  if (tab === 'models' || tab === 'dsh') return 'dsh-native'
  if (tab === 'hotkeys' || tab === 'keybindings') return 'shortcuts'
  if (tab === 'remote' || tab === 'pairing') return 'remote-connection'
  if (tab === 'targets') return 'ws-agents'
  if (tab === 'clip' || tab === 'meeting') return 'ws-library'
  if (tab === 'fx') return 'ws-personal'
  if (tab === 'mail-accounts') return 'ws-mail'
  if (tab === 'workspace') return workspaceTabId || 'general'
  if (GLOBAL_NAV_TABS.some((t) => t.id === tab)) return tab
  if (WORKSPACE_TABS.some((t) => t.id === tab)) return tab
  return 'general'
}

function folderBaseName(p = '') {
  const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
  return parts[parts.length - 1] || p || '工作区'
}

function runtimeStateText(state) {
  if (state === 'ready') return '已就绪'
  if (state === 'degraded') return '等待扩展'
  if (state === 'auth_required') return '需要认证'
  if (state === 'connecting') return '连接中'
  return '不可用'
}

function sseStateText(sseStatus) {
  if (sseStatus === 'connected') return '已连接'
  if (sseStatus === 'reconnecting') return '重连中'
  if (sseStatus === 'connecting') return '连接中'
  return sseStatus || '未知'
}

export function UawSettingsModal({
  open,
  openNonce = 0,
  initialTab = 'general',
  initialSection = '',
  initialMailEditor = null,
  activeWorkspace = 'agents',
  providers = [],
  targets = [],
  targetRuntimes = {},
  session = null,
  diagnostics = null,
  sseStatus = 'connected',
  detailMode = 'standard',
  defaultProviderId = '',
  hiddenWorkspaces = [],
  companionInfo = null,
  consultLog = [],
  themeState = null,
  onThemeChange,
  onFontSizeChange,
  clipperState = null,
  onRefreshClipper,
  onStartClipper,
  onStopClipper,
  onUpdateClipperConfig,
  onClipperAction,
  onBuildClipper,
  remoteConnectionAvailable = false,
  renderRemoteConnection,
  dshSections = [],
  renderDshSection,
  workspaceSettingsState = null,
  onRefreshWorkspaceSettings,
  onSaveClipConfig,
  onLoadClipModels,
  onTestClipAutoBucket,
  onSaveMeetingConfig,
  onSavePersonalSettings,
  onSyncAllMail,
  onSyncMailAccount,
  onMailAccountSaved,
  onMailAccountDeleted,
  onTargetsSaved,
  onSyncTarget,
  onDefaultProviderChange,
  onDetailModeChange,
  onRefreshStatus,
  onRefreshQuota,
  onLoadDiagnostics,
  onRestoreWorkspace,
  onImportChatGpt,
  onRefreshCompanion,
  onOpenConsult,
  onClose,
}) {
  const wsMeta = WORKSPACE_META[activeWorkspace] || WORKSPACE_META.agents
  const workspaceTab = useMemo(
    () => ({
      id: wsMeta.tabId,
      label: wsMeta.tabLabel,
      subtitle: wsMeta.subtitle,
      workspaceKind: wsMeta.id,
    }),
    [wsMeta],
  )
  const validInitialTab = normalizeTabId(initialTab, workspaceTab.id)
  const [activeTab, setActiveTab] = useState(validInitialTab)
  const [activeDshSection, setActiveDshSection] = useState('')
  const [pendingScrollSection, setPendingScrollSection] = useState('')
  const paneBodyRef = useRef(null)
  const [capProviderId, setCapProviderId] = useState('')
  const [busyStatusById, setBusyStatusById] = useState({})
  const [busyQuotaById, setBusyQuotaById] = useState({})
  const [diagLoading, setDiagLoading] = useState(false)
  const [restoringPath, setRestoringPath] = useState('')
  const [bridgeLoading, setBridgeLoading] = useState(false)
  const [tokenVisible, setTokenVisible] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [importTitle, setImportTitle] = useState('')
  const [importUrl, setImportUrl] = useState('')
  const [importText, setImportText] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState('')
  const [importSuccess, setImportSuccess] = useState('')
  const [expandedConsultId, setExpandedConsultId] = useState('')

  useEffect(() => {
    if (open) {
      const nextTab = normalizeTabId(initialTab, workspaceTab.id)
      setActiveTab(nextTab)
      if (nextTab === 'dsh-native') {
        if (initialSection) setActiveDshSection(initialSection)
        else if (initialTab === 'shortcuts') setActiveDshSection('general')
        else setActiveDshSection('models')
      }
      if (initialSection) {
        setPendingScrollSection(initialSection)
      } else if (initialTab === 'targets') {
        setPendingScrollSection('targets')
      } else if (initialTab === 'clip' || initialTab === 'meeting' || initialTab === 'fx') {
        setPendingScrollSection(initialTab)
      } else {
        setPendingScrollSection('')
      }
    }
  }, [open, openNonce, initialTab, initialSection, workspaceTab.id])

  useEffect(() => {
    if (!open || !pendingScrollSection) return
    const timer = setTimeout(() => {
      const container = paneBodyRef.current
      if (!container) return
      const target = container.querySelector(`[data-settings-section="${CSS.escape(pendingScrollSection)}"]`)
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
      setPendingScrollSection('')
    }, 60)
    return () => clearTimeout(timer)
  }, [open, activeTab, pendingScrollSection, workspaceSettingsState?.loading])

  useEffect(() => {
    if (!open || (activeTab !== 'desktop' && activeTab !== 'general')) return
    void Promise.resolve(onRefreshClipper?.()).catch(() => {})
  }, [open, activeTab, onRefreshClipper])

  useEffect(() => {
    if (!open) return
    const matchedWs = WORKSPACE_TABS.find((t) => t.id === activeTab)
    if (!matchedWs || matchedWs.workspaceKind === 'agents') return
    void Promise.resolve(onRefreshWorkspaceSettings?.(matchedWs.workspaceKind)).catch(() => {})
  }, [open, activeTab, onRefreshWorkspaceSettings])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // Do not dismiss unified Siling Settings when a nested DSH dialog (e.g. provider editor) is on top
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'))
      const hasNestedDialog = dialogs.some((el) => !el.hasAttribute('data-unified-settings-modal'))
      if (hasNestedDialog) return
      onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  useEffect(() => {
    if (!open || activeTab !== 'diag') return
    let alive = true
    setDiagLoading(true)
    Promise.resolve(onLoadDiagnostics?.())
      .catch(() => {})
      .finally(() => {
        if (alive) setDiagLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, activeTab, onLoadDiagnostics])

  useEffect(() => {
    if (!open || activeTab !== 'bridge') return
    let alive = true
    setBridgeLoading(true)
    Promise.resolve(onRefreshCompanion?.())
      .catch(() => {})
      .finally(() => {
        if (alive) setBridgeLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, activeTab, onRefreshCompanion])

  const effectiveCapProvider = useMemo(() => {
    if (!providers.length) return null
    if (capProviderId && providers.some((p) => p.id === capProviderId)) {
      return providers.find((p) => p.id === capProviderId)
    }
    if (session?.providerId && providers.some((p) => p.id === session.providerId)) {
      return providers.find((p) => p.id === session.providerId)
    }
    return providers[0]
  }, [providers, capProviderId, session?.providerId])

  const readyCount = useMemo(
    () => providers.filter((p) => p?.status?.state === 'ready').length,
    [providers],
  )

  const normalizedHiddenWorkspaces = useMemo(() => {
    return (Array.isArray(hiddenWorkspaces) ? hiddenWorkspaces : [])
      .map((item) => (typeof item === 'string' ? { path: item } : item))
      .filter((item) => item && item.path)
  }, [hiddenWorkspaces])

  const providerNameMap = useMemo(() => {
    const map = new Map([
      ['codex', 'Codex CLI'],
      ['antigravity', 'Antigravity'],
      ['chatgpt-web', 'ChatGPT 网页'],
      ['mcp', 'MCP'],
      ['user', '工作台'],
    ])
    for (const p of providers) {
      if (p?.id && p?.name) map.set(p.id, p.name)
    }
    return map
  }, [providers])

  const webProviderStatus = useMemo(
    () => providers.find((p) => p.id === 'chatgpt-web')?.status || null,
    [providers],
  )

  const chatgptSyncedCount = useMemo(() => {
    if (typeof companionInfo?.chatgptSyncedCount === 'number') return companionInfo.chatgptSyncedCount
    return typeof webProviderStatus?.syncedCount === 'number' ? webProviderStatus.syncedCount : 0
  }, [companionInfo?.chatgptSyncedCount, webProviderStatus?.syncedCount])

  const bridgeConnected =
    typeof companionInfo?.bridgeConnected === 'boolean'
      ? companionInfo.bridgeConnected
      : Boolean(webProviderStatus?.bridgeConnected)
  const openTabCount =
    typeof companionInfo?.openTabCount === 'number'
      ? companionInfo.openTabCount
      : typeof webProviderStatus?.openTabCount === 'number'
        ? webProviderStatus.openTabCount
        : 0
  const extensionVersion = companionInfo?.extensionVersion || webProviderStatus?.extensionVersion || ''

  const normalizedConsultLog = useMemo(() => {
    const list = Array.isArray(consultLog) ? consultLog : []
    return list
      .slice()
      .sort(
        (a, b) =>
          Date.parse(b?.createdAt || b?.completedAt || b?.startedAt || 0) -
          Date.parse(a?.createdAt || a?.completedAt || a?.startedAt || 0),
      )
  }, [consultLog])

  if (!open) return null

  const isDesktopCarrier = typeof globalThis !== 'undefined' && 'dshDesktop' in globalThis
  const visibleGlobalTabs = GLOBAL_NAV_TABS.filter((t) => {
    if (t.id === 'remote-connection' && isDesktopCarrier && !remoteConnectionAvailable) return false
    return true
  })

  const activeNavMeta =
    visibleGlobalTabs.find((t) => t.id === activeTab) ||
    GLOBAL_NAV_TABS.find((t) => t.id === activeTab) ||
    WORKSPACE_TABS.find((t) => t.id === activeTab) ||
    GLOBAL_NAV_TABS[0]
  const effectiveDshSectionId =
    !Array.isArray(dshSections) || dshSections.length === 0
      ? ''
      : activeDshSection && dshSections.some((s) => s.id === activeDshSection)
        ? activeDshSection
        : dshSections.some((s) => s.id === 'models')
          ? 'models'
          : dshSections[0].id
  const clipperStatus = clipperState?.status || null
  const clipperDockActive = Boolean(clipperStatus?.running && clipperStatus?.dockVisible)

  const copyWithFeedback = (text, key) => {
    if (!text) return
    navigator.clipboard
      ?.writeText(String(text))
      .then(() => {
        setCopiedKey(key)
        setTimeout(() => {
          setCopiedKey((curr) => (curr === key ? '' : curr))
        }, 1600)
      })
      .catch(() => {})
  }

  const triggerRefreshCompanion = async () => {
    setBridgeLoading(true)
    try {
      await onRefreshCompanion?.()
    } catch {
      // ignore transient errors
    } finally {
      setBridgeLoading(false)
    }
  }

  const handleImportSubmit = async (e) => {
    e.preventDefault()
    if (!importText.trim() || importBusy) return
    setImportBusy(true)
    setImportError('')
    setImportSuccess('')
    try {
      const res = await onImportChatGpt?.({
        title: importTitle.trim(),
        url: importUrl.trim(),
        text: importText.trim(),
      })
      const importedTitle = res?.session?.title || res?.title || importTitle.trim() || 'ChatGPT 网页会话'
      setImportTitle('')
      setImportUrl('')
      setImportText('')
      setImportSuccess(`已同步「${importedTitle}」，可在左侧「ChatGPT 网页」分组查看。`)
      void triggerRefreshCompanion()
    } catch (err) {
      setImportError(err?.message || '导入失败，请检查内容格式后重试')
    } finally {
      setImportBusy(false)
    }
  }

  const bridgeUrl =
    companionInfo?.url || (companionInfo?.port ? `http://127.0.0.1:${companionInfo.port}` : 'http://127.0.0.1:3084')
  const bridgeToken = companionInfo?.token || ''
  const workspaceUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/#workspace=agents`
      : 'http://127.0.0.1:3083/#workspace=agents'
  const bridgeConfigJson = JSON.stringify(
    {
      bridgeUrl,
      token: bridgeToken,
      workspaceUrl,
    },
    null,
    2,
  )
  const extensionDirPath = companionInfo?.extensionDirPath || 'apps/browser-extension'
  const mcpScriptPath = companionInfo?.mcpScriptPath || 'apps/workspace/agent-hub/cross-agent-mcp.mjs'
  const codexMcpCommand =
    companionInfo?.codexMcpCommand || `codex mcp add uaw-bridge -- node ${mcpScriptPath}`
  const antigravityMcpSnippet =
    typeof companionInfo?.antigravityMcpSnippet === 'string' && companionInfo.antigravityMcpSnippet.trim()
      ? companionInfo.antigravityMcpSnippet
      : companionInfo?.antigravityMcpSnippet && typeof companionInfo.antigravityMcpSnippet === 'object'
        ? JSON.stringify(companionInfo.antigravityMcpSnippet, null, 2)
        : JSON.stringify(
            {
              mcpServers: {
                'uaw-bridge': {
                  command: 'node',
                  args: [mcpScriptPath],
                },
              },
            },
            null,
            2,
          )
  const maskedToken = bridgeToken
    ? `${bridgeToken.slice(0, 6)}${'•'.repeat(Math.min(20, Math.max(8, bridgeToken.length - 10)))}${bridgeToken.slice(-4)}`
    : '等待 Companion 服务启动…'

  const triggerRefreshStatus = async (pid) => {
    setBusyStatusById((prev) => ({ ...prev, [pid]: true }))
    try {
      await onRefreshStatus?.(pid)
    } catch {
      // Errors are surfaced via provider status
    } finally {
      setBusyStatusById((prev) => ({ ...prev, [pid]: false }))
    }
  }

  const triggerRefreshQuota = async (pid) => {
    setBusyQuotaById((prev) => ({ ...prev, [pid]: true }))
    try {
      await onRefreshQuota?.(pid)
    } catch {
      // Ignore transient refresh failures
    } finally {
      setBusyQuotaById((prev) => ({ ...prev, [pid]: false }))
    }
  }

  const triggerReloadDiagnostics = async () => {
    setDiagLoading(true)
    try {
      await onLoadDiagnostics?.()
    } catch {
      // ignore
    } finally {
      setDiagLoading(false)
    }
  }

  const triggerRestoreWorkspace = async (wsPath) => {
    setRestoringPath(wsPath)
    try {
      await onRestoreWorkspace?.(wsPath)
    } finally {
      setRestoringPath('')
    }
  }

  const syncRows =
    effectiveCapProvider?.syncContract ||
    (session?.providerId === effectiveCapProvider?.id ? session?.config?.syncContract : null) ||
    []
  const capObj = effectiveCapProvider?.capabilities || {}
  const supportedCapCount = CAPABILITY_LABELS.filter(([key]) => Boolean(capObj[key])).length

  return (
    <div className="uaw-modal-backdrop uaw-settings-backdrop" onClick={onClose}>
      <div
        className="uaw-modal uaw-settings-modal"
        data-uaw-settings-modal=""
        data-unified-settings-modal=""
        data-settings-workspace={wsMeta.id}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Navigation Column */}
        <aside className="uaw-settings-nav" aria-label="设置分类">
          <div className="uaw-settings-nav-head">
            <h3 className="uaw-settings-nav-title">Siling 设置</h3>
            <span className="uaw-settings-nav-sub">当前 · {wsMeta.label}</span>
          </div>

          <nav className="uaw-settings-nav-list" role="tablist" aria-orientation="vertical">
            <div className="uaw-settings-nav-group-label">全局通用</div>
            {visibleGlobalTabs.map(({ id, label, Icon }) => {
              const isActive = activeTab === id
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-uaw-settings-tab={id}
                  className={'uaw-settings-nav-item' + (isActive ? ' is-active' : '')}
                  onClick={() => setActiveTab(id)}
                >
                  <Icon size={15} className="uaw-settings-nav-ic" />
                  <span className="uaw-settings-nav-label">{label}</span>
                  {id === 'desktop' && clipperStatus?.supported !== false && (
                    <span className="uaw-settings-nav-trailing">
                      <span
                        className={
                          'uaw-dot ' +
                          (clipperDockActive ? 'is-ready' : clipperStatus?.running ? 'is-degraded' : 'is-unavailable')
                        }
                        aria-hidden="true"
                      />
                    </span>
                  )}
                  {id === 'runtimes' && providers.length > 0 && (
                    <span className="uaw-settings-nav-badge">
                      {readyCount}/{providers.length}
                    </span>
                  )}
                  {id === 'general' && normalizedHiddenWorkspaces.length > 0 && (
                    <span className="uaw-settings-nav-badge">{normalizedHiddenWorkspaces.length}</span>
                  )}
                  {id === 'diag' && sseStatus !== 'connected' && (
                    <span className="uaw-dot is-auth_required" aria-hidden="true" />
                  )}
                  {id === 'bridge' && (
                    <span className="uaw-settings-nav-trailing">
                      {bridgeConnected && <span className="uaw-dot is-ready" aria-hidden="true" />}
                      {chatgptSyncedCount > 0 && (
                        <span className="uaw-settings-nav-badge">{chatgptSyncedCount}</span>
                      )}
                    </span>
                  )}
                </button>
              )
            })}

            <div className="uaw-settings-nav-divider" aria-hidden="true" />
            <div className="uaw-settings-nav-group-label">工作区设置</div>
            {WORKSPACE_TABS.map((wsTab) => {
              const isActive = activeTab === wsTab.id
              const isCurrentWs = wsTab.workspaceKind === wsMeta.id
              return (
                <button
                  key={wsTab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-uaw-settings-tab={wsTab.id}
                  data-workspace-settings-tab={wsTab.workspaceKind}
                  className={'uaw-settings-nav-item' + (isActive ? ' is-active' : '')}
                  onClick={() => setActiveTab(wsTab.id)}
                >
                  <WorkspaceIcon kind={wsTab.workspaceKind} size={15} />
                  <span className="uaw-settings-nav-label">{wsTab.label}</span>
                  {isCurrentWs && <span className="uaw-settings-nav-badge is-ws">当前</span>}
                </button>
              )
            })}
          </nav>

          <div className="uaw-settings-nav-foot">
            <div className="uaw-settings-sse-chip">
              <span
                className={'uaw-dot ' + (sseStatus === 'connected' ? 'is-ready' : 'is-auth_required')}
                aria-hidden="true"
              />
              <span>实时通道 · {sseStateText(sseStatus)}</span>
            </div>
          </div>
        </aside>

        {/* Right Content Pane */}
        <div className="uaw-settings-content">
          <header className="uaw-settings-pane-head">
            <div className="uaw-settings-pane-heading">
              <h4>{activeNavMeta.label}</h4>
              <p>{activeNavMeta.subtitle}</p>
            </div>
            <button
              type="button"
              className="uaw-ghost-icon uaw-settings-close"
              aria-label="关闭设置"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </header>

          <div className="uaw-settings-pane-body" ref={paneBodyRef}>
            {/* TAB 1: Runtimes & Quotas */}
            {activeTab === 'runtimes' && (
              <div className="uaw-settings-stack">
                {providers.length === 0 ? (
                  <div className="uaw-settings-empty">暂未检测到已注册的 Agent 运行时。</div>
                ) : (
                  providers.map((p) => {
                    const status = p.status || {}
                    const quota = p.quota || null
                    const caps = p.capabilities || {}
                    const isSessionProvider = session?.providerId === p.id
                    const statusBusy = Boolean(busyStatusById[p.id])
                    const quotaBusy = Boolean(busyQuotaById[p.id])

                    return (
                      <section
                        key={p.id}
                        className={'uaw-settings-card' + (isSessionProvider ? ' is-current-rt' : '')}
                      >
                        <div className="uaw-settings-rt-head">
                          <div className="uaw-settings-rt-id">
                            <span className="uaw-settings-rt-mark">
                              <RuntimeMark providerId={p.id} size={17} />
                            </span>
                            <div className="uaw-settings-rt-copy">
                              <div className="uaw-settings-rt-title-row">
                                <strong>{p.name}</strong>
                                {isSessionProvider && <span className="uaw-settings-pill is-accent">当前会话</span>}
                                {status.account?.planType && (
                                  <span className="uaw-settings-pill">{status.account.planType}</span>
                                )}
                              </div>
                              <div className="uaw-settings-rt-meta">
                                <span className={'uaw-settings-status is-' + (status.state || 'unavailable')}>
                                  <span className={'uaw-dot is-' + (status.state || 'unavailable')} />
                                  {runtimeStateText(status.state)}
                                </span>
                                {status.version && <code>{status.version}</code>}
                                {p.protocol && <span className="uaw-settings-proto">{p.protocol}</span>}
                                {status.account?.email && (
                                  <span className="uaw-settings-email" title={status.account.email}>
                                    {status.account.email}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="uaw-settings-rt-acts">
                            <button
                              type="button"
                              className="uaw-mini-btn"
                              disabled={statusBusy}
                              onClick={() => void triggerRefreshStatus(p.id)}
                            >
                              <RefreshIcon size={12} className={statusBusy ? 'uaw-spin-svg' : ''} />
                              <span>{statusBusy ? '刷新中' : '刷新状态'}</span>
                            </button>
                          </div>
                        </div>

                        {isSessionProvider && session?.usage?.totalTokens > 0 && (
                          <div className="uaw-settings-usage-strip">
                            <span>当前会话上下文用量</span>
                            <strong>
                              {formatTokens(session.usage.totalTokens)}
                              {session.usage.contextWindow ? ` / ${formatTokens(session.usage.contextWindow)}` : ' tokens'}
                            </strong>
                          </div>
                        )}

                        {status.error && <div className="uaw-notice is-error">{status.error}</div>}

                        {/* Quota / Companion Subsection */}
                        {caps.webCompanion || p.id === 'chatgpt-web' ? (
                          <div className="uaw-settings-usage-strip">
                            <span>
                              {status.detail || '通过 Chrome v0.4.0 双向扩展桥接直接发消息与同步会话（零 Cookie）'}
                            </span>
                            <button
                              type="button"
                              className="uaw-mini-btn uaw-wt-action"
                              onClick={() => setActiveTab('bridge')}
                            >
                              配置扩展 / 导入
                            </button>
                          </div>
                        ) : (
                        <div className="uaw-settings-quota-box">
                          <div className="uaw-settings-quota-head">
                            <span>原生订阅额度与重置周期</span>
                            {caps.quotaTracking && (
                              <button
                                type="button"
                                className="uaw-mini-btn"
                                disabled={quotaBusy}
                                onClick={() => void triggerRefreshQuota(p.id)}
                              >
                                <RefreshIcon size={12} className={quotaBusy ? 'uaw-spin-svg' : ''} />
                                <span>{quotaBusy ? '同步中' : '同步额度'}</span>
                              </button>
                            )}
                          </div>

                          {!caps.quotaTracking ? (
                            <p className="uaw-settings-hint">该运行时未暴露配额查询接口。</p>
                          ) : !quota?.buckets?.length ? (
                            <p className="uaw-settings-hint">暂无额度数据，点击「同步额度」从原生运行时拉取。</p>
                          ) : (
                            <div className="uaw-quota-list">
                              {quota.buckets.map((b) => {
                                const pct = typeof b.remainingPercent === 'number' ? b.remainingPercent : null
                                const fillTone =
                                  pct != null && pct <= 10 ? ' is-critical' : pct != null && pct <= 25 ? ' is-low' : ''
                                return (
                                  <div key={b.id} className="uaw-quota-row">
                                    <div className="uaw-quota-meta">
                                      <strong>{b.group ? `${b.group} · ${b.name}` : b.name}</strong>
                                      <span className="uaw-tabular">{pct != null ? `剩余 ${pct}%` : '—'}</span>
                                    </div>
                                    <div className="uaw-quota-bar">
                                      <div
                                        className={'uaw-quota-fill' + fillTone}
                                        style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                      />
                                    </div>
                                    <div className="uaw-quota-sub">
                                      <span>{b.resetsAt ? formatResetCountdown(b.resetsAt) : b.description || ''}</span>
                                      {b.resetsAt && (
                                        <small className="uaw-tabular">
                                          {b.resetsAt.slice(0, 16).replace('T', ' ')} UTC
                                        </small>
                                      )}
                                    </div>
                                  </div>
                                )
                              })}
                              {quota.source && <div className="uaw-source-note">数据源：{quota.source}</div>}
                            </div>
                          )}
                        </div>
                        )}
                      </section>
                    )
                  })
                )}

                {/* Remote Targets Shortcut Card */}
                <section className="uaw-settings-card uaw-settings-targets-card">
                  <div className="uaw-settings-card-head">
                    <div className="uaw-settings-card-title-group">
                      <ServerIcon size={15} className="uaw-settings-sec-ic" />
                      <div>
                        <strong>远程执行主机 ({targets.length})</strong>
                        <p>通过 OpenSSH 隧道或 Codex WebSocket 连接远端开发机运行 Agent CLI。</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="uaw-btn uaw-btn-secondary uaw-settings-sm-btn"
                      onClick={() => {
                        setActiveTab('ws-agents')
                        setPendingScrollSection('targets')
                      }}
                    >
                      管理主机
                    </button>
                  </div>
                  {targets.length > 0 && (
                    <div className="uaw-settings-target-chips">
                      {targets.map((t) => (
                        <span key={t.id} className="uaw-settings-target-chip">
                          <span className="uaw-dot is-ready" />
                          <strong>{t.name}</strong>
                          <small>{t.kind === 'local' ? '本机' : t.kind}</small>
                        </span>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB: Appearance, Quick Dock Toggle & Display Preferences */}
            {activeTab === 'general' && (
              <div className="uaw-settings-stack">
                <AppearanceSection
                  themeState={themeState}
                  onThemeChange={onThemeChange}
                  onFontSizeChange={onFontSizeChange}
                  clipperStatus={clipperStatus}
                  clipperBusy={Boolean(clipperState?.busy)}
                  clipperError={clipperState?.error || ''}
                  clipperNotice={clipperState?.notice || ''}
                  onUpdateClipperConfig={onUpdateClipperConfig}
                  onClipperAction={onClipperAction}
                  onToggleFloatingDock={(next) => onUpdateClipperConfig?.({ showFloatingDock: next })}
                  onOpenDesktopTab={() => setActiveTab('desktop')}
                />

                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <strong>工作细节展示</strong>
                    <p>设置对话时间线中思考过程、终端命令与工具调用的默认折叠详略程度（全工作区实时同步）。</p>
                  </div>
                  <div className="uaw-settings-radio-grid" role="radiogroup" aria-label="工作细节展示">
                    {DETAIL_MODES.map((m) => {
                      const active = detailMode === m.id
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-uaw-detail-mode={m.id}
                          className={'uaw-settings-radio-card' + (active ? ' is-active' : '')}
                          onClick={() => onDetailModeChange?.(m.id)}
                        >
                          <div className="uaw-settings-radio-top">
                            <span className={'uaw-settings-radio-dot' + (active ? ' is-checked' : '')}>
                              {active && <CheckIcon size={10} strokeWidth={2.6} />}
                            </span>
                            <strong>{m.name}</strong>
                            {m.id === 'standard' && <span className="uaw-settings-pill">推荐</span>}
                          </div>
                          <p>{m.description}</p>
                        </button>
                      )
                    })}
                  </div>
                </section>

                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <div className="uaw-settings-sec-row">
                      <strong>已隐藏 / 归档的工作区</strong>
                      <span className="uaw-settings-pill">{normalizedHiddenWorkspaces.length}</span>
                    </div>
                    <p>在左侧工作区栏中移除或隐藏的目录会保留在此，随时可一键恢复显示。</p>
                  </div>

                  {normalizedHiddenWorkspaces.length === 0 ? (
                    <div className="uaw-settings-empty is-compact">
                      当前没有已隐藏的工作区。
                    </div>
                  ) : (
                    <div className="uaw-settings-ws-list">
                      {normalizedHiddenWorkspaces.map((ws) => {
                        const busy = restoringPath === ws.path
                        return (
                          <div key={ws.path} className="uaw-settings-ws-row">
                            <FolderIcon size={15} className="uaw-settings-ws-ic" />
                            <div className="uaw-settings-ws-copy">
                              <strong>{ws.name || folderBaseName(ws.path)}</strong>
                              <small title={ws.path}>{shortCwd(ws.path)}</small>
                            </div>
                            <button
                              type="button"
                              className="uaw-mini-btn uaw-wt-action"
                              disabled={busy}
                              onClick={() => void triggerRestoreWorkspace(ws.path)}
                            >
                              <RestoreIcon size={12} />
                              <span>{busy ? '恢复中…' : '恢复显示'}</span>
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB: macOS Desktop Floating Assistant */}
            {activeTab === 'desktop' && (
              <DesktopAssistantPanel
                status={clipperStatus}
                loading={Boolean(clipperState?.loading)}
                busy={Boolean(clipperState?.busy)}
                error={clipperState?.error || ''}
                notice={clipperState?.notice || ''}
                onRefresh={onRefreshClipper}
                onStart={onStartClipper}
                onStop={onStopClipper}
                onUpdateConfig={onUpdateClipperConfig}
                onAction={onClipperAction}
                onBuild={onBuildClipper}
                onOpenShortcutsTab={() => setActiveTab('shortcuts')}
              />
            )}

            {/* TAB: Global & Built-in Shortcuts Management */}
            {activeTab === 'shortcuts' && (
              <ShortcutsSettingsPanel
                status={clipperStatus}
                loading={Boolean(clipperState?.loading)}
                busy={Boolean(clipperState?.busy)}
                error={clipperState?.error || ''}
                notice={clipperState?.notice || ''}
                onRefresh={onRefreshClipper}
                onUpdateConfig={onUpdateClipperConfig}
                onAction={onClipperAction}
                onOpenDshShortcuts={() => {
                  setActiveTab('dsh-native')
                  const shortcutSec = Array.isArray(dshSections)
                    ? dshSections.find((s) => /shortcut|hotkey|keybind/i.test(String(s.id || '') + String(s.label || '')))
                    : null
                  if (shortcutSec) setActiveDshSection(shortcutSec.id)
                }}
              />
            )}

            {/* TAB: Embedded DSH Native Settings (Models / API Keys / Shortcuts / General / Plugins) */}
            {activeTab === 'dsh-native' && (
              <div className="uaw-settings-stack" data-dsh-native-settings-panel="">
                {Array.isArray(dshSections) && dshSections.length > 0 && typeof renderDshSection === 'function' ? (
                  <>
                    {dshSections.length > 1 && (
                      <div className="uaw-settings-seg-bar" role="tablist" aria-label="DSH 底层设置分区">
                        {dshSections.map((sec) => {
                          const active = effectiveDshSectionId === sec.id
                          return (
                            <button
                              key={sec.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              data-dsh-native-subtab={sec.id}
                              className={'uaw-settings-seg-btn' + (active ? ' is-active' : '')}
                              onClick={() => setActiveDshSection(sec.id)}
                            >
                              <span>{sec.label}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <div
                      className="uaw-dsh-native-host"
                      data-dsh-native-section={effectiveDshSectionId}
                    >
                      {renderDshSection(effectiveDshSectionId)}
                    </div>
                  </>
                ) : (
                  <section className="uaw-settings-card">
                    <div className="uaw-settings-sec-header">
                      <strong>DSH 底层设置正在加载</strong>
                      <p>暂未检测到已注册的 DeepSeek Harness 模型或通用设置分区，请确认宿主连接状态后重试。</p>
                    </div>
                  </section>
                )}
              </div>
            )}

            {/* TAB: Siling Built-in frp Public Relay + DSH Native Remote Connection */}
            {activeTab === 'remote-connection' && (
              <div className="uaw-settings-stack">
                <RemoteRelayPanel />
                <div className="uaw-remote-connection-host" data-remote-connection-panel="">
                  {remoteConnectionAvailable && typeof renderRemoteConnection === 'function' ? (
                    renderRemoteConnection()
                  ) : (
                    <section className="uaw-settings-card">
                      <div className="uaw-settings-sec-header">
                        <div className="uaw-settings-sec-row">
                          <strong>远程连接暂不可用</strong>
                        </div>
                        <p>
                          DSH 远程连接模块仅在 Web Host 模式下提供登录链接、二维码和设备配对审批；如刚刚启动，请稍候片刻或检查宿主连接状态。
                        </p>
                      </div>
                    </section>
                  )}
                </div>
              </div>
            )}

            {/* TAB: Workspace-Specific Extra Settings */}
            {activeTab === 'ws-agents' && (
              <AgentsWorkspaceSettingsPanel
                providers={providers}
                targets={targets}
                targetRuntimes={targetRuntimes}
                defaultProviderId={defaultProviderId}
                hiddenWorkspaces={normalizedHiddenWorkspaces}
                onDefaultProviderChange={onDefaultProviderChange}
                onTargetsSaved={onTargetsSaved}
                onSyncTarget={onSyncTarget}
                onGoDisplayTab={() => setActiveTab('general')}
              />
            )}
            {activeTab === 'ws-library' && (
              <LibraryWorkspaceSettingsPanel
                clipConfig={workspaceSettingsState?.library?.clipConfig || null}
                clipModelSources={workspaceSettingsState?.library?.clipModelSources || null}
                clipModelsLoading={Boolean(workspaceSettingsState?.library?.clipModelsLoading)}
                meetingConfig={workspaceSettingsState?.library?.meetingConfig || null}
                loading={Boolean(workspaceSettingsState?.loading)}
                saving={Boolean(workspaceSettingsState?.saving)}
                error={workspaceSettingsState?.error || ''}
                savedMsg={workspaceSettingsState?.savedMsg || ''}
                onSaveClipConfig={onSaveClipConfig}
                onLoadClipModels={onLoadClipModels}
                onTestClipAutoBucket={onTestClipAutoBucket}
                onSaveMeetingConfig={onSaveMeetingConfig}
                onRefresh={() => onRefreshWorkspaceSettings?.('library')}
              />
            )}
            {activeTab === 'ws-personal' && (
              <PersonalWorkspaceSettingsPanel
                settings={workspaceSettingsState?.personal?.settings || null}
                loading={Boolean(workspaceSettingsState?.loading)}
                saving={Boolean(workspaceSettingsState?.saving)}
                error={workspaceSettingsState?.error || ''}
                savedMsg={workspaceSettingsState?.savedMsg || ''}
                onSave={onSavePersonalSettings}
                onRefresh={() => onRefreshWorkspaceSettings?.('personal')}
              />
            )}
            {activeTab === 'ws-mail' && (
              <MailWorkspaceSettingsPanel
                accounts={workspaceSettingsState?.mail?.accounts || []}
                presets={workspaceSettingsState?.mail?.presets || []}
                credentialBackend={workspaceSettingsState?.mail?.credentialBackend || 'keychain'}
                initialMailEditor={initialMailEditor}
                openNonce={openNonce}
                loading={Boolean(workspaceSettingsState?.loading)}
                syncing={Boolean(workspaceSettingsState?.saving)}
                error={workspaceSettingsState?.error || ''}
                notice={workspaceSettingsState?.savedMsg || ''}
                onRefresh={() => onRefreshWorkspaceSettings?.('mail')}
                onSyncAll={onSyncAllMail}
                onSyncAccount={onSyncMailAccount}
                onAccountSaved={onMailAccountSaved}
                onAccountDeleted={onMailAccountDeleted}
              />
            )}

            {/* TAB 3: Sync Contract & Capability Discovery */}
            {activeTab === 'capabilities' && (
              <div className="uaw-settings-stack">
                {providers.length > 1 && (
                  <div className="uaw-settings-seg-bar" role="tablist" aria-label="选择要检查的运行时">
                    {providers.map((p) => {
                      const active = effectiveCapProvider?.id === p.id
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={'uaw-settings-seg-btn' + (active ? ' is-active' : '')}
                          onClick={() => setCapProviderId(p.id)}
                        >
                          <RuntimeMark providerId={p.id} size={14} />
                          <span>{p.name}</span>
                        </button>
                      )
                    })}
                  </div>
                )}

                {!effectiveCapProvider ? (
                  <div className="uaw-settings-empty">暂无可用运行时能力信息。</div>
                ) : (
                  <>
                    <section className="uaw-settings-card">
                      <div className="uaw-settings-sec-header">
                        <div className="uaw-settings-sec-row">
                          <strong>状态同步契约（真相源）</strong>
                          <span className="uaw-settings-pill">{effectiveCapProvider.name}</span>
                        </div>
                        <p>明确每类配置与状态是由原生 CLI 持有，还是由工作台以叠加层方式管理。</p>
                      </div>

                      {syncRows.length === 0 ? (
                        <p className="uaw-settings-hint">当前运行时未声明同步契约条目。</p>
                      ) : (
                        <div className="uaw-sync-list uaw-settings-sync-table">
                          {syncRows.map((row) => {
                            const badge = SYNC_MODE_LABELS[row.mode] || { text: row.mode, cls: '' }
                            return (
                              <div key={row.field} className="uaw-sync-row uaw-settings-sync-row">
                                <div className="uaw-settings-sync-copy">
                                  <strong>{row.label}</strong>
                                  <small>{row.source}</small>
                                </div>
                                <span className={'uaw-sync-badge ' + badge.cls}>{badge.text}</span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>

                    <section className="uaw-settings-card">
                      <div className="uaw-settings-sec-header">
                        <div className="uaw-settings-sec-row">
                          <strong>Capability Discovery</strong>
                          <span className="uaw-settings-pill is-accent">
                            {supportedCapCount} / {CAPABILITY_LABELS.length} 项支持
                          </span>
                        </div>
                        <p>基于运行时握手自动探测的协议与交互特性矩阵。</p>
                      </div>

                      <div className="uaw-cap-grid uaw-settings-cap-grid">
                        {CAPABILITY_LABELS.map(([key, label]) => {
                          const val = capObj[key]
                          const supported = Boolean(val)
                          const detail =
                            typeof val === 'string'
                              ? val === 'native'
                                ? '原生'
                                : '叠加'
                              : supported
                                ? '支持'
                                : '不支持'
                          return (
                            <div
                              key={key}
                              className={'uaw-cap-item uaw-settings-cap-item' + (supported ? ' is-on' : ' is-off')}
                            >
                              <span className="uaw-settings-cap-left">
                                <span className={'uaw-settings-cap-dot' + (supported ? ' is-on' : '')} />
                                <span>{label}</span>
                              </span>
                              <small>{detail}</small>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  </>
                )}
              </div>
            )}

            {/* TAB 4: Connection & Diagnostics */}
            {activeTab === 'diag' && (
              <div className="uaw-settings-stack">
                <section className="uaw-settings-card">
                  <div className="uaw-settings-card-head">
                    <strong>实时事件通道概览</strong>
                    <button
                      type="button"
                      className="uaw-mini-btn"
                      disabled={diagLoading}
                      onClick={() => void triggerReloadDiagnostics()}
                    >
                      <RefreshIcon size={12} className={diagLoading ? 'uaw-spin-svg' : ''} />
                      <span>{diagLoading ? '刷新中' : '刷新诊断'}</span>
                    </button>
                  </div>

                  <div className="uaw-settings-kpi-grid">
                    <div className="uaw-settings-kpi">
                      <span>SSE 状态</span>
                      <strong
                        className={'uaw-status-text is-' + (sseStatus === 'connected' ? 'ready' : 'auth_required')}
                      >
                        {sseStateText(sseStatus)}
                      </strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>事件序号</span>
                      <strong className="uaw-tabular">#{diagnostics?.seq ?? 0}</strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>活跃任务</span>
                      <strong className="uaw-tabular">{diagnostics?.activeRunCount ?? 0}</strong>
                    </div>
                    <div className="uaw-settings-kpi">
                      <span>待处理审批</span>
                      <strong className="uaw-tabular">{diagnostics?.pendingRequestCount ?? 0}</strong>
                    </div>
                  </div>
                </section>

                {diagnostics?.providers && Object.keys(diagnostics.providers).length > 0 && (
                  <section className="uaw-settings-card">
                    <div className="uaw-settings-sec-header">
                      <strong>已解析插件与本地进程</strong>
                    </div>
                    <div className="uaw-settings-diag-providers">
                      {Object.entries(diagnostics.providers).map(([id, info]) => {
                        const rt = info?.runtime || {}
                        const pid = rt.pid || rt.processPid || info?.pid || null
                        return (
                          <div key={id} className="uaw-settings-diag-proc">
                            <div className="uaw-settings-diag-proc-head">
                              <RuntimeMark providerId={id} size={14} />
                              <strong>{info?.meta?.name || id}</strong>
                              {info?.meta?.protocol && <span className="uaw-settings-pill">{info.meta.protocol}</span>}
                              {pid && <code className="uaw-settings-pid">PID {pid}</code>}
                            </div>
                            <div className="uaw-kv">
                              <span>二进制路径</span>
                              <code className="uaw-wrap-code">{rt.resolvedLocalBinary || '未发现'}</code>
                              <span>检测版本</span>
                              <code>{rt.localVersion || '—'}</code>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}

                <section className="uaw-settings-card">
                  <div className="uaw-settings-sec-header">
                    <div className="uaw-settings-sec-row">
                      <strong>近期运行时与协议日志</strong>
                      <span className="uaw-settings-pill">{(diagnostics?.logs || []).length} 条</span>
                    </div>
                  </div>
                  <div className="uaw-settings-log-box">
                    {(diagnostics?.logs || []).length === 0 ? (
                      <div className="uaw-settings-empty is-compact">暂无诊断日志事件。</div>
                    ) : (
                      (diagnostics.logs || [])
                        .slice()
                        .reverse()
                        .slice(0, 40)
                        .map((entry) => (
                          <div key={entry.id} className={'uaw-settings-log-row is-' + (entry.level || 'info')}>
                            <span className="uaw-settings-log-ts">{entry.timestamp?.slice(11, 19) || '--:--:--'}</span>
                            <span className="uaw-settings-log-src">[{entry.source || 'hub'}]</span>
                            <span className="uaw-settings-log-msg">{entry.message}</span>
                          </div>
                        ))
                    )}
                  </div>
                </section>
              </div>
            )}

            {/* TAB 5: Collaboration & Extensions (ChatGPT Web Companion + Cross-Agent MCP + Consult Audit) */}
            {activeTab === 'bridge' && (
              <div className="uaw-settings-stack" data-uaw-bridge-tab>
                {/* SECTION 1: ChatGPT Web Bidirectional Extension Bridge (v0.4.0) */}
                <section className="uaw-settings-card">
                  <div className="uaw-settings-card-head">
                    <div className="uaw-settings-card-title-group">
                      <GlobeIcon size={16} className="uaw-settings-sec-ic" />
                      <div>
                        <div className="uaw-settings-sec-row">
                          <strong>ChatGPT 网页双向桥接</strong>
                          <span className="uaw-settings-pill is-safe">方式 B · 双向扩展桥接 (v0.4.0)</span>
                        </div>
                        <p>
                          通过 Chrome v0.4.0 扩展与已登录的 ChatGPT 网页建立本机双向桥接：支持在工作台直接发消息、实时流式回传、一键同步历史，以及跨 Agent Prompt 优化。
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="uaw-mini-btn uaw-wt-action"
                      disabled={bridgeLoading}
                      onClick={() => void triggerRefreshCompanion()}
                    >
                      <RefreshIcon size={12} className={bridgeLoading ? 'uaw-spin-svg' : ''} />
                      <span>{bridgeLoading ? '刷新中' : '刷新'}</span>
                    </button>
                  </div>

                  {/* Live Bidirectional Bridge Presence & Safety Banner */}
                  <div className="uaw-bridge-status-bar">
                    <div className="uaw-bridge-live-row">
                      <span
                        className={'uaw-bridge-live-pill ' + (bridgeConnected ? 'is-online' : 'is-offline')}
                        data-uaw-bridge-live-state={bridgeConnected ? 'connected' : 'disconnected'}
                      >
                        <span className={'uaw-dot ' + (bridgeConnected ? 'is-ready' : 'is-degraded')} />
                        <span>
                          {bridgeConnected
                            ? openTabCount > 0
                              ? `Chrome 扩展已在线 · ${openTabCount} 个 chatgpt.com 标签页`
                              : 'Chrome 扩展已在线 · 发送时自动打开 chatgpt.com'
                            : '等待 Chrome 扩展连接（请升级并刷新至 v0.4.0）'}
                        </span>
                        {bridgeConnected && extensionVersion && (
                          <code className="uaw-bridge-ext-ver">v{extensionVersion}</code>
                        )}
                      </span>
                      <div className="uaw-bridge-status-pills">
                        <span className="uaw-bridge-endpoint-chip" title="本机回环桥接服务地址">
                          <span className={'uaw-dot ' + (companionInfo?.url ? 'is-ready' : 'is-auth_required')} />
                          <code>{bridgeUrl}</code>
                        </span>
                        <span className="uaw-settings-pill is-accent uaw-tabular">
                          已同步 {chatgptSyncedCount} 条会话
                        </span>
                      </div>
                    </div>
                    <span className="uaw-bridge-safety-badge">
                      <ShieldIcon size={12} />
                      <span>零 Cookie 抓取 · 不调私有接口 · 遇登录或人机验证交回原标签页手动处理</span>
                    </span>
                  </div>

                  {/* 1-Click Copy Config JSON + Masked Token */}
                  <div className="uaw-bridge-config-box">
                    <div className="uaw-bridge-config-head">
                      <div>
                        <strong>扩展连接凭据</strong>
                        <small>复制下方配置 JSON，粘贴到 Chrome 插件弹窗中即可完成配对。</small>
                      </div>
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-primary uaw-settings-sm-btn"
                        data-uaw-copy-bridge-config
                        disabled={!bridgeToken}
                        onClick={() => copyWithFeedback(bridgeConfigJson, 'bridge-config')}
                      >
                        {copiedKey === 'bridge-config' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        <span>{copiedKey === 'bridge-config' ? '已复制配置 JSON' : '一键复制连接配置'}</span>
                      </button>
                    </div>

                    <div className="uaw-bridge-secret-row">
                      <span className="uaw-bridge-secret-label">Bearer Token</span>
                      <code className="uaw-bridge-secret-val" title={tokenVisible ? bridgeToken : '点击右侧眼睛显示完整 Token'}>
                        {tokenVisible ? bridgeToken || '—' : maskedToken}
                      </code>
                      <div className="uaw-bridge-secret-acts">
                        <button
                          type="button"
                          className="uaw-ghost-icon is-sm"
                          aria-label={tokenVisible ? '隐藏 Token' : '显示 Token'}
                          title={tokenVisible ? '隐藏 Token' : '显示 Token'}
                          disabled={!bridgeToken}
                          onClick={() => setTokenVisible((v) => !v)}
                        >
                          <EyeToggleIcon visible={tokenVisible} size={13} />
                        </button>
                        <button
                          type="button"
                          className="uaw-tiny-btn"
                          disabled={!bridgeToken}
                          onClick={() => copyWithFeedback(bridgeToken, 'bridge-token')}
                        >
                          {copiedKey === 'bridge-token' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                          <span>{copiedKey === 'bridge-token' ? '已复制' : '复制'}</span>
                        </button>
                      </div>
                    </div>

                    <div className="uaw-bridge-secret-row">
                      <span className="uaw-bridge-secret-label">扩展目录</span>
                      <code className="uaw-bridge-secret-val" title={extensionDirPath}>
                        {extensionDirPath}
                      </code>
                      <div className="uaw-bridge-secret-acts">
                        <button
                          type="button"
                          className="uaw-tiny-btn"
                          data-uaw-copy-ext-path
                          onClick={() => copyWithFeedback(extensionDirPath, 'ext-path')}
                        >
                          {copiedKey === 'ext-path' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                          <span>{copiedKey === 'ext-path' ? '已复制' : '复制路径'}</span>
                        </button>
                      </div>
                    </div>

                    <ol className="uaw-bridge-steps">
                      <li>
                        <span>1</span>
                        <div>
                          在 Chrome 打开 <code>chrome://extensions</code>，开启 <strong>开发者模式</strong>，加载或点击刷新升级至 <strong>v0.4.0</strong>。
                        </div>
                      </li>
                      <li>
                        <span>2</span>
                        <div>
                          打开插件弹窗，粘贴 <strong>连接配置 JSON</strong> 并测试连接，待上方显示 <strong>Chrome 扩展已在线</strong>。
                        </div>
                      </li>
                      <li>
                        <span>3</span>
                        <div>
                          保持 <code>chatgpt.com</code> 已登录，即可在工作台直接发送与流式接收回复，或一键同步网页历史对话。
                        </div>
                      </li>
                    </ol>
                  </div>

                  {/* Collapsible Manual ChatGPT Import Form */}
                  <div className="uaw-bridge-import-wrap">
                    <button
                      type="button"
                      className="uaw-bridge-import-toggle"
                      data-uaw-chatgpt-import-toggle
                      aria-expanded={importOpen}
                      onClick={() => {
                        setImportOpen((v) => !v)
                        setImportError('')
                        setImportSuccess('')
                      }}
                    >
                      <span className="uaw-bridge-import-chev">
                        {importOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                      </span>
                      <strong>手动粘贴导入 ChatGPT 对话</strong>
                      <span className="uaw-bridge-import-hint">无需安装扩展也可立即同步</span>
                    </button>

                    {importOpen && (
                      <form
                        className="uaw-bridge-import-form"
                        data-uaw-chatgpt-import-form
                        onSubmit={handleImportSubmit}
                      >
                        <div className="uaw-form-grid">
                          <label className="uaw-field">
                            <span>对话标题（可选）</span>
                            <input
                              type="text"
                              className="uaw-input"
                              placeholder="留空则从对话首句自动提取"
                              value={importTitle}
                              onChange={(e) => setImportTitle(e.target.value)}
                            />
                          </label>
                          <label className="uaw-field">
                            <span>原网页链接（可选）</span>
                            <input
                              type="url"
                              className="uaw-input"
                              placeholder="https://chatgpt.com/c/..."
                              value={importUrl}
                              onChange={(e) => setImportUrl(e.target.value)}
                            />
                          </label>
                        </div>

                        <label className="uaw-field">
                          <span>粘贴对话内容（Markdown / 纯文本 / ChatGPT 导出 JSON）</span>
                          <textarea
                            className="uaw-input uaw-bridge-import-textarea"
                            rows={5}
                            required
                            placeholder={'User: 帮我梳理多 Agent 架构方案\n\nAssistant: 建议采用本地回环 Bridge + MCP 桥接…'}
                            value={importText}
                            onChange={(e) => setImportText(e.target.value)}
                          />
                        </label>

                        {importError && <div className="uaw-notice is-error">{importError}</div>}
                        {importSuccess && <div className="uaw-notice is-info">{importSuccess}</div>}

                        <div className="uaw-bridge-import-foot">
                          <button
                            type="button"
                            className="uaw-btn uaw-btn-secondary uaw-settings-sm-btn"
                            onClick={() => {
                              setImportTitle('')
                              setImportUrl('')
                              setImportText('')
                              setImportError('')
                              setImportSuccess('')
                            }}
                          >
                            清空
                          </button>
                          <button
                            type="submit"
                            className="uaw-btn uaw-btn-primary uaw-settings-sm-btn"
                            disabled={importBusy || !importText.trim() || !onImportChatGpt}
                          >
                            {importBusy ? '正在导入…' : '导入并同步到工作台'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                </section>

                {/* SECTION 2: Cross-Provider Agent MCP Bridge */}
                <section className="uaw-settings-card">
                  <div className="uaw-settings-card-head">
                    <div className="uaw-settings-card-title-group">
                      <SwapIcon size={16} className="uaw-settings-sec-ic" />
                      <div>
                        <div className="uaw-settings-sec-row">
                          <strong>跨供应商 Agent 互相调用（MCP 桥接）</strong>
                          <span className="uaw-settings-pill">最大深度 = 1</span>
                        </div>
                        <p>
                          允许 Codex CLI 在推进任务前通过 <code>uaw_consult_agent(target_provider: &quot;chatgpt-web&quot; | &quot;antigravity&quot;)</code> 同时调用 <strong>ChatGPT 网页</strong> 与 <strong>Antigravity</strong> 优化 Prompt 或获取第二意见，并检索读取已同步的 ChatGPT 网页讨论；内置 <code>depth=1</code> 防循环保护与安全边界。
                        </p>
                      </div>
                    </div>
                    {onOpenConsult && (
                      <button
                        type="button"
                        className="uaw-btn uaw-btn-secondary uaw-settings-sm-btn uaw-wt-action"
                        data-uaw-bridge-test-consult
                        onClick={() => {
                          onClose?.()
                          onOpenConsult()
                        }}
                      >
                        <SparkleIcon size={12} />
                        <span>测试跨 Agent 咨询</span>
                      </button>
                    )}
                  </div>

                  {/* Exposed MCP Tools Strip */}
                  <div className="uaw-bridge-tool-chips" aria-label="暴露的 MCP 工具">
                    {MCP_TOOL_NAMES.map((toolName) => (
                      <code key={toolName} className="uaw-bridge-tool-chip">
                        {toolName}
                      </code>
                    ))}
                  </div>

                  {/* Codex CLI 1-line command */}
                  <div className="uaw-bridge-code-box">
                    <div className="uaw-bridge-code-head">
                      <span>Codex CLI · 一行命令注册 MCP</span>
                      <button
                        type="button"
                        className="uaw-tiny-btn"
                        data-uaw-copy-codex-mcp
                        onClick={() => copyWithFeedback(codexMcpCommand, 'codex-mcp')}
                      >
                        {copiedKey === 'codex-mcp' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                        <span>{copiedKey === 'codex-mcp' ? '已复制命令' : '复制命令'}</span>
                      </button>
                    </div>
                    <pre className="uaw-bridge-code-pre">
                      <code>{codexMcpCommand}</code>
                    </pre>
                  </div>

                  {/* Antigravity mcp_config.json snippet */}
                  <div className="uaw-bridge-code-box">
                    <div className="uaw-bridge-code-head">
                      <span>Antigravity · mcp_config.json 配置片段</span>
                      <button
                        type="button"
                        className="uaw-tiny-btn"
                        data-uaw-copy-agy-mcp
                        onClick={() => copyWithFeedback(antigravityMcpSnippet, 'agy-mcp')}
                      >
                        {copiedKey === 'agy-mcp' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                        <span>{copiedKey === 'agy-mcp' ? '已复制片段' : '复制片段'}</span>
                      </button>
                    </div>
                    <pre className="uaw-bridge-code-pre">
                      <code>{antigravityMcpSnippet}</code>
                    </pre>
                  </div>
                </section>

                {/* SECTION 3: Cross-Agent Consultation Audit Log */}
                <section className="uaw-settings-card" data-uaw-consult-log>
                  <div className="uaw-settings-sec-header">
                    <div className="uaw-settings-sec-row">
                      <strong>跨 Agent 调用审计记录</strong>
                      <span className="uaw-settings-pill uaw-tabular">{normalizedConsultLog.length} 条</span>
                    </div>
                    <p>记录每次通过工作台「优化 Prompt」或 MCP 工具发起的跨供应商咨询、耗时与输出快照。</p>
                  </div>

                  {normalizedConsultLog.length === 0 ? (
                    <div className="uaw-settings-empty is-compact">
                      尚无跨 Agent 调用记录。在输入框点击「优化 Prompt」或点击上方「测试跨 Agent 咨询」即可体验。
                    </div>
                  ) : (
                    <div className="uaw-bridge-audit-list">
                      {normalizedConsultLog.slice(0, 20).map((rec, idx) => {
                        const recId = rec.id || `consult-${idx}`
                        const isOpen = expandedConsultId === recId
                        const srcName = providerNameMap.get(rec.sourceProviderId) || rec.sourceProviderId || '工作台'
                        const dstName = providerNameMap.get(rec.targetProviderId) || rec.targetProviderId || 'Agent'
                        const purposeLabel = PURPOSE_LABELS[rec.purpose] || rec.purpose || '咨询'
                        const statusKind = rec.error || rec.status === 'failed'
                          ? 'error'
                          : rec.status === 'running'
                            ? 'running'
                            : 'ok'
                        const resultText = rec.optimizedPrompt || rec.response || ''

                        return (
                          <div
                            key={recId}
                            className={'uaw-bridge-audit-item' + (isOpen ? ' is-open' : '')}
                          >
                            <button
                              type="button"
                              className="uaw-bridge-audit-row"
                              aria-expanded={isOpen}
                              onClick={() => setExpandedConsultId(isOpen ? '' : recId)}
                            >
                              <span className="uaw-bridge-audit-chev">
                                {isOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                              </span>
                              <span className={'uaw-dot ' + (statusKind === 'ok' ? 'is-ready' : statusKind === 'running' ? 'is-auth_required' : 'is-error')} />
                              <span className="uaw-bridge-audit-route">
                                <strong>{srcName}</strong>
                                <span className="uaw-bridge-audit-arrow">→</span>
                                <strong>{dstName}</strong>
                              </span>
                              <span className="uaw-settings-pill">{purposeLabel}</span>
                              {(rec.targetModel || rec.model) && (
                                <code className="uaw-bridge-audit-model">{rec.targetModel || rec.model}</code>
                              )}
                              <span className="uaw-bridge-audit-meta uaw-tabular">
                                {typeof rec.durationMs === 'number' && rec.durationMs > 0 ? formatDuration(rec.durationMs) : ''}
                                {rec.createdAt || rec.completedAt || rec.startedAt
                                  ? ` · ${formatRelativeTime(rec.createdAt || rec.completedAt || rec.startedAt)}`
                                  : ''}
                              </span>
                            </button>

                            {isOpen && (
                              <div className="uaw-bridge-audit-body">
                                {rec.prompt && (
                                  <div className="uaw-bridge-audit-sec">
                                    <span className="uaw-bridge-audit-label">原始 Prompt</span>
                                    <pre>{rec.prompt}</pre>
                                  </div>
                                )}
                                {resultText && (
                                  <div className="uaw-bridge-audit-sec">
                                    <span className="uaw-bridge-audit-label">
                                      {rec.optimizedPrompt ? '优化后 Prompt' : '咨询回复'}
                                    </span>
                                    <pre>{resultText}</pre>
                                  </div>
                                )}
                                {rec.rationale && (
                                  <div className="uaw-bridge-audit-sec">
                                    <span className="uaw-bridge-audit-label">说明 (Rationale)</span>
                                    <pre>{rec.rationale}</pre>
                                  </div>
                                )}
                                {rec.error && <div className="uaw-notice is-error">{rec.error}</div>}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
