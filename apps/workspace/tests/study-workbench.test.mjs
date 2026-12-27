import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildCardIdentityMap,
  classifyAcademicUrl,
  extractPaperLinksFromClip,
  matchPaperCard,
  normalizePaperIdentity,
  suggestTitleForAcademicLink,
} from '../workspace/library/paper-link-utils.mjs'
import {
  MAX_MEDIA_TABS,
  clampSplitPct,
  closeTabAndPickNext,
  ensureNoteSession,
  labelForWebUrl,
  readNoteSessions,
  readStudyState,
  sanitizeWebUrl,
  upsertTab,
  writeNoteSessions,
  writeStudyState,
} from '../workspace/library/study-workbench-state.mjs'
import { ClipStore } from '../workspace/capture/clip.mjs'

function makeMemoryStorage() {
  const store = new Map()
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
}

test('paper-link-utils normalizes and classifies arXiv, DOI, and PDF URLs', () => {
  assert.equal(normalizePaperIdentity('https://arxiv.org/abs/2606.17846v2'), 'arxiv:2606.17846')
  assert.equal(normalizePaperIdentity('https://www.alphaxiv.org/pdf/2606.17846.pdf'), 'arxiv:2606.17846')
  assert.equal(normalizePaperIdentity('https://dx.doi.org/10.1000/XYZ123/'), 'doi:10.1000/xyz123')
  assert.equal(normalizePaperIdentity('ftp://example.com/a.pdf'), '')

  const arxiv = classifyAcademicUrl('https://arxiv.org/abs/2401.12345v1)。')
  assert.equal(arxiv?.kind, 'arxiv')
  assert.equal(arxiv?.identity, 'arxiv:2401.12345')
  assert.equal(arxiv?.downloadUrl, 'https://arxiv.org/pdf/2401.12345.pdf')

  const pdf = classifyAcademicUrl('https://example.org/files/RobotPolicy.pdf?download=1')
  assert.equal(pdf?.kind, 'pdf')
  assert.equal(pdf?.label, 'RobotPolicy')

  assert.equal(classifyAcademicUrl('https://news.ycombinator.com/item?id=123'), null)
})

test('extractPaperLinksFromClip dedupes source url and markdown links and matches cards', () => {
  const item = {
    source: { url: 'https://arxiv.org/abs/2401.12345', windowTitle: 'Cool Robot Paper - arXiv' },
    markdown:
      'See [PDF](https://arxiv.org/pdf/2401.12345.pdf) and [Second](https://arxiv.org/html/2501.00001) and https://example.org/demo.pdf',
  }
  const links = extractPaperLinksFromClip(item, 3)
  assert.equal(links.length, 3)
  assert.deepEqual(
    links.map((x) => x.identity),
    ['arxiv:2401.12345', 'arxiv:2501.00001', 'https://example.org/demo.pdf'],
  )

  const cards = [
    { id: 'p1', paperId: 'arxiv:2401.12345', title: 'Cool Robot Paper', hasPdf: true },
    { id: 'p2', url: 'https://example.org/demo.pdf', title: 'Demo Paper', hasPdf: false },
  ]
  const map = buildCardIdentityMap(cards)
  assert.equal(matchPaperCard(links[0], map)?.id, 'p1')
  assert.equal(matchPaperCard(links[1], map), null)
  assert.equal(matchPaperCard(links[2], map)?.id, 'p2')
  assert.equal(suggestTitleForAcademicLink(links[0], item.source.windowTitle), 'Cool Robot Paper')
})

