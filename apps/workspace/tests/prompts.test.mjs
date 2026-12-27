import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PaperIndex } from '../paper-index/index.mjs'
import { PromptRegistry, registerPrompts } from '../workspace/library/prompts.mjs'
import { Research, registerResearch } from '../workspace/library/research.mjs'
import { registerJournal } from '../workspace/notes/journal-host.mjs'
import { registerQueue } from '../workspace/library/queue.mjs'
import { registerNews } from '../workspace/library/news.mjs'
import { registerSurvey, surveySessionFor } from '../workspace/library/survey.mjs'
import { prepareSearchCatalog, runStructuredSearch } from '../workspace/library/catalog-search-engine.mjs'
import { hash } from '../workspace/library/paper-catalog.mjs'

async function createPromptFixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'siling-prompts-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  const codexSkills = join(base, 'codex-skills')
  await mkdir(join(root, 'skills/paper-reading'), { recursive: true })
  await mkdir(join(root, 'skills/research-library'), { recursive: true })
  await mkdir(join(root, 'skills/source-to-markdown'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(codexSkills, 'custom-external-skill'), { recursive: true })

  await writeFile(
    join(root, 'skills/paper-reading/SKILL.md'),
    '---\nname: paper-reading\ndescription: 深入理解论文、生成分层精读笔记与跨论文比较\n---\n# Paper Reading\n',
  )
  await writeFile(
    join(root, 'skills/research-library/SKILL.md'),
    '---\nname: research-library\ndescription: 本地文献库职责与路由中心\n---\n# Research Library\n',
  )
  await writeFile(
    join(root, 'skills/source-to-markdown/SKILL.md'),
    '---\nname: source-to-markdown\ndescription: 整理资料并生成带统一 YAML 元信息的 Markdown\n---\n# Source to Markdown\n',
  )
  await writeFile(
    join(root, 'docs/PAPER_READING_GUIDE.md'),
    '# 论文深度导读指南（科研人员视角）\n\n## 1. First Impression：快速建立直觉\n',
  )
  await writeFile(
    join(root, 'docs/PAPER_NOTE_GUIDE.md'),
    '# 论文精读与跨论文比较笔记规范\n\n## Layer 1 — First Impression\n仅输出八项。\n\n## Layer 2 — Full Research Note\n完整笔记规范。\n',
  )
  await writeFile(
    join(root, 'docs/PAPER_NOTE_TEMPLATE.md'),
    '---\ntype: paper\ntitle: null\n---\n\n## 1. First Impression\n\n**Problem**\n\n**Research Takeaway**\n\n## 2. Key Insights\n',
  )
  await writeFile(
    join(root, 'docs/NOTE_METADATA_SPEC.md'),
    '# 统一 Markdown 笔记格式与元信息规范\n',
  )
  await writeFile(
    join(root, 'docs/RESEARCH_SURVEY_GUIDE.md'),
    '# Research Landscape & Open Problems Report\n',
  )
  await writeFile(join(root, 'AGENTS.md'), '# AGENTS.md\n')

  // Symlink repo skills into codex skills dir to test deduplication, plus add one unrelated external skill.
  await symlink(join(root, 'skills/paper-reading'), join(codexSkills, 'paper-reading'))
  await symlink(join(root, 'skills/research-library'), join(codexSkills, 'research-library'))
  await symlink(join(root, 'skills/source-to-markdown'), join(codexSkills, 'source-to-markdown'))
  await writeFile(
    join(codexSkills, 'custom-external-skill/SKILL.md'),
    '---\nname: custom-external-skill\ndescription: 外部独立测试技能\n---\n# External Skill\n',
  )

  return { base, root, codexSkills }
}

