import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { queueFixture } from './queue-browser.mjs'

export async function journalFixture(temp, library, dsh) {
  const f = await queueFixture(temp, library, dsh)
  const base = join(f.root, '具身学习日志')
  for (const dir of ['每日日志', '专题笔记', 'attachments', '外部资料'])
    await mkdir(join(base, dir), { recursive: true })
  await writeFile(join(base, '每日日志/2025-11-26.md'), '实验观察 [[RL Infra]]。')
  await writeFile(join(base, '专题笔记/RL Infra.md'), '# RL Infra\n\n## 环境池\n\n既有结论。')
  await writeFile(
    join(base, '外部资料/长文.md'),
    Array.from({ length: 52 }, (_, i) => '## 小节 ' + i + '\n\n段落 ' + i + '\n').join('\n'),
  )
  await writeFile(
    join(base, 'attachments', '图 1.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCDsAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  await writeFile(
    join(base, '外部资料/图表记录.md'),
    [
      '# 记录',
      '',
      '第一段有 **重点**。',
      '',
      '实验的第二段。',
      '',
      '| 方法 | 结果 |',
      '| :--- | ---: |',
      '| A\\|B | 10 |',
      '| C | 20 |',
      '',
      '![[图 1.png]]',
      '',
      '原位图片下方。',
      '',
    ].join('\n'),
  )
  const adapter = await readFile(f.provider, 'utf8')
  await writeFile(
    f.provider,
    adapter
      .replace(
        "name='library_reading_queue',argsJson=JSON.stringify(call)",
        "name='library_journal',argsJson=JSON.stringify({action:'propose',text:'助手待验证的假设'})",
      )
      .replace(
        'for(const [index,call] of calls.entries())',
        'for(const [index,call] of calls.slice(0,1).entries())',
      ),
  )
  return { ...f, base }
}
export async function journalBrowser(page, root, f) {
  const button = (name) => root.getByRole('button', { name, exact: true })
  const launcher = button('唤出研究助手')
  const panel = root.getByRole('complementary', { name: '研究助手' })
  const papers = root.getByRole('navigation', { name: '论文库导航' }).getByRole('button', { name: /^全部论文/ })
  await launcher.waitFor()
  await button('具身日志').click()
  const journal = root.getByRole('main', { name: '具身学习日志' })
  const reader = journal.getByRole('region', { name: '日志正文' })
  const editor = journal.getByRole('textbox', { name: 'Markdown 正文' })
  const pageBody = journal.locator('.jr-source')
  const daily = join(f.base, '每日日志/2025-11-26.md')
  const topicFile = join(f.base, '专题笔记/RL Infra.md')
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const todayFile = join(f.base, '每日日志', today + '.md')
  async function saved(path, text, exact = false) {
    const deadline = Date.now() + 6000
    let actual
    do {
      actual = await readFile(path, 'utf8').catch(() => null)
      if (
        (exact ? actual === text : actual?.includes(text)) &&
        (await journal.locator('.jr-save-state').innerText()) === '已保存'
      )
        return
      await new Promise((resolve) => setTimeout(resolve, 75))
    } while (Date.now() < deadline)
    const focus = await page.evaluate(() => ({
      target: document.activeElement?.className,
      selection: document.getSelection()?.anchorNode?.parentElement?.outerHTML.slice(0, 160),
    }))
    assert.fail(JSON.stringify({ expected: text, actual, focus }))
  }
  await editor.waitFor()
  assert.equal(await editor.getAttribute('contenteditable'), 'true')
  assert.equal(await panel.isVisible(), false)
  const wide = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 844 })
  const directory = journal.getByRole('region', { name: '日志目录' })
  await button('浏览日志目录').waitFor()
  assert.equal(await directory.isVisible(), false)
  await button('浏览日志目录').focus()
  await page.keyboard.press('/')
  const find = journal.getByRole('searchbox', { name: '搜索学习日志' })
  await find.waitFor()
  assert.equal(await find.evaluate((el) => el === document.activeElement), true)
  const groups = directory.getByRole('group', { name: '日志分类' })
  const tops = await groups.getByRole('button').evaluateAll((buttons) => buttons.map((b) => b.offsetTop))
  assert.equal(new Set(tops).size, 1)
  await directory.getByRole('button', { name: '2025-11-26', exact: true }).click()
  await button('浏览日志目录').waitFor()
  await page.setViewportSize(wide)
  await launcher.click()
  await panel.getByRole('button', { name: '日志对话', pressed: true }).waitFor()
  await button('停靠到侧栏').click()
  await papers.click()
  await panel.getByRole('button', { name: '论文库对话', pressed: true }).waitFor()
  await button('具身日志').click()
  await panel.getByRole('button', { name: '日志对话', pressed: true }).waitFor()
  await button('悬浮聊天').click()
  await button('最小化聊天窗口').click()
  await papers.click()
  await button('具身日志').click()
  await editor.waitFor()
  assert.equal(await launcher.isVisible(), true)
  assert.equal(await button('实时预览').count(), 0)
  await button('外部资料').click()
  await journal.locator('.jr-list button').filter({ hasText: '图表记录' }).click()
  await pageBody.getByRole('heading', { name: '记录', exact: true }).waitFor()
  const mode = reader.getByLabel('划词引用模式')
  assert.equal(await mode.inputValue(), 'auto')
  const strong = pageBody.getByText('重点', { exact: true })
  await strong.scrollIntoViewIfNeeded()
  const box = await strong.boundingBox()
  await page.mouse.move(box.x + 1, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 7 })
  await page.mouse.up()
  const append = reader.getByRole('button', { name: '追加到 Chat', exact: true })
  await append.waitFor()
  const anchor = await append.boundingBox()
  assert.ok(Math.abs(anchor.y - box.y) < 52 && Math.abs(anchor.x - box.x) < 110)
  assert.equal(await panel.isVisible(), false)
  const source = '外部资料/图表记录.md'
  assert.deepEqual(await prompt(), { id: source, selection: '重点', excerpts: [] })
  await pageBody.getByText('实验的第二段。', { exact: true }).click()
  await editor.press('Home')
  await page.keyboard.down('Shift')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.up('Shift')
  await append.waitFor()
  assert.deepEqual(await prompt(), { id: source, selection: '实验', excerpts: [] })
  await append.click()
  const quotes = [{ id: source, text: '实验' }]
  assert.deepEqual(await prompt(), { id: source, selection: '', excerpts: quotes })
  await mode.selectOption('manual')
  await editor.press('Home')
  await editor.press('Shift+End')
  await append.waitFor()
  assert.deepEqual(await prompt(), { id: source, selection: '', excerpts: quotes })
  await append.click()
  quotes.push({ id: source, text: '实验的第二段。' })
  await reader.getByRole('button', { name: '引用 2', exact: true }).click()
  async function prompt() {
    const main = root.locator('[data-conversation-kind="main"]')
    await main.locator('.lw-chat-body:not([inert]) [data-composer-input]').waitFor({ state: 'attached' })
    const session = await main.locator('[data-conversation-session]').getAttribute('data-conversation-session')
    const response = await page.request.post(new URL('api/library.test-journal', page.url()).href, { data: { session } })
    assert.ok(response.ok())
    return response.json()
  }
  assert.deepEqual((await prompt()).excerpts, quotes)
  await panel.getByText(/^手动引用 2 段/).waitFor()
  await button('最小化聊天窗口').click()
  await papers.click()
  await button('具身日志').click()
  await mode.waitFor()
  assert.equal(await mode.inputValue(), 'manual')
  await reader.getByRole('button', { name: '引用 2', exact: true }).waitFor()
  const figure = pageBody.getByRole('img', { name: '图 1.png' })
  await figure.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => document.querySelector('.jr-source img')?.naturalWidth > 0)
  const table = pageBody.getByRole('table')
  const tenCell = table.getByRole('cell', { name: '10', exact: true })
  await tenCell.click()
  await editor.press('Home')
  await editor.press('Shift+End')
  await page.keyboard.insertText('12')
  await editor.press('Tab')
  const mixedFile = join(f.base, '外部资料/图表记录.md')
  await saved(mixedFile, '12 |')
  assert.match(await readFile(mixedFile, 'utf8'), /\|\s*A\\\|B\s*\|\s*12\s*\|/)
  await table.getByRole('cell', { name: '12', exact: true }).waitFor()
  await figure.click()
  await pageBody.locator('.milkdown-image-block img').waitFor()
  await button('源码').click()
  await pageBody.locator('.cm-line').filter({ hasText: '![[图 1.png]]' }).waitFor()
  await button('富文本').click()
  await pageBody.locator('.milkdown .ProseMirror').waitFor()
  const original = await readFile(mixedFile, 'utf8')
  await pageBody.getByText('实验的第二段。', { exact: true }).click()
  await editor.press('End')
  await page.keyboard.insertText('就地编辑')
  await saved(mixedFile, '实验的第二段。就地编辑')
  assert.equal(
    await readFile(mixedFile, 'utf8'),
    original.replace('实验的第二段。', '实验的第二段。就地编辑'),
  )
  const word = pageBody.locator('strong').filter({ hasText: '重点' })
  await word.scrollIntoViewIfNeeded()
  const point = await word.evaluate((el) => {
    const r = document.createRange()
    r.setStart(el.firstChild, 1)
    r.collapse(true)
    const box = r.getBoundingClientRect()
    return { x: box.left + 0.3, y: box.top + box.height / 2 }
  })
  await page.mouse.click(point.x, point.y)
  await page.keyboard.insertText('对照')
  await saved(mixedFile, '**重对照点**')

  await pageBody.locator('.ProseMirror p').getByText('实验的第二段。就地编辑', { exact: true }).waitFor()
  await table.waitFor()
  await figure.waitFor()
  await button('每日日志').click()
  await journal.locator('.jr-list button').filter({ hasText: '2025-11-26' }).click()
  await pageBody.getByRole('link', { name: 'RL Infra' }).click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  await pageBody.getByText('既有结论。', { exact: true }).click()
  await editor.press('Home')
  await editor.press('Shift+End')
  await append.click()
  await reader.getByRole('button', { name: '引用 3', exact: true }).click()
  const topicQuote = { id: '专题笔记/RL Infra.md', text: '既有结论。' }
  assert.deepEqual(await prompt(), { id: topicQuote.id, selection: '', excerpts: [...quotes, topicQuote] })
  await panel.getByRole('button', { name: '移除第 2 段引用' }).click()
  assert.deepEqual((await prompt()).excerpts, [quotes[0], topicQuote])
  const list = panel.locator('.jr-quotes')
  if (!(await list.evaluate((el) => el.open))) await list.locator('summary').click()
  await panel.getByRole('button', { name: '清空引用' }).click()
  assert.deepEqual((await prompt()).excerpts, [])
  await button('最小化聊天窗口').click()
  await reader.getByRole('button', { name: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26' }).waitFor()
  const search = journal.getByRole('searchbox', { name: '搜索学习日志' })
  await search.fill('小节 49')
  await journal.locator('.jr-list button').filter({ hasText: '长文' }).click()
  await page.waitForFunction(() => (document.querySelector('.jr-source')?.scrollTop ?? 0) > 0)
  assert.ok(await pageBody.getByRole('heading', { name: '小节 49', exact: true }).isVisible())
  await search.fill('2025-11-26')
  await journal.locator('.jr-list button').filter({ hasText: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26', exact: true }).waitFor()
  await search.fill('环境池')
  await journal.locator('.jr-list button').filter({ hasText: 'RL Infra' }).waitFor()
  await search.fill('')
  await button('补到专题').click()
  await journal.getByRole('combobox', { name: '选择已有专题' }).selectOption('专题笔记/RL Infra.md')
  await button('插入到专题').click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  await saved(topicFile, '[[每日日志/2025-11-26')
  await button('写今天').click()
  await reader.getByRole('heading', { name: today, exact: true }).waitFor()
  assert.equal(await readFile(todayFile, 'utf8').catch(() => null), null)
  await editor.pressSequentially('## Results')
  await editor.press('Enter')
  await page.keyboard.insertText('- 中文实验记录')
  await editor.press('Enter')
  await page.keyboard.insertText('子项缩进')
  await editor.press('Tab')
  await editor.press('Enter')
  await editor.press('Shift+Tab')
  await page.keyboard.insertText('第二条')
  await saved(todayFile, '子项缩进')
  assert.match(await readFile(todayFile, 'utf8'), /- 中文实验记录\n\s+- 子项缩进\n- 第二条/)
  await pageBody.getByRole('heading', { name: 'Results' }).waitFor()
  await editor.press('End')
  await page.keyboard.insertText(' · 立即切换')
  await journal.locator('.jr-list button').filter({ hasText: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26', exact: true }).waitFor()
  await button('写今天').click()
  await reader.getByRole('heading', { name: today, exact: true }).waitFor()
  await saved(todayFile, '立即切换')
  assert.equal(await readFile(daily, 'utf8'), '实验观察 [[RL Infra]]。')
  const stable = await readFile(todayFile, 'utf8')
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.insertText('撤销验证')
  await saved(todayFile, '撤销验证')
  await editor.press(mod + '+z')
  await saved(todayFile, stable, true)
  assert.equal(await readFile(todayFile, 'utf8'), stable)
  await editor.press(mod + '+Shift+z')
  await saved(todayFile, '撤销验证')
  await writeFile(todayFile, '来自外部编辑器的版本')
  await page.keyboard.insertText('我的冲突草稿')
  await button('比较两个版本').waitFor()
  await button('比较两个版本').click()
  assert.match(await journal.locator('.lw-diff').innerText(), /我的冲突草稿/)
  assert.equal(await readFile(todayFile, 'utf8'), '来自外部编辑器的版本')
  await button('采用磁盘版本').click()
  await saved(todayFile, '来自外部编辑器的版本')
  assert.ok(stable.includes('第二条'))
  await launcher.click()
  const composer = root.locator('[data-conversation-kind="main"] [data-composer-input]')
  await composer.fill('补一条待验证的假设')
  await composer.press('Enter')
  await button('审阅草稿').waitFor({ timeout: 35000 })
  assert.equal(await readFile(todayFile, 'utf8'), '来自外部编辑器的版本')
  await button('审阅草稿').click()
  assert.match(await journal.locator('.jr-suggestion .lw-diff').innerText(), /助手待验证的假设/)
  await button('采纳到正文').click()
  await saved(todayFile, '助手待验证的假设')
  await button('最小化聊天窗口').click()
  await button('删除日志').click()
  const confirmation = journal.getByRole('dialog', { name: '确认删除日志' })
  await confirmation.getByRole('button', { name: '取消' }).click()
  const savedBody = await readFile(todayFile, 'utf8')
  await button('删除日志').click()
  const deletion = page.waitForResponse((r) => r.url().endsWith('api/library.journal') && r.request().postDataJSON()?.op === 'delete')
  await confirmation.getByRole('button', { name: '确认删除' }).click()
  const { trashPath } = await (await deletion).json()
  await reader.getByRole('heading', { name: '2025-11-26', exact: true }).waitFor()
  assert.equal(await journal.locator('.jr-list button').filter({ hasText: today }).count(), 0)
  assert.equal((await prompt()).id, '每日日志/2025-11-26.md')
  assert.equal(await readFile(join(f.base, trashPath), 'utf8'), savedBody)
  await button('写今天').click()
  await reader.getByRole('heading', { name: today, exact: true }).waitFor()
  await journal.getByText('新文档', { exact: true }).waitFor()
  assert.equal(await button('删除日志').count(), 0)
  await page.reload()
  await journal.getByText('新文档', { exact: true }).waitFor()
  await assert.rejects(readFile(todayFile), { code: 'ENOENT' })

  // Verify duplicate leading H1 removal, inline title rename with link sync, and retrieval metadata panel.
  await button('专题笔记').click()
  await journal.locator('.jr-list button').filter({ hasText: 'RL Infra' }).click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  assert.equal(await pageBody.getByRole('heading', { name: 'RL Infra', exact: true }).count(), 0)
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).click()
  const titleInput = reader.getByRole('textbox', { name: '编辑笔记标题' })
  await titleInput.waitFor()
  await titleInput.fill('RL 基础设施')
  await titleInput.press('Enter')
  await reader.getByRole('heading', { name: 'RL 基础设施', exact: true }).waitFor()
  const renamedTopicFile = join(f.base, '专题笔记/RL 基础设施.md')
  assert.doesNotMatch(await readFile(renamedTopicFile, 'utf8'), /^# RL Infra/m)
  assert.match(await readFile(daily, 'utf8'), /\[\[RL 基础设施\]\]/)

  const metaPanel = reader.getByRole('region', { name: '检索元信息' })
  await metaPanel.getByRole('button', { name: '生成元信息', exact: true }).click()
  await metaPanel.getByText(/已根据当前笔记内容生成.*检索元信息|已使用本地规则提取检索元信息/).waitFor()
  assert.match(await readFile(renamedTopicFile, 'utf8'), /^---\n(?:[\s\S]*?\n)?(?:retrieval_summary|summary):/)
  assert.equal(await editor.filter({ hasText: 'meta_source_hash' }).count(), 0)
  await metaPanel.getByRole('button', { name: '编辑', exact: true }).click()
  await metaPanel.getByLabel(/标签（.*逗号分隔）/).fill('e2e-meta-tag, rl-infra')
  await metaPanel.getByRole('button', { name: '保存元信息', exact: true }).click()
  await metaPanel.getByText(/已保存.*检索元信息到 YAML frontmatter/).waitFor()
  assert.match(await readFile(renamedTopicFile, 'utf8'), /e2e-meta-tag/)
  await search.fill('e2e-meta-tag')
  await journal.locator('.jr-list button').filter({ hasText: 'RL 基础设施' }).waitFor()
  await search.fill('')

  await root
    .locator('.lw-nav')
    .getByRole('button', { name: /全部论文/ })
    .click()
  await root.getByLabel('检索论文库').waitFor()
  console.log(
    'Passed: auto/manual multi-passage journal quotes, source-aware Agent context, removal, inline title rename with link sync, retrieval metadata generation/editing/search, per-session restoration, Markdown editing, autosave, undo/redo, tables, images, conflict recovery, links and reviewed Agent suggestions.',
  )
}
