import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CompanionServer } from '../agent-hub/companion-server.mjs'
import {
  canonicalizeWebUrl,
  createWebUpstreamService,
  extractArxivIdFromUrlOrText,
  extractGitHubRepo,
  formatRelativeAgeZh,
  parseWebTarget,
} from '../workspace/capture/web-upstream.mjs'

test('parseWebTarget recognizes arXiv, HF Papers, OpenReview, GitHub repos, and general URLs', () => {
  const arxiv = parseWebTarget({ url: 'https://arxiv.org/abs/2501.12345v2?utm_source=x#top' })
  assert.equal(arxiv.kind, 'paper')
  assert.equal(arxiv.arxivId, '2501.12345v2')
  assert.equal(arxiv.baseArxivId, '2501.12345')
  assert.equal(arxiv.paperId, 'arxiv:2501.12345')
  assert.equal(arxiv.canIngestPaper, true)
  assert.equal(arxiv.url, 'https://arxiv.org/abs/2501.12345v2')

  const hf = parseWebTarget({ url: 'https://huggingface.co/papers/2409.00001' })
  assert.equal(hf.kind, 'paper')
  assert.equal(hf.baseArxivId, '2409.00001')

  const gh = parseWebTarget({ url: 'https://github.com/deepseek-ai/DeepSeek-V3/tree/main' })
  assert.equal(gh.kind, 'repo')
  assert.equal(gh.githubRepo, 'deepseek-ai/DeepSeek-V3')
  assert.equal(gh.canIngestPaper, false)

  const ghReserved = parseWebTarget({ url: 'https://github.com/settings/tokens' })
  assert.equal(ghReserved.githubRepo, '')
  assert.equal(ghReserved.kind, 'web')

  assert.equal(extractArxivIdFromUrlOrText('https://alphaxiv.org/pdf/2312.11805.pdf'), '2312.11805')
  assert.equal(extractGitHubRepo('https://github.com/openai/codex.git'), 'openai/codex')
  assert.equal(canonicalizeWebUrl('https://example.com/post/?utm_medium=social&id=7#sec'), 'https://example.com/post/?id=7')
  assert.equal(formatRelativeAgeZh(Date.now() - 2 * 86_400_000), '2 天前')
})

