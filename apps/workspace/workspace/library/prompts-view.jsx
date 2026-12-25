import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import { Markdown } from '../shared/markdown.jsx'
import { SearchField } from '../shell/workbench.jsx'
import { InjectionDetails, WorkspaceVisualMap } from './prompt-visuals.jsx'

const VIEW_TABS = ['界面地图', 'Prompt 编辑', 'Skill 与规范']

function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16)
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

function shortPromptLabel(name) {
  return String(name || '').split('·')[0].trim()
}

function PromptDiff({ base, current }) {
  const parts = useMemo(() => diffLines(base || '', current || ''), [base, current])
  const changed = parts.some((p) => p.added || p.removed)
  if (!changed) return <p className="lw-sub">当前内容与默认 Prompt 完全一致。</p>
  return (
    <div className="lw-diff pm-diff" aria-label="与默认 Prompt 的差异">
      {parts.map((part, i) => (
        <pre key={i} className={part.added ? 'add' : part.removed ? 'del' : ''}>
          {part.value}
        </pre>
      ))}
    </div>
  )
}

export function PromptsView({ binding, focusRequest, onLocateSlot, onStartInspect }) {
  const [tab, setTab] = useState(VIEW_TABS[0])
  const [activeScreenId, setActiveScreenId] = useState('catalog')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [onlyCustom, setOnlyCustom] = useState(false)

  const [selectedSlotId, setSelectedSlotId] = useState('')
  const [draft, setDraft] = useState('')
  const [showDiff, setShowDiff] = useState(false)
  const [saving, setSaving] = useState(false)

  const [selectedResource, setSelectedResource] = useState(null) // { kind: 'skill'|'spec', id: string }
  const [selectedSkillFile, setSelectedSkillFile] = useState('SKILL.md')
  const [fileView, setFileView] = useState(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [rawView, setRawView] = useState(false)

  const serial = useRef(0)

  const call = useCallback(
    async (op, payload = {}, signal) => {
      const res = await fetch('api/siling.prompts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: binding, op, ...payload }),
        signal,
      })
      const text = await res.text()
      let value = null
      try {
        value = text ? JSON.parse(text) : null
      } catch {
        if (res.status === 404) {
          throw Error('工作台后端尚未加载 /api/siling.prompts 接口，请重启 DSH 工作台服务后刷新页面。')
        }
        throw Error(`接口返回非 JSON 响应（HTTP ${res.status}）：${text.slice(0, 120)}`)
      }
      if (!res.ok) throw Error(value?.error || `Prompt 管理接口不可用（HTTP ${res.status}）`)
      return value
    },
    [binding],
  )

  const load = useCallback(async () => {
    const id = ++serial.current
    try {
      const snapshot = await call('list')
      if (id !== serial.current) return
      setData(snapshot)
      setError('')
      setSelectedSlotId((prev) =>
        prev && snapshot.slots.some((s) => s.id === prev) ? prev : snapshot.slots[0]?.id || '',
      )
      setActiveScreenId((prev) => {
        if (prev && snapshot.screens?.some((s) => s.id === prev)) return prev
        return snapshot.screens?.[0]?.id || 'catalog'
      })
      setSelectedResource((prev) => {
        if (prev) return prev
        if (snapshot.skills[0]) return { kind: 'skill', id: snapshot.skills[0].id }
        if (snapshot.specs[0]) return { kind: 'spec', id: snapshot.specs[0].id }
        return null
      })
    } catch (e) {
      if (id === serial.current) setError(e.message)
    }
  }, [call])

  useEffect(() => {
    void load()
    return () => {
      serial.current++
    }
  }, [load])

  const selectedSlot = useMemo(
    () => data?.slots.find((s) => s.id === selectedSlotId) || null,
    [data, selectedSlotId],
  )

  useEffect(() => {
    if (!focusRequest?.id) return
    setSelectedSlotId(focusRequest.id)
    setOnlyCustom(false)
    const nextTab = focusRequest.tab === '可设置 Prompt' ? 'Prompt 编辑' : focusRequest.tab || 'Prompt 编辑'
    setTab(VIEW_TABS.includes(nextTab) ? nextTab : 'Prompt 编辑')
    setNotice('')
    const match = data?.slots.find((s) => s.id === focusRequest.id)
    if (match?.visual?.screen) setActiveScreenId(match.visual.screen)
  }, [focusRequest, data?.slots])

  useEffect(() => {
    if (selectedSlot) {
      setDraft(selectedSlot.activePrompt)
      setShowDiff(false)
    }
  }, [selectedSlot?.id, selectedSlot?.activePrompt])

  const selectedSkill = useMemo(
    () =>
      selectedResource?.kind === 'skill'
        ? data?.skills.find((s) => s.id === selectedResource.id) || null
        : null,
    [data, selectedResource],
  )

  const selectedSpec = useMemo(
    () =>
      selectedResource?.kind === 'spec'
        ? data?.specs.find((d) => d.id === selectedResource.id) || null
        : null,
    [data, selectedResource],
  )

  useEffect(() => {
    if (tab !== 'Skill 与规范' || !selectedResource) return
    const controller = new AbortController()
    const targetFile =
      selectedResource.kind === 'skill' ? selectedSkillFile || 'SKILL.md' : selectedResource.id
    setFileLoading(true)
    setFileError('')
    call(
      'readFile',
      {
        kind: selectedResource.kind,
        skillId: selectedResource.kind === 'skill' ? selectedResource.id : undefined,
        filePath: targetFile,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setFileView(res)
          setFileError('')
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setFileView(null)
          setFileError(e.message)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setFileLoading(false)
      })
    return () => controller.abort()
  }, [tab, selectedResource, selectedSkillFile, call])

  const dirty = !!selectedSlot?.editable && draft.replace(/\r\n/g, '\n').trim() !== selectedSlot.activePrompt.trim()

  async function saveCurrent() {
    if (!selectedSlot?.editable || saving) return
    setSaving(true)
    setNotice('')
    setError('')
    try {
      const next = await call('save', { id: selectedSlot.id, text: draft })
      setData(next)
      setNotice(`已保存「${selectedSlot.name}」，下次触发时立即生效。`)
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  async function resetCurrent() {
    if (!selectedSlot?.editable || saving) return
    setSaving(true)
    setNotice('')
    setError('')
    try {
      const next = await call('reset', { id: selectedSlot.id })
      setData(next)
      setNotice(`已将「${selectedSlot.name}」恢复为默认 Prompt。`)
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  function jumpToSlot(promptId) {
    setSelectedSlotId(promptId)
    const match = data?.slots.find((s) => s.id === promptId)
    if (match?.visual?.screen) setActiveScreenId(match.visual.screen)
    setOnlyCustom(false)
    setTab('Prompt 编辑')
    setNotice('')
  }

  function jumpToSkill(skillName) {
    const match = data?.skills.find((s) => s.name === skillName || s.folder === skillName)
    if (match) {
      setSelectedResource({ kind: 'skill', id: match.id })
      setSelectedSkillFile('SKILL.md')
    } else if (data?.specs[0]) {
      setSelectedResource({ kind: 'spec', id: data.specs[0].id })
    }
    setTab('Skill 与规范')
  }

  const term = query.trim().toLocaleLowerCase()

  const filteredSlots = useMemo(() => {
    if (!data) return []
    return data.slots.filter((slot) => {
      if (onlyCustom && !slot.isCustomized) return false
      if (!term) return true
      const hay = [
        slot.id,
        slot.name,
        slot.summary,
        slot.activePrompt,
        slot.visual?.screenLabel || '',
        slot.visual?.triggerLabel || '',
        slot.visual?.triggerLocation || '',
        ...slot.linkedSkills.map((s) => s.name),
      ]
        .join(' ')
        .toLocaleLowerCase()
      return hay.includes(term)
    })
  }, [data, onlyCustom, term])

  // Group slots by real workspace screen so users never have to decode abstract categories.
  const groupedSlots = useMemo(() => {
    if (!data) return []
    const byId = new Map(filteredSlots.map((s) => [s.id, s]))
    const used = new Set()
    const groups = []
    for (const sc of data.screens || []) {
      const items = sc.slots.map((id) => byId.get(id)).filter(Boolean)
      if (items.length) {
        items.forEach((s) => used.add(s.id))
        groups.push([sc.shortName || sc.name, items])
      }
    }
    const rest = filteredSlots.filter((s) => !used.has(s.id))
    if (rest.length) groups.push(['其他', rest])
    return groups
  }, [data, filteredSlots])

  const filteredSkills = useMemo(() => {
    if (!data) return []
    if (!term) return data.skills
    return data.skills.filter((s) =>
      [s.name, s.folder, s.description, s.path, ...s.files.map((f) => f.path)].join(' ').toLocaleLowerCase().includes(term),
    )
  }, [data, term])

  const filteredSpecs = useMemo(() => {
    if (!data) return []
    if (!term) return data.specs
    return data.specs.filter((d) => [d.name, d.path, d.description].join(' ').toLocaleLowerCase().includes(term))
  }, [data, term])

  return (
    <main className="lw-main pm-main" aria-label="Prompt 与 Skill 管理">
      <header className="pm-header">
        <div className="pm-header-title">
          <h1>Prompt 管理</h1>
          {data && (
            <span className="pm-header-meta" title={`覆写存储：${data.storePath}`}>
              {data.stats.editableSlots} 条可编辑
              {data.stats.customizedSlots > 0 ? `（${data.stats.customizedSlots} 已改）` : ''}
              {' · '}
              {data.stats.totalSkills} 个 Skill
            </span>
          )}
        </div>
        <div className="pm-head-actions">
          {onStartInspect && (
            <button type="button" className="pm-inspect-trigger" onClick={onStartInspect}>
              ⚡ 真实界面透视
            </button>
          )}
          <button type="button" onClick={load}>
            刷新
          </button>
        </div>
      </header>

      <div className="pm-toolbar">
        <div className="rd-tabs" role="tablist" aria-label="Prompt 管理视图">
          {VIEW_TABS.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              aria-current={tab === t ? 'page' : undefined}
              onClick={() => setTab(t)}
            >
              {t}
              {data && t === '界面地图' && <small>{data.screens?.length || 6} 屏</small>}
              {data && t === 'Prompt 编辑' && <small>{data.stats.totalSlots}</small>}
              {data && t === 'Skill 与规范' && <small>{data.stats.totalSkills}</small>}
            </button>
          ))}
        </div>
        <div className="pm-search-wrap">
          <SearchField
            label="筛选 Prompt 或 Skill"
            placeholder="搜索 Prompt、按钮或 Skill…"
            value={query}
            onChange={setQuery}
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="lw-error">
          {error} <button onClick={load}>重试</button>
        </p>
      )}
      {notice && (
        <p role="status" className="pm-notice">
          {notice}
        </p>
      )}
      {!data && !error && (
        <p className="lw-loading" role="status">
          正在读取 Prompt 与 Skill…
        </p>
      )}

      {data && tab === '界面地图' && (
        <>
          {term && (
            <div className="pm-map-search-hits" role="status">
              <span>匹配「{query}」（{filteredSlots.length}）：</span>
              {filteredSlots.length ? (
                filteredSlots.map((slot) => (
                  <button
                    key={slot.id}
                    type="button"
                    className="pm-pill"
                    aria-pressed={selectedSlotId === slot.id}
                    onClick={() => {
                      setSelectedSlotId(slot.id)
                      if (slot.visual?.screen) setActiveScreenId(slot.visual.screen)
                    }}
                  >
                    {slot.visual?.screenLabel} · {slot.visual?.triggerLabel || slot.name}
                  </button>
                ))
              ) : (
                <small>未找到匹配项</small>
              )}
            </div>
          )}
          <WorkspaceVisualMap
            screens={data.screens || []}
            slots={data.slots}
            activeScreenId={activeScreenId}
            onSelectScreen={setActiveScreenId}
            selectedSlotId={selectedSlotId}
            onSelectSlot={setSelectedSlotId}
            onEditSlot={jumpToSlot}
            onLocateSlot={onLocateSlot}
            onJumpSkill={jumpToSkill}
          />
        </>
      )}

      {data && tab === 'Prompt 编辑' && (
        <div className="pm-layout">
          <aside className="pm-sidebar" aria-label="Prompt 槽位列表">
            {data.stats.customizedSlots > 0 && (
              <label className="pm-toggle-check pm-sidebar-filter">
                <input
                  type="checkbox"
                  checked={onlyCustom}
                  onChange={(e) => setOnlyCustom(e.target.checked)}
                />{' '}
                仅看已自定义（{data.stats.customizedSlots}）
              </label>
            )}
            <div className="pm-slot-list">
              {groupedSlots.map(([groupName, items]) => (
                <div className="pm-group" key={groupName}>
                  <div className="pm-group-title">{groupName}</div>
                  {items.map((slot) => (
                    <button
                      key={slot.id}
                      type="button"
                      className="pm-slot-item"
                      aria-current={slot.id === selectedSlot?.id ? 'true' : undefined}
                      onClick={() => {
                        setSelectedSlotId(slot.id)
                        setNotice('')
                      }}
                    >
                      <div className="pm-slot-row">
                        <strong>{slot.name}</strong>
                        {slot.isCustomized && <i className="pm-legend-dot" data-kind="custom" title="已自定义" />}
                      </div>
                      <span className="pm-slot-sub">{slot.visual?.triggerLabel || slot.id}</span>
                    </button>
                  ))}
                </div>
              ))}
              {!groupedSlots.length && <p className="lw-empty">没有匹配的 Prompt。</p>}
            </div>
          </aside>

          <section className="pm-detail" aria-label="Prompt 编辑区">
            {selectedSlot ? (
              <>
                <div className="pm-detail-head">
                  <div className="pm-detail-title">
                    <h2>{selectedSlot.name}</h2>
                    <div className="pm-detail-kicker">
                      <code>{selectedSlot.id}</code>
                      {selectedSlot.isCustomized && <span className="pm-status" data-kind="custom">已自定义</span>}
                      {selectedSlot.updatedAt && <span>更新于 {formatTime(selectedSlot.updatedAt)}</span>}
                    </div>
                  </div>
                  <div className="pm-editor-actions">
                    {onLocateSlot && selectedSlot.visual && (
                      <button type="button" onClick={() => onLocateSlot(selectedSlot)}>
                        真实界面定位 ↗
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowDiff((v) => !v)}
                      aria-pressed={showDiff}
                    >
                      {showDiff ? '隐藏差异' : '对比默认'}
                    </button>
                    <button
                      type="button"
                      disabled={saving || (!selectedSlot.isCustomized && !dirty)}
                      onClick={resetCurrent}
                    >
                      恢复默认
                    </button>
                    <button
                      type="button"
                      className="lw-primary"
                      disabled={saving || !dirty}
                      onClick={saveCurrent}
                    >
                      {saving ? '保存中…' : dirty ? '保存并生效' : '已是最新'}
                    </button>
                  </div>
                </div>

                <div className="pm-meta-strip">
                  {selectedSlot.visual?.triggerLocation && (
                    <span><b>触发：</b>{selectedSlot.visual.triggerLocation}</span>
                  )}
                  {selectedSlot.visual?.outputTarget && (
                    <span><b>落点：</b>{selectedSlot.visual.outputTarget}</span>
                  )}
                  {selectedSlot.linkedSkills?.length > 0 && (
                    <span className="pm-strip-skills">
                      <b>Skill：</b>
                      {selectedSlot.linkedSkills.map((sk) => (
                        <button
                          key={sk.name}
                          type="button"
                          className="jr-meta-chip"
                          onClick={() => jumpToSkill(sk.name)}
                        >
                          {sk.name}
                        </button>
                      ))}
                    </span>
                  )}
                </div>

                <div className="pm-editor-box">
                  <textarea
                    className="pm-textarea"
                    aria-label="编辑 Prompt 正文"
                    rows={Math.min(20, Math.max(11, draft.split('\n').length + 2))}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault()
                        if (dirty) void saveCurrent()
                      }
                    }}
                  />
                  <div className="pm-editor-foot">
                    <span>{draft.length} 字 · ⌘/Ctrl+S 保存 · 覆写存入 <code>{data.storePath}</code></span>
                    {dirty && <strong className="pm-dirty">有未保存更改</strong>}
                  </div>
                  {showDiff && <PromptDiff base={selectedSlot.defaultPrompt} current={draft} />}
                </div>

                <InjectionDetails slot={selectedSlot} onJumpSkill={jumpToSkill} />
              </>
            ) : (
              <p className="lw-empty">请从左侧选择一条 Prompt 进行编辑。</p>
            )}
          </section>
        </div>
      )}

      {data && tab === 'Skill 与规范' && (
        <div className="pm-layout">
          <aside className="pm-sidebar" aria-label="Skill 与全局规范列表">
            <div className="pm-slot-list">
              <div className="pm-group">
                <div className="pm-group-title">Skill（{filteredSkills.length}）</div>
                {filteredSkills.map((sk) => (
                  <button
                    key={sk.id}
                    type="button"
                    className="pm-slot-item"
                    aria-current={selectedResource?.kind === 'skill' && selectedResource.id === sk.id ? 'true' : undefined}
                    onClick={() => {
                      setSelectedResource({ kind: 'skill', id: sk.id })
                      setSelectedSkillFile('SKILL.md')
                    }}
                  >
                    <div className="pm-slot-row">
                      <strong>{sk.name}</strong>
                      <small className="pm-count">{sk.files.length} 文件</small>
                    </div>
                    <span className="pm-slot-sub">{sk.description}</span>
                  </button>
                ))}
                {!filteredSkills.length && <p className="lw-empty">没有匹配的 Skill。</p>}
              </div>

              <div className="pm-group">
                <div className="pm-group-title">仓库全局规范（{filteredSpecs.length}）</div>
                {filteredSpecs.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    className="pm-slot-item"
                    disabled={!doc.exists}
                    aria-current={selectedResource?.kind === 'spec' && selectedResource.id === doc.id ? 'true' : undefined}
                    onClick={() => setSelectedResource({ kind: 'spec', id: doc.id })}
                  >
                    <div className="pm-slot-row">
                      <strong>{doc.name}</strong>
                      {!doc.exists && <span className="pm-status" data-kind="readonly">缺失</span>}
                    </div>
                    <span className="pm-slot-sub"><code>{doc.path}</code></span>
                  </button>
                ))}
              </div>
            </div>
          </aside>

          <section className="pm-detail" aria-label="Skill 与规范详情">
            {selectedSkill ? (
              <>
                <div className="pm-detail-head">
                  <div className="pm-detail-title">
                    <h2>{selectedSkill.name}</h2>
                    <div className="pm-detail-kicker">
                      <code>{selectedSkill.path}</code>
                      {selectedSkill.codexLinked && <span className="pm-status" data-kind="custom">已链 Codex</span>}
                    </div>
                  </div>
                </div>
                <p className="pm-skill-lead">{selectedSkill.description}</p>

                {selectedSkill.usedBy.length > 0 && (
                  <div className="pm-ref-strip" aria-label="引用此 Skill 的 Prompt">
                    <span className="pm-ref-label">关联 Prompt（{selectedSkill.usedBy.length}）：</span>
                    {selectedSkill.usedBy.map((ref) => (
                      <button
                        key={ref.promptId}
                        type="button"
                        className="jr-meta-chip"
                        title={`${ref.promptName}：${ref.role}`}
                        onClick={() => jumpToSlot(ref.promptId)}
                      >
                        {shortPromptLabel(ref.promptName)}
                      </button>
                    ))}
                  </div>
                )}

                <section className="pm-file-card" aria-label="Skill 文件浏览">
                  <div className="pm-file-bar">
                    <div className="pm-filter-pills" role="tablist" aria-label="Skill 文件切换">
                      {selectedSkill.files
                        .filter((f) => f.readable)
                        .map((f) => (
                          <button
                            key={f.path}
                            type="button"
                            role="tab"
                            className="pm-pill"
                            aria-pressed={selectedSkillFile === f.path}
                            onClick={() => setSelectedSkillFile(f.path)}
                          >
                            {f.path}
                          </button>
                        ))}
                    </div>
                    <button type="button" onClick={() => setRawView((v) => !v)}>
                      {rawView ? '渲染视图' : '查看源码'}
                    </button>
                  </div>
                  {fileLoading && <p className="lw-loading" role="status">正在读取…</p>}
                  {fileError && <p className="lw-error" role="alert">{fileError}</p>}
                  {!fileLoading && fileView && (
                    <div className="pm-file-body">
                      {rawView || !selectedSkillFile.endsWith('.md') ? (
                        <pre className="pm-readonly-pre">{fileView.content}</pre>
                      ) : (
                        <Markdown text={fileView.content} />
                      )}
                    </div>
                  )}
                </section>
              </>
            ) : selectedSpec ? (
              <>
                <div className="pm-detail-head">
                  <div className="pm-detail-title">
                    <h2>{selectedSpec.name}</h2>
                    <div className="pm-detail-kicker">
                      <code>{selectedSpec.path}</code>
                    </div>
                  </div>
                  <button type="button" onClick={() => setRawView((v) => !v)}>
                    {rawView ? '渲染视图' : '查看源码'}
                  </button>
                </div>
                <section className="pm-file-card">
                  {fileLoading && <p className="lw-loading" role="status">正在读取…</p>}
                  {fileError && <p className="lw-error" role="alert">{fileError}</p>}
                  {!fileLoading && fileView && (
                    <div className="pm-file-body">
                      {rawView ? (
                        <pre className="pm-readonly-pre">{fileView.content}</pre>
                      ) : (
                        <Markdown text={fileView.content} />
                      )}
                    </div>
                  )}
                </section>
              </>
            ) : (
              <p className="lw-empty">请从左侧选择 Skill 或规范文件查看。</p>
            )}
          </section>
        </div>
      )}
    </main>
  )
}
