import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Journal } from '../workspace/notes/journal.mjs'
import {
  ScratchpadStore,
  registerScratchpad,
  suggestPromoteTitle,
} from '../workspace/notes/scratchpad.mjs'

async function makeTempRoot() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'siling-scratchpad-test-')))
  await mkdir(join(dir, '普通笔记'), { recursive: true })
  await mkdir(join(dir, '具身学习日志'), { recursive: true })
  return dir
}

test('ScratchpadStore: auto-creates Untitled-1, persists across reload (hot exit), closes to trash and restores', async () => {
  const root = await makeTempRoot()
  try {
    const store1 = new ScratchpadStore(root)
    const initial = await store1.view()
    assert.equal(initial.pages.length, 1)
    assert.equal(initial.pages[0].title, 'Untitled-1')
    assert.equal(initial.pages[0].language, 'markdown')
    assert.equal(initial.pages[0].mode, 'source')
    assert.equal(initial.nonEmptyCount, 0)

    const p1Id = initial.pages[0].id
    await store1.save({
      id: p1Id,
      content: '# 临时想法\n- 第一条\n- 第二条',
      language: 'markdown',
      mode: 'preview',
    })

    const created = await store1.create({
      language: 'python',
      content: 'print("hello scratchpad")\n',
    })
    assert.equal(created.page.title, 'Untitled-2')
    assert.equal(created.page.language, 'python')
    assert.equal(created.page.mode, 'source')
    assert.equal(created.state.pages.length, 2)
    assert.equal(created.state.activeId, created.page.id)

    await store1.rename(created.page.id, '快速脚本')
    const afterRename = await store1.get(created.page.id)
    assert.equal(afterRename.title, '快速脚本')

    // Hot-exit reload from a brand new ScratchpadStore instance
    const store2 = new ScratchpadStore(root)
    const reloaded = await store2.view({ includeBodies: true })
    assert.equal(reloaded.pages.length, 2)
    assert.equal(reloaded.activeId, created.page.id)
    assert.equal(reloaded.bodies[p1Id], '# 临时想法\n- 第一条\n- 第二条')
    assert.equal(reloaded.bodies[created.page.id], 'print("hello scratchpad")\n')
    assert.equal(reloaded.nonEmptyCount, 2)

    // Close non-empty tab -> moves to closed trash
    const closedRes = await store2.close(created.page.id)
    assert.equal(closedRes.state.pages.length, 1)
    assert.equal(closedRes.state.closed.length, 1)
    assert.equal(closedRes.closedItem.title, '快速脚本')
    assert.equal(closedRes.state.activeId, p1Id)

    // Restore most recently closed tab (⌘⇧T behavior)
    const restored = await store2.restore()
    assert.equal(restored.page.title, '快速脚本')
    assert.equal(restored.page.content, 'print("hello scratchpad")\n')
    assert.equal(restored.state.pages.length, 2)
    assert.equal(restored.state.closed.length, 0)

    // Closing empty tab does NOT pollute recently closed
    const emptyTab = await store2.create()
    assert.equal(emptyTab.page.title, 'Untitled-3')
    const closedEmpty = await store2.close(emptyTab.page.id)
    assert.equal(closedEmpty.closedItem, null)
    assert.equal(closedEmpty.state.closed.length, 0)

    // Closing the last remaining tabs always spawns a fresh clean Untitled tab
    await store2.close(restored.page.id)
    const lastClosed = await store2.close(p1Id)
    assert.equal(lastClosed.state.pages.length, 1)
    assert.equal(lastClosed.state.pages[0].hasContent, false)
    assert.equal(lastClosed.state.closed.length, 2)

    // Purge closed
    const purgedOne = await store2.purgeClosed(lastClosed.state.closed[0].id)
    assert.equal(purgedOne.state.closed.length, 1)
    const purgedAll = await store2.purgeClosed()
    assert.equal(purgedAll.state.closed.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('registerScratchpad HTTP API: CRUD + promote to 普通笔记 & 具身学习日志 + workspace.updated events', async () => {
  const root = await makeTempRoot()
  try {
    const routes = new Map()
    const events = []
    const ctx = {
      connection: {
        fetch: {
          register(spec) {
            routes.set(spec.path, spec.fetch)
          },
        },
      },
      agentHub: {
        notifyWorkspaceUpdated(ev) {
          events.push(ev)
        },
      },
    }
    const notesJournal = new Journal(root, { folder: '普通笔记', label: '普通笔记' })
    const embodiedJournal = new Journal(root, { folder: '具身学习日志', label: '具身学习日志' })
    const papers = { root }

    registerScratchpad(ctx, papers, () => true, (id) => id, {
      journals: {
        notes: { journal: notesJournal },
        journal: { journal: embodiedJournal },
      },
    })

    const handler = routes.get('/api/siling.scratchpad')
    assert.ok(handler, 'route /api/siling.scratchpad should be registered')

    const callApi = async (body) => {
      const req = new Request('http://127.0.0.1/api/siling.scratchpad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'browse-test-session', ...body }),
      })
      const res = await handler(req)
      const data = await res.json()
      return { status: res.status, data }
    }

    const v0 = await callApi({ op: 'view' })
    assert.equal(v0.status, 200)
    assert.equal(v0.data.pages.length, 1)
    const pageId = v0.data.pages[0].id

    const saved = await callApi({
      op: 'save',
      id: pageId,
      content: '# 会议临时记录\n\n- 确认数据管线延迟\n- 下周三评审',
      clientId: 'client-A',
    })
    assert.equal(saved.status, 200)
    assert.equal(events.at(-1)?.module, 'scratchpad')
    assert.equal(events.at(-1)?.clientId, 'client-A')

    // Promote to 普通笔记 with closeAfter: true
    const promoted = await callApi({
      op: 'promote',
      id: pageId,
      target: 'notes',
      group: '专题笔记',
      title: '会议临时记录',
      closeAfter: true,
      clientId: 'client-A',
    })
    assert.equal(promoted.status, 200)
    assert.equal(promoted.data.ok, true)
    assert.equal(promoted.data.target, 'notes')
    assert.ok(promoted.data.doc.id.includes('会议临时记录'))

    // Verify the promoted Markdown file exists on disk under 普通笔记/专题笔记/
    const savedMd = await readFile(join(root, '普通笔记', promoted.data.doc.id), 'utf8')
    assert.ok(savedMd.includes('确认数据管线延迟'))

    // Verify original tab was closed into recently closed and a fresh clean tab exists
    assert.equal(promoted.data.state.closed.length, 1)
    assert.equal(promoted.data.state.pages.length, 1)
    assert.equal(promoted.data.state.pages[0].hasContent, false)

    // Verify code scratchpad wraps in fenced code block when promoted to journal
    const pyTab = await callApi({
      op: 'create',
      language: 'python',
      content: 'def fib(n):\n    return n\n',
    })
    const promotedPy = await callApi({
      op: 'promote',
      id: pyTab.data.page.id,
      target: 'journal',
      group: '专题笔记',
      title: 'Fib 片段',
      closeAfter: false,
    })
    assert.equal(promotedPy.status, 200)
    const journalMd = await readFile(join(root, '具身学习日志', promotedPy.data.doc.id), 'utf8')
    assert.ok(journalMd.includes('```python'))
    assert.ok(journalMd.includes('def fib(n):'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('suggestPromoteTitle extracts clean heading or first line', () => {
  assert.equal(suggestPromoteTitle({ customTitle: '自定义标题' }, '# 忽略'), '自定义标题')
  assert.equal(suggestPromoteTitle({}, '\n\n## 具身策略思考\n正文'), '具身策略思考')
  assert.equal(suggestPromoteTitle({}, '- [ ] 待办事项 A'), '待办事项 A')
})
