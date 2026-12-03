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
  const preview = journal.getByRole('region', { name: 'Markdown 实时预览' })
  const daily = join(f.base, '每日日志/2025-11-26.md')
  const topicFile = join(f.base, '专题笔记/RL Infra.md')
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const todayFile = join(f.base, '每日日志', today + '.md')
  async function saved(path, text) {
    await page.waitForFunction(() => document.querySelector('.jr-save-state')?.textContent === '已保存')
    const actual = await readFile(path, 'utf8')
    assert.ok(actual.includes(text), JSON.stringify({ expected: text, actual }))
  }
  await editor.waitFor()
  assert.equal(await editor.getAttribute('contenteditable'), 'true')
  await button('实时预览').click()
  await preview.getByRole('link', { name: 'RL Infra' }).click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  await reader.getByRole('button', { name: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26' }).waitFor()
  const search = journal.getByRole('searchbox', { name: '搜索学习日志' })
  await search.fill('小节 49')
  await journal.locator('.jr-list button').filter({ hasText: '长文' }).click()
  await page.waitForFunction(() => document.querySelector('.jr-live')?.scrollTop > 0)
  const visibleHeading = await preview
    .getByRole('heading', { name: '小节 49', exact: true })
    .evaluate((el) => {
      const box = el.getBoundingClientRect(),
        pane = el.closest('.jr-live').getBoundingClientRect()
      return box.top >= pane.top && box.top <= pane.bottom
    })
  assert.ok(visibleHeading)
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
  await preview.getByRole('heading', { name: 'Results' }).waitFor()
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
  await saved(todayFile, '立即切换')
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
  const composer = root.locator('.lw-chat [data-composer-input]')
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
    'Passed: direct Markdown editing, autosave, undo/redo, synchronized preview, document switching, conflict recovery, links and reviewed Agent suggestions.',
  )
}
