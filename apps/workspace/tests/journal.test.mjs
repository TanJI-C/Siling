import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, realpath, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { Journal } from '../workspace/notes/journal.mjs'
import { openPathInFileManager, registerJournal } from '../workspace/notes/journal-host.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'siling-journal-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const j = new Journal(root)
  for (const dir of ['每日日志', '专题笔记', '外部资料', 'attachments'])
    await mkdir(join(j.base, dir), { recursive: true })
  const id = '每日日志/2026-11-26.md',
    topic = '专题笔记/RL Infra.md'
  await writeFile(
    join(j.base, id),
    '观察 [[RL Infra]]。 ![[x y.png]]\n\n' +
      '[对照](<../专题笔记/RL Infra.md#条件>)\n\n' +
      '[笔记](<../../data/user/notes/views/note-123.md>)\n\n[原文](https://arxiv.org/pdf/2401.12345#page=9)\n',
  )
  await writeFile(join(j.base, topic), '## 条件\n\n保持预算相同。')
  await writeFile(join(j.base, 'attachments/x y.png'), 'asset')
  return { root, j, id, topic }
}
test('journal resolves real Markdown and wiki links, backlinks, search and registered assets', async (t) => {
  const { j, id, topic, root } = await fixture(t)
  await writeFile(join(root, 'private.txt'), 'private')
  await symlink(join(root, 'private.txt'), join(j.base, 'attachments/escape.txt'))
  const c = await j.catalog(),
    d = j.detail(c, id)
  assert.equal(d.links['RL Infra'].id, topic)
  assert.equal(Object.values(d.links).find((x) => x?.anchor)?.anchor, '条件')
  assert.equal(Object.values(d.links).find((x) => x?.kind === 'note').id, 'note-123')
  assert.equal(Object.values(d.links).find((x) => x?.kind === 'web').paper, 'arxiv:2401.12345')
  assert.equal(d.links['x y.png'].image, true)
  assert.equal(j.detail(c, topic).backlinks[0].id, id)
  assert.equal(j.list(c, '预算')[0].id, topic)
  assert.equal((await j.asset('attachments/x y.png')).bytes.toString(), 'asset')
  for (const file of ['attachments/escape.txt', 'attachments/../../private.txt', '每日日志/2026-11-26.md'])
    await assert.rejects(j.asset(file))
})
test('journal creates today once and preserves external and concurrent edits', async (t) => {
  const { j, id } = await fixture(t)
  const today = j.today()
  assert.equal(j.detail(await j.catalog(), today).exists, false)
  assert.deepEqual(
    (await Promise.allSettled(['first', 'second'].map((x) => j.save(today, null, x))))
      .map((x) => x.status)
      .sort(),
    ['fulfilled', 'rejected'],
  )
  const before = j.detail(await j.catalog(), id)
  await writeFile(join(j.base, id), 'edited elsewhere')
  await assert.rejects(j.save(id, before.revision, 'stale'), /已变化/)
  assert.equal(await readFile(join(j.base, id), 'utf8'), 'edited elsewhere')
  await assert.rejects(j.save('../escape.md', null, 'should fail'))
  const after = j.detail(await j.catalog(), id)
  await j.save(id, after.revision, after.body + '\n追加')
  assert.match(await readFile(join(j.base, id), 'utf8'), /edited elsewhere\n追加/)
})
test('journal agent can propose for its own view and GUI alone confirms writes', async (t) => {
  const { j, root, id } = await fixture(t)
  const routes = {},
    sessions = ['siling-journal-' + crypto.randomUUID(), 'siling-journal-' + crypto.randomUUID()]
  let tool, context
  registerJournal(
    {
      connection: {
        fetch: {
          register: (r) => {
            routes[r.path] = r
          },
        },
      },
      tools: {
        register: (r) => {
          tool = r
        },
      },
      systemPrompt: {
        context: (r) => {
          context = r
        },
      },
    },
    { root },
    (s) => s?.cwd === root,
    (s) => {
      assert.equal(s, 'browser')
    },
  )
  const web = async (chat, op, args = {}) =>
    (
      await routes['/api/siling.journal'].fetch(
        new Request('http://local/api/siling.journal', {
          method: 'POST',
          body: JSON.stringify({ chat, session: 'browser', op, ...args }),
        }),
      )
    ).json()
  const [one, two] = sessions,
    agent = { session: { id: one, cwd: root } }
  await web(one, 'context', { id, selection: '观察' })
  assert.match(context.text({ agent }), /观察/)
  const snapshot = () => JSON.parse(context.text({ agent }).split('\n').at(-1))
  const excerpts = [{ id, text: '观察' }, { id: '专题笔记/RL Infra.md', text: '保持预算相同。' }]
  await web(one, 'context', { id, excerpts, version: 2 })
  await web(one, 'context', { id, excerpts: [], version: 1 })
  assert.deepEqual(snapshot(), { id, selection: '', excerpts })
  assert.match((await web(one, 'context', { id, excerpts: [{ id, text: '字'.repeat(4001) }] })).error, /4000/)
  assert.deepEqual(snapshot(), { id, selection: '', excerpts })
  assert.equal(context.text({ agent: { session: { id: two, cwd: root } } }), '')
  await tool.execute({ action: 'propose', text: '新假设' }, { agent })
  const v = await web(one, 'view', { id })
  assert.equal(v.proposal.text, '新假设')
  assert.equal((await web(two, 'view', { id })).proposal, null)
  assert.equal((await web(two, 'paperLinks', { paper: 'arxiv:2401.12345' }))[0].id, id)
  assert.doesNotMatch(await readFile(join(j.base, id), 'utf8'), /新假设/)
  await assert.rejects(tool.execute({ action: 'save', id }, { agent }))
  assert.ok(
    (await web(one, 'save', { id, revision: v.doc.revision, body: v.doc.body + '\n' + v.proposal.text }))
      .revision,
  )
  await web(one, 'dismiss', { proposalId: v.proposal.key })
  assert.equal((await web(one, 'view', { id })).proposal, null)
  await tool.execute({ action: 'propose', text: '待审' }, { agent })
  const other = { session: { id: two, cwd: root } }
  await web(two, 'context', { id: excerpts[1].id, excerpts })
  const current = await web(one, 'view', { id })
  const deleted = await web(one, 'delete', { id, revision: current.doc.revision })
  assert.equal(await readFile(join(j.base, deleted.trashPath), 'utf8'), current.doc.body)
  assert.equal(context.text({ agent }), '')
  assert.deepEqual(JSON.parse(context.text({ agent: other }).split('\n').at(-1)).excerpts, excerpts.slice(1))
  assert.equal((await web(one, 'view')).proposal, null)
  assert.deepEqual(await web(two, 'paperLinks', { paper: 'arxiv:2401.12345' }), [])
})

