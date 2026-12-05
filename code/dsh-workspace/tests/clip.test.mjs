import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  convertBoxTablesInText,
  extractClipContent,
  htmlToMarkdown,
} from '../workspace/clip-markdown.mjs'
import { registerClip } from '../workspace/clip.mjs'
import { Journal } from '../workspace/journal.mjs'
import { PromptRegistry } from '../workspace/prompts.mjs'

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
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-clip-')))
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
    connection: { fetch: { register: (r) => { if (r.path === '/api/library.clip') clipHandler = r.fetch } } },
    systemPrompt: { context: (c) => { if (c.name === 'library:clip') clipContextFn = c.text } },
    tools: { register: (tool) => { if (tool.name === 'library_clip') clipTool = tool } },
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
      new Request('http://127.0.0.1/api/library.clip', {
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
  const temp = await mkdtemp(join(tmpdir(), 'library-clip-rnotes-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const dbPath = join(temp, 'library.db')
  const notesDir = join(temp, 'notes')

  let clipHandler
  registerClip(
    {
      connection: { fetch: { register: (r) => { if (r.path === '/api/library.clip') clipHandler = r.fetch } } },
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
      new Request('http://127.0.0.1/api/library.clip', {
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
