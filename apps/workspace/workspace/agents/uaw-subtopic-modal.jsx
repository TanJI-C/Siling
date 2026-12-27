/**
 * Native Sub-topic & Parallel Worker Creation Modal for Unified Agent Workspace.
 *
 * Lets the user branch off any conversation or persistent Bot into:
 * 1. Same-workspace Sub-topic (clean context, native Fork, or concise Handoff summary)
 * 2. Isolated Git Worktree Worker (creates a fresh worktree + nested worker session)
 * 3. Cross-Agent Sub-topic (spawns a child session on another native CLI runtime)
 */

import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { uawRpc } from './uaw-api.mjs'
import {
  CheckIcon,
  CloseIcon,
  ForkIcon,
  GitBranchIcon,
  MessageSquareIcon,
  RuntimeMark,
  SwapIcon,
} from './uaw-icons.jsx'

export function CreateSubtopicModal({
  open,
  parentSession = null,
  bot = null,
  providers = [],
  items = [],
  defaultCwd = '',
  initialTitleDraft = '',
  initialPromptDraft = '',
  initialContextStrategy = '',
  onClose,
  onCreated,
}) {
  const runnableProviders = useMemo(
    () => providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web'),
    [providers],
  )

  const [cardMode, setCardMode] = useState('subtopic') // 'subtopic' | 'worktree_worker' | 'cross_agent'
  const [contextStrategy, setContextStrategy] = useState('clean') // 'clean' | 'fork' | 'handoff_summary'
  const [title, setTitle] = useState('')
  const [providerId, setProviderId] = useState('')
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [initialPrompt, setInitialPrompt] = useState('')
  const [autoSend, setAutoSend] = useState(true)
  const [linkedItemId, setLinkedItemId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const parentProviderMeta = useMemo(
    () => runnableProviders.find((p) => p.id === parentSession?.providerId) || null,
    [runnableProviders, parentSession?.providerId],
  )
  const canNativeFork = Boolean(parentSession && parentProviderMeta?.capabilities?.sessionFork)

  useEffect(() => {
    if (!open) return
    setCardMode('subtopic')
    const validStrat =
      initialContextStrategy && ['clean', 'fork', 'handoff_summary'].includes(initialContextStrategy)
        ? initialContextStrategy
        : 'clean'
    setContextStrategy(validStrat === 'fork' && !canNativeFork ? 'handoff_summary' : validStrat)
    setTitle(String(initialTitleDraft || ''))
    setBranch('')
    setBaseRef('')
    setInitialPrompt(String(initialPromptDraft || ''))
    setAutoSend(true)
    setLinkedItemId('')
    setError('')
    const defPid = parentSession?.providerId || bot?.providerId || runnableProviders[0]?.id || 'codex'
    setProviderId(defPid)
  }, [open, parentSession?.sessionKey, bot?.id, initialTitleDraft, initialPromptDraft, initialContextStrategy, canNativeFork])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, submitting, onClose])

  if (!open) return null

  const openItems = (items || []).filter(
    (it) => it.status !== 'done' && it.status !== 'canceled' && (!bot || it.ownerBotId === bot.id),
  )

  const effectiveProviderId =
    cardMode === 'cross_agent'
      ? providerId || runnableProviders.find((p) => p.id !== parentSession?.providerId)?.id || runnableProviders[0]?.id
      : providerId || parentSession?.providerId || bot?.providerId || runnableProviders[0]?.id

  const handleSubmit = async (e) => {
    e.preventDefault()
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      setError('请为子话题输入一个简短标题')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const apiMode =
        cardMode === 'worktree_worker'
          ? 'worktree_worker'
          : cardMode === 'cross_agent'
            ? parentSession
              ? 'handoff_summary'
              : 'clean'
            : contextStrategy

      const res = await uawRpc('sessions.createSubtopic', {
        parentSessionKey: parentSession?.sessionKey || bot?.homeSessionKey || null,
        botId: bot?.id || parentSession?.botId || null,
        title: cleanTitle,
        mode: apiMode,
        providerId: effectiveProviderId,
        targetId: parentSession?.targetId || bot?.targetId || 'local',
        cwd:
          cardMode === 'worktree_worker'
            ? bot?.defaultCwd || parentSession?.cwd || defaultCwd
            : parentSession?.cwd || (bot ? '' : defaultCwd),
        initialPrompt: initialPrompt.trim(),
        autoSend: Boolean(autoSend && initialPrompt.trim()),
        worktree:
          cardMode === 'worktree_worker'
            ? {
                repoPath: bot?.defaultCwd || parentSession?.cwd || defaultCwd,
                name: cleanTitle,
                branch: branch.trim(),
                baseRef: baseRef.trim(),
                status: 'in-progress',
              }
            : null,
        itemId: linkedItemId || null,
      })
      onCreated?.(res)
      onClose?.()
    } catch (err) {
      setError(err?.message || '创建子话题失败')
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div className="uaw-modal-backdrop" onClick={() => !submitting && onClose?.()}>
      <div
        className="uaw-modal uaw-subtopic-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新建子话题"
        data-uaw-subtopic-modal=""
        onClick={(e) => e.stopPropagation()}
      >
        <header className="uaw-modal-head">
          <div className="uaw-modal-title-row">
            <span className="uaw-modal-icon-chip is-accent">
              <ForkIcon size={16} />
            </span>
            <div>
              <h3>开启子话题</h3>
              <p className="uaw-muted">
                {bot
                  ? `归属于常驻 Bot「${bot.name}」，保持主对话干净，可独立并行推进。`
                  : parentSession
                    ? `挂载于「${parentSession.title}」下方，专注拆分探讨或派发并行工作树任务。`
                    : '创建一个可嵌套管理的专项子话题。'}
              </p>
            </div>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose} disabled={submitting}>
            <CloseIcon size={15} />
          </button>
        </header>

        <form className="uaw-modal-body" onSubmit={handleSubmit}>
          {/* 3 Clean Visual Mode Cards */}
          <div className="uaw-mode-cards" role="radiogroup" aria-label="子话题模式">
            <button
              type="button"
              role="radio"
              aria-checked={cardMode === 'subtopic'}
              className={'uaw-mode-card' + (cardMode === 'subtopic' ? ' is-selected' : '')}
              onClick={() => setCardMode('subtopic')}
            >
              <span className="uaw-mode-card-ic is-indigo">
                <MessageSquareIcon size={15} />
              </span>
              <strong>同目录子话题</strong>
              <small>拆分支线讨论或原生 Fork，不污染主线上下文</small>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={cardMode === 'worktree_worker'}
              className={'uaw-mode-card' + (cardMode === 'worktree_worker' ? ' is-selected' : '')}
              onClick={() => setCardMode('worktree_worker')}
            >
              <span className="uaw-mode-card-ic is-emerald">
                <GitBranchIcon size={15} />
              </span>
              <strong>独立 Worktree 子任务</strong>
              <small>自动创建隔离 Git 分支工作树并派发 Worker</small>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={cardMode === 'cross_agent'}
              className={'uaw-mode-card' + (cardMode === 'cross_agent' ? ' is-selected' : '')}
              onClick={() => {
                setCardMode('cross_agent')
                const alt = runnableProviders.find((p) => p.id !== (parentSession?.providerId || bot?.providerId))
                if (alt) setProviderId(alt.id)
              }}
            >
              <span className="uaw-mode-card-ic is-violet">
                <SwapIcon size={15} />
              </span>
              <strong>跨 Agent 子话题</strong>
              <small>换另一个原生 Agent 带着摘要并行审查或探索</small>
            </button>
          </div>

          <label className="uaw-field">
            <span>子话题标题</span>
            <input
              className="uaw-input"
              autoFocus
              placeholder={
                cardMode === 'worktree_worker'
                  ? '例如：实现 Worktree 预检弹窗'
                  : '例如：排查 SSE 断连重放边界'
              }
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          {cardMode === 'subtopic' && parentSession && (
            <div className="uaw-field">
              <span>上下文继承方式</span>
              <div className="uaw-seg-control">
                <button
                  type="button"
                  className={'uaw-seg-btn' + (contextStrategy === 'clean' ? ' is-active' : '')}
                  onClick={() => setContextStrategy('clean')}
                >
                  干净新话题
                </button>
                <button
                  type="button"
                  className={'uaw-seg-btn' + (contextStrategy === 'handoff_summary' ? ' is-active' : '')}
                  onClick={() => setContextStrategy('handoff_summary')}
                >
                  带父话题摘要
                </button>
                {canNativeFork && (
                  <button
                    type="button"
                    className={'uaw-seg-btn' + (contextStrategy === 'fork' ? ' is-active' : '')}
                    onClick={() => setContextStrategy('fork')}
                  >
                    原生 Fork
                  </button>
                )}
              </div>
            </div>
          )}

          {cardMode === 'worktree_worker' && (
            <div className="uaw-form-grid-2">
              <label className="uaw-field">
                <span>分支名（留空自动生成）</span>
                <input
                  className="uaw-input uaw-mono"
                  placeholder="feat/sub-task"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                />
              </label>
              <label className="uaw-field">
                <span>基准分支（留空默认主分支）</span>
                <input
                  className="uaw-input uaw-mono"
                  placeholder="main"
                  value={baseRef}
                  onChange={(e) => setBaseRef(e.target.value)}
                />
              </label>
            </div>
          )}

          {/* Provider selector */}
          <div className="uaw-field">
            <span>执行 Agent 运行时</span>
            <div className="uaw-provider-pills">
              {runnableProviders.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={'uaw-provider-pill' + (effectiveProviderId === p.id ? ' is-selected' : '')}
                  onClick={() => setProviderId(p.id)}
                >
                  <RuntimeMark providerId={p.id} size={14} />
                  <span>{p.name}</span>
                  {effectiveProviderId === p.id && <CheckIcon size={12} />}
                </button>
              ))}
            </div>
          </div>

          {openItems.length > 0 && (
            <label className="uaw-field">
              <span>关联工作项（可选）</span>
              <select className="uaw-input" value={linkedItemId} onChange={(e) => setLinkedItemId(e.target.value)}>
                <option value="">不关联</option>
                {openItems.map((it) => (
                  <option key={it.id} value={it.id}>
                    #{it.number} [{it.status}] {it.title}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="uaw-field">
            <span>首轮任务说明（可选）</span>
            <textarea
              className="uaw-input uaw-textarea"
              rows={3}
              placeholder="输入你想交给这个子话题的具体任务或问题…"
              value={initialPrompt}
              onChange={(e) => setInitialPrompt(e.target.value)}
            />
          </label>

          {initialPrompt.trim() && (
            <label className="uaw-check-row">
              <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
              <span>创建后立即发送首轮任务</span>
            </label>
          )}

          {error && <div className="uaw-notice is-error">{error}</div>}

          <footer className="uaw-modal-foot">
            <button type="button" className="uaw-btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button type="submit" className="uaw-btn uaw-btn-primary" disabled={submitting}>
              {submitting ? '正在创建…' : cardMode === 'worktree_worker' ? '创建 Worktree 并启动' : '创建子话题'}
            </button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  )
}
