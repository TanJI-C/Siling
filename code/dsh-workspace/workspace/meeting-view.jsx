import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import { AgentConversation, PrimaryConversation } from './agent-workspace.jsx'
import { Markdown } from './markdown.jsx'
import { PromptPin } from './prompt-inspector.jsx'
import { subscribeWorkspaceUpdates } from './uaw-api.mjs'
import { openWorkspaceSettings } from './workbench.jsx'

const TARGET_OPTIONS = [
  { id: 'journal', label: '具身学习日志', short: '具身日志' },
  { id: 'notes', label: '普通笔记', short: '普通笔记' },
  { id: 'research-notes', label: '研究笔记库', short: '研究笔记' },
]

const GROUP_OPTIONS = ['专题笔记', '每日日志', '外部资料']

const RECORD_MODES = [
  { id: 'dual', label: '双轨（系统 + 麦克风）', short: '双轨' },
  { id: 'mic', label: '仅麦克风（线下讨论）', short: '仅麦' },
  { id: 'system', label: '仅系统声音', short: '仅系统' },
]

const ENGINE_OPTIONS = [
  { id: 'doubao-flash', label: '豆包 API（录音极速版 · 0.8元/小时）' },
  { id: 'local-auto', label: '本地离线自动（优先 MLX / Whisper · 0元）' },
  { id: 'local-whisper', label: '本地 OpenAI Whisper（离线 · 0元）' },
  { id: 'local-mlx-whisper', label: '本地 MLX-Whisper（Apple GPU · 0元）' },
  { id: 'local-command', label: '自定义本地命令（SenseVoice / FunASR）' },
]

const LOCAL_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3-turbo', 'large-v3']

const QUICK_PROMPTS = [
  {
    label: '生成完整会议纪要',
    text: '按会议整理规范生成完整纪要并提交草稿供审阅。',
  },
  {
    label: '直接归档会议纪要',
    text: '通读逐字稿后生成结构化会议纪要，并直接新建归档保存到对应笔记空间。',
  },
  {
    label: '仅提炼决策与分工',
    text: '只提炼决策、分歧、待核词和带依据的行动项，提交草稿。',
  },
  {
    label: '补充到已有专题笔记',
    text: '查找并读取相关专题笔记，提交 append 补充草稿。',
  },
  {
    label: '先梳理分歧再落盘',
    text: '先梳理 3–5 个关键技术分歧与风险及时间戳，不提交草稿。',
  },
]

export async function meetingApi(session, op, payload = {}, signal) {
  const res = await fetch('api/library.meeting', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
    signal,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '会议语音服务暂不可用')
  return data
}

function fmtTime(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0)
  if (!n) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

function fmtCny(val) {
  const n = Number(val || 0)
  if (n <= 0) return '¥0'
  if (n < 0.01) return '<¥0.01'
  return `¥${n.toFixed(2)}`
}

