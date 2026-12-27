import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PaperIndex } from '../paper-index/index.mjs'
import { Research } from '../workspace/library/research.mjs'
import { Journal } from '../workspace/notes/journal.mjs'
import { PromptRegistry } from '../workspace/library/prompts.mjs'
import { hash } from '../workspace/library/paper-catalog.mjs'
import {
  extractPapersFromMarkdown,
  mergeAndEnrichPapers,
  registerSurvey,
  resolvePaperUrls,
  surveySessionFor,
} from '../workspace/library/survey.mjs'

test('extractPapersFromMarkdown parses academic URLs, bare arXiv IDs, tables, and deduplicates cleanly', () => {
  const md = `---
type: synthesis
title: Test Survey
---

## 2. Research Evolution｜研究演进

- **RT-2: Vision-Language-Action Models** ([arXiv](https://arxiv.org/abs/2307.15818)) pioneered VLA co-training.
- Same paper referenced again as PDF: https://arxiv.org/pdf/2307.15818v2.pdf and [alphaXiv](https://alphaxiv.org/abs/2307.15818).
- [OpenVLA: An Open-Source VLA Model](https://huggingface.co/papers/2406.09246)
- **Diffusion Policy** (arXiv:2303.04137) introduced action chunk diffusion.

## 3. Research Landscape & Frontier｜研究现状与前沿

| Paper | Venue | Link |
| --- | --- | --- |
| **π0: A Vision-Language-Action Flow Model** | RSS 2025 | [OpenReview](https://openreview.net/forum?id=piZero123) |
| ACL Paper | ACL 2024 | [PDF](https://aclanthology.org/2024.acl-long.1/) |

\`\`\`
https://arxiv.org/abs/9999.99999
\`\`\`

Non-academic link [Homepage](https://example.com/blog) should be ignored.
`
  const extracted = extractPapersFromMarkdown(md)
  assert.equal(extracted.length, 5)

  const rt2 = extracted.find((p) => p.arxivId.startsWith('2307.15818'))
  assert.ok(rt2)
  assert.equal(rt2.title, 'RT-2: Vision-Language-Action Models')
  assert.equal(rt2.pdfUrl, 'https://arxiv.org/pdf/2307.15818.pdf')
  assert.match(rt2.section, /Research Evolution/)

  const openvla = extracted.find((p) => p.arxivId === '2406.09246')
  assert.ok(openvla)
  assert.equal(openvla.title, 'OpenVLA: An Open-Source VLA Model')
  assert.equal(openvla.pdfUrl, 'https://arxiv.org/pdf/2406.09246.pdf')

  const diffPolicy = extracted.find((p) => p.arxivId === '2303.04137')
  assert.ok(diffPolicy)
  assert.equal(diffPolicy.title, 'Diffusion Policy')

  const pi0 = extracted.find((p) => p.url.includes('openreview.net'))
  assert.ok(pi0)
  assert.equal(pi0.title, 'π0: A Vision-Language-Action Flow Model')
  assert.equal(pi0.pdfUrl, 'https://openreview.net/pdf?id=piZero123')
  assert.match(pi0.section, /Research Landscape/)

  const acl = extracted.find((p) => p.url.includes('aclanthology.org'))
  assert.ok(acl)
  assert.equal(acl.pdfUrl, 'https://aclanthology.org/2024.acl-long.1.pdf')
})

test('resolvePaperUrls identifies downloadable targets across arXiv, OpenReview, ACL, and direct PDF', () => {
  const a = resolvePaperUrls({ url: 'https://arxiv.org/html/2501.01234v1' })
  assert.equal(a.paperId, 'arxiv:2501.01234')
  assert.equal(a.downloadable, true)
  assert.equal(a.pdfUrl, 'https://arxiv.org/pdf/2501.01234v1.pdf')

  const o = resolvePaperUrls({ url: 'https://openreview.net/forum?id=abcXYZ' })
  assert.equal(o.downloadable, true)
  assert.equal(o.pdfUrl, 'https://openreview.net/pdf?id=abcXYZ')

  const d = resolvePaperUrls({ doi: '10.1145/123456.789' })
  assert.equal(d.identityKey, 'doi:10.1145/123456.789')
  assert.equal(d.canonicalUrl, 'https://doi.org/10.1145/123456.789')
  assert.equal(d.downloadable, false)
})

