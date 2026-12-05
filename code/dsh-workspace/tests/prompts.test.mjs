import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PaperIndex } from '../paper-index/index.mjs'
import { PromptRegistry, registerPrompts } from '../workspace/prompts.mjs'
import { Research, registerResearch } from '../workspace/research.mjs'
import { registerJournal } from '../workspace/journal-host.mjs'
import { registerQueue } from '../workspace/queue.mjs'
import { registerNews } from '../workspace/news.mjs'
import { registerSurvey, surveySessionFor } from '../workspace/survey.mjs'
import { hash } from '../workspace/paper-catalog.mjs'

async function createPromptFixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'library-prompts-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  const codexSkills = join(base, 'codex-skills')
  await mkdir(join(root, 'skills/paper-reading'), { recursive: true })
  await mkdir(join(root, 'skills/paper-reading-note'), { recursive: true })
  await mkdir(join(root, 'skills/research-library'), { recursive: true })
  await mkdir(join(root, 'skills/source-to-markdown'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(codexSkills, 'custom-external-skill'), { recursive: true })

  await writeFile(
    join(root, 'skills/paper-reading/SKILL.md'),
    '---\nname: paper-reading\ndescription: 专职论文深度导读，指向 docs/PAPER_READING_GUIDE.md\n---\n# Paper Reading\n',
  )
  await writeFile(
    join(root, 'skills/paper-reading-note/SKILL.md'),
    '---\nname: paper-reading-note\ndescription: 专职分层论文精读笔记，指向 docs/PAPER_NOTE_GUIDE.md 与模板\n---\n# Paper Reading Note\n',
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
    '# 论文精读笔记写作规范\n\n### Layer 1 — First Impression\n',
  )
  await writeFile(
    join(root, 'docs/PAPER_NOTE_TEMPLATE.md'),
    '---\ntype: paper\ntitle: null\n---\n',
  )
  await writeFile(
    join(root, 'docs/NOTE_METADATA_SPEC.md'),
    '# 统一 Markdown 笔记格式与元信息规范\n',
  )
  await writeFile(
    join(root, 'docs/RESEARCH_SURVEY_GUIDE.md'),
    '# Research Landscape & Open Problems Report（领域深度调研规范）\n',
  )
  await writeFile(join(root, 'AGENTS.md'), '# AGENTS.md\n')

  // Symlink repo skills into codex skills dir to test deduplication, plus add one unrelated external skill.
  await symlink(join(root, 'skills/paper-reading'), join(codexSkills, 'paper-reading'))
  await symlink(join(root, 'skills/paper-reading-note'), join(codexSkills, 'paper-reading-note'))
  await symlink(join(root, 'skills/research-library'), join(codexSkills, 'research-library'))
  await symlink(join(root, 'skills/source-to-markdown'), join(codexSkills, 'source-to-markdown'))
  await writeFile(
    join(codexSkills, 'custom-external-skill/SKILL.md'),
    '---\nname: custom-external-skill\ndescription: 外部独立测试技能\n---\n# External Skill\n',
  )

  return { base, root, codexSkills }
}

