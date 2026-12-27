import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, realpath, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { library } from './library-root.mjs'
import { PaperIndex } from '../paper-index/index.mjs'
import { Workspace } from '../workspace/shell/state.mjs'
import { readNote, saveNote } from '../workspace/notes/notes.mjs'
import { apply } from '../workspace/index.mjs'

const structured =
  '---\ntitle: Attention Planner\nretrieval_keywords: [latency, caches]\n---\n## 1. First Impression\n**Core Idea**\n\nCompare tokens.\n\n**Research Delta**\n\nA measured gain.\n\n## 2. Key Insights\nOnlyDeepTerm is excluded from the light index.'
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'siling-workspace-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function file(rel, content) {
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
    return path
  }
  await file('papers/planner.md', structured)
  for (const [ver, question] of [
    ['20260101', 'budget'],
    ['20260201', 'rollout'],
  ]) {
    await file(
      'data/output/readings/r/' + ver + '/reading.md',
      '# Robot study\n\n## Source facts\n\nAn extraction with a gripper.',
    )
    await file(
      'data/output/readings/r/' + ver + '/context.json',
      JSON.stringify({
        title: 'Robot Study',
        paper_id: 'p-robot',
        user_question: question,
        markdown_path: join(root, 'data/processed/documents/r/paper.md'),
        processed_at: ver,
      }),
    )
  }
  await file('data/processed/documents/r/paper.md', '# The study\nA real gripper experiment.')
  const index = new PaperIndex(root, 'http://127.0.0.1:1')
  await index.refresh()
  return { root, file, index }
}
test('layered and legacy retrieval, archived versions, and filesystem updates', async (t) => {
  const { index, file } = await fixture(t),
    overview = index.search()
  assert.equal(overview.groups, 2)
  assert.equal(overview.notes, 3)
  assert.equal(overview.structured, 1)
  assert.equal(index.search('OnlyDeepTerm').items.length, 0)
  const planner = index.search('caches measured').items[0]
  assert.equal(index.compare([planner.id])[0].axes['Research Delta'], 'A measured gain.')
  assert.match((await index.detail(planner.id)).markdown, /OnlyDeepTerm/)
  assert.equal(index.search('budget').items[0].versions, 2)
  assert.match(index.search('budget').items[0].source, /20260101/)
  await file('papers/planner.md', structured.replace('latency', 'inference'))
  index.nextScan = 0
  await index.refresh()
  assert.equal(index.search('inference').items.length, 1)
  assert.equal(index.search('latency').items.length, 0)
})
test('evidence fallback reports real line anchors and refuses external originals', async (t) => {
  const { index, root } = await fixture(t),
    id = index.search('robot').items[0].id
  const result = await index.evidence(id, 'gripper')
  assert.equal(result.items[0].line, 2)
  assert.equal(result.items[0].chunk_id, null)
  assert.equal(result.items[0].page_start, null)
  await symlink(join(root, 'papers/planner.md'), join(root, 'data/processed/documents/r/link.md'))
  index.lookup(id).markdownPath = join(root, 'data/processed/documents/r/link.md')
  assert.deepEqual((await index.evidence(id, 'Attention')).items, [])
})
test('session-scoped agent and GUI share operations, review and restart state', async (t) => {
  const { index, root } = await fixture(t)
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'data/runtime/dsh-siling')
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  })
  let tool, route, context
  const sessions = new Map([
    ['A', { id: 'A', cwd: root }],
    ['B', { id: 'B', cwd: root }],
    ['C', { id: 'C', cwd: '/elsewhere' }],
  ])
  const host = {
    connection: {
      fetch: {
        register: (r) => {
          route = r
        },
      },
    },
    libraryPapers: index,
    sessions,
    workingDirectory: { get: (s) => s.cwd },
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
  }
  apply(host)
  const gui = async (session, op, body = {}) => {
    const r = await route.fetch(
      new Request('http://localhost/api/siling.workspace', {
        method: 'POST',
        body: JSON.stringify({ op, session, ...body }),
      }),
    )
    return r.json()
  }
  const agent = { session: sessions.get('A') },
    exec = { agent, signal: AbortSignal.timeout(3000) }
  const found = JSON.parse(await tool.execute({ action: 'search', query: 'caches' }, exec))
  assert.equal(found.results.length, 1)
  const a = await gui('A', 'view'),
    b = await gui('B', 'view')
  assert.equal(a.state.query, 'caches')
  assert.equal(b.state.query, '')
  const ids = index.search().items.map((r) => r.id)
  await gui('A', 'act', { action: 'select', ids, expected: a.state.revision })
  assert.equal(JSON.parse(context.text({ agent }).split('\n').at(-1)).selected.length, 2)
  const general = { session: { id: 'siling-general-' + crypto.randomUUID(), cwd: root } }
  await tool.execute({ action: 'search', query: 'caches' }, { ...exec, agent: general })
  assert.equal(context.text({ agent: general }), '')
  await tool.execute({ action: 'compare', ids }, exec)
  assert.equal((await gui('A', 'view')).state.page, 'compare')
  assert.equal(context.text({ agent: { session: sessions.get('C') } }), '')
  await assert.rejects(
    tool.execute({ action: 'search', query: 'x' }, { ...exec, agent: { session: sessions.get('C') } }),
  )
  assert.match((await gui('C', 'view')).error, /Library/)
  await tool.execute(
    { action: 'draft', ids, title: 'A review', body: 'Human confirmation is required' },
    exec,
  )
  await assert.rejects(tool.execute({ action: 'save' }, exec))
  assert.equal((await gui('A', 'view')).state.page, 'draft')
  const original = (await gui('A', 'view')).state
  apply(host)
  assert.deepEqual((await gui('A', 'view')).state, original)
  assert.match((await gui('A', 'act', { action: 'browse', expected: 0 })).error, /已变化/)
})
test('concurrent compare-and-set serializes edits and never saves an obsolete draft', async (t) => {
  const { index } = await fixture(t),
    work = new Workspace(index, async () => ({ noteId: 'n', revision: 1 }))
  const ids = index.search().items.map((r) => r.id)
  const results = await Promise.allSettled([
    work.apply('s', { action: 'select', ids, expected: 0 }),
    work.apply('s', { action: 'search', query: 'x', expected: 0 }),
  ])
  assert.deepEqual(
    results.map((x) => x.status),
    ['fulfilled', 'rejected'],
  )
  const { draft } = await work.apply('s', { action: 'draft', title: 'draft', body: 'body' })
  await assert.rejects(work.apply('s', { action: 'save', draftId: draft.id }, false))
  await assert.rejects(work.apply('s', { action: 'save', draftId: 'outdated' }, true))
  assert.equal((await work.apply('s', { action: 'save', draftId: draft.id }, true)).saved.noteId, 'n')
})
test('reviewed draft uses real Library CLI with retry identity in isolated storage', async (t) => {
  const { root } = await fixture(t)
  const storage = { database: join(root, 'testing.sqlite'), notesDir: join(root, 'test-notes') }
  const draft = {
    title: 'Temporary comparison',
    body: 'Compared two archived notes.',
    id: 'dsh-test-review',
    sources: ['AGENTS.md'],
    paperIds: [],
  }
  const a = await saveNote(library, draft, storage),
    b = await saveNote(library, draft, storage)
  const base = await readNote(library, a.noteId, storage)
  const revision = { ...draft, id: 'dsh-test-update', base, body: 'Reviewed a revised comparison.' }
  const updated = await saveNote(library, revision, storage)
  assert.equal(updated.revision, 2)
  assert.equal((await saveNote(library, revision, storage)).revision, 2)
  await assert.rejects(saveNote(library, { ...revision, id: 'dsh-stale-update' }, storage))
  assert.equal((await readNote(library, a.noteId, storage)).body, revision.body)
  assert.equal(a.noteId, b.noteId)
  assert.equal(a.revision, 1)
  assert.match(
    await readFile(join(storage.notesDir, 'views', a.noteId + '.md'), 'utf8'),
    /Reviewed a revised comparison/,
  )
})