test('study-workbench-state manages bounded tabs, close fallbacks, and URLs', () => {
  assert.equal(clampSplitPct(null, 50), 50)
  assert.equal(clampSplitPct('', 50), 50)
  assert.equal(clampSplitPct(undefined, 50), 50)
  assert.equal(clampSplitPct(10), 26)
  assert.equal(clampSplitPct(95), 74)
  assert.equal(clampSplitPct(52.34), 52.3)

  let tabs = []
  for (let i = 0; i < MAX_MEDIA_TABS + 3; i++) {
    tabs = upsertTab(tabs, { id: `paper:p${i}`, type: 'paper', title: `Paper ${i}` })
  }
  assert.equal(tabs.length, MAX_MEDIA_TABS)
  assert.equal(tabs[0].id, 'paper:p3')

  const updated = upsertTab(tabs, { id: 'paper:p5', type: 'paper', title: 'Renamed 5' })
  assert.equal(updated.length, MAX_MEDIA_TABS)
  assert.equal(updated.find((t) => t.id === 'paper:p5')?.title, 'Renamed 5')

  const closed = closeTabAndPickNext(
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    'b',
    'b',
  )
  assert.deepEqual(closed.tabs.map((t) => t.id), ['a', 'c'])
  assert.equal(closed.activeId, 'c')

  assert.equal(sanitizeWebUrl('arxiv.org/html/2401.12345'), 'https://arxiv.org/html/2401.12345')
  assert.equal(sanitizeWebUrl('javascript:alert(1)'), '')
  assert.equal(labelForWebUrl('https://www.arxiv.org/html/2401.12345'), 'arxiv.org/2401.12345')

  const mem = makeMemoryStorage()
  writeStudyState(
    {
      mediaTabs: [{ id: 'clip:main', type: 'clip', title: '随手剪藏' }],
      activeMediaId: 'clip:main',
      noteTabs: [{ id: 'note:notes:专题笔记/a.md', space: 'notes', docId: '专题笔记/a.md', title: 'a' }],
      activeNoteId: 'note:notes:专题笔记/a.md',
      notePaneOpen: true,
      chatFocus: 'note',
    },
    mem,
  )
  const restored = readStudyState(mem)
  assert.equal(restored?.chatFocus, 'note')
  assert.equal(restored?.noteTabs.length, 1)
})

test('ensureNoteSession isolates dedicated sessions per note and persists cleanly', () => {
  let seq = 0
  const fakeUuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
  const mem = makeMemoryStorage()

  const s1 = ensureNoteSession({}, 'notes', '专题笔记/A.md', { uuidFn: fakeUuid })
  assert.equal(s1.created, true)
  assert.match(s1.sessionId, /^siling-notes-00000000-0000-4000-8000-000000000001$/)

  const s1Again = ensureNoteSession(s1.map, 'notes', '专题笔记/A.md', { uuidFn: fakeUuid })
  assert.equal(s1Again.created, false)
  assert.equal(s1Again.sessionId, s1.sessionId)

  const s2 = ensureNoteSession(s1Again.map, 'notes', '专题笔记/B.md', { uuidFn: fakeUuid })
  assert.equal(s2.created, true)
  assert.notEqual(s2.sessionId, s1.sessionId)

  const sJournal = ensureNoteSession(s2.map, 'journal', '专题笔记/A.md', { uuidFn: fakeUuid })
  assert.equal(sJournal.created, true)
  assert.match(sJournal.sessionId, /^siling-journal-/)

  const s1Fresh = ensureNoteSession(sJournal.map, 'notes', '专题笔记/A.md', { forceNew: true, uuidFn: fakeUuid })
  assert.equal(s1Fresh.created, true)
  assert.notEqual(s1Fresh.sessionId, s1.sessionId)

  writeNoteSessions(s1Fresh.map, mem)
  const reloaded = readNoteSessions(mem)
  assert.equal(reloaded['notes::专题笔记/A.md'], s1Fresh.sessionId)
})

test('ClipStore.findBasketForNote resolves originating basket and deduped sibling notes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siling-clip-prov-'))
  try {
    const store = new ClipStore(root)
    await store.ensureLoaded()
    const basket = store.activeBasket()
    await store.setOptions(basket.id, { title: 'VLA 综述素材' })
    await store.recordSave(basket.id, { target: 'notes', id: '专题笔记/总览.md', title: '总览', targetLabel: '普通笔记' })
    await store.recordSave(basket.id, { target: 'journal', id: '专题笔记/日志1.md', title: '日志1', targetLabel: '具身学习日志' })
    await store.recordSave(basket.id, { target: 'notes', id: '专题笔记/总览.md', title: '总览', targetLabel: '普通笔记' })

    const found = store.findBasketForNote({ target: 'journal', id: '专题笔记/日志1.md' })
    assert.equal(found.basket?.id, basket.id)
    assert.equal(found.basket?.title, 'VLA 综述素材')
    assert.equal(found.siblings.length, 2)

    const byFrontmatter = store.findBasketForNote({
      target: 'notes',
      id: '专题笔记/未命中回执.md',
      sourceBasketId: basket.id,
    })
    assert.equal(byFrontmatter.basket?.id, basket.id)

    const missing = store.findBasketForNote({ target: 'notes', id: '专题笔记/无关.md' })
    assert.equal(missing.basket, null)
    assert.deepEqual(missing.siblings, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