test('journal deletion checks the saved revision and moves only the selected Markdown to trash', async (t) => {
  const { j, id, topic, root } = await fixture(t)
  const before = j.detail(await j.catalog(), id)
  await writeFile(join(j.base, id), 'external edit')
  await assert.rejects(j.remove(id, before.revision), /已变化/)
  const current = j.detail(await j.catalog(), id)
  for (const path of ['../outside.md', 'attachments/x y.png', j.today()])
    await assert.rejects(j.remove(path, current.revision))
  await symlink(root, join(j.base, '.trash'))
  await assert.rejects(j.remove(id, current.revision))
  await rm(join(j.base, '.trash'))
  const deleted = await j.remove(id, current.revision)
  assert.ok(deleted.trashPath.startsWith('.trash/') && deleted.trashPath.endsWith('/' + id))
  assert.equal(await readFile(join(j.base, deleted.trashPath), 'utf8'), 'external edit')
  await assert.rejects(readFile(join(j.base, id)), { code: 'ENOENT' })
  const catalog = await j.catalog()
  assert.deepEqual([...catalog.entries.keys()], [topic])
  assert.deepEqual(j.detail(catalog, topic).backlinks, [])
  assert.equal((await j.asset('attachments/x y.png')).bytes.toString(), 'asset')
  await assert.rejects(j.save(id, current.revision, 'late autosave'))
})