test('createWebUpstreamService.lookup surfaces PaperCatalog, API markers, Notes, and Surveys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siling-web-lookup-'))
  try {
    const fakeCatalogItems = new Map([
      [
        'cat-paper-1',
        {
          id: 'cat-paper-1',
          paperId: 'arxiv:2501.12345',
          key: 'arxiv:2501.12345',
          title: 'Personal Agent Architecture',
          urls: ['https://arxiv.org/abs/2501.12345'],
          tags: ['agent', 'personal'],
          archive: [
            {
              date: new Date(Date.now() - 14 * 86_400_000).toISOString(),
              highlights: { first: 'Upstream-native personal agent workbench' },
            },
          ],
          managed: [],
          queue: [{ id: 'q1', done: true }],
        },
      ],
    ])

    const svc = createWebUpstreamService({
      papers: { root, api: 'http://127.0.0.1:8787' },
      ensureResearch: async () => ({
        catalog: {
          items: fakeCatalogItems,
          refresh: async () => {},
        },
      }),
      ensureNotes: async () => ({
        journal: {
          list: async () => ({
            items: [
              {
                id: '专题笔记/agent-notes.md',
                title: '个人 Agent 调研笔记',
                summary: '对比了 github.com/deepseek-ai/DeepSeek-V3 与 arxiv:2501.12345',
                updated: new Date(Date.now() - 3 * 86_400_000).toISOString(),
                tags: ['agent'],
              },
            ],
          }),
        },
      }),
      ensureEmbodied: async () => ({ journal: { list: async () => ({ items: [] }) } }),
      ensureSurvey: async () => ({
        store: {
          list: async () => [
            {
              id: 'sv-1',
              title: '2026 Agent Landscape',
              papers: [{ arxivId: '2501.12345', title: 'Personal Agent Architecture' }],
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: {
            paper_id: 'arxiv:2501.12345',
            active_markers: ['starred'],
            has_document: true,
          },
        }),
      }),
    })

    // 1. Lookup arXiv paper
    const paperRes = await svc.lookup({ url: 'https://arxiv.org/abs/2501.12345v3' })
    assert.equal(paperRes.ok, true)
    assert.equal(paperRes.matched, true)
    assert.equal(paperRes.alreadyInLibrary, true)
    assert.match(paperRes.summaryBadge, /馆藏已有/)
    assert.match(paperRes.summaryBadge, /已星标/)
    assert.equal(paperRes.matches.some((m) => m.type === 'paper' && m.openHash.includes('paper=cat-paper-1')), true)
    assert.equal(paperRes.matches.some((m) => m.type === 'note' && m.openHash.includes('section=notes')), true)
    assert.equal(paperRes.matches.some((m) => m.type === 'survey'), true)

    // 2. Lookup GitHub repo mentioned in notes
    const repoRes = await svc.lookup({ url: 'https://github.com/deepseek-ai/DeepSeek-V3' })
    assert.equal(repoRes.matched, true)
    assert.equal(repoRes.githubRepo, 'deepseek-ai/DeepSeek-V3')
    assert.equal(repoRes.matches[0].type, 'note')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('createWebUpstreamService supports clip, Quick Chat native+web fallback, and paper ingest with graceful queue fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siling-web-ops-'))
  try {
    const addedClips = []
    const hubEvents = []
    let desktopOnline = true
    let downloadShouldFail = false

    const svc = createWebUpstreamService({
      papers: { root, api: '' },
      hub: { notifyWorkspaceUpdated: (ev) => hubEvents.push(ev) },
      ensureClip: async () => ({
        store: {
          add: async (item) => {
            addedClips.push(item)
            return { basketId: 'b-1', count: addedClips.length, label: item.windowTitle || 'clip', strategy: 'html' }
          },
          requestFocus: () => {},
        },
      }),
      ensureResearch: async () => ({
        catalog: {
          items: new Map(),
          invalidate: () => {},
          refresh: async () => {},
        },
      }),
      desktopActionImpl: async ({ action, payload }) => {
        if (!desktopOnline) return { delivered: false, reason: 'offline' }
        return { delivered: true, action, payload }
      },
      downloadPaperImpl: async (_r, p) => {
        if (downloadShouldFail) throw new Error('目标链接需要登录')
        return {
          paperId: 'arxiv:2502.99999',
          title: p.title || 'Test Paper',
          url: p.url,
          pdfPath: join(root, 'papers/inbox/test.pdf'),
          ingested: true,
          processed: true,
          pageCount: 12,
          reused: false,
        }
      },
      queueCommandImpl: async (_r, input) => ({
        id: 'queue-item-1',
        title: input.title,
        url: input.url,
      }),
    })

    // 1. Clip webpage
    const clipRes = await svc.clip({
      url: 'https://blog.example.com/post',
      title: 'Deep Dive on Agents',
      html: '<article><p>Hello world</p></article>',
      text: 'Hello world',
    })
    assert.equal(clipRes.ok, true)
    assert.equal(clipRes.count, 1)
    assert.equal(addedClips[0].appName, 'Chrome · blog.example.com')

    // 2. Quick Chat -> native Siling.app when online
    const qcNative = await svc.quickChat({
      url: 'https://blog.example.com/post',
      title: 'Deep Dive on Agents',
      text: 'Selected paragraph',
    })
    assert.equal(qcNative.mode, 'native')
    assert.equal(qcNative.attached, true)

    // 3. Quick Chat -> browser staged fallback when Siling.app is offline
    desktopOnline = false
    const qcWeb = await svc.quickChat({
      url: 'https://blog.example.com/post',
      title: 'Deep Dive on Agents',
      text: 'Full article text',
    })
    assert.equal(qcWeb.mode, 'web')
    assert.ok(qcWeb.stageId)
    assert.match(qcWeb.openQuery, /\?view=quick-chat&stage=/)
    const consumed = svc.consumeStagedQuickChatContext(qcWeb.stageId)
    assert.equal(consumed.pageUrl, 'https://blog.example.com/post')
    assert.equal(svc.consumeStagedQuickChatContext(qcWeb.stageId), null, 'staged context should be one-time consumed')

    // 4. Ingest paper happy path
    const ingOk = await svc.ingestPaper({ url: 'https://arxiv.org/abs/2502.99999', title: 'Test Paper' })
    assert.equal(ingOk.ok, true)
    assert.equal(ingOk.downloaded, true)
    assert.equal(ingOk.processed, true)
    assert.equal(ingOk.queued, true)
    assert.equal(ingOk.paperId, 'arxiv:2502.99999')

    // 5. Ingest paper partial fallback: PDF fails, still queued with warning
    downloadShouldFail = true
    const ingFallback = await svc.ingestPaper({ url: 'https://openreview.net/forum?id=abc123', title: 'Paywalled' })
    assert.equal(ingFallback.ok, true)
    assert.equal(ingFallback.downloaded, false)
    assert.equal(ingFallback.queued, true)
    assert.match(ingFallback.warning, /登录/)
    assert.ok(hubEvents.length >= 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CompanionServer routes /companion/web/* with strict Bearer auth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'siling-companion-web-'))
  const token = 'test-companion-token-1234567890'
  const mockHub = {
    dataDir: dir,
    store: { ensureCompanionToken: async () => token },
    recordDiagnostic: () => {},
    getWebUpstreamHandler: () => ({
      lookup: async (p) => ({ ok: true, matched: true, echoUrl: p.url }),
      clip: async (p) => ({ ok: true, count: 2, title: p.title }),
      quickChat: async () => ({ ok: true, mode: 'native' }),
      ingestPaper: async (p) => ({ ok: true, paperId: 'arxiv:2501.00001', url: p.url }),
      openWorkspace: async (p) => ({ ok: true, mode: 'native', hash: p.hash }),
    }),
  }

  const srv = new CompanionServer({ hub: mockHub, port: 0 })
  try {
    const info = await srv.start()

    // Unauthorized request must fail with 401
    const unauth = await fetch(`${info.url}/companion/web/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://arxiv.org/abs/2501.00001' }),
    })
    assert.equal(unauth.status, 401)

    // Authorized lookup succeeds
    const lookupRes = await fetch(`${info.url}/companion/web/lookup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://arxiv.org/abs/2501.00001' }),
    })
    assert.equal(lookupRes.status, 200)
    const lookupJson = await lookupRes.json()
    assert.equal(lookupJson.matched, true)
    assert.equal(lookupJson.echoUrl, 'https://arxiv.org/abs/2501.00001')

    // Authorized ingest-paper succeeds
    const ingestRes = await fetch(`${info.url}/companion/web/ingest-paper`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://arxiv.org/abs/2501.00001' }),
    })
    assert.equal(ingestRes.status, 200)
    const ingestJson = await ingestRes.json()
    assert.equal(ingestJson.paperId, 'arxiv:2501.00001')
  } finally {
    await srv.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
