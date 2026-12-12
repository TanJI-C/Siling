import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLocalPathReferences } from '../workspace/capture/clip-files.mjs'
import {
  convertBoxTablesInText,
  extractClipContent,
  htmlToMarkdown,
} from '../workspace/capture/clip-markdown.mjs'
import { registerClip } from '../workspace/capture/clip.mjs'
import { Journal } from '../workspace/notes/journal.mjs'
import { PromptRegistry } from '../workspace/library/prompts.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

test('htmlToMarkdown preserves GFM tables, ChatGPT code headers, KaTeX math, lists, and links', () => {
  const html = `
    <div class="markdown prose">
      <h2>Reward Shaping 对比</h2>
      <p>核心公式为 <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">r_t = \\alpha R_{\\text{task}} + \\beta R_{\\text{dense}}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">rt = αRtask + βRdense</span></span>，详见 <a href="https://arxiv.org/abs/2501.00001">原论文</a>。</p>
      <div class="katex-display"><span class="katex"><math display="block"><annotation encoding="application/x-tex">J(\\theta) = \\mathbb{E}[\\sum_t \\gamma^t r_t]</annotation></math><span class="katex-html">J(theta)=E[...]</span></span></div>
      <table>
        <thead>
          <tr><th>方法</th><th>优势</th><th>风险 | 代价</th></tr>
        </thead>
        <tbody>
          <tr><td><strong>Sparse</strong></td><td>目标对齐<br>无偏</td><td>探索难，需 <code>HRL</code></td></tr>
          <tr><td><em>Dense</em></td><td>收敛快</td><td>易 reward hacking</td></tr>
        </tbody>
      </table>
      <div class="code-wrap">
        <div class="code-header"><span>python</span><button>Copy code</button></div>
        <pre><code class="language-python">def reward(s, a):
    return 1.0 if s.done else -0.01
</code></pre>
      </div>
      <ul>
        <li><input type="checkbox" checked /> 保留表格结构</li>
        <li><input type="checkbox" /> 补充消融实验
          <ol>
            <li>对比不同 <code>beta</code></li>
            <li>验证泛化性</li>
          </ol>
        </li>
      </ul>
      <blockquote><p>注意：讨论摘录需二次核对原文实验条件。</p></blockquote>
    </div>
  `
  const md = htmlToMarkdown(html)
  assert.match(md, /## Reward Shaping 对比/)
  assert.match(md, /\$r_t = \\alpha R_\{\\text\{task\}\} \+ \\beta R_\{\\text\{dense\}\}\$/)
  assert.ok(!md.includes('rt = αRtask'), 'should skip .katex-html visual duplicate')
  assert.match(md, /\$\$\nJ\(\\theta\) = \\mathbb\{E\}\[\\sum_t \\gamma\^t r_t\]\n\$\$/)
  assert.match(md, /\[原论文\]\(https:\/\/arxiv\.org\/abs\/2501\.00001\)/)
  assert.match(md, /\| 方法 \| 优势 \| 风险 \\\| 代价 \|/)
  assert.match(md, /\| --- \| --- \| --- \|/)
  assert.match(md, /\| \*\*Sparse\*\* \| 目标对齐<br>无偏 \| 探索难，需 `HRL` \|/)
  assert.match(md, /```python\ndef reward\(s, a\):\n    return 1\.0 if s\.done else -0\.01\n```/)
  assert.ok(!md.includes('Copy code'), 'should strip copy button UI noise')
  assert.match(md, /- \[x\] 保留表格结构/)
  assert.match(md, /- \[ \] 补充消融实验/)
  assert.match(md, /  1\. 对比不同 `beta`/)
  assert.match(md, /> 注意：讨论摘录需二次核对原文实验条件。/)
})

test('extractClipContent handles Claude Code terminal box tables and ignores syntax-colored HTML', () => {
  const terminalText = [
    '对比结论如下：',
    '╭──────────────┬────────────┬──────────────────╮',
    '│ Framework    │ Latency    │ Notes            │',
    '├──────────────┼────────────┼──────────────────┤',
    '│ Swift Panel  │ <10ms      │ Floats over      │',
    '│              │            │ full-screen apps │',
    '├──────────────┼────────────┼──────────────────┤',
    '│ Browser Tab  │ ~120ms     │ Switches Space   │',
    '╰──────────────┴────────────┴──────────────────╯',
  ].join('\n')

  const res = extractClipContent({
    html: '<div style="font-family: Menlo; color: #fff"><span>ignored syntax html</span></div>',
    text: terminalText,
    appName: 'Ghostty',
    bundleId: 'com.mitchellh.ghostty',
    windowTitle: 'claude — Library',
  })

  assert.equal(res.sourceLabel, 'Claude Code')
  assert.equal(res.strategy, 'terminal-box-table')
  assert.ok(res.features.includes('table'))
  assert.match(res.markdown, /\| Framework \| Latency \| Notes \|/)
  assert.match(res.markdown, /\| Swift Panel \| <10ms \| Floats over full-screen apps \|/)
  assert.match(res.markdown, /\| Browser Tab \| ~120ms \| Switches Space \|/)
  assert.ok(!res.markdown.includes('ignored syntax html'))
})

test('extractClipContent preserves raw Markdown from Copy Markdown button and detects nested code fences', () => {
  const rawMd = '## Summary\n\n```md\n```python\nprint(1)\n```\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
  const copyRes = extractClipContent({
    html: '<div><span>' + rawMd + '</span></div>',
    text: rawMd,
    appName: 'Google Chrome',
    windowTitle: 'ChatGPT',
    url: 'https://chatgpt.com/c/123',
  })
  assert.equal(copyRes.sourceLabel, 'ChatGPT')
  assert.equal(copyRes.strategy, 'plain-markdown')
  assert.equal(copyRes.markdown, rawMd)

  // Dynamic fence length when HTML <pre> contains triple backticks
  const fenced = htmlToMarkdown('<pre><code class="language-markdown">```js\nconst x = 1\n```</code></pre>')
  assert.match(fenced, /^````markdown\n```js\nconst x = 1\n```\n````$/)
})

test('convertBoxTablesInText leaves non-table text intact', () => {
  const plain = 'Just a normal paragraph with a │ pipe symbol.'
  const out = convertBoxTablesInText(plain)
  assert.equal(out.converted, false)
  assert.equal(out.text, plain)
})

test('htmlToMarkdown keeps partial orphan <li> selections as Markdown bullet items', () => {
  const partialHtml = '<li><strong>Swift 单测</strong>：5/5 通过</li><li><strong>Node 单测</strong>：43/43 通过</li>'
  const md = htmlToMarkdown(partialHtml)
  assert.match(md, /^- \*\*Swift 单测\*\*：5\/5 通过/m)
  assert.match(md, /^- \*\*Node 单测\*\*：43\/43 通过/m)
})

test('registerClip manages basket persistence, optional toggles, Agent proposals, and multi-destination saves', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'siling-clip-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await writeFile(join(root, 'docs/NOTE_METADATA_SPEC.md'), '# Spec\n')
  await writeFile(
    join(root, '普通笔记/专题笔记/VLA Reward 笔记.md'),
    '---\ntype: topic\ntitle: "VLA Reward 笔记"\n---\n\n已有内容段落。\n',
  )

  const notesJournal = new Journal(root, { folder: '普通笔记', label: '普通笔记' })
  const embodiedJournal = new Journal(root, { folder: '具身学习日志', label: '具身学习日志' })
  const prompts = new PromptRegistry(root, { codexSkillsDir: join(root, 'empty-skills') })

  let clipHandler, clipContextFn, clipTool
  const fakeCtx = {
    connection: { fetch: { register: (r) => { if (r.path === '/api/siling.clip') clipHandler = r.fetch } } },
    systemPrompt: { context: (c) => { if (c.name === 'siling:clip') clipContextFn = c.text } },
    tools: { register: (tool) => { if (tool.name === 'siling_clip') clipTool = tool } },
  }
  const storageDir = join(root, 'data/runtime/clips')
  const { store } = registerClip(
    fakeCtx,
    { root },
    (session) => Boolean(session),
    (id) => {
      if (id !== 'browse-test') throw Error('unauthorized session')
      return id
    },
    {
      prompts,
      storageDir,
      journals: {
        notes: { journal: notesJournal, metaManager: null },
        journal: { journal: embodiedJournal, metaManager: null },
      },
    },
  )

  const callApi = async (body, expectedStatus = 200) => {
    const res = await clipHandler(
      new Request('http://127.0.0.1/api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    assert.equal(res.status, expectedStatus)
    return res.json()
  }

  // 1. Native Swift clipper adds multiple snippets concurrently
  const [add1, add2] = await Promise.all([
    callApi({
      session: 'native-clipper',
      op: 'add',
      html: '<table><thead><tr><th>方案</th><th>特点</th></tr></thead><tbody><tr><td>A</td><td>原生浮窗</td></tr></tbody></table>',
      text: '方案 特点 A 原生浮窗',
      appName: 'Google Chrome',
      windowTitle: 'ChatGPT - Quick Clip',
      url: 'https://chatgpt.com/c/demo',
    }),
    callApi({
      session: 'native-clipper',
      op: 'add',
      text: '第二段来自 Antigravity 的架构结论。',
      appName: 'Antigravity',
      windowTitle: 'Library Workspace',
    }),
  ])
  assert.equal(add1.label, 'ChatGPT')
  assert.ok(add1.features.includes('table'))
  assert.equal(add2.label, 'Antigravity')

  const view = await callApi({ session: 'browse-test', op: 'view' })
  assert.equal(view.basket.items.length, 2)
  assert.equal(view.config.enabled, true)
  assert.equal(view.focusSeq, 0)
  const focused = await callApi({ session: 'native-clipper', op: 'focus' })
  assert.equal(focused.focusSeq, 1)
  const viewAfterFocus = await callApi({ session: 'browse-test', op: 'view', revision: view.revision, focusSeq: 0 })
  assert.equal(viewAfterFocus.focusSeq, 1)

  // 2. Prompt injection includes both clips and respects live PromptRegistry overrides
  const chatId = view.basket.chatSessionId
  const injected1 = clipContextFn({ agent: { session: { id: chatId } } })
  assert.match(injected1, /ChatGPT/)
  assert.match(injected1, /原生浮窗/)
  await prompts.saveOverride('clip.chat', 'CUSTOM_CLIP_PROMPT_DIRECTIVE')
  const injected2 = clipContextFn({ agent: { session: { id: chatId } } })
  assert.match(injected2, /^CUSTOM_CLIP_PROMPT_DIRECTIVE\n/)

  // 3. Agent searches existing notes in 普通笔记 and proposes an append
  const searchRes = JSON.parse(
    await clipTool.execute(
      { action: 'search_notes', target: 'notes', query: 'VLA Reward' },
      { agent: { session: { id: chatId } } },
    ),
  )
  assert.equal(searchRes.items.length, 1)
  assert.equal(searchRes.items[0].id, '专题笔记/VLA Reward 笔记.md')

  const propRes = JSON.parse(
    await clipTool.execute(
      {
        action: 'propose',
        mode: 'append',
        target: 'notes',
        targetId: '专题笔记/VLA Reward 笔记.md',
        body: '## 跨端讨论补充\n\n| 方案 | 特点 |\n| --- | --- |\n| A | 原生浮窗 |',
        reason: '补充至已有 VLA Reward 笔记',
      },
      { agent: { session: { id: chatId } } },
    ),
  )
  assert.equal(propRes.status, '待界面审阅')

  // 4. User confirms proposal via GUI API -> appends safely to 普通笔记
  const savedAppend = await callApi({
    session: 'browse-test',
    op: 'saveProposal',
    basketId: view.basket.id,
    proposalId: propRes.proposalId,
  })
  assert.equal(savedAppend.receipt.target, 'notes')
  assert.equal(savedAppend.receipt.mode, 'append')
  const diskNotes = await readFile(join(root, '普通笔记/专题笔记/VLA Reward 笔记.md'), 'utf8')
  assert.match(diskNotes, /已有内容段落。/)
  assert.match(diskNotes, /\| A \| 原生浮窗 \|/)

  // 5. Direct Quick Save (without Agent) switched to 具身学习日志
  const quickSaved = await callApi({
    session: 'browse-test',
    op: 'quickSave',
    basketId: view.basket.id,
    target: 'journal',
    group: '专题笔记',
    title: '跨端讨论速记',
    userNote: '这是我的个人总结。',
  })
  assert.equal(quickSaved.receipt.target, 'journal')
  const diskJournal = await readFile(join(root, '具身学习日志/专题笔记/跨端讨论速记.md'), 'utf8')
  assert.match(diskJournal, /^---\ntype: topic/)
  assert.match(diskJournal, /这是我的个人总结。/)
  assert.match(diskJournal, /\| 方案 \| 特点 \|/)

  // 6. Optional feature toggle: disable Quick Clip -> native add rejected cleanly, re-enable works
  await callApi({ session: 'browse-test', op: 'config', enabled: false, agentEnabled: false })
  const disabledRes = await callApi(
    { session: 'native-clipper', op: 'add', text: 'blocked clip' },
    400,
  )
  assert.match(disabledRes.error, /已关闭/)
  await callApi({ session: 'browse-test', op: 'config', enabled: true, defaultTarget: 'research-notes' })
  assert.equal(store.config.defaultTarget, 'research-notes')
})

test('registerClip saves and appends to real backend.cli research-notes in isolated SQLite storage', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'siling-clip-rnotes-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const dbPath = join(temp, 'siling.db')
  const notesDir = join(temp, 'notes')

  let clipHandler
  registerClip(
    {
      connection: { fetch: { register: (r) => { if (r.path === '/api/siling.clip') clipHandler = r.fetch } } },
      systemPrompt: { context() {} },
      tools: { register() {} },
    },
    { root: REPO_ROOT },
    () => true,
    () => 'browse-rnotes',
    {
      storageDir: join(temp, 'clips'),
      notesStorage: { database: dbPath, notesDir },
    },
  )

  const callApi = async (body) => {
    const res = await clipHandler(
      new Request('http://127.0.0.1/api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    const data = await res.json()
    assert.equal(res.status, 200, JSON.stringify(data))
    return data
  }

  await callApi({
    session: 'native-clipper',
    op: 'add',
    text: '一段关于 VLA 分层规划的讨论结论。',
    appName: 'Codex',
  })

  const created = await callApi({
    session: 'browse-rnotes',
    op: 'quickSave',
    target: 'research-notes',
    title: 'VLA 分层规划讨论',
    noteType: 'discussion',
    topics: ['具身智能'],
    tags: ['Codex'],
  })
  assert.equal(created.receipt.target, 'research-notes')
  assert.equal(created.receipt.mode, 'create')
  assert.ok(created.receipt.id.startsWith('note-'))

  const found = await callApi({
    session: 'browse-rnotes',
    op: 'searchNotes',
    target: 'research-notes',
    query: '分层规划',
  })
  assert.equal(found.items.length, 1)
  assert.equal(found.items[0].id, created.receipt.id)

  const appended = await callApi({
    session: 'browse-rnotes',
    op: 'quickSave',
    target: 'research-notes',
    mode: 'append',
    targetId: created.receipt.id,
    body: '## 后续补充\n\n补充一条新观察。',
  })
  assert.equal(appended.receipt.mode, 'append')
  assert.equal(appended.receipt.revision, 2)

  const readBack = await callApi({
    session: 'browse-rnotes',
    op: 'readNote',
    target: 'research-notes',
    id: created.receipt.id,
  })
  assert.match(readBack.note.fullBody, /VLA 分层规划/)
  assert.match(readBack.note.fullBody, /补充一条新观察/)
})

test('parseLocalPathReferences recognizes Antigravity @[path:L72-L86], file://, IDE URIs, and preserves prose', () => {
  const sampleSwift = join(REPO_ROOT, 'apps/desktop-macos/Sources/SilingCore/ClipboardSnapshot.swift')
  const ag = `@[${sampleSwift}:L72-L86]`
  const refs = parseLocalPathReferences(ag, '/Users/demo')
  assert.equal(refs.length, 1)
  assert.equal(refs[0].path, sampleSwift)
  assert.equal(refs[0].lineStart, 72)
  assert.equal(refs[0].lineEnd, 86)

  const multi = parseLocalPathReferences(
    '[paper.pdf](file:///Users/demo/My%20Paper.pdf)\nantigravity://file/Users/demo/demo.py:10-25\n~/notes.md',
    '/Users/demo',
  )
  assert.equal(multi.length, 3)
  assert.equal(multi[0].path, '/Users/demo/My Paper.pdf')
  assert.equal(multi[1].path, '/Users/demo/demo.py')
  assert.equal(multi[1].lineStart, 10)
  assert.equal(multi[1].lineEnd, 25)
  assert.equal(multi[2].path, '/Users/demo/notes.md')

  const prose = parseLocalPathReferences('请看 /Users/demo/notes.md 里的总结内容。', '/Users/demo')
  assert.deepEqual(prose, [])
})

test('registerClip addFiles & uploadFiles ingest Antigravity line slices, PDF, DOCX, images, and directories', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'clip-files-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const routes = new Map()
  const prompts = []
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route.fetch)
        },
      },
    },
    systemPrompt: {
      context(entry) {
        prompts.push(entry)
      },
    },
    tools: {
      register() {},
    },
  }

  registerClip(
    ctx,
    { root: dir },
    () => true,
    () => 'browse',
    { storageDir: join(dir, 'runtime/clips') },
  )
  const clipHandler = routes.get('/api/siling.clip')
  const attachmentHandler = routes.get('/api/siling.clip.attachment')
  assert.ok(clipHandler && attachmentHandler)

  const callApi = async (body) => {
    const res = await clipHandler(
      new Request('http://127.0.0.1/api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    const data = await res.json()
    assert.equal(res.status, 200, JSON.stringify(data))
    return data
  }

  // 1. Antigravity @[path:L72-L86] line-range slice on real Swift source file
  const swiftFile = join(REPO_ROOT, 'apps/desktop-macos/Sources/SilingCore/ClipboardSnapshot.swift')
  const sliceRes = await callApi({
    session: 'native-clipper',
    op: 'addFiles',
    text: `@[${swiftFile}:L72-L86]`,
    appName: 'Antigravity',
  })
  assert.equal(sliceRes.addedCount, 1)
  assert.equal(sliceRes.items[0].lineRange, 'L72-L86')
  const sliceItem = sliceRes.basket.items[0]
  assert.match(sliceItem.markdown, /^```swift\n/)
  assert.equal(sliceItem.attachment.lineStart, 72)
  assert.equal(sliceItem.attachment.lineEnd, 86)
  assert.equal(sliceItem.source.filePath, swiftFile)

  // Verify the slice actually matches lines 72..86 of ClipboardSnapshot.swift
  const expectedLines = (await readFile(swiftFile, 'utf8')).replace(/\r\n/g, '\n').split('\n').slice(71, 86).join('\n')
  assert.ok(sliceItem.markdown.includes(expectedLines.trim()))

  // 2. Generate real DOCX (OOXML zip with heading + table) and PDF (via PyMuPDF if available) + PNG
  const fixturesDir = join(dir, 'fixtures')
  await mkdir(fixturesDir, { recursive: true })
  const docxPath = join(fixturesDir, 'sample-note.docx')
  const pdfPath = join(fixturesDir, 'sample-paper.pdf')
  const pngPath = join(fixturesDir, 'diagram.png')
  const mdPath = join(fixturesDir, 'brief.md')

  await writeFile(mdPath, '# 具身实验记录\n\n- 指标提升 12%\n', 'utf8')
  // Minimal valid 1x1 PNG
  await writeFile(
    pngPath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  )

  execFileSync('python3', [
    '-c',
    `
import sys, zipfile
docx_path, pdf_path = sys.argv[1], sys.argv[2]
doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Experiment Plan</w:t></w:r></w:p>
    <w:p><w:r><w:t>Compare sparse and dense rewards.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Method</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Score</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>VLA-v2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>94.2</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>'''
with zipfile.ZipFile(docx_path, 'w') as zf:
    zf.writestr('word/document.xml', doc_xml)
try:
    import fitz
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Embodied World Model Benchmark 2026")
    doc.save(pdf_path)
    doc.close()
except Exception:
    pass
`,
    docxPath,
    pdfPath,
  ])

  // Drop the whole fixtures directory (tests directory expansion, docx, md, png, and optional pdf)
  const dirRes = await callApi({
    session: 'native-clipper',
    op: 'addFiles',
    files: [{ path: fixturesDir }],
    appName: 'Finder',
  })
  assert.ok(dirRes.addedCount >= 3, `expected >= 3 files from fixtures dir, got ${dirRes.addedCount}`)
  const allItems = dirRes.basket.items
  const docxItem = allItems.find((x) => x.attachment?.fileName === 'sample-note.docx')
  assert.ok(docxItem, 'DOCX item should be added')
  assert.match(docxItem.markdown, /# Experiment Plan/)
  assert.match(docxItem.markdown, /\| Method \| Score \|/)
  assert.match(docxItem.markdown, /\| VLA-v2 \| 94\.2 \|/)
  assert.ok(docxItem.attachment.storedPath, 'DOCX snapshot copy should be persisted')

  const pdfItem = allItems.find((x) => x.attachment?.fileName === 'sample-paper.pdf')
  if (pdfItem) {
    assert.equal(pdfItem.attachment.pages, 1)
    assert.match(pdfItem.markdown, /Embodied World Model Benchmark 2026/)
  }

  const pngItem = allItems.find((x) => x.attachment?.fileName === 'diagram.png')
  assert.ok(pngItem && pngItem.attachment.kind === 'image')
  const imgResp = await attachmentHandler(
    new Request(
      `http://127.0.0.1/api/siling.clip.attachment?basketId=${encodeURIComponent(dirRes.basketId)}&itemId=${encodeURIComponent(pngItem.id)}`,
    ),
  )
  assert.equal(imgResp.status, 200)
  assert.equal(imgResp.headers.get('content-type'), 'image/png')

  // Verify Agent prompt context exposes attachment metadata & stored paths
  const ctxText = prompts[0].text({ agent: { session: { id: dirRes.basket.chatSessionId } } })
  assert.ok(ctxText.includes('sample-note.docx'))
  assert.ok(ctxText.includes('L72-L86'))

  // 3. Browser uploadFiles flow
  const uploadRes = await callApi({
    session: 'browse-upload',
    op: 'uploadFiles',
    files: [
      {
        name: 'uploaded.md',
        type: 'text/markdown',
        contentBase64: Buffer.from('## Uploaded Note\n\nHello from browser drop.', 'utf8').toString('base64'),
      },
    ],
  })
  assert.equal(uploadRes.addedCount, 1)
  assert.match(uploadRes.basket.items.at(-1).markdown, /Hello from browser drop/)

  // 4. Cross-basket moveItem: create new basket via drop (`createNew: true`) + migrate image attachment
  const sourceBasketId = uploadRes.basketId
  const beforeSourceCount = uploadRes.basket.items.length
  const movedToNew = await callApi({
    session: 'browse-move',
    op: 'moveItem',
    fromBasketId: sourceBasketId,
    itemId: pngItem.id,
    createNew: true,
  })
  assert.equal(movedToNew.movedTo.createdNew, true)
  assert.equal(movedToNew.movedTo.count, 1)
  assert.equal(movedToNew.basket.id, sourceBasketId, 'moving should keep user on source basket')
  assert.equal(movedToNew.basket.items.length, beforeSourceCount - 1)
  const targetBasketId = movedToNew.movedTo.id

  // Migrated PNG attachment must be served from the destination basketId
  const movedImgResp = await attachmentHandler(
    new Request(
      `http://127.0.0.1/api/siling.clip.attachment?basketId=${encodeURIComponent(targetBasketId)}&itemId=${encodeURIComponent(pngItem.id)}`,
    ),
  )
  assert.equal(movedImgResp.status, 200)
  assert.equal(movedImgResp.headers.get('content-type'), 'image/png')

  // Move a second item (sliceItem) into that existing destination basket
  const movedSecond = await callApi({
    session: 'browse-move',
    op: 'moveItem',
    fromBasketId: sourceBasketId,
    toBasketId: targetBasketId,
    itemId: sliceItem.id,
  })
  assert.equal(movedSecond.movedTo.id, targetBasketId)
  assert.equal(movedSecond.movedTo.count, 2)
  assert.equal(movedSecond.basket.items.length, beforeSourceCount - 2)

  // Inspect destination basket and confirm both items arrived in order
  const destView = await callApi({
    session: 'browse-move',
    op: 'view',
    basketId: targetBasketId,
  })
  assert.deepEqual(
    destView.basket.items.map((x) => x.id),
    [pngItem.id, sliceItem.id],
  )
})

test('registerClip add returns basket summaries and moveItem(activateTarget) updates last-used bucket for subsequent clips', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'siling-clip-buckets-')))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let clipHandler
  const hubEvents = []
  const fakeCtx = {
    agentHub: {
      notifyWorkspaceUpdated: (evt) => hubEvents.push(evt),
    },
    connection: {
      fetch: {
        register: (r) => {
          if (r.path === '/api/siling.clip') clipHandler = r.fetch
        },
      },
    },
    systemPrompt: { context() {} },
    tools: { register() {} },
  }

  registerClip(fakeCtx, { root: dir }, () => true, (s) => s, { storageDir: join(dir, 'clips') })

  const callApi = async (body, expectedStatus = 200) => {
    const res = await clipHandler(
      new Request('http://127.0.0.1/api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    assert.equal(res.status, expectedStatus)
    return res.json()
  }

  // 1. First clip lands in default active basket and returns basket list + title
  const add1 = await callApi({
    session: 'native-clipper',
    op: 'add',
    text: '第一条划词：VLA 模型架构对比',
    appName: 'Google Chrome',
    windowTitle: 'ChatGPT',
  })
  assert.ok(add1.item?.id)
  assert.equal(add1.basketTitle, 'ChatGPT')
  assert.equal(add1.activeBasketId, add1.basketId)
  assert.equal(Array.isArray(add1.baskets), true)
  assert.equal(add1.baskets.length, 1)
  const firstBasketId = add1.basketId

  // 2. User clicks "+ 新桶" in toast -> creates named bucket and activates it as last-used
  const movedNew = await callApi({
    session: 'native-clipper',
    op: 'moveItem',
    fromBasketId: firstBasketId,
    itemId: add1.item.id,
    createNew: true,
    newTitle: 'VLA论文',
    activateTarget: true,
  })
  assert.equal(movedNew.movedCount, 1)
  assert.equal(movedNew.movedTo.createdNew, true)
  assert.equal(movedNew.movedTo.title, 'VLA论文')
  assert.equal(movedNew.movedTo.count, 1)
  assert.equal(movedNew.activeBasketId, movedNew.movedTo.id)
  assert.equal(movedNew.basket.id, movedNew.movedTo.id)
  const vlaBasketId = movedNew.movedTo.id

  // 3. Subsequent clip without user interaction lands automatically in last-used bucket ("VLA论文")
  const add2 = await callApi({
    session: 'native-clipper',
    op: 'add',
    text: '第二条划词：未操作应留在 VLA论文 桶',
    appName: 'Antigravity',
  })
  assert.equal(add2.basketId, vlaBasketId)
  assert.equal(add2.basketTitle, 'VLA论文')
  assert.equal(add2.count, 2)
  assert.equal(add2.baskets.length, 2)

  // 4. Multi-item move back to first basket with activateTarget=true
  const movedBatch = await callApi({
    session: 'native-clipper',
    op: 'moveItem',
    fromBasketId: vlaBasketId,
    toBasketId: firstBasketId,
    itemIds: [add1.item.id, add2.item.id],
    activateTarget: true,
  })
  assert.equal(movedBatch.movedCount, 2)
  assert.equal(movedBatch.movedTo.id, firstBasketId)
  assert.equal(movedBatch.movedTo.count, 2)
  assert.equal(movedBatch.activeBasketId, firstBasketId)

  // 5. Third clip without interaction now lands in firstBasketId (last-used)
  const add3 = await callApi({
    session: 'native-clipper',
    op: 'add',
    text: '第三条划词：跟随最新选中的桶',
    appName: 'Ghostty',
  })
  assert.equal(add3.basketId, firstBasketId)
  assert.equal(add3.count, 3)

  // 6. selectBasket emits hub notification
  await callApi({ session: 'native-clipper', op: 'selectBasket', basketId: vlaBasketId })
  assert.ok(hubEvents.some((e) => e.action === 'clip.selectBasket' && e.entityId === vlaBasketId))
})