test('registerSurvey handles lifecycle, catalog enrichment, one-click download/queue/ensure, agent tool, and exports', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'siling-survey-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(root, 'papers/inbox'), { recursive: true })
  await mkdir(join(root, 'data/processed/documents/arxiv_2401.11111'), { recursive: true })
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })

  await writeFile(join(root, 'docs/RESEARCH_SURVEY_GUIDE.md'), '# Research Landscape Guide\n')
  await writeFile(join(root, 'docs/NOTE_METADATA_SPEC.md'), '# Metadata Spec\n')
  await writeFile(join(root, 'papers/inbox/existing.pdf'), '%PDF-1.4\n%%EOF\n')
  await writeFile(join(root, 'data/processed/documents/arxiv_2401.11111/paper.md'), '# Existing Paper\n')

  const routes = {}
  const tools = {}
  const contexts = {}
  const listeners = new Map()
  const canceled = []
  const agents = new Map()
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    sessions: new Map(),
    sessionQuery: { listSessions: async () => [] },
    agents,
    on(event, fn) {
      const list = listeners.get(event) || []
      list.push(fn)
      listeners.set(event, list)
    },
  }

  const index = new PaperIndex(root)
  const work = new Research(index, mockCtx)
  const existingId = hash('arxiv:2401.11111')
  work.catalog.items.set(existingId, {
    id: existingId,
    key: 'arxiv:2401.11111',
    title: 'Existing Library Paper',
    paperId: 'arxiv:2401.11111',
    urls: ['https://arxiv.org/abs/2401.11111'],
    meta: { year: 2024 },
    tags: ['VLA'],
    managed: [{ note_id: 'note-1', revision: 1, title: 'Existing Library Paper', sources: [], preview: { summary: '已有笔记摘要', structured: true, metadata: {}, highlights: {}, tags: [], missing: [] } }],
    queue: [{ id: 'q1', done: true, primary: [], related: [], noteIds: ['note-1'], date: '2026-12-01' }],
    archive: [],
  })
  work.catalog.expires = Infinity
  work.catalog.fingerprint = 'fp-1'
  // Keep mock catalog stable across refresh(true) while reflecting injected additions
  work.catalog.scan = async () => {}

  const downloadedCalls = []
  const queuedCalls = []
  const notesCalls = []

  const mockDownload = async (_root, input) => {
    downloadedCalls.push(input)
    const pdfPath = join(root, 'papers/inbox/dl-2502.22222.pdf')
    await writeFile(pdfPath, '%PDF-1.4\nmock\n%%EOF\n')
    const newId = hash('arxiv:2502.22222')
    work.catalog.items.set(newId, {
      id: newId,
      key: 'arxiv:2502.22222',
      title: input.title || 'New Frontier Paper',
      paperId: 'arxiv:2502.22222',
      urls: ['https://arxiv.org/abs/2502.22222'],
      meta: {},
      tags: [],
      managed: [],
      queue: [{ id: 'q2', done: false, primary: [{ label: 'PDF', url: 'https://arxiv.org/abs/2502.22222', file: '' }], related: [], noteIds: [], date: '2026-12-05' }],
      archive: [{ id: 'a2', source: 'data/output/readings/a2/reading.md', pdfPath, markdownPath: '', date: '2026-12-05', axes: {} }],
    })
    work.catalog.fingerprint = 'fp-2'
    return {
      paperId: 'arxiv:2502.22222',
      title: input.title || 'New Frontier Paper',
      url: 'https://arxiv.org/abs/2502.22222',
      pdfUrl: 'https://arxiv.org/pdf/2502.22222.pdf',
      pdfPath,
      relPdfPath: 'papers/inbox/dl-2502.22222.pdf',
      sha256: 'deadbeef',
      sizeBytes: 20,
      reused: false,
      ingested: true,
      processed: true,
      markdownPath: '',
      processError: '',
    }
  }

  const mockQueue = async (_root, input) => {
    queuedCalls.push(input)
    const key = input.url?.includes('2503.33333') ? 'arxiv:2503.33333' : 'arxiv:2502.22222'
    const cid = hash(key)
    if (!work.catalog.items.has(cid)) {
      work.catalog.items.set(cid, {
        id: cid,
        key,
        title: input.title,
        paperId: key,
        urls: [input.url],
        meta: {},
        tags: [],
        managed: [],
        queue: [{ id: 'q3', done: false, primary: [{ label: input.title, url: input.url, file: '' }], related: [], noteIds: [], date: '2026-12-05' }],
        archive: [],
      })
      work.catalog.fingerprint = 'fp-3'
    }
    return { id: 'q-added', title: input.title, status: '已整理' }
  }

  const mockNotesCli = async (_root, args, _storage, payload) => {
    notesCalls.push({ args, payload })
    const rev = notesCalls.length
    return { note: { note_id: 'note-survey-1', revision: rev }, view_error: null }
  }

  const embodiedJournal = new Journal(root, { folder: '具身学习日志' })
  const generalNotes = new Journal(root, { folder: '普通笔记' })
  const prompts = new PromptRegistry(root, { codexSkillsDir: '' })

  registerSurvey(mockCtx, index, (s) => s?.cwd === root, () => {}, prompts, {
    work,
    journals: { journal: embodiedJournal, notes: generalNotes },
    downloadPaper: mockDownload,
    queueCommand: mockQueue,
    notesCli: mockNotesCli,
  })

  const post = async (op, body = {}) => {
    const res = await routes['/api/siling.survey'].fetch(
      new Request('http://local/api/siling.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'browser', op, ...body }),
      }),
    )
    return { status: res.status, data: await res.json() }
  }

  // 1. Create survey & list
  const created = await post('create', {
    title: 'VLA World Models 深度调研',
    topic: 'VLA + World Models',
    focus: '比较隐式世界模型与显式视频预测世界模型',
    scope: 'hybrid',
    cutoffDate: '2026-12-05',
  })
  assert.equal(created.status, 200)
  const surveyId = created.data.survey.id
  const sid = surveySessionFor(surveyId)
  agents.set(sid, { cancel: (c) => canceled.push(c) })

  const listed = await post('list')
  assert.equal(listed.data.items.length, 1)
  assert.equal(listed.data.items[0].title, 'VLA World Models 深度调研')

  // 2. Begin survey run & cancel guard
  const run1 = await post('begin', { id: surveyId })
  assert.equal(run1.status, 200)
  assert.ok(run1.data.run)
  assert.match(run1.data.instruction, /Research Landscape & Open Problems Report/)
  assert.equal((await post('begin', { id: surveyId })).status, 400) // concurrent run blocked

  const stop1 = await post('cancel', { id: surveyId, run: run1.data.run })
  assert.equal(stop1.data.canceled, true)
  assert.deepEqual(canceled, [{ kind: 'user' }])

  // 3. Start second run and publish via siling_survey Agent tool
  const run2 = await post('begin', { id: surveyId })
  const agentExec = (args) =>
    tools.siling_survey.execute(args, { agent: { session: { id: sid, cwd: root } } }).then(JSON.parse)

  const skillRes = await agentExec({ op: 'skill' })
  assert.match(skillRes.guide, /Research Landscape Guide/)
  assert.match(skillRes.metadataSpec, /Metadata Spec/)

  const catRes = await agentExec({ op: 'catalog', query: 'Existing' })
  assert.equal(catRes.total, 1)
  assert.equal(catRes.items[0].paperId, 'arxiv:2401.11111')

  const reportMarkdown = `---
type: synthesis
title: "VLA World Models 深度调研"
tags: [VLA, WorldModel]
topics: [具身智能]
retrieval_summary: "系统梳理 VLA 与世界模型融合的发展脉络、技术范式、核心瓶颈与开放问题。"
---

## 1. Executive Summary

综述测试。

## 2. Research Evolution｜研究演进

- **Existing Library Paper** ([arXiv](https://arxiv.org/abs/2401.11111)) 已在本地库中。
- **New Frontier Paper** ([arXiv](https://arxiv.org/abs/2502.22222)) 提出新型世界模型。
- **Unqueued Paper** ([arXiv](https://arxiv.org/abs/2503.33333)) 仅链接待读测试。
`
  const pubRes = await agentExec({
    op: 'publish',
    run: run2.data.run,
    body: reportMarkdown,
    papers: [
      {
        title: 'Existing Library Paper',
        url: 'https://arxiv.org/abs/2401.11111',
        role: '经典奠基',
        whyMatters: '奠定基础范式',
      },
      {
        title: 'New Frontier Paper',
        url: 'https://arxiv.org/abs/2502.22222',
        role: '近期前沿',
        whyMatters: '最新世界模型方法',
      },
    ],
  })
  assert.equal(pubRes.ok, true)
  assert.equal(pubRes.paperCount, 3)

  // 4. Verify real-time catalog enrichment
  const detail = await post('detail', { id: surveyId })
  assert.equal(detail.data.papers.length, 3)
  const p1 = detail.data.papers.find((p) => p.paperId === 'arxiv:2401.11111')
  assert.equal(p1.inCatalog, true)
  assert.equal(p1.hasNote, true)
  assert.equal(p1.hasMarkdown, true)
  assert.equal(p1.role, '经典奠基')

  const p2 = detail.data.papers.find((p) => p.paperId === 'arxiv:2502.22222')
  assert.equal(p2.inCatalog, false)
  assert.equal(p2.downloadable, true)

  // Unchanged stamp returns unchanged: true
  const unchangedRes = await post('detail', { id: surveyId, stamp: detail.data.stamp })
  assert.equal(unchangedRes.data.unchanged, true)

  // 5. One-click download paper + queue paper + ensurePaper
  const dlRes = await post('downloadPaper', { paper: p2 })
  assert.equal(dlRes.status, 200)
  assert.equal(dlRes.data.processed, true)
  assert.ok(dlRes.data.catalogId)
  assert.equal(downloadedCalls.length, 1)
  assert.equal(queuedCalls.length, 1)

  const p3 = detail.data.papers.find((p) => p.paperId === 'arxiv:2503.33333')
  const ensureRes = await post('ensurePaper', { paper: p3, downloadIfPossible: false })
  assert.equal(ensureRes.status, 200)
  assert.ok(ensureRes.data.catalogId)
  assert.equal(ensureRes.data.downloaded, false)

  // Re-fetch detail shows updated catalog statuses
  const detailAfter = await post('detail', { id: surveyId })
  assert.equal(detailAfter.data.stats.inCatalog, 3)
  assert.equal(detailAfter.data.papers.find((p) => p.paperId === 'arxiv:2502.22222').hasPdf, true)

  // 6. Export to Library notes CLI (synthesis) and to 具身学习日志 / 普通笔记
  const expNote = await post('exportNote', { id: surveyId })
  assert.equal(expNote.status, 200)
  assert.equal(expNote.data.noteId, 'note-survey-1')
  assert.equal(notesCalls[0].payload.type, 'synthesis')

  const expJournal = await post('exportJournal', { id: surveyId, target: 'journal' })
  assert.equal(expJournal.status, 200)
  assert.match(expJournal.data.docId, /^专题笔记\//)
  const exportedContent = await readFile(join(root, '具身学习日志', expJournal.data.docId), 'utf8')
  assert.match(exportedContent, /Research Evolution/)

  const expNotes = await post('exportJournal', { id: surveyId, target: 'notes' })
  assert.equal(expNotes.status, 200)
  assert.match(expNotes.data.docId, /^专题笔记\//)

  // 7. Manual save with optimistic rev check + soft delete to .trash/
  const staleSave = await post('save', { id: surveyId, rev: 1, body: 'stale' })
  assert.equal(staleSave.status, 400)

  const fresh = await post('detail', { id: surveyId })
  const savedEdit = await post('save', {
    id: surveyId,
    rev: fresh.data.survey.rev,
    body: reportMarkdown + '\n- Extra [Paper4](https://arxiv.org/abs/2504.44444)\n',
  })
  assert.equal(savedEdit.status, 200)
  assert.equal(savedEdit.data.papers.length, 4)

  const deleted = await post('delete', { id: surveyId })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.data.trashed, true)
  assert.equal((await post('list')).data.items.length, 0)
  assert.ok((await stat(join(root, 'data/user/surveys/.trash'))).isDirectory())
})

