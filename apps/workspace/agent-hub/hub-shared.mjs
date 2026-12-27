/**
 * Shared lazy-loaded host utilities and path helpers for AgentHub domain modules.
 */

import { createRequire } from 'node:module'
import { normalizeSessionSummary } from './contract.mjs'
import { normalizeRemoteWorkspacePath, normalizeWorkspacePath } from './store.mjs'

const _require = createRequire(import.meta.url)
let _wfsMod = null
let _wtMod = null
let _botsMod = null
let _botTplMod = null
let _ptyMod = null

export const _wfs = () => (_wfsMod ??= _require('./workspace-fs.mjs'))
export const _wt = () => (_wtMod ??= _require('./worktrees.mjs'))
export const _bots = () => (_botsMod ??= _require('./bots.mjs'))
export const _botTpl = () => (_botTplMod ??= _require('./bot-templates.mjs'))
export const _pty = () => (_ptyMod ??= _require('./terminal-pty.mjs'))

export const execWorkspaceCommand = (...a) => _wfs().execWorkspaceCommand(...a)
export const compareGitRefs = (...a) => _wfs().compareGitRefs(...a)
export const getGitCommitDetail = (...a) => _wfs().getGitCommitDetail(...a)
export const getGitCompareFileDiff = (...a) => _wfs().getGitCompareFileDiff(...a)
export const getGitFileDiff = (...a) => _wfs().getGitFileDiff(...a)
export const gitCheckoutBranch = (...a) => _wfs().gitCheckoutBranch(...a)
export const gitCommitStaged = (...a) => _wfs().gitCommitStaged(...a)
export const gitDiscardFiles = (...a) => _wfs().gitDiscardFiles(...a)
export const gitStageFiles = (...a) => _wfs().gitStageFiles(...a)
export const gitUnstageFiles = (...a) => _wfs().gitUnstageFiles(...a)
export const grepWorkspaceFiles = (...a) => _wfs().grepWorkspaceFiles(...a)
export const inspectGitWorkspace = (...a) => _wfs().inspectGitWorkspace(...a)
export const inferMimeTypeFromExt = (...a) => _wfs().inferMimeTypeFromExt(...a)
export const listSshConfigHosts = (...a) => _wfs().listSshConfigHosts(...a)
export const listWorkspaceDirs = (...a) => _wfs().listWorkspaceDirs(...a)
export const listWorkspaceEntries = (...a) => _wfs().listWorkspaceEntries(...a)
export const openInExternalApp = (...a) => _wfs().openInExternalApp(...a)
export const MAX_REMOTE_ASSET_BYTES = 25 * 1024 * 1024
export const parseByteRange = (...a) => _wfs().parseByteRange(...a)
export const probeRemoteTarget = (...a) => _wfs().probeRemoteTarget(...a)
export const readFilePreview = (...a) => _wfs().readFilePreview(...a)
export const readRemoteFileBuffer = (...a) => _wfs().readRemoteFileBuffer(...a)
export const resolveRemoteWorkspaceDir = (...a) => _wfs().resolveRemoteWorkspaceDir(...a)
export const resolveUploadedAssetMeta = (...a) => _wfs().resolveUploadedAssetMeta(...a)
export const revealInFileManager = (...a) => _wfs().revealInFileManager(...a)
export const saveUploadedAttachment = (...a) => _wfs().saveUploadedAttachment(...a)
export const searchWorkspaceFiles = (...a) => _wfs().searchWorkspaceFiles(...a)

export const WORKTREE_STATUSES = Object.freeze(['todo', 'in-progress', 'in-review', 'completed'])
export const createGitWorktree = (...a) => _wt().createGitWorktree(...a)
export const detectWorktreeFromTurns = (...a) => _wt().detectWorktreeFromTurns(...a)
export const extractWorktreeSignalsFromItem = (...a) => _wt().extractWorktreeSignalsFromItem(...a)
export const listRepoWorktrees = (...a) => _wt().listRepoWorktrees(...a)
export const listRepoWorktreesLight = (...a) => _wt().listRepoWorktreesLight(...a)
export const matchSignalsToLinkedWorktrees = (...a) => _wt().matchSignalsToLinkedWorktrees(...a)
export const preflightRemoveWorktree = (...a) => _wt().preflightRemoveWorktree(...a)
export const removeGitWorktree = (...a) => _wt().removeGitWorktree(...a)