test('PromptRegistry persists overrides, exposes injection maps, and discovers/reads skills safely', async (t) => {
  const { root, codexSkills } = await createPromptFixture(t)
  const registry = new PromptRegistry(root, { codexSkillsDir: codexSkills })

  const routes = {}
  registerPrompts(
    { connection: { fetch: { register: (r) => { routes[r.path] = r } } } },
    registry,
    (s) => assert.equal(s, 'ok-session'),
  )
  const api = async (op, body = {}) => {
    const res = await routes['/api/library.prompts'].fetch(
      new Request('http://local/api/library.prompts', {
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
  assert.equal(initial.data.stats.totalInjections, 20)
  assert.equal(initial.data.stats.customizedSlots, 0)

  // Every Prompt slot must map cleanly onto one of the 7 visual workspace screens with full pipeline metadata.
  assert.equal(initial.data.screens.length, 7)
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
  assert.equal(initial.data.specs.length, 7)
  for (const spec of initial.data.specs) {
    assert.ok(!spec.path.startsWith('skills/'), `Spec ${spec.id} duplicates a skill file: ${spec.path}`)
  }

  // Survey report default prompt must include all 7 Research Landscape sections.
  const surveySlot = initial.data.slots.find((s) => s.id === 'survey.report')
  for (const section of [
    '1. Executive Summary',
    '2. Research Evolution',
    '3. Research Landscape & Frontier',
    '4. Fundamental Challenges & Open Problems',
    '5. Established Knowledge & Research Lessons',
    '6. Evaluation & Evidence',
    '7. Research Opportunities',
  ]) {
    assert.ok(surveySlot.defaultPrompt.includes(section), `Missing ${section}`)
  }

  // First Impression default must explicitly enforce all 8 standard fields.
  const impressionSlot = initial.data.slots.find((s) => s.id === 'paper.impression')
  for (const field of ['Problem', 'Prior Paradigm & Bottleneck', 'Core Idea', 'Method in a Nutshell', 'Research Delta', 'Key Findings', 'Scope & Limitations', 'Research Takeaway']) {
    assert.ok(impressionSlot.defaultPrompt.includes(field), `Missing ${field}`)
  }

  // Repo skills linked into codexSkillsDir should be deduplicated and marked codexLinked=true;
  // unrelated external skills are filtered out of Library UI by default.
  assert.equal(initial.data.skills.length, 4)
  assert.equal(initial.data.stats.repoSkills, 4)
  assert.equal(initial.data.stats.externalSkills, 0)
  const pr = initial.data.skills.find((s) => s.name === 'paper-reading')
  assert.equal(pr.origin, 'repo')
  assert.equal(pr.codexLinked, true)
  assert.ok(pr.usedBy.some((u) => u.promptId === 'paper.deep'))
  const prn = initial.data.skills.find((s) => s.name === 'paper-reading-note')
  assert.equal(prn.origin, 'repo')
  assert.equal(prn.codexLinked, true)
  assert.ok(prn.usedBy.some((u) => u.promptId === 'paper.note'))
  const rl = initial.data.skills.find((s) => s.name === 'research-library')
  assert.equal(rl.origin, 'repo')
  assert.equal(rl.codexLinked, true)
  assert.ok(rl.usedBy.some((u) => u.promptId === 'paper.verify'))
  assert.ok(rl.usedBy.some((u) => u.promptId === 'paper.session'))
  const stm = initial.data.skills.find((s) => s.name === 'source-to-markdown')
  assert.equal(stm.origin, 'repo')
  assert.equal(stm.codexLinked, true)
  assert.ok(stm.usedBy.some((u) => u.promptId === 'journal.metadata'))
  assert.ok(stm.usedBy.some((u) => u.promptId === 'journal.chat'))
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

  // Reject unknown/removed slots or empty prompt text.
  assert.equal((await api('save', { id: 'unknown.slot', text: 'hack' })).status, 400)
  assert.equal((await api('save', { id: 'backend.paper_analysis', text: 'hack' })).status, 400)
  assert.equal((await api('save', { id: 'paper.impression', text: '   ' })).status, 400)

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

  // Reset returns slot to default.
  const reset = await api('reset', { id: 'paper.impression' })
  assert.equal(reset.status, 200)
  assert.equal(reset.data.stats.customizedSlots, 0)
  assert.equal(await registry.getText('paper.impression'), impressionSlot.defaultPrompt)
})

test('Prompt overrides inject live into research, journal, queue, search, and news contexts', async (t) => {
  const { root, codexSkills } = await createPromptFixture(t)
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await writeFile(join(root, '具身学习日志/专题笔记/测试专题.md'), '这是一篇用于测试动态系统提示注入的专题笔记。')
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await writeFile(join(root, '普通笔记/专题笔记/测试笔记.md'), '这是一篇用于测试普通笔记动态提示注入的笔记。')

  const registry = new PromptRegistry(root, { codexSkillsDir: codexSkills })
  await registry.saveOverride('paper.impression', 'LIVE_IMPRESSION_PROMPT')
  await registry.saveOverride('paper.session', 'LIVE_PAPER_SESSION')
  await registry.saveOverride('journal.metadata', 'LIVE_JOURNAL_META_SYSTEM')
  await registry.saveOverride('journal.chat', 'LIVE_JOURNAL_CHAT')
  await registry.saveOverride('notes.chat', 'LIVE_NOTES_CHAT')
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
    apiPath: '/api/library.notes',
    assetPath: '/api/library.notes-asset',
    sessionPrefix: 'library-notes-',
    contextName: 'library:notes',
    contextOrder: 128,
    toolName: 'library_notes',
    chatPromptId: 'notes.chat',
    prompts: registry,
  })
  registerQueue(mockCtx, papers, belongs, registry)
  registerNews(mockCtx, papers, belongs, scope, registry)
  registerSurvey(mockCtx, papers, belongs, scope, registry)

  // 1. Research: live begin instruction + live session context + fixed skill loading
  const work = new Research(papers, mockCtx, registry)
  const pid = hash('arxiv:2611.99999')
  work.catalog.items.set(pid, {
    id: pid, title: 'Demo Paper', paperId: 'arxiv:2611.99999', urls: [], meta: {}, tags: [], managed: [], queue: [], archive: [],
  })
  work.catalog.expires = Infinity
  const begun = await work.apply({ paper: pid, op: 'begin', kind: 'impression' })
  assert.match(begun.instruction, /^LIVE_IMPRESSION_PROMPT/)

  const noteSkill = await work.skill('note')
  assert.equal(noteSkill.name, 'paper-reading-note')
  assert.match(noteSkill.body, /# Paper Reading Note/)
  assert.match(noteSkill.prompt, /Layer 1 — First Impression/)
  assert.match(noteSkill.template, /type: paper/)
  assert.match(noteSkill.spec, /统一 Markdown 笔记格式与元信息规范/)

  const deepSkill = await work.skill('deep')
  assert.equal(deepSkill.name, 'paper-reading')
  assert.match(deepSkill.body, /# Paper Reading/)
  assert.match(deepSkill.prompt, /First Impression：快速建立直觉/)

  const cmpSkill = await work.skill('comparisonNote')
  assert.equal(cmpSkill.name, 'paper-reading-note')
  assert.match(cmpSkill.template, /type: synthesis/)

  const impSkill = await work.skill('impression')
  assert.equal(impSkill.name, 'paper-reading-note')
  assert.match(impSkill.prompt, /Layer 1 — First Impression/)

  const verifySkill = await work.skill('verify')
  assert.equal(verifySkill.name, 'research-library')
  assert.match(verifySkill.body, /Research Library/)

  const paperSessionText = contexts['library:paper'].text({
    agent: { session: { id: 'library-paper-' + pid, cwd: root } },
  })
  assert.match(paperSessionText, /LIVE_PAPER_SESSION/)

  // 2. Journal metadata LLM system prompt + journal chat context
  const jChat = 'library-journal-' + crypto.randomUUID()
  await routes['/api/library.journal'].fetch(
    new Request('http://local/api/library.journal', {
      method: 'POST',
      body: JSON.stringify({ session: 'b', chat: jChat, op: 'context', id: '专题笔记/测试专题.md' }),
    }),
  )
  assert.match(
    contexts['library:journal'].text({ agent: { session: { id: jChat, cwd: root } } }),
    /^LIVE_JOURNAL_CHAT/,
  )
  const genRes = await (
    await routes['/api/library.journal'].fetch(
      new Request('http://local/api/library.journal', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', chat: jChat, op: 'generateMeta', id: '专题笔记/测试专题.md', force: true }),
      }),
    )
  ).json()
  assert.equal(genRes.fallback, false)
  assert.equal(capturedSystemPrompt, 'LIVE_JOURNAL_META_SYSTEM')

  // 2b. General notes chat context override
  const nChat = 'library-notes-' + crypto.randomUUID()
  await routes['/api/library.notes'].fetch(
    new Request('http://local/api/library.notes', {
      method: 'POST',
      body: JSON.stringify({ session: 'b', chat: nChat, op: 'context', id: '专题笔记/测试笔记.md' }),
    }),
  )
  assert.match(
    contexts['library:notes'].text({ agent: { session: { id: nChat, cwd: root } } }),
    /^LIVE_NOTES_CHAT/,
  )

  // 3. Queue organize context
  const qChat = 'library-organize-' + crypto.randomUUID()
  assert.match(
    contexts['library:reading-intake'].text({ agent: { session: { id: qChat, cwd: root } } }),
    /^LIVE_QUEUE_ORGANIZE/,
  )

  // 4. Survey report and chat context overrides
  const createdSurvey = await (
    await routes['/api/library.survey'].fetch(
      new Request('http://local/api/library.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', op: 'create', title: '测试领域调研', topic: 'VLA' }),
      }),
    )
  ).json()
  const sid = surveySessionFor(createdSurvey.survey.id)
  const begunSurvey = await (
    await routes['/api/library.survey'].fetch(
      new Request('http://local/api/library.survey', {
        method: 'POST',
        body: JSON.stringify({ session: 'b', op: 'begin', id: createdSurvey.survey.id }),
      }),
    )
  ).json()
  assert.match(begunSurvey.instruction, /^LIVE_SURVEY_REPORT/)
  const surveyContextText = contexts['library:survey'].text({ agent: { session: { id: sid, cwd: root } } })
  assert.match(surveyContextText, /LIVE_SURVEY_CHAT/)
  assert.match(surveyContextText, /LIVE_SURVEY_REPORT/)
})