test('mergeAndEnrichPapers works cleanly without catalog', async () => {
  const papers = await mergeAndEnrichPapers(
    [{ title: 'Demo', arxivId: '2505.00001', role: 'Benchmark' }],
    'See [Other](https://arxiv.org/abs/2505.00002)',
    null,
  )
  assert.equal(papers.length, 2)
  assert.equal(papers[0].inCatalog, false)
  assert.equal(papers[0].downloadable, true)
})

test('registerSurvey supports chat-centered flow: draft context, create tool, via=chat bridge instruction injection & cleanup', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'siling-survey-chat-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'docs'), { recursive: true })
  await writeFile(join(root, 'docs/RESEARCH_SURVEY_GUIDE.md'), '# Guide\n')

  const routes = {}
  const tools = {}
  const contexts = {}
  const hubEvents = []
  const mockCtx = {
    agentHub: { notifyWorkspaceUpdated: (ev) => hubEvents.push(ev) },
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    sessions: new Map(),
    sessionQuery: { listSessions: async () => [] },
    agents: new Map(),
    on() {},
  }
  const prompts = new PromptRegistry(root, { codexSkillsDir: '' })
  const surveyMod = registerSurvey(mockCtx, new PaperIndex(root), (s) => s?.cwd === root, () => {}, prompts)

  // 1. Draft session context (both DSH siling:survey & external getBridgeContext)
  const draftSid = 'library-survey-new-11111111-2222-3333-4444-555555555555'
  const dshDraftCtx = contexts['siling:survey'].text({ agent: { session: { id: draftSid, cwd: root } } })
  assert.match(dshDraftCtx, /siling_survey\(op: "create"/)

  const bridgeDraftCtx = await surveyMod.getBridgeContext({ entityId: '', sessionId: draftSid })
  assert.match(bridgeDraftCtx.promptGuide, /survey\.create/)

  // 2. Agent creates survey directly from draft session
  const createdByTool = JSON.parse(
    await tools.siling_survey.execute(
      { op: 'create', topic: 'Full-duplex RL for CUA', focus: 'Compare duplex RL in CUA' },
      { agent: { session: { id: draftSid, cwd: root } } },
    ),
  )
  assert.equal(createdByTool.ok, true)
  const surveyId = createdByTool.surveyId
  assert.ok(hubEvents.some((e) => e.action === 'survey.create' && e.entityId === surveyId))

  // 3. Begin via unified chat injects active survey.report instruction into getBridgeContext & siling:survey
  const beginRes = await routes['/api/siling.survey'].fetch(
    new Request('http://local/api/siling.survey', {
      method: 'POST',
      body: JSON.stringify({ session: 'browser', op: 'begin', id: surveyId, via: 'chat' }),
    }),
  )
  assert.equal(beginRes.status, 200)
  const begun = await beginRes.json()
  assert.match(begun.prompt, /^深度调研 · /)

  const bridgeActive = await surveyMod.getBridgeContext({ entityId: surveyId, sessionId: surveySessionFor(surveyId) })
  assert.match(bridgeActive.promptGuide, new RegExp(begun.run))
  assert.match(bridgeActive.summaryText, /"activeRun"/)

  const dshActive = contexts['siling:survey'].text({
    agent: { session: { id: surveySessionFor(surveyId), cwd: root } },
  })
  assert.match(dshActive, new RegExp(begun.run))

  // 4. Publish clears active task instruction from getBridgeContext
  await surveyMod.executeAction(
    { op: 'publish', surveyId, run: begun.run, body: '# Report\n\nDone.' },
    { sessionId: draftSid },
  )
  const bridgeAfter = await surveyMod.getBridgeContext({ entityId: surveyId, sessionId: surveySessionFor(surveyId) })
  assert.doesNotMatch(bridgeAfter.promptGuide, new RegExp(begun.run))
  assert.doesNotMatch(bridgeAfter.summaryText, /"activeRun"/)

  // 5. Force re-run works even if previous task remained running (e.g. retry after stale state)
  const runA = await (
    await routes['/api/siling.survey'].fetch(
      new Request('http://local/api/siling.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'browser', op: 'begin', id: surveyId, via: 'chat' }),
      }),
    )
  ).json()
  assert.ok(runA.run)
  const runBRes = await routes['/api/siling.survey'].fetch(
    new Request('http://local/api/siling.survey', {
      method: 'POST',
      body: JSON.stringify({ session: 'browser', op: 'begin', id: surveyId, via: 'chat', force: true }),
    }),
  )
  assert.equal(runBRes.status, 200)
  const runB = await runBRes.json()
  assert.notEqual(runB.run, runA.run)
})