export const allocateUniqueBotSlug = (...a) => _bots().allocateUniqueBotSlug(...a)
export const appendBotJournalEntry = (...a) => _bots().appendBotJournalEntry(...a)
export const applyMemoryTidyUp = (...a) => _bots().applyMemoryTidyUp(...a)
export const botHomeDir = (...a) => _bots().botHomeDir(...a)
export const buildBotPreamble = (...a) => _bots().buildBotPreamble(...a)
export const cronMatchesDate = (...a) => _bots().cronMatchesDate(...a)
export const discoverCodexAutomations = (...a) => _bots().discoverCodexAutomations(...a)
export const ensureBotHome = (...a) => _bots().ensureBotHome(...a)
export const forgetBotMemoryFact = (...a) => _bots().forgetBotMemoryFact(...a)
export const getBotTemplate = (...a) => _bots().getBotTemplate(...a)
export const getNextCronRun = (...a) => _bots().getNextCronRun(...a)
export const normalizeAccent = (...a) => _bots().normalizeAccent(...a)
export const normalizeAutomation = (...a) => _bots().normalizeAutomation(...a)
export const normalizeSchedule = (...a) => _bots().normalizeSchedule(...a)
export const validateCronExpr = (...a) => _bots().validateCronExpr(...a)
export const parseMemoryFactLines = (...a) => _bots().parseMemoryFactLines(...a)
export const planMemoryTidyUp = (...a) => _bots().planMemoryTidyUp(...a)
export const readBotHomeBundle = (...a) => _bots().readBotHomeBundle(...a)
export const readBotHomeFile = (...a) => _bots().readBotHomeFile(...a)
export const removeBotHomeFolder = (...a) => _bots().removeBotHomeFolder(...a)
export const writeBotHomeFile = (...a) => _bots().writeBotHomeFile(...a)

export function normalizeProviderSession(providerId, targetId, raw = {}) {
  const base = normalizeSessionSummary(providerId, targetId, raw)
  if (!base) return null
  if (raw.externalUrl !== undefined) base.externalUrl = String(raw.externalUrl || '')
  if (raw.readOnly !== undefined) base.readOnly = Boolean(raw.readOnly)
  if (typeof raw.messageCount === 'number') base.messageCount = raw.messageCount
  if (raw.syncedAt !== undefined) base.syncedAt = raw.syncedAt || null
  if (raw.projectHint !== undefined) base.projectHint = String(raw.projectHint || '')
  return base
}

export function extractCoreAgentsRules(rawText = '') {
  const text = String(rawText || '')
  const startIdx = text.indexOf('## Evidence and trust')
  if (startIdx < 0) return ''
  const after = text.slice(startIdx)
  const stopIdx = after.search(/\n##\s+Task routing\b/)
  return (stopIdx > 0 ? after.slice(0, stopIdx) : after).trim()
}

export function isCwdWithinWorkspace(cwd, workspacePath) {
  if (!cwd || !workspacePath) return false
  const normCwd = normalizeWorkspacePath(cwd)
  const normWs = normalizeWorkspacePath(workspacePath)
  if (!normCwd || !normWs) return false
  if (normCwd === normWs) return true
  if (normWs === '/') return normCwd.startsWith('/')
  return normCwd.startsWith(`${normWs}/`)
}

export function isRemoteCwdWithinWorkspace(cwd, workspacePath) {
  if (!cwd || !workspacePath) return false
  const normCwd = normalizeRemoteWorkspacePath(cwd)
  const normWs = normalizeRemoteWorkspacePath(workspacePath)
  if (!normCwd || !normWs) return false
  if (normCwd === normWs) return true
  if (normWs === '/') return normCwd.startsWith('/')
  return normCwd.startsWith(`${normWs}/`)
}