test('PromptRegistry persists overrides, exposes injection maps, handles legacy aliases, and discovers/reads skills safely', async (t) => {
  const { root, codexSkills } = await createPromptFixture(t)
  const registry = new PromptRegistry(root, { codexSkillsDir: codexSkills })

  const routes = {}
  registerPrompts(
    { connection: { fetch: { register: (r) => { routes[r.path] = r } } } },
    registry,
    (s) => assert.equal(s, 'ok-session'),
  )
  const api = async (op, body = {}) => {
    const res = await routes['/api/siling.prompts'].fetch(
      new Request('http://local/api/siling.prompts', {
        method: 'POST',
        body: JSON.stringify({ session: 'ok-session', op, ...body }),
      }),
    )
    return { status: res.status, data: await res.json() }
  }

  const initial = await api('list')
  assert.equal(initial.status, 200)
  assert.equal(initial.data.stats.totalSlots, 20)
  assert.equal(initial.data.stats.editableSlots, 20)
  assert.equal(initial.data.stats.readonlySlots, 0)
  assert.equal(initial.data.stats.totalInjections, 22)
  assert.equal(initial.data.stats.customizedSlots, 0)
  assert.deepEqual(initial.data.migrationWarnings, [])

  // Every Prompt slot must map cleanly onto one of the 8 visual workspace screens with full pipeline metadata.
  assert.equal(initial.data.screens.length, 8)
  const screenById = new Map(initial.data.screens.map((sc) => [sc.id, sc]))
  const coveredInScreens = initial.data.screens.flatMap((sc) => sc.slots)
  assert.equal(coveredInScreens.length, 20)
  assert.equal(new Set(coveredInScreens).size, 20)
  for (const slot of initial.data.slots) {
    assert.ok(slot.visual, `Missing visual metadata on ${slot.id}`)
    assert.ok(screenById.has(slot.visual.screen), `Unknown screen ${slot.visual.screen} on ${slot.id}`)
    assert.ok(screenById.get(slot.visual.screen).slots.includes(slot.id), `${slot.id} not listed in screen ${slot.visual.screen}`)
    assert.ok(slot.visual.triggerLabel && slot.visual.triggerLocation && slot.visual.channelHuman && slot.visual.outputTarget)
    assert.ok(Array.isArray(slot.visual.assembly) && slot.visual.assembly.length >= 2)
    assert.ok(slot.visual.navigateTo && slot.visual.navigateTo.section)
  }

  // Global specs must never duplicate files that already live inside skills/.
  assert.equal(initial.data.specs.length, 9)
  for (const spec of initial.data.specs) {
    assert.ok(!spec.path.startsWith('skills/'), `Spec ${spec.id} duplicates a skill file: ${spec.path}`)
  }

  // Survey report & First Impression slots delegate detailed structures to SSOT guides via tool skill loading.
  const surveySlot = initial.data.slots.find((s) => s.id === 'survey.report')
  assert.match(surveySlot.defaultPrompt, /siling_survey\(op: "skill"\)/)
  assert.match(surveySlot.defaultPrompt, /docs\/RESEARCH_SURVEY_GUIDE\.md/)

  const impressionSlot = initial.data.slots.find((s) => s.id === 'paper.impression')
  assert.match(impressionSlot.defaultPrompt, /siling_research\(op: "skill", kind: "impression"\)/)
  assert.match(impressionSlot.defaultPrompt, /docs\/PAPER_NOTE_GUIDE\.md/)

  // Repo skills linked into codexSkillsDir should be deduplicated and marked codexLinked=true;
  // paper-reading absorbs former paper-reading-note references.
  assert.equal(initial.data.skills.length, 3)
  assert.equal(initial.data.stats.repoSkills, 3)
  assert.equal(initial.data.stats.externalSkills, 0)
  const pr = initial.data.skills.find((s) => s.name === 'paper-reading')
  assert.equal(pr.origin, 'repo')
  assert.equal(pr.codexLinked, true)
  assert.ok(pr.usedBy.some((u) => u.promptId === 'paper.deep'))
  assert.ok(pr.usedBy.some((u) => u.promptId === 'paper.note'))
  assert.ok(pr.usedBy.some((u) => u.promptId === 'paper.comparisonNote'))
  assert.ok(pr.usedBy.some((u) => u.promptId === 'paper.impression'))
  const rl = initial.data.skills.find((s) => s.name === 'research-library')
  assert.equal(rl.origin, 'repo')
  assert.equal(rl.codexLinked, true)
  assert.ok(rl.usedBy.some((u) => u.promptId === 'paper.verify'))
  assert.ok(rl.usedBy.some((u) => u.promptId === 'paper.session'))
  const stm = initial.data.skills.find((s) => s.name === 'source-to-markdown')
  assert.equal(stm.origin, 'repo')
  assert.equal(stm.codexLinked, true)
  assert.ok(stm.usedBy.some((u) => u.promptId === 'journal.metadata'))
  assert.ok(stm.usedBy.some((u) => u.promptId === 'notes.chat'))
  assert.equal(initial.data.skills.find((s) => s.name === 'custom-external-skill'), undefined)
  const allSkills = await registry.discoverSkills({ includeUnrelatedExternal: true })
  assert.equal(allSkills.find((s) => s.name === 'custom-external-skill')?.origin, 'codex')

  // Save custom override and verify atomic persistence on disk.
  const saved = await api('save', { id: 'paper.impression', text: '自定义 First Impression 指令' })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.stats.customizedSlots, 1)
  const disk = JSON.parse(await readFile(join(root, 'data/user/prompts/overrides.json'), 'utf8'))
  assert.equal(disk.prompts['paper.impression'].text, '自定义 First Impression 指令')
  assert.equal(await registry.getText('paper.impression'), '自定义 First Impression 指令')

  // Reject unknown/removed legacy slots or empty prompt text on save.
  assert.equal((await api('save', { id: 'unknown.slot', text: 'hack' })).status, 400)
  assert.equal((await api('save', { id: 'journal.chat', text: 'legacy' })).status, 400)
  assert.equal((await api('save', { id: 'paper.chatRead', text: 'legacy' })).status, 400)
  assert.equal((await api('save', { id: 'backend.paper_analysis', text: 'hack' })).status, 400)
  assert.equal((await api('save', { id: 'paper.impression', text: '   ' })).status, 400)

  // Legacy aliases resolve cleanly for read callers without duplicating default bodies.
  assert.equal(await registry.getText('journal.chat'), await registry.getText('notes.chat'))
  assert.equal(await registry.getText('paper.chatRead'), await registry.getText('paper.deep'))

  // Existing user override under legacy key is preserved non-destructively and conflicts are reported.
  await writeFile(
    join(root, 'data/user/prompts/overrides.json'),
    JSON.stringify({
      schema: 'siling.prompts.v1',
      prompts: {
        'journal.chat': { text: 'USER_LEGACY_JOURNAL_OVERRIDE', updatedAt: '2026-12-06T00:00:00.000Z' },
      },
    }),
  )
  registry.cacheStamp = ''
  assert.equal(await registry.getText('notes.chat'), 'USER_LEGACY_JOURNAL_OVERRIDE')
  assert.equal(await registry.getText('journal.chat'), 'USER_LEGACY_JOURNAL_OVERRIDE')
  const migratedSnap = await api('list')
  assert.equal(migratedSnap.data.slots.find((s) => s.id === 'notes.chat').migratedFrom, 'journal.chat')
  assert.equal(migratedSnap.data.migrationWarnings.length, 0)

  await writeFile(
    join(root, 'data/user/prompts/overrides.json'),
    JSON.stringify({
      schema: 'siling.prompts.v1',
      prompts: {
        'journal.chat': { text: 'LEGACY_CONFLICT_A', updatedAt: '2026-12-06T00:00:00.000Z' },
        'notes.chat': { text: 'CANONICAL_CONFLICT_B', updatedAt: '2026-12-07T00:00:00.000Z' },
      },
    }),
  )
  registry.cacheStamp = ''
  const conflictSnap = await api('list')
  assert.equal(conflictSnap.data.slots.find((s) => s.id === 'notes.chat').activePrompt, 'CANONICAL_CONFLICT_B')
  assert.equal(conflictSnap.data.migrationWarnings.length, 1)
  assert.equal(conflictSnap.data.migrationWarnings[0].legacyId, 'journal.chat')

  // Read skill & spec files safely and refuse path traversal.
  const readingSkillDoc = await api('readFile', { kind: 'skill', skillId: pr.id, filePath: 'SKILL.md' })
  assert.equal(readingSkillDoc.status, 200)
  assert.match(readingSkillDoc.data.content, /# Paper Reading/)
  const readingSpecDoc = await api('readFile', { kind: 'spec', filePath: 'spec:paper-reading' })
  assert.equal(readingSpecDoc.status, 200)
  assert.match(readingSpecDoc.data.content, /First Impression：快速建立直觉/)
  const noteSpecDoc = await api('readFile', { kind: 'spec', filePath: 'spec:paper-note' })
  assert.equal(noteSpecDoc.status, 200)
  assert.match(noteSpecDoc.data.content, /Layer 1 — First Impression/)
  const templateSpecDoc = await api('readFile', { kind: 'spec', filePath: 'spec:paper-note-template' })
  assert.equal(templateSpecDoc.status, 200)
  assert.match(templateSpecDoc.data.content, /type: paper/)
  const specDoc = await api('readFile', { kind: 'spec', filePath: 'spec:note-metadata' })
  assert.equal(specDoc.status, 200)
  assert.match(specDoc.data.content, /统一 Markdown 笔记格式与元信息规范/)
  const surveySpecDoc = await api('readFile', { kind: 'spec', filePath: 'spec:research-survey' })
  assert.equal(surveySpecDoc.status, 200)
  assert.match(surveySpecDoc.data.content, /Research Landscape & Open Problems Report/)
  assert.equal((await api('readFile', { kind: 'skill', skillId: rl.id, filePath: '../../AGENTS.md' })).status, 400)

  // Reset returns slot to default and clears legacy alias overrides for that slot.
  const reset = await api('reset', { id: 'notes.chat' })
  assert.equal(reset.status, 200)
  assert.equal(reset.data.migrationWarnings.length, 0)
  const resetImp = await api('reset', { id: 'paper.impression' })
  assert.equal(resetImp.data.stats.customizedSlots, 0)
  assert.equal(await registry.getText('paper.impression'), impressionSlot.defaultPrompt)
})

