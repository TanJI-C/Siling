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
  await writeFile(join(base, '专题笔记/RL Infra.md'), '## 环境池\n\n既有结论。')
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
  await button('学习日志').click()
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
  if (await button('最小化聊天窗口').isVisible()) await button('最小化聊天窗口').click()
  assert.equal(await button('实时预览').count(), 0)
  await button('外部资料').click()
  await journal.locator('.jr-list button').filter({ hasText: '图表记录' }).click()
  await pageBody.getByRole('heading', { name: '记录', exact: true }).waitFor()
  const figure = pageBody.getByRole('img', { name: '图 1.png' })
  await figure.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => document.querySelector('.jr-source img')?.naturalWidth > 0)
  const table = pageBody.getByRole('table')
  await table.getByRole('cell', { name: '10', exact: true }).click()
  const cell = table.getByRole('textbox', { name: '表格单元格' })
  await cell.fill('1')
  await cell.pressSequentially('2')
  assert.ok(await cell.evaluate((el) => el === document.activeElement))
  await cell.press('Tab')
  await cell.press('Enter')
  const mixedFile = join(f.base, '外部资料/图表记录.md')
  await saved(mixedFile, '| A\\|B | 12 |')
  await table.getByRole('cell', { name: '12', exact: true }).waitFor()
  await figure.click()
  await pageBody.locator('.jr-active-image img').waitFor()
  await pageBody.locator('.cm-line').filter({ hasText: '![[图 1.png]]' }).waitFor()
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

  await pageBody.locator('.jr-md-block p').getByText('实验的第二段。就地编辑', { exact: true }).waitFor()
  await table.waitFor()
  await figure.waitFor()
  await button('每日日志').click()
  await journal.locator('.jr-list button').filter({ hasText: '2025-11-26' }).click()
  await pageBody.getByRole('link', { name: 'RL Infra' }).click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  await reader.getByRole('button', { name: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26' }).waitFor()
  const search = journal.getByRole('searchbox', { name: '搜索学习日志' })
  await search.fill('小节 49')
  await journal.locator('.jr-list button').filter({ hasText: '长文' }).click()
  await page.waitForFunction(() => document.querySelector('.jr-source .cm-scroller')?.scrollTop > 0)
  assert.ok(await pageBody.locator('.cm-line').filter({ hasText: '小节 49' }).isVisible())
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
  await page.keyboard.insertText('第二条')
  await saved(todayFile, '- 中文实验记录\n- 第二条')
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
  if (await button('唤出研究助手').isVisible()) await button('唤出研究助手').click()
  const composer = root.locator('[data-conversation-kind="main"] [data-composer-input]')
  await composer.fill('补一条待验证的假设')
  await composer.press('Enter')
  await button('审阅草稿').waitFor({ timeout: 35000 })
  assert.equal(await readFile(todayFile, 'utf8'), '来自外部编辑器的版本')
  await button('审阅草稿').click()
  assert.match(await journal.locator('.jr-suggestion .lw-diff').innerText(), /助手待验证的假设/)
  await button('采纳到正文').click()
  await saved(todayFile, '助手待验证的假设')
  await root
    .locator('.lw-nav')
    .getByRole('button', { name: /全部论文/ })
    .click()
  await root.getByLabel('检索论文库').waitFor()
  console.log(
    'Passed: direct Markdown editing, autosave, undo/redo, in-place paragraphs, tables, images, document switching, conflict recovery, links and reviewed Agent suggestions.',
  )
}