function splitTags(str) {
  return String(str || '')
    .split(/[,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function fillComposerInput(container, text) {
  if (!container) return false
  const input =
    container.querySelector('[data-composer-input]') ||
    container.querySelector('textarea') ||
    container.querySelector('[contenteditable="true"]')
  if (!input) return false
  input.focus()
  if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    const next = input.value ? input.value.trimEnd() + '\n' + text : text
    if (setter) setter.call(input, next)
    else input.value = next
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  if (input.isContentEditable) {
    document.execCommand?.('insertText', false, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  return false
}

function statusBadge(status) {
  switch (status) {
    case 'recording':
      return { label: '录音中', cls: 'mv-badge-rec' }
    case 'paused':
      return { label: '已暂停', cls: 'mv-badge-warn' }
    case 'transcribing':
      return { label: '转写中', cls: 'mv-badge-info' }
    case 'ready':
      return { label: '已转写', cls: 'mv-badge-ok' }
    case 'recorded':
      return { label: '待转写', cls: 'mv-badge-neutral' }
    case 'error':
      return { label: '出错', cls: 'mv-badge-err' }
    default:
      return { label: '未录音', cls: 'mv-badge-neutral' }
  }
}

function locationBadge(loc) {
  if (loc === 'external') return { label: '外置盘', title: '音频已归档在移动硬盘，不占电脑空间', cls: 'mv-loc-ext' }
  if (loc === 'local_pending_offload')
    return { label: '待迁移', title: '录音暂存在本机，插入移动硬盘后自动迁移', cls: 'mv-loc-pending' }
  if (loc === 'local') return { label: '本机', title: '音频保存在本机', cls: 'mv-loc-local' }
  return null
}

function SettingsModal({ config, busy, onSave, onClose }) {
  const [engine, setEngine] = useState(config.engine || 'doubao-flash')
  const [dualTrackMode, setDualTrackMode] = useState(config.dualTrackMode || 'energy-1x')
  const [trimSilence, setTrimSilence] = useState(config.trimSilence !== false)
  const [defaultTarget, setDefaultTarget] = useState(config.defaultTarget || 'journal')
  const [defaultGroup, setDefaultGroup] = useState(config.defaultGroup || '专题笔记')
  const [preferExternal, setPreferExternal] = useState(config.preferExternalAudioArchive !== false)
  const [autoMigrate, setAutoMigrate] = useState(config.autoMigrateOnMount !== false)
  const [keepRawTracks, setKeepRawTracks] = useState(Boolean(config.keepRawTracks))

  const [appKey, setAppKey] = useState('')
  const [accessKey, setAccessKey] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [resourceId, setResourceId] = useState(config.doubao?.resourceId || 'volc.bigasr.auc_turbo')
  const [endpoint, setEndpoint] = useState(config.doubao?.endpoint || '')
  const [localModel, setLocalModel] = useState(config.local?.model || 'small')
  const [localLanguage, setLocalLanguage] = useState(config.local?.language ?? 'zh')
  const [customCommand, setCustomCommand] = useState(config.local?.customCommand || '')

  async function submit(e) {
    e.preventDefault()
    await onSave({
      engine,
      dualTrackMode,
      trimSilence,
      defaultTarget,
      defaultGroup,
      preferExternalAudioArchive: preferExternal,
      autoMigrateOnMount: autoMigrate,
      keepRawTracks,
      doubao: {
        ...(appKey.trim() ? { appKey: appKey.trim() } : {}),
        ...(accessKey.trim() ? { accessKey: accessKey.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        resourceId: resourceId.trim(),
        endpoint: endpoint.trim(),
      },
      local: {
        model: localModel,
        language: localLanguage,
        customCommand,
      },
    })
    onClose()
  }

  return (
    <div className="mv-modal-backdrop" role="dialog" aria-modal="true" aria-label="会议语音转写与存储设置">
      <form className="mv-modal" onSubmit={submit}>
        <header className="mv-modal-head">
          <h3>转写引擎与外置盘归档设置</h3>
          <button type="button" onClick={onClose} aria-label="关闭设置">
            ✕
          </button>
        </header>

        <div className="mv-modal-body">
          <fieldset className="mv-fieldset">
            <legend>1. 默认转写策略</legend>
            <label className="mv-field">
              <span>默认转写引擎</span>
              <select value={engine} onChange={(e) => setEngine(e.target.value)}>
                {ENGINE_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="mv-field">
              <span>双轨录音转写方式</span>
              <select value={dualTrackMode} onChange={(e) => setDualTrackMode(e.target.value)}>
                <option value="energy-1x">1× 省费模式（单次混音转写 + 本地双轨能量区分我/对方，推荐）</option>
                <option value="separate-tracks">双轨分转模式（分别转写麦克风与系统轨，抗多人同时抢话）</option>
              </select>
            </label>
            <label className="mv-check">
              <input type="checkbox" checked={trimSilence} onChange={(e) => setTrimSilence(e.target.checked)} />
              <span>上传豆包 API 前自动裁剪 &gt;3 秒长静音（大幅减少无效空白计费，并无损还原真实时间戳）</span>
            </label>
          </fieldset>

          <fieldset className="mv-fieldset">
            <legend>
              2. 豆包语音识别 API（火山引擎）
              <span className={config.doubao?.configured ? 'mv-pill-ok' : 'mv-pill-warn'}>
                {config.doubao?.configured ? `已配置（${config.doubao.authMode === 'app_access_key' ? 'App+Token' : 'API Key'}）` : '未配置'}
              </span>
            </legend>
            <p className="mv-hint">
              密钥保存在不纳入 Git 的 <code>data/runtime/meetings/asr-config.json</code>（权限 0600），也可直接在根目录 <code>.env</code> 中配置 <code>VOLC_ASR_APP_KEY</code> / <code>VOLC_ASR_ACCESS_KEY</code> 或 <code>VOLC_ASR_API_KEY</code>。留空表示保持原有密钥不变。
            </p>
            <div className="mv-grid-2">
              <label className="mv-field">
                <span>App Key / AppID {config.doubao?.appKeyHint ? `（当前：${config.doubao.appKeyHint}）` : ''}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="留空保持当前配置"
                  value={appKey}
                  onChange={(e) => setAppKey(e.target.value)}
                />
              </label>
              <label className="mv-field">
                <span>Access Key / Token {config.doubao?.accessKeyHint ? `（当前：${config.doubao.accessKeyHint}）` : ''}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="留空保持当前配置"
                  value={accessKey}
                  onChange={(e) => setAccessKey(e.target.value)}
                />
              </label>
            </div>
            <label className="mv-field">
              <span>或单字段 X-Api-Key {config.doubao?.apiKeyHint ? `（当前：${config.doubao.apiKeyHint}）` : ''}</span>
              <input
                type="password"
                autoComplete="off"
                placeholder="若控制台发放的是单一 API Key 可只填这里"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
            <div className="mv-grid-2">
              <label className="mv-field">
                <span>Resource ID</span>
                <input value={resourceId} onChange={(e) => setResourceId(e.target.value)} placeholder="volc.bigasr.auc_turbo" />
              </label>
              <label className="mv-field">
                <span>Endpoint URL</span>
                <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://openspeech.bytedance.com/..." />
              </label>
            </div>
          </fieldset>

          <fieldset className="mv-fieldset">
            <legend>3. 本地离线开源 ASR（免费 · 数据不出本机）</legend>
            <div className="mv-local-status">
              {Object.entries(config.local?.engines || {}).map(([k, info]) => (
                <span key={k} className={info.available ? 'mv-pill-ok' : 'mv-pill-muted'}>
                  {info.available ? '✓ ' : '✗ '}
                  {k}
                </span>
              ))}
            </div>
            <div className="mv-grid-2">
              <label className="mv-field">
                <span>Whisper / MLX 模型规格</span>
                <select value={localModel} onChange={(e) => setLocalModel(e.target.value)}>
                  {LOCAL_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <label className="mv-field">
                <span>语言（zh / en / auto）</span>
                <input value={localLanguage} onChange={(e) => setLocalLanguage(e.target.value)} placeholder="zh" />
              </label>
            </div>
            <label className="mv-field">
              <span>自定义本地命令（可选，支持 &#123;audio&#125; 和 &#123;output&#125; 占位符）</span>
              <input
                value={customCommand}
                onChange={(e) => setCustomCommand(e.target.value)}
                placeholder="例如：python3 my_sensevoice.py --input {audio} --out {output}"
              />
            </label>
          </fieldset>

          <fieldset className="mv-fieldset">
            <legend>
              4. 移动硬盘音频归档（复用 storage-offload.json）
              <span className={config.externalDrive?.available ? 'mv-pill-ok' : 'mv-pill-warn'}>
                {config.externalDrive?.available
                  ? `已挂载：${config.externalDrive.volumeName || '外置盘'}`
                  : config.externalDrive?.reason || '未挂载'}
              </span>
            </legend>
            {config.externalDrive?.destination && (
              <p className="mv-hint">
                外置归档根目录：<code>{config.externalDrive.destination}/data/audio-archive/meetings/</code>
              </p>
            )}
            <label className="mv-check">
              <input type="checkbox" checked={preferExternal} onChange={(e) => setPreferExternal(e.target.checked)} />
              <span>插了移动硬盘时默认直接将录音归档到移动硬盘（未插盘先暂存本机）</span>
            </label>
            <label className="mv-check">
              <input type="checkbox" checked={autoMigrate} onChange={(e) => setAutoMigrate(e.target.checked)} />
              <span>后续插入移动硬盘时自动校验并迁移本机待归档录音</span>
            </label>
            <label className="mv-check">
              <input type="checkbox" checked={keepRawTracks} onChange={(e) => setKeepRawTracks(e.target.checked)} />
              <span>转写完成后仍保留原始分轨 WAV（关闭可节省约 80% 体积，仅保留压缩后的 recording.m4a）</span>
            </label>
            <div className="mv-grid-2">
              <label className="mv-field">
                <span>默认纪要落点</span>
                <select value={defaultTarget} onChange={(e) => setDefaultTarget(e.target.value)}>
                  {TARGET_OPTIONS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="mv-field">
                <span>默认分类目录</span>
                <select value={defaultGroup} onChange={(e) => setDefaultGroup(e.target.value)}>
                  {GROUP_OPTIONS.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </fieldset>
        </div>

        <footer className="mv-modal-foot">
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="lw-primary" disabled={busy}>
            保存设置
          </button>
        </footer>
      </form>
    </div>
  )
}

function MinutesReviewCard({ meeting, binding, busy, onSave, onDismiss }) {
  const proposal = meeting.proposal
  const [viewMode, setViewMode] = useState('preview')
  const [target, setTarget] = useState(proposal.target || meeting.target || 'journal')
  const [group, setGroup] = useState(proposal.group || meeting.group || '专题笔记')
  const [mode, setMode] = useState(proposal.mode || 'create')
  const [title, setTitle] = useState(proposal.title || meeting.title || '')
  const [body, setBody] = useState(proposal.body || '')
  const [targetId, setTargetId] = useState(proposal.targetId || '')
  const [candidates, setCandidates] = useState([])

  useEffect(() => {
    setTarget(proposal.target || meeting.target || 'journal')
    setGroup(proposal.group || meeting.group || '专题笔记')
    setMode(proposal.mode || 'create')
    setTitle(proposal.title || meeting.title || '')
    setBody(proposal.body || '')
    setTargetId(proposal.targetId || '')
  }, [proposal.id])

  useEffect(() => {
    if (mode === 'create') return
    meetingApi(binding, 'searchNotes', { target, query: '' })
      .then((res) => setCandidates(res.items || []))
      .catch(() => setCandidates([]))
  }, [binding, mode, target])

  const diffAfter = mode === 'append' ? (proposal.baseBody ? proposal.baseBody.trimEnd() + '\n\n' : '') + body : body

  return (
    <section className="mv-card mv-review-card" aria-label="会议纪要待审阅草稿">
      <header className="mv-card-head">
        <div>
          <strong>待审阅会议纪要草稿</strong>
          {proposal.reason && <span className="mv-muted"> · {proposal.reason}</span>}
        </div>
        <div className="mv-segmented">
          <button type="button" aria-pressed={viewMode === 'preview'} onClick={() => setViewMode('preview')}>
            预览
          </button>
          <button type="button" aria-pressed={viewMode === 'edit'} onClick={() => setViewMode('edit')}>
            编辑源码
          </button>
          {mode !== 'create' && (
            <button type="button" aria-pressed={viewMode === 'diff'} onClick={() => setViewMode('diff')}>
              逐行 Diff
            </button>
          )}
        </div>
      </header>

      <div className="mv-review-controls">
        <select aria-label="归档目标笔记库" value={target} onChange={(e) => setTarget(e.target.value)}>
          {TARGET_OPTIONS.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        {target !== 'research-notes' && mode === 'create' && (
          <select aria-label="分类目录" value={group} onChange={(e) => setGroup(e.target.value)}>
            {GROUP_OPTIONS.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        )}
        <select aria-label="写入模式" value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="create">新建纪要文档</option>
          <option value="append">追加到已有笔记</option>
          <option value="update">覆盖更新已有笔记</option>
        </select>
        {mode === 'create' ? (
          <input
            className="mv-review-title"
            aria-label="纪要标题"
            placeholder="会议纪要标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        ) : (
          <select className="mv-review-title" aria-label="目标已有笔记" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">请选择要补充的目标笔记…</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                [{c.group}] {c.title}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="mv-review-body">
        {viewMode === 'edit' ? (
          <textarea
            className="mv-review-editor"
            rows={18}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        ) : viewMode === 'diff' ? (
          <div className="lw-diff">
            {diffLines(proposal.baseBody || '', diffAfter).map((part, idx) => (
              <pre key={idx} className={part.added ? 'added' : part.removed ? 'removed' : ''}>
                {part.added ? '＋ ' : part.removed ? '－ ' : '  '}
                {part.value}
              </pre>
            ))}
          </div>
        ) : (
          <div className="mv-markdown-preview">
            <Markdown text={body} />
          </div>
        )}
      </div>

      <footer className="mv-review-foot">
        <span className="mv-hint">确认保存时将同时把带时间戳的「逐字稿.md」归档到目标库的 attachments/ 目录并建立相对链接。</span>
        <div className="mv-btn-group">
          <button type="button" disabled={busy} onClick={() => onDismiss(proposal.id)}>
            丢弃草稿
          </button>
          <button
            type="button"
            className="lw-primary"
            disabled={busy || !body.trim() || (mode !== 'create' && !targetId)}
            onClick={() =>
              onSave({
                proposalId: proposal.id,
                target,
                group,
                mode,
                title,
                targetId,
                body,
              })
            }
          >
            确认保存并归档逐字稿
          </button>
        </div>
      </footer>
    </section>
  )
}

export function MeetingView({
  binding,
  ctx,
  chatOverride = '',
  onActiveChatChange,
  SessionProvider,
  renderSlot,
  onOpenJournal,
  onOpenNotes,
  onOpenAssistant,
  onRecordingStateChange,
}) {
  const [data, setData] = useState(null)
  const [selectedId, setSelectedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [metaOpen, setMetaOpen] = useState(false)

  // Live native recorder polling state
  const [recorder, setRecorder] = useState(null)
  const [recordMode, setRecordMode] = useState('dual')
  // Browser microphone fallback recording state
  const [browserRec, setBrowserRec] = useState(false)
  const [browserElapsedMs, setBrowserElapsedMs] = useState(0)
  const mediaRecRef = useRef(null)
  const mediaChunksRef = useRef([])
  const browserStartRef = useRef(0)

  // Marker & transcript state
  const [markerText, setMarkerText] = useState('')
  const [transcriptQuery, setTranscriptQuery] = useState('')
  const [editingSpeaker, setEditingSpeaker] = useState('')
  const [speakerDraft, setSpeakerDraft] = useState('')
  const [titleDraft, setTitleDraft] = useState('')
  const [participantsDraft, setParticipantsDraft] = useState('')
  const [hotwordsDraft, setHotwordsDraft] = useState('')
  const [topicsDraft, setTopicsDraft] = useState('')
  const [notesDraft, setNotesDraft] = useState('')
  const [asrEngine, setAsrEngine] = useState('')
  const [trimSilence, setTrimSilence] = useState(true)
  const [dualTrackMode, setDualTrackMode] = useState('energy-1x')
  const [draggingFile, setDraggingFile] = useState(false)

  const audioRef = useRef(null)
  const fileInputRef = useRef(null)
  const chatWrapRef = useRef(null)
  const knownMigrationTs = useRef('')

  const load = useCallback(
    async (meetingId = selectedId, signal) => {
      try {
        const res = await meetingApi(binding, 'view', meetingId ? { meetingId } : {}, signal)
        setData(res)
        setRecorder(res.recorder || null)
        if (res.meeting?.id) setSelectedId(res.meeting.id)
        if (res.config) {
          setAsrEngine((prev) => prev || res.config.engine || 'doubao-flash')
          setTrimSilence(res.config.trimSilence !== false)
          setDualTrackMode(res.config.dualTrackMode || 'energy-1x')
        }
        if (
          res.lastMigration?.ranAt &&
          res.lastMigration.ranAt !== knownMigrationTs.current &&
          res.lastMigration.migratedFiles > 0
        ) {
          knownMigrationTs.current = res.lastMigration.ranAt
          setNotice(
            `已自动将 ${res.lastMigration.migratedMeetings} 场待归档录音（${fmtBytes(res.lastMigration.migratedBytes)}）安全迁移至外置盘 ${res.lastMigration.volumeName || ''}`,
          )
        }
        setError('')
      } catch (e) {
        if (!signal?.aborted) setError(e.message)
      }
    },
    [binding, selectedId],
  )

  useEffect(() => {
    const ac = new AbortController()
    load(selectedId, ac.signal)
    const onExternalRefresh = () => {
      void load(selectedId)
    }
    window.addEventListener('library:meeting-config-changed', onExternalRefresh)
    window.addEventListener('library:clipper-updated', onExternalRefresh)
    return () => {
      ac.abort()
      window.removeEventListener('library:meeting-config-changed', onExternalRefresh)
      window.removeEventListener('library:clipper-updated', onExternalRefresh)
    }
  }, [binding])

  const meeting = data?.meeting || null
  const config = data?.config || null
  const root = data?.root || ''
  const isNativeRecording = recorder?.reachable && (recorder.state === 'recording' || recorder.state === 'paused')

  // Sync draft form fields when switching selected meeting
  useEffect(() => {
    if (!meeting) return
    setTitleDraft(meeting.title || '')
    setParticipantsDraft((meeting.participants || []).join('、'))
    setHotwordsDraft((meeting.hotwords || []).join('、'))
    setTopicsDraft((meeting.topics || []).join('、'))
    setNotesDraft(meeting.notes || '')
  }, [meeting?.id])

  // Notify parent workbench top bar about live recording badge
  useEffect(() => {
    const active = Boolean(isNativeRecording || browserRec)
    const elapsed = isNativeRecording ? Number(recorder?.elapsedMs || 0) : browserElapsedMs
    onRecordingStateChange?.({ recording: active, elapsedMs: elapsed })
  }, [isNativeRecording, recorder?.elapsedMs, browserRec, browserElapsedMs, onRecordingStateChange])

  // Poll recorder status / transcription progress / external drive mount transitions
  useEffect(() => {
    const fast = Boolean(isNativeRecording || meeting?.status === 'transcribing')
    const interval = fast ? 700 : 3000
    const timer = setInterval(async () => {
      if (document.hidden) return
      try {
        const st = await meetingApi(binding, 'recordStatus', meeting?.id ? { meetingId: meeting.id } : {})
        setRecorder(st.recorder || null)
        if (typeof st.revision === 'number' && data && st.revision !== data.revision) {
          load(selectedId)
        }
      } catch {
        // ignore transient poll error
      }
    }, interval)
    const onUpdated = () => load(selectedId)
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'library', module: 'meeting' }, onUpdated)
    window.addEventListener('library:meeting-updated', onUpdated)
    window.addEventListener('focus', onUpdated)
    return () => {
      clearInterval(timer)
      unsubWs()
      window.removeEventListener('library:meeting-updated', onUpdated)
      window.removeEventListener('focus', onUpdated)
    }
  }, [binding, data?.revision, isNativeRecording, meeting?.id, meeting?.status, load, selectedId])

  // Browser fallback timer
  useEffect(() => {
    if (!browserRec) return
    const t = setInterval(() => {
      setBrowserElapsedMs(Date.now() - browserStartRef.current)
    }, 300)
    return () => clearInterval(t)
  }, [browserRec])

  async function runAction(op, payload = {}, okMsg = '') {
    setBusy(true)
    setError('')
    try {
      const res = await meetingApi(binding, op, payload)
      if (res.meeting !== undefined || res.meetings !== undefined || res.config !== undefined) {
        setData((prev) => ({
          ...(prev || {}),
          ...(res.revision !== undefined ? { revision: res.revision } : {}),
          ...(res.config !== undefined ? { config: res.config } : {}),
          ...(res.meetings !== undefined ? { meetings: res.meetings } : {}),
          ...(res.meeting !== undefined ? { meeting: res.meeting } : {}),
          ...(res.pendingOffload !== undefined ? { pendingOffload: res.pendingOffload } : {}),
          ...(res.externalDrive !== undefined && prev?.config
            ? { config: { ...prev.config, externalDrive: res.externalDrive } }
            : {}),
        }))
        if (res.meeting?.id) setSelectedId(res.meeting.id)
      }
      if (res.recorder) setRecorder(res.recorder)
      if (okMsg) setNotice(okMsg)
      return res
    } catch (e) {
      setError(e.message)
      return null
    } finally {
      setBusy(false)
    }
  }

  async function handleStartRecord() {
    if (recorder?.reachable) {
      const res = await runAction(
        'startRecord',
        {
          meetingId: meeting && !meeting.audioFiles?.recording ? meeting.id : '',
          mode: recordMode,
          title: meeting && !meeting.audioFiles?.recording ? titleDraft : '',
        },
        '已开始原生双轨静默录音（切到其他标签页不会中断）',
      )
      if (res?.meeting?.id) setSelectedId(res.meeting.id)
      return
    }
    // Fallback to browser microphone recording if macOS helper is not running
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('当前未连接 macOS 原生录音助手，且浏览器不支持麦克风录制。请通过 launch.py 启动工作台以使用原生双轨录音，或直接拖入音频文件。')
      return
    }
    try {
      let targetMeeting = meeting && !meeting.audioFiles?.recording ? meeting : null
      if (!targetMeeting) {
        const created = await runAction('create', { recordMode: 'mic' })
        targetMeeting = created?.meeting
      }
      if (!targetMeeting) return
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mr = new MediaRecorder(stream)
      mediaChunksRef.current = []
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) mediaChunksRef.current.push(e.data)
      }
      mr.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop())
        const blob = new Blob(mediaChunksRef.current, { type: mr.mimeType || 'audio/webm' })
        await uploadAudioBlob(blob, `${targetMeeting.title || 'mic-recording'}.webm`, targetMeeting.id, 'mic')
      }
      mediaRecRef.current = mr
      browserStartRef.current = Date.now()
      setBrowserElapsedMs(0)
      setBrowserRec(true)
      mr.start(1000)
      setNotice('已启动浏览器麦克风兜底录音（如需同时录线上会议对方声音，请启动 LibraryQuickClip 菜单栏助手）')
    } catch (e) {
      setError('无法打开浏览器麦克风：' + e.message)
    }
  }

  async function handleStopRecord() {
    if (browserRec && mediaRecRef.current) {
      setBrowserRec(false)
      mediaRecRef.current.stop()
      return
    }
    await runAction(
      'stopRecord',
      { meetingId: recorder?.meetingId || meeting?.id || '' },
      '录音已停止并完成归档准备，可以开始转写',
    )
  }

  async function uploadAudioBlob(blobOrFile, filename, meetingId = '', mode = 'import') {
    setBusy(true)
    setError('')
    try {
      const qs = new URLSearchParams({
        session: binding,
        filename: filename || 'audio.m4a',
        mode,
        ...(meetingId ? { meetingId } : {}),
      })
      const res = await fetch(`api/library.meeting-upload?${qs.toString()}`, {
        method: 'POST',
        body: blobOrFile,
      })
      const out = await res.json()
      if (!res.ok) throw new Error(out.error || '导入音频失败')
      setData((prev) => ({
        ...(prev || {}),
        meeting: out.meeting,
        meetings: out.meetings,
        pendingOffload: out.pendingOffload,
        revision: out.revision,
      }))
      if (out.meeting?.id) setSelectedId(out.meeting.id)
      const loc = out.meeting?.audioStatus?.location
      setNotice(
        loc === 'external'
          ? `音频已导入并直接归档到外置盘（${out.meeting.audioStatus.volumeName || '移动硬盘'}）`
          : '音频已导入并暂存本机（插入移动硬盘后将自动迁移）',
      )
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function handleDrop(e) {
    e.preventDefault()
    setDraggingFile(false)
    const file = e.dataTransfer?.files?.[0]
    if (file) {
      await uploadAudioBlob(file, file.name)
    }
  }

  async function submitMarker(e) {
    e.preventDefault()
    if (!markerText.trim() || !meeting) return
    const currentMs = isNativeRecording
      ? Number(recorder?.elapsedMs || 0)
      : browserRec
        ? browserElapsedMs
        : audioRef.current
          ? Math.round(audioRef.current.currentTime * 1000)
          : 0
    const res = await runAction('addMarker', {
      meetingId: meeting.id,
      timeMs: currentMs,
      text: markerText.trim(),
    })
    if (res) setMarkerText('')
  }

  function seekAudio(ms) {
    const el = audioRef.current
    if (!el) return
    el.currentTime = Math.max(0, Number(ms || 0) / 1000)
    el.play().catch(() => {})
  }

  async function saveMetadata() {
    if (!meeting) return
    await runAction(
      'updateMeta',
      {
        meetingId: meeting.id,
        title: titleDraft.trim() || meeting.title,
        participants: splitTags(participantsDraft),
        hotwords: splitTags(hotwordsDraft),
        topics: splitTags(topicsDraft),
        notes: notesDraft,
      },
      '会议信息与热词已更新',
    )
  }

  async function saveSpeakerName(spkId) {
    if (!meeting || !speakerDraft.trim()) {
      setEditingSpeaker('')
      return
    }
    await runAction('renameSpeaker', {
      meetingId: meeting.id,
      speakerId: spkId,
      label: speakerDraft.trim(),
    })
    setEditingSpeaker('')
  }

  async function handleMigrateNow() {
    const res = await runAction('migrateAudio', { meetingId: meeting?.id || '' })
    if (res?.migration) {
      const m = res.migration
      if (!m.available) {
        setError(m.reason || '外置盘未挂载')
      } else if (m.migratedFiles > 0) {
        setNotice(`已安全迁移 ${m.migratedMeetings} 场录音（${fmtBytes(m.migratedBytes)}）到外置盘 ${m.volumeName || ''}`)
      } else {
        setNotice('当前没有待迁移的本机录音')
      }
    }
  }

  function triggerQuickPrompt(text) {
    onOpenAssistant?.()
    setTimeout(() => {
      if (
        !fillComposerInput(chatWrapRef.current, text) &&
        !fillComposerInput(document.querySelector('[data-conversation-kind="main"]'), text)
      ) {
        navigator.clipboard?.writeText(text).catch(() => {})
        setNotice('已复制整理指令，请直接粘贴到右侧「会议助手」输入框发送')
      }
    }, 90)
  }

  const audioUrl = useMemo(() => {
    if (!meeting?.id || !meeting.audioStatus?.available) return ''
    return `api/library.meeting-asset?session=${encodeURIComponent(binding)}&id=${encodeURIComponent(meeting.id)}&v=${encodeURIComponent(meeting.updatedAt || '')}`
  }, [binding, meeting?.id, meeting?.audioStatus?.available, meeting?.updatedAt])

  const filteredUtterances = useMemo(() => {
    const list = meeting?.transcript?.utterances || []
    const q = transcriptQuery.trim().toLocaleLowerCase()
    if (!q) return list
    const speakers = meeting?.transcript?.speakers || meeting?.speakers || {}
    return list.filter((u) => {
      const spk = (speakers[u.speakerId] || u.speakerId || '').toLocaleLowerCase()
      return u.text.toLocaleLowerCase().includes(q) || spk.includes(q)
    })
  }, [meeting?.transcript, meeting?.speakers, transcriptQuery])

  const activeChatId = chatOverride || meeting?.chatSessionId || ''
  useEffect(() => {
    if (activeChatId) onActiveChatChange?.(activeChatId)
  }, [activeChatId, onActiveChatChange])

  const chatSession = useMemo(
    () => (activeChatId && root ? { id: activeChatId, root } : null),
    [activeChatId, root],
  )

  const extDrive = config?.externalDrive
  const pendingOffload = data?.pendingOffload || { meetings: 0, bytes: 0 }
  const activeElapsedMs = isNativeRecording ? Number(recorder?.elapsedMs || 0) : browserElapsedMs

  return (
    <div
      className={'mv-shell' + (draggingFile ? ' mv-dragging' : '')}
      onDragOver={(e) => {
        e.preventDefault()
        setDraggingFile(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDraggingFile(false)
      }}
      onDrop={handleDrop}
    >
      <aside className="mv-sidebar" aria-label="会议录音列表">
        <div className="mv-side-actions">
          <button
            type="button"
            className="lw-primary"
            disabled={busy || isNativeRecording || browserRec}
            onClick={() => runAction('create', { recordMode })}
          >
            ＋ 新建会议
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            title="导入已有录音或视频文件（支持 m4a/mp3/wav/mp4/webm）"
          >
            导入音频
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/*,.m4a,.mp3,.wav,.mp4,.mov,.webm,.ogg,.flac"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) uploadAudioBlob(file, file.name)
              e.target.value = ''
            }}
          />
        </div>

        <div className="mv-drive-card" data-available={extDrive?.available ? 'true' : 'false'}>
          <div className="mv-drive-row">
            <span className="mv-drive-dot" />
            <strong>
              {extDrive?.available
                ? `外置盘 ${extDrive.volumeName || 'PSSD'} 已连接`
                : '外置盘未插入'}
            </strong>
          </div>
          <small>
            {extDrive?.available
              ? config?.preferExternalAudioArchive
                ? '录音默认直存外置盘，不占电脑硬盘'
                : '当前设为仅存本机'
              : '录音先暂存本机，插盘后自动迁移'}
          </small>
          {pendingOffload.meetings > 0 && (
            <div className="mv-drive-pending">
              <span>
                待迁移：{pendingOffload.meetings} 场（{fmtBytes(pendingOffload.bytes)}）
              </span>
              {extDrive?.available && (
                <button type="button" disabled={busy} onClick={handleMigrateNow}>
                  立即迁移
                </button>
              )}
            </div>
          )}
        </div>

        <div className="mv-list" role="list">
          {(data?.meetings || []).map((item) => {
            const st = statusBadge(item.status)
            const loc = locationBadge(item.audioLocation)
            const active = meeting?.id === item.id
            return (
              <div
                key={item.id}
                role="listitem"
                className={'mv-list-item' + (active ? ' active' : '')}
                onClick={() => {
                  setSelectedId(item.id)
                  load(item.id)
                }}
              >
                <div className="mv-list-title">
                  <strong>{item.title}</strong>
                  <span className={`mv-badge ${st.cls}`}>{st.label}</span>
                </div>
                <div className="mv-list-meta">
                  <span>{item.date}</span>
                  {item.durationMs > 0 && <span>· {fmtTime(item.durationMs)}</span>}
                  {item.utteranceCount > 0 && <span>· {item.utteranceCount} 段</span>}
                  {loc && (
                    <span className={`mv-loc ${loc.cls}`} title={loc.title}>
                      {loc.label}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
          {data && !data.meetings?.length && (
            <p className="mv-empty-side">
              还没有会议记录。点击上方「新建会议」、用桌面悬浮栏一键录音，或直接把音视频文件拖进窗口。
            </p>
          )}
        </div>
      </aside>

      <main className="mv-main">
        {error && (
          <div className="lw-error" role="alert">
            {error}
            <button type="button" onClick={() => setError('')}>
              关闭
            </button>
          </div>
        )}
        {notice && (
          <div className="mv-notice" role="status">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice('')}>
              ✕
            </button>
          </div>
        )}

        {!meeting ? (
          <div className="mv-hero-empty">
            <h2>会议语音记录与智能纪要</h2>
            <p>
              支持 macOS 原生双轨静默录音（系统声音 + 麦克风）、桌面悬浮栏一键启停与打标记、豆包 API / 本地离线 Whisper 双引擎转写，以及外置硬盘优先归档。
            </p>
            <div className="mv-btn-group">
              <button type="button" className="lw-primary" disabled={busy} onClick={handleStartRecord}>
                ● 开始会议录音
              </button>
              <button type="button" disabled={busy} onClick={() => fileInputRef.current?.click()}>
                导入已有录音 / 视频
              </button>
              <button type="button" onClick={() => setSettingsOpen(true)}>
                ⚙ 转写与外置盘设置
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="mv-header">
              <input
                className="mv-title-input"
                aria-label="会议标题"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => {
                  if (titleDraft.trim() && titleDraft.trim() !== meeting.title) saveMetadata()
                }}
              />
              <div className="mv-header-tools">
                <PromptPin id="meeting.minutes" label="会议纪要 Prompt" />
                <button type="button" onClick={() => setMetaOpen((v) => !v)}>
                  {metaOpen ? '▾ 收起参会人/热词' : '▸ 参会人 / 热词'}
                </button>
                <button type="button" onClick={() => setSettingsOpen(true)}>
                  ⚙ 设置
                </button>
                <button
                  type="button"
                  disabled={busy || meeting.status === 'recording'}
                  onClick={() => {
                    if (window.confirm(`确定删除本机会议记录「${meeting.title}」吗？（已归档到外置盘的音频和已保存的纪要不会被删除）`)) {
                      runAction('delete', { meetingId: meeting.id }, '已删除会议记录')
                    }
                  }}
                >
                  删除
                </button>
              </div>
            </header>

            {metaOpen && (
              <section className="mv-card mv-meta-card">
                <div className="mv-grid-2">
                  <label className="mv-field">
                    <span>参会人（逗号或顿号分隔）</span>
                    <input
                      value={participantsDraft}
                      onChange={(e) => setParticipantsDraft(e.target.value)}
                      placeholder="例如：姚逸飞、梁棋炜、沈怀明"
                    />
                  </label>
                  <label className="mv-field">
                    <span>专业术语 / 热词（注入 ASR 提升准确率）</span>
                    <input
                      value={hotwordsDraft}
                      onChange={(e) => setHotwordsDraft(e.target.value)}
                      placeholder="例如：Harness、RSI、VLA、UniRUA、Verifier"
                    />
                  </label>
                </div>
                <div className="mv-grid-2">
                  <label className="mv-field">
                    <span>研究专题 / Topics</span>
                    <input
                      value={topicsDraft}
                      onChange={(e) => setTopicsDraft(e.target.value)}
                      placeholder="例如：具身智能体与机器人操作、RSI"
                    />
                  </label>
                  <label className="mv-field">
                    <span>会中备忘（辅助 Agent 对齐背景）</span>
                    <input
                      value={notesDraft}
                      onChange={(e) => setNotesDraft(e.target.value)}
                      placeholder="例如：本次重点确认仿真基准拆分与验证器接口"
                    />
                  </label>
                </div>
                <div className="mv-meta-foot">
                  <button type="button" className="lw-primary" disabled={busy} onClick={saveMetadata}>
                    保存会议元信息
                  </button>
                </div>
              </section>
            )}

            {/* 1. 录音控制与会中标记 */}
            <section className="mv-card mv-recorder-card">
              <div className="mv-rec-bar">
                {!(isNativeRecording || browserRec) ? (
                  <>
                    <div className="mv-segmented" role="group" aria-label="录音轨道模式">
                      {RECORD_MODES.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          aria-pressed={recordMode === m.id}
                          onClick={() => setRecordMode(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <div className="mv-btn-group">
                      <button type="button" className="mv-btn-record" disabled={busy} onClick={handleStartRecord}>
                        ● {meeting.audioFiles?.recording ? '开新一场录音' : '开始录音'}
                      </button>
                      <button type="button" disabled={busy} onClick={() => fileInputRef.current?.click()}>
                        导入音视频
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="mv-rec-live">
                    <div className="mv-rec-live-left">
                      <span className="mv-rec-pulse" />
                      <strong>{recorder?.state === 'paused' ? '已暂停' : '录音中'}</strong>
                      <code className="mv-timer">{fmtTime(activeElapsedMs)}</code>
                      {isNativeRecording ? (
                        <div className="mv-meters" title="双轨实时声学电平">
                          <span>
                            麦
                            <i className="mv-meter">
                              <b style={{ width: `${Math.min(100, Math.round((recorder.micLevel || 0) * 180))}%` }} />
                            </i>
                          </span>
                          {recorder.mode !== 'mic' && (
                            <span>
                              系统
                              <i className="mv-meter">
                                <b style={{ width: `${Math.min(100, Math.round((recorder.systemLevel || 0) * 180))}%` }} />
                              </i>
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="mv-pill-muted">浏览器麦克风模式</span>
                      )}
                    </div>
                    <div className="mv-btn-group">
                      {isNativeRecording && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(recorder.state === 'paused' ? 'resumeRecord' : 'pauseRecord', {
                              meetingId: recorder.meetingId || meeting.id,
                            })
                          }
                        >
                          {recorder.state === 'paused' ? '▶ 继续' : '❚❚ 暂停'}
                        </button>
                      )}
                      <button type="button" className="mv-btn-stop" disabled={busy} onClick={handleStopRecord}>
                        ■ 停止并保存
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {!recorder?.reachable && !(isNativeRecording || browserRec) && (
                <p className="mv-hint">
                  提示：未检测到 macOS 桌面悬浮栏助手（<code>LibraryQuickClip</code>）。如需录制线上会议对方声音，可在{' '}
                  <button
                    type="button"
                    className="mv-inline-link-btn"
                    onClick={() => openWorkspaceSettings({ workspace: 'library', tab: 'desktop' })}
                  >
                    设置 → 桌面悬浮助手
                  </button>{' '}
                  一键启动；直接点「开始录音」将自动降级为浏览器麦克风录音。
                </p>
              )}

              {isNativeRecording && recorder?.systemSilentWarning && (
                <div className="mv-warn-banner">
                  系统声音轨道持续静音：如果你正在开线上会议且对方在讲话，请前往「系统设置 → 隐私与安全性 → 屏幕与系统音频录制（仅系统音频录制）」勾选 <strong>LibraryQuickClip</strong> 后重启录音。
                </div>
              )}

              <form className="mv-marker-form" onSubmit={submitMarker}>
                <input
                  value={markerText}
                  onChange={(e) => setMarkerText(e.target.value)}
                  placeholder="会中随手打时间标记（按回车记录当前时间点的决策、分歧或待办）…"
                />
                <button type="submit" disabled={busy || !markerText.trim()}>
                  ⚑ 打标记
                </button>
              </form>

              {meeting.markers?.length > 0 && (
                <ul className="mv-marker-list">
                  {meeting.markers.map((mk) => (
                    <li key={mk.id}>
                      <button
                        type="button"
                        className="mv-ts-btn"
                        disabled={!meeting.audioStatus?.available}
                        onClick={() => seekAudio(mk.timeMs)}
                      >
                        {fmtTime(mk.timeMs)}
                      </button>
                      <span>{mk.text}</span>
                      <button
                        type="button"
                        className="mv-x-btn"
                        title="删除标记"
                        onClick={() => runAction('deleteMarker', { meetingId: meeting.id, markerId: mk.id })}
                      >
                        ✕
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* 2. 音频回放与双引擎转写 */}
            {(meeting.audioFiles?.recording || meeting.transcript) && (
              <section className="mv-card mv-asr-card">
                <header className="mv-card-head">
                  <strong>音频与逐字稿</strong>
                  <div className="mv-asr-badges">
                    {meeting.durationMs > 0 && <span>时长 {fmtTime(meeting.durationMs)}</span>}
                    {meeting.audioStatus?.location && locationBadge(meeting.audioStatus.location) && (
                      <span className={`mv-loc ${locationBadge(meeting.audioStatus.location).cls}`}>
                        {meeting.audioStatus.location === 'external'
                          ? `外置盘 ${meeting.audioStatus.volumeName || ''} (${fmtBytes(meeting.audioStatus.bytes)})`
                          : `${locationBadge(meeting.audioStatus.location).label} (${fmtBytes(meeting.audioStatus.bytes)})`}
                      </span>
                    )}
                  </div>
                </header>

                {meeting.audioStatus?.available ? (
                  <audio ref={audioRef} className="mv-audio-player" controls preload="metadata" src={audioUrl} />
                ) : meeting.audioStatus?.offline ? (
                  <div className="mv-offline-audio">
                    <span>{meeting.audioStatus.reason}</span>
                    <button type="button" onClick={() => load(meeting.id)}>
                      重新检测外置盘
                    </button>
                  </div>
                ) : null}

                <div className="mv-asr-toolbar">
                  <select aria-label="转写引擎" value={asrEngine} onChange={(e) => setAsrEngine(e.target.value)}>
                    {ENGINE_OPTIONS.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {asrEngine === 'doubao-flash' && (
                    <>
                      <label className="mv-inline-check" title="上传前本地裁剪 >3 秒空白，减少计费时长并无损还原原时间戳">
                        <input type="checkbox" checked={trimSilence} onChange={(e) => setTrimSilence(e.target.checked)} />
                        <span>裁长静音省费</span>
                      </label>
                      <select
                        aria-label="双轨转写方式"
                        value={dualTrackMode}
                        onChange={(e) => setDualTrackMode(e.target.value)}
                      >
                        <option value="energy-1x">1× 省费模式</option>
                        <option value="separate-tracks">双轨分转</option>
                      </select>
                    </>
                  )}
                  <button
                    type="button"
                    className="lw-primary"
                    disabled={busy || !meeting.audioStatus?.available || meeting.status === 'transcribing'}
                    onClick={() =>
                      runAction(
                        'transcribe',
                        {
                          meetingId: meeting.id,
                          engine: asrEngine,
                          trimSilence,
                          dualTrackMode,
                        },
                        '已启动语音转写任务…',
                      )
                    }
                  >
                    {meeting.status === 'transcribing'
                      ? '转写中…'
                      : meeting.transcript
                        ? '重新转写'
                        : '开始转写'}
                  </button>
                  <span className="mv-cost-pill">
                    {asrEngine === 'doubao-flash'
                      ? `预估 ≤ ${fmtCny(meeting.estimatedDoubaoCost?.estimatedCostCny)}`
                      : '本地离线 ¥0'}
                  </span>
                </div>

                {meeting.transcribeJob?.status === 'running' && (
                  <p className="mv-progress" role="status">
                    ⏳ {meeting.transcribeJob.message || '正在转写音频…'}
                  </p>
                )}

                {meeting.transcriptMeta && (
                  <div className="mv-transcript-stats">
                    <span>
                      引擎：<b>{meeting.transcriptMeta.engine}</b>
                    </span>
                    <span>共 {meeting.transcriptMeta.utteranceCount} 段</span>
                    {meeting.transcriptMeta.engine === 'doubao-flash' && (
                      <>
                        <span>有效计费 {fmtTime(meeting.transcriptMeta.billableDurationMs)}</span>
                        {meeting.transcriptMeta.trimmedSavedMs > 0 && (
                          <span>已省静音 {fmtTime(meeting.transcriptMeta.trimmedSavedMs)}</span>
                        )}
                        <span>估算费用 {fmtCny(meeting.transcriptMeta.cost?.estimatedCostCny)}</span>
                      </>
                    )}
                  </div>
                )}

                {meeting.transcript?.utterances?.length > 0 && (
                  <>
                    <div className="mv-speaker-bar">
                      <span className="mv-muted">发言人（点击改名）：</span>
                      {Object.entries(meeting.transcript.speakers || meeting.speakers || {}).map(([spkId, label]) =>
                        editingSpeaker === spkId ? (
                          <form
                            key={spkId}
                            className="mv-speaker-edit"
                            onSubmit={(e) => {
                              e.preventDefault()
                              saveSpeakerName(spkId)
                            }}
                          >
                            <input
                              autoFocus
                              value={speakerDraft}
                              onChange={(e) => setSpeakerDraft(e.target.value)}
                              onBlur={() => saveSpeakerName(spkId)}
                            />
                          </form>
                        ) : (
                          <button
                            key={spkId}
                            type="button"
                            className="mv-speaker-chip"
                            onClick={() => {
                              setEditingSpeaker(spkId)
                              setSpeakerDraft(label)
                            }}
                          >
                            {label} ✎
                          </button>
                        ),
                      )}
                    </div>

                    <div className="mv-transcript-head">
                      <input
                        type="search"
                        placeholder="在逐字稿中搜索关键词或发言人…"
                        value={transcriptQuery}
                        onChange={(e) => setTranscriptQuery(e.target.value)}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const spkMap = meeting.transcript.speakers || meeting.speakers || {}
                          const md = meeting.transcript.utterances
                            .map((u) => `[${fmtTime(u.startMs)}–${fmtTime(u.endMs)}] ${spkMap[u.speakerId] || u.speakerId}：${u.text}`)
                            .join('\n')
                          navigator.clipboard?.writeText(md).then(() => setNotice('已复制全部逐字稿到剪贴板'))
                        }}
                      >
                        复制逐字稿
                      </button>
                    </div>

                    <div className="mv-utterances">
                      {filteredUtterances.map((u) => {
                        const spkMap = meeting.transcript.speakers || meeting.speakers || {}
                        const spkName = spkMap[u.speakerId] || u.speakerId || '发言人'
                        return (
                          <div key={u.id} className="mv-utt-row" data-me={u.speakerId === 'me' ? 'true' : undefined}>
                            <button
                              type="button"
                              className="mv-ts-btn"
                              disabled={!meeting.audioStatus?.available}
                              title="点击跳转到录音对应位置播放"
                              onClick={() => seekAudio(u.startMs)}
                            >
                              {fmtTime(u.startMs)}
                            </button>
                            <span className="mv-utt-spk">{spkName}</span>
                            <span className="mv-utt-text">{u.text}</span>
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </section>
            )}

            {/* 3. 纪要生成与审阅归档 */}
            {meeting.savedReceipt && (
              <div className="mv-saved-banner">
                <span>
                  ✓ 已归档会议纪要「<strong>{meeting.savedReceipt.title}</strong>」（{meeting.savedReceipt.targetLabel}）
                  {meeting.savedReceipt.transcriptRelLink ? ' · 已同步保存逐字稿附件' : ''}
                </span>
                {(meeting.savedReceipt.target === 'journal' || meeting.savedReceipt.target === 'notes') && (
                  <button
                    type="button"
                    className="lw-primary"
                    onClick={() =>
                      meeting.savedReceipt.target === 'journal'
                        ? onOpenJournal?.(meeting.savedReceipt.id)
                        : onOpenNotes?.(meeting.savedReceipt.id)
                    }
                  >
                    打开会议纪要 ↗
                  </button>
                )}
              </div>
            )}

            {meeting.proposal ? (
              <MinutesReviewCard
                meeting={meeting}
                binding={binding}
                busy={busy}
                onDismiss={(proposalId) => runAction('dismissProposal', { meetingId: meeting.id, proposalId })}
                onSave={(payload) =>
                  runAction('saveProposal', { meetingId: meeting.id, ...payload }, '会议纪要与逐字稿附件已归档保存')
                }
              />
            ) : (
              meeting.transcript?.utterances?.length > 0 && (
                <section className="mv-card mv-gen-card">
                  <div className="mv-gen-row">
                    <div>
                      <strong>下一步：让会议助手整理结构化纪要</strong>
                      <p className="mv-hint">
                        Agent 会分页通读完整逐字稿与你的会中标记，按 <code>NOTE_METADATA_SPEC.md</code>（<code>type: meeting</code>）生成带时间戳依据的草稿供你审阅后保存。
                      </p>
                    </div>
                    <div className="mv-btn-group">
                      <button
                        type="button"
                        className="lw-primary"
                        onClick={() => triggerQuickPrompt(QUICK_PROMPTS[0].text)}
                      >
                        一键整理会议纪要 →
                      </button>
                      <button type="button" onClick={() => triggerQuickPrompt(QUICK_PROMPTS[2].text)}>
                        补充到已有笔记
                      </button>
                    </div>
                  </div>
                </section>
              )
            )}
          </>
        )}
      </main>

      {settingsOpen && config && (
        <SettingsModal
          config={config}
          busy={busy}
          onClose={() => setSettingsOpen(false)}
          onSave={(patch) => runAction('config', { config: patch }, '转写与外置盘归档设置已保存')}
        />
      )}

      {data && (
        <PrimaryConversation>
          <div ref={chatWrapRef} className="qc-primary-chat">
            {chatSession ? (
              <AgentConversation
                key={chatSession.id}
                session={chatSession}
                workspaceOrigin={{
                  workspace: 'library',
                  module: 'meeting',
                  label: 'Library · 会议',
                  entityId: meeting?.id || '',
                  entityTitle: meeting?.title || '会议语音',
                }}
                workspaceContext={{
                  workspace: 'library',
                  module: 'meeting',
                  entityId: meeting?.id || '',
                  entityTitle: meeting?.title || '会议语音',
                  extra: { chatSessionId: chatSession.id },
                }}
                contextStrip={
                  <div className="acw-ctx-row">
                    <span className="acw-ctx-tag">会议语音</span>
                    <span className="acw-ctx-text is-strong" title={meeting?.title || '会议语音助手'}>
                      {meeting
                        ? `${meeting.title}${meeting.transcriptMeta ? ` · ${meeting.transcriptMeta.utteranceCount} 段` : ''}`
                        : '会议语音助手'}
                    </span>
                    <div className="acw-ctx-tools">
                      <PromptPin id="meeting.minutes" label="会议纪要 Prompt" />
                    </div>
                  </div>
                }
                quickActions={QUICK_PROMPTS.map((qp, idx) => ({
                  id: `meeting-qp-${idx}`,
                  label: qp.label,
                  mode: 'prefill',
                  prompt: qp.text,
                }))}
              />
            ) : (
              <p className="acw-loading" role="status">
                {meeting ? '正在连接会议助手会话…' : '新建或选择一场会议后即可启用会议助手'}
              </p>
            )}
          </div>
        </PrimaryConversation>
      )}
    </div>
  )
}