test('Prompt overrides inject live into research, shared journal/notes, queue, search, survey, and news contexts', async (t) => {
  const { root, codexSkills } = await createPromptFixture(t)
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await writeFile(join(root, '具身学习日志/专题笔记/测试专题.md'), '这是一篇用于测试动态系统提示注入的专题笔记。')
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await writeFile(join(root, '普通笔记/专题笔记/测试笔记.md'), '这是一篇用于测试普通笔记动态提示注入的笔记。')

  const registry = new PromptRegistry(root, { codexSkillsDir: codexSkills })
  await registry.saveOverride('paper.impression', 'LIVE_IMPRESSION_PROMPT')
  await registry.saveOverride('paper.deep', 'LIVE_DEEP_PROMPT')
  await registry.saveOverride('paper.session', 'LIVE_PAPER_SESSION')
  await registry.saveOverride('journal.metadata', 'LIVE_JOURNAL_META_SYSTEM')
  await registry.saveOverride('notes.chat', 'LIVE_SHARED_NOTES_CHAT')
  await registry.saveOverride('queue.organize', 'LIVE_QUEUE_ORGANIZE')
  await registry.saveOverride('catalog.search', 'LIVE_CATALOG_SEARCH')
  await registry.saveOverride('news.chat', 'LIVE_NEWS_CHAT')
  await registry.saveOverride('survey.report', 'LIVE_SURVEY_REPORT')
  await registry.saveOverride('survey.chat', 'LIVE_SURVEY_CHAT')

  const contexts = {}
  const routes = {}
  let capturedSystemPrompt = ''
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: () => {} },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'm1' }) },
    llm: {
      async *stream(opts) {
        capturedSystemPrompt = opts.system
        const json = JSON.stringify({
          type: 'topic',
          retrieval_summary: '测试摘要',
          retrieval_keywords: ['测试词'],
          tags: ['test'],
          topics: ['测试'],
          research_problems: ['测试问题'],
          entities: [],
          retrieval_questions: ['测试什么？'],
        })
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }

  const papers = new PaperIndex(root)
  const belongs = (s) => s?.cwd === root
  const scope = () => {}

  registerResearch(mockCtx, papers, belongs, scope, registry)
  registerJournal(mockCtx, papers, belongs, scope, { prompts: registry })
  registerJournal(mockCtx, papers, belongs, scope, {
    folder: '普通笔记',
    label: '普通笔记',
    apiPath: '/api/siling.notes',
    assetPath: '/api/siling.notes-asset',
    sessionPrefix: 'siling-notes-',
    contextName: 'siling:notes',
    contextOrder: 128,
    toolName: 'siling_notes',
    chatPromptId: 'notes.chat',
    prompts: registry,
  })
  registerQueue(mockCtx, papers, belongs, registry)
  registerNews(mockCtx, papers, belongs, scope, registry)
  registerSurvey(mockCtx, papers, belongs, scope, registry)

  // 1. Research: live begin instruction + shared paper.deep chatPrompt + progressive skill loading
  const work = new Research(papers, mockCtx, registry)
  const pid = hash('arxiv:2611.99999')
  work.catalog.items.set(pid, {
    id: pid, title: 'Demo Paper', paperId: 'arxiv:2611.99999', urls: [], meta: {}, tags: [], managed: [], queue: [], archive: [],
  })
  work.catalog.expires = Infinity
  const detail = await work.apply({ paper: pid, op: 'detail' })
  assert.equal(detail.chatPrompts.read, 'LIVE_DEEP_PROMPT')
  const begun = await work.apply({ paper: pid, op: 'begin', kind: 'impression' })
  assert.match(begun.instruction, /^LIVE_IMPRESSION_PROMPT/)
  assert.doesNotMatch(begun.instruction, /\bsiling_research\b/)
  assert.match(begun.instruction, /无需拉取 discussion\/note\/preview/)

  const noteSkill = await work.skill('note')
  assert.equal(noteSkill.name, 'paper-reading')
  assert.match(noteSkill.body, /# Paper Reading/)
  assert.match(noteSkill.prompt, /Layer 1 — First Impression/)
  assert.match(noteSkill.readingPrompt, /First Impression：快速建立直觉/)
  assert.match(noteSkill.template, /type: paper/)
  assert.match(noteSkill.spec, /统一 Markdown 笔记格式与元信息规范/)
  assert.equal(noteSkill.requiredChecks.length, 3)

  const deepSkill = await work.skill('deep')
  assert.equal(deepSkill.name, 'paper-reading')
  assert.match(deepSkill.prompt, /First Impression：快速建立直觉/)
  assert.equal(deepSkill.template, '')
  assert.equal(deepSkill.spec, '')

  const cmpSkill = await work.skill('comparisonNote')
  assert.equal(cmpSkill.name, 'paper-reading')
  assert.match(cmpSkill.template, /type: synthesis/)
  assert.match(cmpSkill.spec, /统一 Markdown 笔记格式与元信息规范/)

  const impSkill = await work.skill('impression')
  assert.equal(impSkill.name, 'paper-reading')
  assert.equal(impSkill.body, '')
  assert.match(impSkill.prompt, /Layer 1 — First Impression/)
  assert.ok(!impSkill.prompt.includes('Layer 2'))
  assert.match(impSkill.template, /First Impression/)
  assert.ok(!impSkill.template.includes('Key Insights'))
  assert.equal(impSkill.spec, '')

  const insightSkill = await work.skill('insight')
  assert.equal(insightSkill.name, 'paper-reading')
  assert.match(insightSkill.prompt, /Layer 1 — First Impression/)
  assert.equal(insightSkill.template, '')
  assert.equal(insightSkill.spec, '')

  const verifySkill = await work.skill('verify')
  assert.equal(verifySkill.name, 'research-library')
  assert.match(verifySkill.body, /Research Library/)
  assert.equal(verifySkill.template, '')
  assert.equal(verifySkill.spec, '')

  const paperSessionText = contexts['siling:paper'].text({
    agent: { session: { id: 'siling-paper-' + pid, cwd: root } },
  })
  assert.match(paperSessionText, /LIVE_PAPER_SESSION/)

  // 2. Shared notes.chat prompt injects session-specific label & tool name for journal vs notes without mixing tools
  const jChat = 'siling-journal-' + crypto.randomUUID()
  await routes['/api/siling.journal'].fetch(
    new Request('http://local/api/siling.journal', {
      method: 'POST',
      body: JSON.stringify({ session: 'b', chat: jChat, op: 'context', id: '专题笔记/测试专题.md' }),
    }),
  )
  const journalCtxText = contexts['siling:journal'].text({ agent: { session: { id: jChat, cwd: root } } })
  assert.match(journalCtxText, /当前文档类别：具身学习日志；当前笔记工具：siling_journal/)
  assert.match(journalCtxText, /LIVE_SHARED_NOTES_CHAT/)
  assert.ok(!journalCtxText.includes('siling_notes'))

  const genRes = await (
    await routes['/api/siling.journal'].fetch(
      new Request('http://local/api/siling.journal', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', chat: jChat, op: 'generateMeta', id: '专题笔记/测试专题.md', force: true }),
      }),
    )
  ).json()
  assert.equal(genRes.fallback, false)
  assert.equal(capturedSystemPrompt, 'LIVE_JOURNAL_META_SYSTEM')

  const nChat = 'siling-notes-' + crypto.randomUUID()
  await routes['/api/siling.notes'].fetch(
    new Request('http://local/api/siling.notes', {
      method: 'POST',
      body: JSON.stringify({ session: 'b', chat: nChat, op: 'context', id: '专题笔记/测试笔记.md' }),
    }),
  )
  const notesCtxText = contexts['siling:notes'].text({ agent: { session: { id: nChat, cwd: root } } })
  assert.match(notesCtxText, /当前文档类别：普通笔记；当前笔记工具：siling_notes/)
  assert.match(notesCtxText, /LIVE_SHARED_NOTES_CHAT/)
  assert.ok(!notesCtxText.includes('siling_journal'))

  // 3. Queue organize context
  const qChat = 'siling-organize-' + crypto.randomUUID()
  assert.match(
    contexts['siling:reading-intake'].text({ agent: { session: { id: qChat, cwd: root } } }),
    /^LIVE_QUEUE_ORGANIZE/,
  )

  // 4. Survey report and chat context overrides
  const createdSurvey = await (
    await routes['/api/siling.survey'].fetch(
      new Request('http://local/api/siling.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', op: 'create', title: '测试领域调研', topic: 'VLA' }),
      }),
    )
  ).json()
  const sid = surveySessionFor(createdSurvey.survey.id)
  const begunSurvey = await (
    await routes['/api/siling.survey'].fetch(
      new Request('http://local/api/siling.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', op: 'begin', id: createdSurvey.survey.id }),
      }),
    )
  ).json()
  assert.match(begunSurvey.instruction, /^LIVE_SURVEY_REPORT/)
  const surveyContextText = contexts['siling:survey'].text({ agent: { session: { id: sid, cwd: root } } })
  assert.match(surveyContextText, /LIVE_SURVEY_CHAT/)
  assert.match(surveyContextText, /LIVE_SURVEY_REPORT/)

  // 5. Direct structured search always injects default or custom catalog.search criteria into compact/coarse/fine
  const prepared = prepareSearchCatalog([
    { id: 'p-1', title: 'Action Chunking', tags: ['VLA'], summary: 'Predict action chunks', status: '已读', noteCount: 1 },
  ])
  const seenSystems = []
  await runStructuredSearch({
    prepared,
    query: 'action chunking',
    strategy: 'compact',
    callModel: async ({ system }) => {
      seenSystems.push(system)
      return { text: '{"matches":[{"id":"p1","reason":"直接讨论动作分块机制"}]}', model: 'mock' }
    },
  })
  assert.match(seenSystems[0], /判断论文是否真正回答查询中的研究问题/)
  await runStructuredSearch({
    prepared,
    query: 'action chunking',
    strategy: 'hierarchical',
    customPrompt: '优先选择有真机消融的论文',
    callModel: async ({ system }) => {
      seenSystems.push(system)
      if (system.includes('shortlist')) return { text: '{"shortlist":["p1"]}', model: 'mock' }
      return { text: '{"matches":[{"id":"p1","reason":"包含真机动作分块实验"}]}', model: 'mock' }
    },
  })
  assert.match(seenSystems[1], /优先选择有真机消融的论文/)
  assert.match(seenSystems[2], /优先选择有真机消融的论文/)
})