test('journal strips duplicate leading H1, renames files with link rewrites, and preserves non-matching H1', async (t) => {
  const { j } = await fixture(t)
  const dupId = '专题笔记/RUA 的高成功率从何而来.md'
  const dateId = '专题笔记/2026-11-27 具身智能团队内部同步会.md'
  const keepId = '外部资料/图表记录.md'
  const refId = '每日日志/2026-11-26.md'
  await writeFile(
    join(j.base, dupId),
    '---\naliases:\n  - RUA\n---\n\n# RUA 的高成功率从何而来\n\n核心结论正文。',
  )
  await writeFile(join(j.base, dateId), '# 具身智能团队内部同步会\n\n会议纪要正文。')
  await writeFile(join(j.base, keepId), '# 记录\n\n保留非同名一级标题。')
  await writeFile(
    join(j.base, refId),
    [
      '短链 [[RUA 的高成功率从何而来]] 与别名 [[RUA 的高成功率从何而来|自定义]]。',
      '带锚点 [[专题笔记/RUA 的高成功率从何而来#结论|RUA 的高成功率从何而来]]。',
      '相对链 [对照](<../专题笔记/RUA 的高成功率从何而来.md#表1>) 和 [编码](../专题笔记/RUA%20的高成功率从何而来.md)。',
      '行内代码 `[[RUA 的高成功率从何而来]]` 不应修改。',
      '```md',
      '[[RUA 的高成功率从何而来]]',
      '```',
    ].join('\n'),
  )
  const c0 = await j.catalog()
  const dupDoc = j.detail(c0, dupId)
  assert.equal(dupDoc.body, '核心结论正文。')
  assert.equal(j.detail(c0, dateId).body, '会议纪要正文。')
  assert.match(j.detail(c0, keepId).body, /^# 记录\n/)

  await assert.rejects(j.rename(dupId, dupDoc.bodyRevision, '../escape'), /路径字符/)
  await assert.rejects(j.rename(dupId, dupDoc.bodyRevision, '.hidden'), /点号开头/)
  await assert.rejects(j.rename(dupId, dupDoc.bodyRevision, 'RL Infra'), /已存在同名笔记/)
  await assert.rejects(j.rename(dupId, 'stale-rev', '新标题'), /已变化/)

  const renamed = await j.rename(dupId, dupDoc.bodyRevision, 'RUA 成功率归因')
  assert.equal(renamed.oldId, dupId)
  assert.equal(renamed.id, '专题笔记/RUA 成功率归因.md')
  assert.equal(renamed.updatedFiles, 1)
  assert.equal(renamed.updatedRefs, 5)
  await assert.rejects(readFile(join(j.base, dupId)), { code: 'ENOENT' })
  const renamedRaw = await readFile(join(j.base, renamed.id), 'utf8')
  assert.match(renamedRaw, /aliases:\n\s+- RUA/)
  assert.doesNotMatch(renamedRaw, /# RUA 的高成功率从何而来/)
  assert.match(renamedRaw, /核心结论正文。$/)

  const updatedRef = await readFile(join(j.base, refId), 'utf8')
  assert.match(updatedRef, /短链 \[\[RUA 成功率归因\]\] 与别名 \[\[RUA 成功率归因\|自定义\]\]。/)
  assert.match(updatedRef, /带锚点 \[\[专题笔记\/RUA 成功率归因#结论\|RUA 成功率归因\]\]。/)
  assert.match(updatedRef, /\[对照\]\(<..\/专题笔记\/RUA 成功率归因\.md#表1>\)/)
  assert.match(
    updatedRef,
    new RegExp(String.raw`\[编码\]\(${encodeURI('../专题笔记/RUA 成功率归因.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\)`),
  )
  const afterCatalog = await j.catalog()
  const afterRef = j.detail(afterCatalog, refId)
  assert.equal(afterRef.links['RUA 成功率归因']?.id, renamed.id)
  assert.equal(afterRef.links[encodeURI('../专题笔记/RUA 成功率归因.md#表1')]?.id, renamed.id)
  assert.equal(afterRef.links[encodeURI('../专题笔记/RUA 成功率归因.md#表1')]?.anchor, '表1')
  assert.equal(afterRef.links[encodeURI('../专题笔记/RUA 成功率归因.md')]?.id, renamed.id)
  assert.match(updatedRef, /行内代码 `\[\[RUA 的高成功率从何而来\]\]` 不应修改。/)
  assert.match(updatedRef, /```md\n\[\[RUA 的高成功率从何而来\]\]\n```/)

  // Case-only rename on case-insensitive filesystems must succeed without losing data.
  const caseRes = await j.rename(renamed.id, renamed.bodyRevision, 'rua 成功率归因')
  assert.equal(caseRes.id, '专题笔记/rua 成功率归因.md')
  assert.match(await readFile(join(j.base, caseRes.id), 'utf8'), /核心结论正文。$/)
})

test('journal metadata persists in YAML frontmatter, indexes into search, and stays manual-only without auto-generation', async (t) => {
  const { j, root, id, topic } = await fixture(t)
  const routes = {}
  const chat = 'siling-journal-' + crypto.randomUUID()
  const llmCalls = []
  let failLlm = false
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: () => {} },
    systemPrompt: { context: () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'meta-v1' }) },
    llm: {
      async *stream(opts) {
        llmCalls.push(opts)
        if (failLlm) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'no key' } } }
          return
        }
        const json = JSON.stringify({
          type: 'topic',
          retrieval_summary: '聚焦仿真环境池与固定预算下的对照实验条件。',
          retrieval_keywords: ['环境池', '预算对照', 'RL Infra'],
          tags: ['rl-infra', 'simulation'],
          topics: ['RL 基础设施'],
          research_problems: ['异步 RL 训练中的仿真环境池瓶颈'],
          entities: ['Isaac Sim', 'SGLang'],
          retrieval_questions: ['RL Infra 仿真实验应如何控制预算？'],
        })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: json } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  registerJournal(mockCtx, { root }, (s) => s?.cwd === root, () => {})
  const web = async (op, args = {}) =>
    (
      await routes['/api/siling.journal'].fetch(
        new Request('http://local/api/siling.journal', {
          method: 'POST',
          body: JSON.stringify({ chat, session: 'browser', op, ...args }),
        }),
      )
    ).json()

  // 1. Saving, creating, and renaming notes must NOT auto-trigger LLM metadata generation
  const v0 = await web('view', { id: topic })
  assert.equal(v0.doc.metadata.status, 'missing')
  const saved = await web('save', {
    id: topic,
    revision: v0.doc.bodyRevision,
    body: '## 条件\n\n保持预算相同，使用常驻 Isaac Sim 环境池。',
  })
  assert.ok(saved.bodyRevision)
  assert.equal(saved.metaJob, null)
  const createdManual = await web('create', {
    group: '专题笔记',
    title: '纯手动验证',
    body: '这是一段足够长的正文内容，用于验证新建和重命名都不会自动触发元信息生成。',
  })
  assert.equal(createdManual.metaJob, null)
  const renamedManual = await web('rename', {
    id: createdManual.id,
    revision: createdManual.bodyRevision,
    title: '纯手动验证-改名',
  })
  assert.equal(renamedManual.metaJob, null)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(llmCalls.length, 0)
  const vBeforeManual = await web('view', { id: topic })
  assert.equal(vBeforeManual.doc.metadata.status, 'missing')
  assert.equal(vBeforeManual.metaJob, null)
  await web('delete', { id: renamedManual.id, revision: renamedManual.revision })

  // 1b. Manual generateMeta generates and persists unified YAML frontmatter
  const generated = await web('generateMeta', { id: topic })
  assert.equal(generated.fallback, false)
  assert.equal(llmCalls.length, 1)
  const v1 = await web('view', { id: topic })
  assert.equal(v1.doc.metadata.status, 'fresh')
  assert.equal(v1.doc.metadata.type, 'topic')
  assert.equal(v1.doc.metadata.generator, 'mock/meta-v1')
  assert.deepEqual(v1.doc.metadata.tags, ['rl-infra', 'simulation'])
  assert.deepEqual(v1.doc.metadata.research_problems, ['异步 RL 训练中的仿真环境池瓶颈'])
  assert.doesNotMatch(v1.doc.body, /^---/)
  const diskWithMeta = await readFile(join(j.base, topic), 'utf8')
  assert.match(diskWithMeta, /^---\ntype: topic\ntitle: RL Infra\n/)
  assert.match(diskWithMeta, /retrieval_summary: 聚焦仿真环境池与固定预算下的对照实验条件。/)
  assert.match(diskWithMeta, /retrieval_keywords:\n\s+- 环境池/)
  assert.match(diskWithMeta, /research_problems:\n\s+- 异步 RL 训练中的仿真环境池瓶颈/)
  assert.match(diskWithMeta, /retrieval_questions:\n\s+- RL Infra 仿真实验应如何控制预算？/)
  assert.doesNotMatch(diskWithMeta, /^summary:/m)
  assert.match(diskWithMeta, /## 条件\n\n保持预算相同，使用常驻 Isaac Sim 环境池。$/)

  // 2. Metadata-powered search finds note by entity/tag/research_problem/question
  const searchHit = await web('view', { id: topic, query: 'Isaac Sim simulation' })
  assert.equal(searchHit.rows[0].id, topic)
  assert.match(searchHit.rows[0].snippet, /Isaac Sim|simulation|标签|实体/)
  const problemHit = await web('view', { id: topic, query: '环境池瓶颈' })
  assert.equal(problemHit.rows[0].id, topic)
  assert.match(problemHit.rows[0].snippet, /研究问题/)

  // 3. Body save preserves existing frontmatter and marks metadata stale without auto-refreshing
  const llmCountBeforeEdit = llmCalls.length
  const afterBodyEdit = await web('save', {
    id: topic,
    revision: v1.doc.bodyRevision,
    body: v1.doc.body + '\n\n补充 SGLang 调度记录。',
  })
  assert.ok(afterBodyEdit.revision)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(llmCalls.length, llmCountBeforeEdit)
  const afterEditView = await web('view', { id: topic })
  assert.equal(afterEditView.doc.metadata.status, 'stale')
  assert.match(await readFile(join(j.base, topic), 'utf8'), /^---\ntype: topic\ntitle: RL Infra\n/)

  // 4. Manual metadata edit overrides generator to manual and accepts unified & legacy keys
  const manual = await web('saveMeta', {
    id: topic,
    metadata: {
      type: 'synthesis',
      retrieval_summary: '手动修订的检索摘要',
      tags: ['custom-tag'],
      retrieval_keywords: ['自定义词'],
      topics: ['专题'],
      research_problems: ['跨机推理调度'],
      entities: ['SGLang'],
      retrieval_questions: ['为什么用 SGLang？'],
    },
  })
  assert.equal(manual.metadata.generator, 'manual')
  assert.equal(manual.metadata.status, 'fresh')
  assert.equal(manual.metadata.type, 'synthesis')
  assert.deepEqual(manual.metadata.tags, ['custom-tag'])
  assert.deepEqual(manual.metadata.research_problems, ['跨机推理调度'])

  // 4b. Legacy frontmatter keys (summary/keywords/questions) remain readable and migrate on write
  const legacyId = '外部资料/旧版元信息.md'
  await writeFile(
    join(j.base, legacyId),
    '---\nsummary: 旧摘要\nkeywords:\n  - 旧词\nquestions:\n  - 旧问题？\n---\n\n旧版正文内容足够长。',
  )
  const legacyView = await web('view', { id: legacyId })
  assert.equal(legacyView.doc.metadata.retrieval_summary, '旧摘要')
  assert.deepEqual(legacyView.doc.metadata.retrieval_keywords, ['旧词'])
  assert.equal(legacyView.doc.metadata.type, 'reference')
  await web('saveMeta', {
    id: legacyId,
    metadata: { summary: '迁移后的摘要', keywords: ['新词'], questions: ['新问题？'] },
  })
  const migratedRaw = await readFile(join(j.base, legacyId), 'utf8')
  assert.match(migratedRaw, /type: reference/)
  assert.match(migratedRaw, /retrieval_summary: 迁移后的摘要/)
  assert.doesNotMatch(migratedRaw, /^(?:summary|keywords|questions):/m)

  // 5. Fallback when LLM fails on manual generation for a doc with no existing LLM metadata
  failLlm = true
  const fallbackRes = await web('generateMeta', { id })
  assert.equal(fallbackRes.fallback, true)
  assert.equal(fallbackRes.metadata.generator, 'local-fallback')
  assert.equal(fallbackRes.metadata.type, 'daily_log')
  assert.ok(fallbackRes.metadata.retrieval_summary.length > 0)

  // 6. Batch completion processes all remaining/all docs cleanly
  failLlm = false
  const batchStart = await web('batchMeta', { mode: 'all' })
  assert.equal(batchStart.metaBatch.total, 3)
  for (let i = 0; i < 60; i++) {
    const polled = await web('view', { id: topic })
    if (!polled.metaBatch.running) {
      assert.equal(polled.metaBatch.completed, 3)
      assert.equal(polled.metaBatch.succeeded, 3)
      assert.equal(polled.metaBatch.failed, 0)
      break
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.ok(llmCalls.length >= 4)
})

test('journal metadata single-doc cancelMeta and batchMeta cancel abort in-flight LLM streams cleanly', async (t) => {
  const { j, root, id, topic } = await fixture(t)
  const routes = {}
  const chat = 'siling-journal-' + crypto.randomUUID()
  let abortSignals = []
  let streamStarted = null
  let blockStream = true
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: () => {} },
    systemPrompt: { context: () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'slow-v1' }) },
    llm: {
      async *stream(opts) {
        abortSignals.push(opts.signal)
        streamStarted?.()
        if (blockStream) {
          await new Promise((_, reject) => {
            if (opts.signal?.aborted) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            opts.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
              { once: true },
            )
          })
        }
        const json = JSON.stringify({
          type: 'topic',
          retrieval_summary: '取消后再次生成的元信息摘要。',
          retrieval_keywords: ['恢复生成'],
          tags: ['retry-ok'],
          topics: ['RL Infra'],
          research_problems: [],
          entities: [],
          retrieval_questions: ['能否正常重新生成？'],
        })
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  registerJournal(mockCtx, { root }, (s) => s?.cwd === root, () => {})
  const web = async (op, args = {}) =>
    (
      await routes['/api/siling.journal'].fetch(
        new Request('http://local/api/siling.journal', {
          method: 'POST',
          body: JSON.stringify({ chat, session: 'browser', op, ...args }),
        }),
      )
    ).json()

  // 1. Single-doc cancelMeta aborts in-flight stream without fallback or disk write
  const started1 = new Promise((resolve) => {
    streamStarted = resolve
  })
  const genPromise = web('generateMeta', { id: topic })
  await started1
  const beforeCancel = await readFile(join(j.base, topic), 'utf8')
  const canceled = await web('cancelMeta', { id: topic })
  assert.equal(canceled.canceled, true)
  assert.equal(canceled.metaJob.status, 'canceled')
  assert.equal(abortSignals.at(-1).aborted, true)
  const genResult = await genPromise
  assert.equal(genResult.canceled, true)
  assert.equal(await readFile(join(j.base, topic), 'utf8'), beforeCancel)

  // 2. Immediately triggering generateMeta again after cancel succeeds
  blockStream = false
  streamStarted = null
  const retryRes = await web('generateMeta', { id: topic })
  assert.equal(retryRes.canceled, undefined)
  assert.equal(retryRes.metadata.retrieval_summary, '取消后再次生成的元信息摘要。')
  assert.equal(retryRes.metaJob.status, 'ready')

  // 3. Batch cancel immediately stops running batch and aborts current doc
  blockStream = true
  const batchStarted = new Promise((resolve) => {
    streamStarted = resolve
  })
  const bStart = await web('batchMeta', { mode: 'all' })
  assert.equal(bStart.metaBatch.running, true)
  assert.equal(bStart.metaBatch.total, 2)
  await batchStarted
  const bCancel = await web('batchMeta', { mode: 'cancel' })
  assert.equal(bCancel.metaBatch.running, false)
  assert.equal(abortSignals.at(-1).aborted, true)
  const afterBatchCancel = await web('view', { id })
  assert.equal(afterBatchCancel.metaBatch.running, false)
})

test('general notes workspace shares the journal engine in isolation and supports creating notes in any group', async (t) => {
  const { root } = await fixture(t)
  const notesDir = join(root, '普通笔记')
  for (const dir of ['每日日志', '专题笔记', '外部资料', 'attachments'])
    await mkdir(join(notesDir, dir), { recursive: true })
  await writeFile(join(notesDir, '专题笔记/FSDP 学习.md'), '参数分片与梯度同步。')
  await writeFile(join(notesDir, 'attachments/fig.png'), 'pngbytes')

  const routes = {}
  const tools = {}
  const contexts = {}
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: (r) => { tools[r.name] = r } },
    systemPrompt: { context: (r) => { contexts[r.name] = r } },
  }
  const belongs = (s) => s?.cwd === root
  const scope = (s) => assert.equal(s, 'browser')
  registerJournal(mockCtx, { root }, belongs, scope)
  registerJournal(mockCtx, { root }, belongs, scope, {
    folder: '普通笔记',
    label: '普通笔记',
    apiPath: '/api/siling.notes',
    assetPath: '/api/siling.notes-asset',
    sessionPrefix: 'siling-notes-',
    contextName: 'siling:notes',
    contextOrder: 128,
    toolName: 'siling_notes',
    chatPromptId: 'notes.chat',
  })

  const notesChat = 'siling-notes-' + crypto.randomUUID()
  const journalChat = 'siling-journal-' + crypto.randomUUID()
  const callNotes = async (op, args = {}) => {
    const res = await routes['/api/siling.notes'].fetch(
      new Request('http://local/api/siling.notes', {
        method: 'POST',
        body: JSON.stringify({ chat: notesChat, session: 'browser', op, ...args }),
      }),
    )
    return { status: res.status, data: await res.json() }
  }

  // 1. Initial view falls back to first existing 专题笔记 when 每日日志 is empty
  const firstView = await callNotes('view')
  assert.equal(firstView.status, 200)
  assert.equal(firstView.data.doc.id, '专题笔记/FSDP 学习.md')
  assert.equal(firstView.data.rows.length, 1)

  // 2. Reject wrong session prefix on notes API
  const badSession = await routes['/api/siling.notes'].fetch(
    new Request('http://local/api/siling.notes', {
      method: 'POST',
      body: JSON.stringify({ chat: journalChat, session: 'browser', op: 'view' }),
    }),
  )
  assert.equal(badSession.status, 400)

  // 3. Create a new note in 专题笔记 and reject duplicate/invalid titles & groups
  const created = await callNotes('create', { group: '专题笔记', title: 'GRPO 原理' })
  assert.equal(created.status, 200)
  assert.equal(created.data.id, '专题笔记/GRPO 原理.md')
  assert.equal(created.data.group, '专题笔记')
  const dup = await callNotes('create', { group: '专题笔记', title: 'GRPO 原理' })
  assert.equal(dup.status, 400)
  assert.match(dup.data.error, /同名/)
  const badGroup = await callNotes('create', { group: '非法分类', title: 'X' })
  assert.equal(badGroup.status, 400)
  const badTitle = await callNotes('create', { group: '专题笔记', title: '../escape' })
  assert.equal(badTitle.status, 400)

  // 4. Edit created note, verify asset endpoint, and verify tool/context isolation from 具身学习日志
  const saved = await callNotes('save', {
    id: created.data.id,
    revision: created.data.bodyRevision,
    body: '组内相对优势估计。\n\n![图](../attachments/fig.png)',
  })
  assert.equal(saved.status, 200)
  const assetRes = await routes['/api/siling.notes-asset'].fetch(
    new Request('http://local/api/siling.notes-asset?session=browser&id=attachments%2Ffig.png'),
  )
  assert.equal(assetRes.status, 200)
  assert.equal(await assetRes.text(), 'pngbytes')

  const agent = { session: { id: notesChat, cwd: root } }
  const searchNotes = JSON.parse(await tools.siling_notes.execute({ action: 'search', query: 'GRPO' }, { agent }))
  assert.equal(searchNotes.length, 1)
  assert.equal(searchNotes[0].id, '专题笔记/GRPO 原理.md')
  const searchJournal = JSON.parse(await tools.siling_journal.execute({ action: 'search', query: 'GRPO' }, { agent }))
  assert.equal(searchJournal.length, 0)

  await callNotes('context', { id: created.data.id, selection: '组内相对优势' })
  assert.match(contexts['siling:notes'].text({ agent }), /siling_notes/)
  assert.match(contexts['siling:notes'].text({ agent }), /组内相对优势/)
  assert.equal(contexts['siling:journal'].text({ agent }), '')
})

