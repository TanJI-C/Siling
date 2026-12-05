import assert from 'node:assert/strict'
import { cp, readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { queueFixture } from './queue-browser.mjs'
export async function researchFixture(temp, library, dsh) {
  const f = await queueFixture(temp, library, dsh)
  const copy = async (path) => {
    await mkdir(dirname(join(f.root, path)), { recursive: true })
    await cp(join(library, path), join(f.root, path), { recursive: true })
  }
  await copy('papers/待读/事项/CUA-SEE')
  await copy('skills/paper-reading')
  await copy('skills/paper-reading-note')
  await copy('skills/research-library')
  await copy('docs/PAPER_READING_GUIDE.md')
  await copy('docs/PAPER_NOTE_GUIDE.md')
  await copy('docs/PAPER_NOTE_TEMPLATE.md')
  await copy('docs/NOTE_METADATA_SPEC.md')
  const queue = await readFile(join(library, 'papers/待读/待读清单.md'), 'utf8')
  await writeFile(
    join(f.root, 'papers/待读/待读清单.md'),
    '# 待读清单\n\n## 我的清单\n\n' +
      queue.split('\n').find((l) => l.includes('事项/CUA-SEE/')) +
      '\n\n## 怎样收一条\n',
  )
  for (const group of ['arxiv_2611.01560', 'arxiv_2503.00200', 'arxiv_2607.00272']) {
    const parent = 'data/output/readings/' + group
    for (const ver of (await readdir(join(library, parent))).filter((x) => /^20/.test(x)).slice(-2)) {
      const p = join(parent, ver)
      await copy(join(p, 'reading.md'))
      const obj = JSON.parse(await readFile(join(library, p, 'context.json'), 'utf8'))
      for (const field of ['markdown_path', 'local_markdown_path', 'pdf_path', 'collection_pdf_path']) {
        if (!obj[field]) continue
        const loc = relative(library, obj[field])
        if (loc.startsWith('..')) {
          delete obj[field]
          continue
        }
        if (field.includes('markdown')) {
          try {
            await copy(loc)
            obj[field] = join(f.root, loc)
          } catch {
            delete obj[field]
          }
        } else delete obj[field]
      }
      await writeFile(join(f.root, p, 'context.json'), JSON.stringify(obj))
    }
  }
  const adapter = pathToFileURL(join(dsh, 'packages/llm/llm/lib/index.js')).href
  await writeFile(
    f.provider,
    (await readFile(new URL('./research-provider.mjs', import.meta.url), 'utf8')).replace(
      'DSH_LLM_ADAPTER',
      adapter,
    ),
  )
  return f
}
export async function restoreLegacyWorkspace(page, root) {
  // Model a tab saved by an older version and exercise the existing restore path.
  await page.evaluate(() => sessionStorage.setItem('library.legacy', 'true'))
  await page.reload()
  await root.getByRole('navigation', { name: '研究工作区' }).waitFor()
}

export async function researchBrowser(page, root, f, library) {
  const main = root.locator('main'),
    chat = root.locator('.lw-chat'),
    nav = root.locator('.lw-nav')
  const btn = (name) => main.getByRole('button', { name, exact: true }),
    tab = (name) =>
      main.getByRole('navigation', { name: '论文视图' }).getByRole('button', { name, exact: true })
  const diag = async (label) => {
    console.log(label)
    const error = await root.locator('[role=alert]').allTextContents()
    assert.deepEqual(error.filter(Boolean), [])
  }
  const caption = 'Self-Evolving Evaluation Environments for Computer-Use Agents'
  const snaps = join(library, 'data/output/dsh-library/research-workspace')
  await mkdir(snaps, { recursive: true })
  const snap = (name) => root.screenshot({ path: join(snaps, name + '.png') })
  const openCurrent = () => main.getByRole('button', { name: new RegExp(caption) }).click()
  await main.locator('.rd-row').first().waitFor()
  const initialSize = page.viewportSize()
  await page.setViewportSize({ width: 890, height: 587 })
  const searchBox = main.getByRole('searchbox', { name: '检索论文库' })
  const bounds = await searchBox.boundingBox()
  assert.ok(bounds.width > 120)
  await searchBox.fill('no-matching-paper-7f19')
  await main.getByRole('button', { name: '清除筛选' }).click()
  await main.locator('.rd-row').first().waitFor()
  for (const width of [1173, 1680, 410]) {
    await page.setViewportSize({ width, height: 587 })
    const navBox = await nav.boundingBox(), bodyBox = await main.boundingBox()
    assert.ok(navBox.y + navBox.height <= bodyBox.y + 2)
    assert.equal(await nav.evaluate((el) => getComputedStyle(el).flexDirection), 'row')
    assert.ok(await main.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  }
  await page.setViewportSize({ width: 1173, height: 587 })
  await btn('筛选').click()
  await main.getByLabel('筛选字段').selectOption('status')
  await main.getByLabel('筛选值').selectOption('待读')
  assert.equal(await main.locator('.rd-row').count(), 1)
  await btn('清除筛选').click()
  await btn('筛选').click()
  const noted = main.locator('.rd-row').filter({ hasText: '已归档' }).first()
  await noted.hover()
  await main.getByRole('complementary', { name: '笔记速览' }).waitFor()
  await main.locator('.rd-preview dd').first().waitFor()
  await page.keyboard.press('Escape')
  await main.locator('.rd-preview').waitFor({ state: 'hidden' })
  await btn('Agent 检索').click()
  await searchBox.fill('status:待读 怎样比较工具在界面变化前后的表现')
  await btn('开始检索').click()
  await main.getByText('已按语义相关性排序', { exact: true }).waitFor({ timeout: 30000 })
  assert.equal(await main.locator('.rd-row').count(), 1)
  await main.getByText('该文讨论评测任务随环境变化的问题。').waitFor()
  await btn('查看检索对话').click()
  await chat.locator('[data-conversation-kind="search"]:visible [data-composer-input]').waitFor()
  await chat.getByRole('button', { name: '论文库对话' }).click()
  await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
  await btn('关键词').click()
  await searchBox.fill('')
  await page.setViewportSize(initialSize)
  await snap('01-paper-library')
  await root.getByRole('button', { name: '唤出研究助手' }).click()
  const catalog = chat.locator('[data-conversation-kind="catalog"]')
  const catalogQuestion = '我想讨论论文库里的评测方法。'
  await catalog.locator('[data-composer-input]').fill(catalogQuestion)
  await catalog.getByRole('button', { name: '发送消息', exact: true }).click()
  await catalog
    .getByText('这是一个待验证的问题。需要核对不同环境的任务难度与成功标准。', { exact: true })
    .first()
    .waitFor()
  const catalogChat = await catalog
    .locator('[data-conversation-session]')
    .getAttribute('data-conversation-session')
  await root.getByRole('button', { name: /导入论文/ }).click()
  const shell = await chat.elementHandle()
  const agentModes = chat.getByRole('group', { name: '助手会话' })
  const intakeDraft = chat.locator('[data-conversation-kind="add"] [data-composer-input]')
  await intakeDraft.fill('待补充论文附件')
  const generalTab = agentModes.getByRole('button', { name: '自由对话', exact: true })
  const generalPane = chat.locator('[data-conversation-kind="general"]')
  const generalInput = generalPane.locator('[data-composer-input]')
  await generalTab.click()
  await generalInput.fill('自由对话草稿')
  await agentModes.getByRole('button', { name: '新增待读' }).click()
  assert.equal(await intakeDraft.innerText(), '待补充论文附件')
  await chat.getByRole('button', { name: '停靠到侧栏' }).click()
  await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
  await root.getByRole('button', { name: '唤出研究助手' }).click()
  await agentModes.getByRole('button', { name: '整理笔记', exact: true }).click()
  await chat.locator('[data-conversation-kind="organize"] [data-composer-input]').waitFor()
  await chat.getByRole('button', { name: '悬浮聊天' }).click()
  await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
  await root.getByRole('button', { name: /导入论文/ }).click()
  assert.equal(await intakeDraft.innerText(), '待补充论文附件')
  await nav.getByRole('button', { name: /^待读/ }).click()
  await generalTab.click()
  await openCurrent()
  assert.equal(await generalTab.getAttribute('aria-pressed'), 'true')
  assert.equal(await generalInput.innerText(), '自由对话草稿')
  const generalQuestion = '请解释什么是闰年。'
  await generalInput.fill(generalQuestion)
  await generalPane.getByRole('button', { name: '发送消息', exact: true }).click()
  await generalPane
    .getByText('这是一个待验证的问题。需要核对不同环境的任务难度与成功标准。', { exact: true })
    .first()
    .waitFor()
  const generalChat = await generalPane
    .locator('[data-conversation-session]')
    .getAttribute('data-conversation-session')
  await agentModes.getByRole('button', { name: '论文对话' }).click()
  assert.ok(await shell.evaluate((el) => el === document.querySelector('.lw-chat')))
  await root.locator('.lw-chat.lw-floating').waitFor()
  await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
  await root.getByRole('button', { name: '唤出研究助手' }).click()
  await chat.getByRole('button', { name: '停靠到侧栏' }).click()
  await main.getByLabel('单次任务模型').selectOption({ label: 'Local alternate · 仅此次' })
  await btn('生成 First Impression').click()
  await main.getByRole('heading', { name: '阅读依据', exact: true }).waitFor({ timeout: 45000 })
  await diag('A · First Impression published with real PDF text')
  async function say(text) {
    await chat.locator('.lw-conversation-pane:visible [data-composer-input]').fill(text)
    await chat.getByRole('button', { name: '发送消息', exact: true }).click()
  }
  const question = '环境变化后，任务难度与成功标准仍然可比吗？'
  await say(question)
  await chat
    .getByText('这是一个待验证的问题。需要核对不同环境的任务难度与成功标准。', { exact: true })
    .first()
    .waitFor()
  await tab('讨论').click()
  await main.getByText(question, { exact: true }).waitFor()
  const routes = (await readFile(join(dirname(f.provider), 'routes.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.ok(
    routes.some((r) => r.model === 'alternate' && r.prompt === '论文研究动作 · First Impression'),
    JSON.stringify(routes.slice(-5)),
  )
  assert.ok(
    routes.some((r) => r.model === 'queue' && r.prompt === question && r.paperContext),
    JSON.stringify(routes),
  )
  assert.ok(routes.some((r) => r.prompt === generalQuestion && r.paperContext === false))
  assert.equal(await main.getByText(generalQuestion, { exact: true }).count(), 0)
  await main
    .locator('.rd-block')
    .filter({ hasText: question })
    .getByRole('button', { name: '保存为洞察' })
    .click()
  await main.locator('.rd-tabs [aria-current]').filter({ hasText: '洞察' }).waitFor()
  await btn('编辑洞察').click()
  await main.getByLabel('判断类型').selectOption('待验证假设')
  await btn('保存洞察').click()
  await main.locator('.rd-block .rd-over').filter({ hasText: '待验证假设' }).waitFor()
  await snap('02-discussion-insight')
  await btn('生成研究笔记').first().click()
  await btn('确认保存').waitFor({ timeout: 45000 })
  await main
    .locator('.lw-md')
    .getByText('待验证假设 · ' + question, { exact: true })
    .waitFor()
  await btn('编辑').click()
  const editor = main.getByRole('textbox', { name: '笔记正文' })
  await editor.fill((await editor.inputValue()) + '\n\n人工核对第一版。')
  await btn('修改差异').click()
  await main
    .locator('.lw-diff')
    .getByText(/人工核对第一版/)
    .first()
    .waitFor()
  await btn('确认保存').click()
  await main.getByText(/已保存 note-/).waitFor()
  await main.locator('.rd-actionbar input:checked').waitFor()
  assert.match(await readFile(join(f.root, 'papers/待读/待读清单.md'), 'utf8'), /^- \[x\].*研究笔记/m)
  await diag('A/C · discussion, typed insight, reviewed note and queue status')
  await tab('相关工作').click()
  await btn('查找相关论文').click()
  await main.locator('.rd-block').first().waitFor()
  await tab('速览').click()
  await say('查找相关工作')
  await main.locator('.rd-tabs [aria-current]').filter({ hasText: '相关工作' }).waitFor()
  await diag('F · GUI and native Agent updated Related Works')
  await main.getByLabel('执行研究动作').selectOption('delta')
  await main.locator('.rd-matrix td details').first().waitFor({ timeout: 45000 })
  const initial = await main.locator('.rd-matrix tbody tr').count()
  await main.getByText('调整论文与维度', { exact: true }).click()
  await main.getByLabel('新维度').fill('任务变化')
  await btn('增加维度').click()
  await btn('任务变化').click()
  await btn('深入分析此维度').click()
  await main
    .locator('tr')
    .filter({ hasText: '任务变化' })
    .locator('td details')
    .first()
    .waitFor({ timeout: 45000 })
  assert.equal(await main.locator('.rd-matrix tbody tr').count(), initial + 1)
  await main.locator('.rd-matrix td details summary').first().click()
  await btn('查看来源').first().click()
  const sourceDialog = main.getByRole('dialog', { name: '比较依据' })
  await sourceDialog.getByRole('button', { name: '关闭来源' }).waitFor()
  await page.keyboard.press('Escape')
  await sourceDialog.waitFor({ state: 'hidden' })
  await main.evaluate((n) => (n.scrollTop = 0))
  await snap('03-comparison')
  const choose = main.getByLabel('加入比较论文'),
    extra = await choose.locator('option').last().getAttribute('value')
  if (extra) {
    await choose.selectOption(extra)
    await main.locator('.rd-matrix thead th').nth(4).waitFor()
    await main.locator('.rd-matrix thead th').last().getByRole('button').click()
    await main.locator('.rd-matrix thead th').nth(4).waitFor({ state: 'detached' })
  }
  await btn('生成比较笔记').click()
  await btn('确认保存').waitFor({ timeout: 45000 })
  await btn('确认保存').click()
  await main.getByText(/已保存比较笔记/).waitFor()
  await diag('D · automatic comparison, editable axes, cell evidence and synthesis note')
  await nav.getByRole('button', { name: /^全部论文/ }).click()
  await main.getByLabel('检索论文库').fill('评测环境')
  await openCurrent()
  await tab('笔记').click()
  await btn('编辑已有笔记').click()
  await btn('编辑').click()
  await editor.fill((await editor.inputValue()) + '\n\n第二版补充实验协议。')
  await btn('修改差异').click()
  await main.locator('.lw-diff .added').filter({ hasText: '第二版补充实验协议' }).waitFor()
  await main.locator('.lw-diff .added').last().scrollIntoViewIfNeeded()
  await snap('04-note-review')
  await btn('确认保存').click()
  await main.getByText(/已保存 note-.*r2/).waitFor()
  await main.getByText('对照历史版本').click()
  await main.locator('.lw-diff .added').filter({ hasText: '第二版补充实验协议' }).waitFor()
  await page.reload()
  await main.getByRole('heading', { name: caption, exact: true }).waitFor()
  await tab('讨论').click()
  await main.getByText(question, { exact: true }).waitFor()
  await say('这次继续核对评测协议。')
  await tab('原文').click()
  await main.getByText('PDF 第 1 页', { exact: true }).waitFor()
  if (await btn('下一段').isEnabled()) {
    await btn('下一段').click()
    await main.getByText('PDF 第 2 页', { exact: true }).waitFor()
    await btn('上一段').click()
    await main.getByText('PDF 第 1 页', { exact: true }).waitFor()
  }
  await main.getByLabel('与笔记分屏').check()
  await main.locator('.rd-split').waitFor()
  await main.locator('.rd-split section').last().getByText('第二版补充实验协议。', { exact: true }).waitFor()
  await snap('05-source-note')
  await nav.getByRole('button', { name: /^全部论文/ }).click()
  await main.getByLabel('检索论文库').fill('Unified Video Action')
  await main.locator('.rd-row .lw-rowbody').first().click()
  await tab('历史').click()
  await main.getByLabel('查看版本').waitFor()
  assert.ok((await main.getByLabel('查看版本').locator('option').count()) >= 2)
  await main.getByText('对照历史版本').click()
  await main.locator('.lw-diff pre').first().waitFor()
  await diag(
    'B/E · mechanism retrieval, saved history/diff, same discussion after reload, original and note split',
  )
  // Keep this simulated turn running until the UI cancels it. A short fixed
  // model delay can finish before the next workspace poll exposes the button.
  const cancelGate = join(dirname(f.provider), 'await-cancel')
  await writeFile(cancelGate, '')
  await main.getByLabel('执行研究动作').selectOption('deep')
  await btn('取消任务').click()
  await main.locator('.rd-task').filter({ hasText: '已取消' }).waitFor()
  await unlink(cancelGate)
  await btn('重试动作').click()
  await main.getByRole('heading', { name: '深度解读', exact: true }).waitFor({ timeout: 45000 })
  await diag('Native cancellation and retry in the archived paper session')
  const paperChat = await root
    .locator('.lw-conversation-pane:visible [data-conversation-session]')
    .getAttribute('data-conversation-session')
  // Establish an ordinary DSH workspace and open its native composer. It has
  // the identical Library cwd, which on its own must not select the research UI.
  await restoreLegacyWorkspace(page, root)
  const connect = root.getByRole('button', { name: '连接 Library 会话' })
  if (await connect.isVisible()) await connect.click()
  await root.locator('.lw-conversation-pane:visible [data-composer-input]').waitFor()
  await root.locator('.lw-top').getByRole('button', { name: '普通对话', exact: true }).click()
  const native = page.locator('[data-conversation-content]').first()
  const msg = '在普通会话中继续。'
  await native.locator('[data-composer-input]').fill(msg)
  await native.getByRole('button', { name: '发送消息', exact: true }).click()
  await native
    .getByText('这是一个待验证的问题。需要核对不同环境的任务难度与成功标准。', { exact: true })
    .first()
    .waitFor()
  assert.equal(await root.count(), 0)
  const chatId = await native.getAttribute('data-conversation-session')
  await page.reload()
  await native.getByText(msg, { exact: true }).first().waitFor()
  assert.equal(await root.count(), 0)
  const paperRow = page.locator('[data-row-key="session:' + paperChat + '"]')
  if (!(await paperRow.isVisible())) {
    const sidebar = page.getByRole('button', { name: '打开侧边栏', exact: true })
    if (await sidebar.isVisible()) await sidebar.click()
  }
  for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
    if (await group.isVisible()) await group.click()
  }
  await paperRow.click()
  await root.locator('main h1').filter({ hasText: 'Unified Video Action' }).waitFor()
  // In Library mode, DSH native left sidebar is hidden; switch Library sessions via Agent Chat's Session Drawer.
  assert.equal(await page.locator('[data-slot="sidebar"]').isVisible(), false)
  await chat.getByRole('button', { name: '会话列表', exact: true }).click()
  const sessionDrawer = chat.getByRole('region', { name: '研究助手会话列表' })
  await sessionDrawer.waitFor()
  await sessionDrawer.locator('[data-library-session-item="' + catalogChat + '"] .lw-session-item-main').click()
  await chat.getByRole('button', { name: '论文库对话', pressed: true }).waitFor()
  await catalog.getByText(catalogQuestion, { exact: true }).first().waitFor()
  assert.equal(
    await catalog.locator('[data-conversation-session]').getAttribute('data-conversation-session'),
    catalogChat,
  )
  await chat.getByRole('button', { name: '会话列表', exact: true }).click()
  await sessionDrawer.waitFor()
  await sessionDrawer.locator('[data-library-session-item="' + generalChat + '"] .lw-session-item-main').click()
  await generalPane.getByText(generalQuestion, { exact: true }).first().waitFor()
  assert.equal(await generalTab.getAttribute('aria-pressed'), 'true')
  // Create a second independent discussion thread for this paper directly inside Agent Chat.
  await agentModes.getByRole('button', { name: '论文对话' }).click()
  await chat.getByRole('button', { name: '新建当前会话', exact: true }).click()
  await page.waitForFunction(
    (prev) => {
      const el = document.querySelector('[data-conversation-kind="main"] [data-conversation-session]')
      return el && el.getAttribute('data-conversation-session') !== prev
    },
    paperChat,
  )
  // Switch back to Ordinary workspace via top bar and confirm native sidebar & ordinary chat restore.
  await root.locator('.lw-top').getByRole('button', { name: '普通对话', exact: true }).click()
  await page.locator('[data-row-key="session:' + chatId + '"]').click()
  await native.getByText(msg, { exact: true }).first().waitFor()
  assert.equal(await root.count(), 0)
  await diag('New chat, native conversation with Library cwd, reload, paper multi-thread, session drawer and ordinary switch')
}