test('journal revealTarget and reveal API open note files or parent folders safely on journal and notes spaces', async (t) => {
  const { root, j, id, topic } = await fixture(t)
  const nestedDir = join(j.base, '专题笔记/nested')
  await mkdir(nestedDir, { recursive: true })
  const nestedId = '专题笔记/nested/deep.md'
  await writeFile(join(j.base, nestedId), '深层笔记内容')

  const outsideFile = join(root, 'outside.md')
  const outsideDir = join(root, 'outside-dir')
  await writeFile(outsideFile, 'secret')
  await mkdir(outsideDir, { recursive: true })
  await symlink(outsideFile, join(j.base, '专题笔记/escape.md'))
  await symlink(outsideDir, join(j.base, '专题笔记/escape-dir'))

  assert.deepEqual(await j.revealTarget(id), {
    targetPath: join(j.base, id),
    dirPath: join(j.base, '每日日志'),
    kind: 'file',
  })
  assert.deepEqual(await j.revealTarget(nestedId), {
    targetPath: join(j.base, nestedId),
    dirPath: nestedDir,
    kind: 'file',
  })
  assert.deepEqual(await j.revealTarget(j.today()), {
    targetPath: join(j.base, '每日日志'),
    dirPath: join(j.base, '每日日志'),
    kind: 'dir',
  })
  assert.deepEqual(await j.revealTarget(''), {
    targetPath: j.base,
    dirPath: j.base,
    kind: 'dir',
  })

  await rm(join(j.base, '外部资料'), { recursive: true, force: true })
  assert.deepEqual(await j.revealTarget('外部资料/未创建.md'), {
    targetPath: j.base,
    dirPath: j.base,
    kind: 'dir',
  })

  for (const badId of [
    '../outside.md',
    '/etc/passwd',
    'attachments/x y.png',
    '.trash/abc/a.md',
    '专题笔记/.hidden.md',
    '专题笔记/not-md.txt',
    '非法分类/note.md',
    '专题笔记/escape.md',
    '专题笔记/escape-dir/note.md',
  ]) {
    await assert.rejects(j.revealTarget(badId))
  }

  const execCalls = []
  const fakeExec = async (cmd, args) => {
    execCalls.push({ cmd, args })
    return { stdout: '', stderr: '' }
  }
  await openPathInFileManager(
    { targetPath: '/tmp/notes/专题笔记/a.md', dirPath: '/tmp/notes/专题笔记', kind: 'file' },
    { platform: 'darwin', execFileImpl: fakeExec },
  )
  await openPathInFileManager(
    { targetPath: '/tmp/notes/每日日志', dirPath: '/tmp/notes/每日日志', kind: 'dir' },
    { platform: 'darwin', execFileImpl: fakeExec },
  )
  await openPathInFileManager(
    { targetPath: '/tmp/notes/专题笔记/a.md', dirPath: '/tmp/notes/专题笔记', kind: 'file' },
    { platform: 'linux', execFileImpl: fakeExec },
  )
  assert.deepEqual(execCalls, [
    { cmd: '/usr/bin/open', args: ['-R', '/tmp/notes/专题笔记/a.md'] },
    { cmd: '/usr/bin/open', args: ['/tmp/notes/每日日志'] },
    { cmd: 'xdg-open', args: ['/tmp/notes/专题笔记'] },
  ])
  await assert.rejects(
    openPathInFileManager(
      { targetPath: '/tmp/a.md', dirPath: '/tmp', kind: 'file' },
      { platform: 'freebsd', execFileImpl: fakeExec },
    ),
    /暂不支持/,
  )

  // Verify HTTP op: 'reveal' on both /api/siling.journal and /api/siling.notes without spawning real Finder
  const notesDir = join(root, '普通笔记')
  await mkdir(join(notesDir, '专题笔记'), { recursive: true })
  await writeFile(join(notesDir, '专题笔记/架构笔记.md'), '正文')
  const routes = {}
  const apiExecCalls = []
  const apiExec = async (cmd, args) => {
    apiExecCalls.push({ cmd, args })
    return { stdout: '', stderr: '' }
  }
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    tools: { register: () => {} },
    systemPrompt: { context: () => {} },
  }
  registerJournal(mockCtx, { root }, (s) => s?.cwd === root, (s) => assert.equal(s, 'browser'), {
    platform: 'darwin',
    execFileImpl: apiExec,
  })
  registerJournal(mockCtx, { root }, (s) => s?.cwd === root, (s) => assert.equal(s, 'browser'), {
    folder: '普通笔记',
    label: '普通笔记',
    apiPath: '/api/siling.notes',
    assetPath: '/api/siling.notes-asset',
    sessionPrefix: 'siling-notes-',
    contextName: 'siling:notes',
    toolName: 'siling_notes',
    platform: 'darwin',
    execFileImpl: apiExec,
  })

  const journalChat = 'siling-journal-' + crypto.randomUUID()
  const notesChat = 'siling-notes-' + crypto.randomUUID()
  const post = async (path, body) => {
    const res = await routes[path].fetch(
      new Request('http://local' + path, { method: 'POST', body: JSON.stringify(body) }),
    )
    return { status: res.status, data: await res.json() }
  }

  const r1 = await post('/api/siling.journal', { session: 'browser', chat: journalChat, op: 'reveal', id: topic })
  assert.equal(r1.status, 200)
  assert.equal(r1.data.ok, true)
  assert.equal(r1.data.kind, 'file')
  assert.equal(r1.data.path, join(j.base, topic))
  assert.equal(r1.data.dir, join(j.base, '专题笔记'))

  const r2 = await post('/api/siling.journal', { session: 'browser', chat: journalChat, op: 'reveal', id: j.today() })
  assert.equal(r2.status, 200)
  assert.equal(r2.data.kind, 'dir')
  assert.equal(r2.data.dir, join(j.base, '每日日志'))

  const r3 = await post('/api/siling.notes', {
    session: 'browser',
    chat: notesChat,
    op: 'reveal',
    id: '专题笔记/架构笔记.md',
  })
  assert.equal(r3.status, 200)
  assert.equal(r3.data.kind, 'file')
  assert.equal(r3.data.path, join(notesDir, '专题笔记/架构笔记.md'))

  assert.deepEqual(apiExecCalls, [
    { cmd: '/usr/bin/open', args: ['-R', join(j.base, topic)] },
    { cmd: '/usr/bin/open', args: [join(j.base, '每日日志')] },
    { cmd: '/usr/bin/open', args: ['-R', join(notesDir, '专题笔记/架构笔记.md')] },
  ])

  const badTraversal = await post('/api/siling.notes', {
    session: 'browser',
    chat: notesChat,
    op: 'reveal',
    id: '../outside.md',
  })
  assert.equal(badTraversal.status, 400)
  const badType = await post('/api/siling.notes', {
    session: 'browser',
    chat: notesChat,
    op: 'reveal',
    id: { bad: true },
  })
  assert.equal(badType.status, 400)
  const wrongChat = await post('/api/siling.notes', {
    session: 'browser',
    chat: journalChat,
    op: 'reveal',
    id: '专题笔记/架构笔记.md',
  })
  assert.equal(wrongChat.status, 400)
  assert.equal(apiExecCalls.length, 3)
})
