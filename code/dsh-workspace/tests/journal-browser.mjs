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
  await reader.getByRole('link', { name: 'RL Infra' }).click()
  await reader.getByRole('heading', { name: 'RL Infra', exact: true }).waitFor()
  await reader.getByRole('button', { name: '2025-11-26' }).click()
  await reader.getByRole('heading', { name: '2025-11-26' }).waitFor()
  const search = journal.getByRole('searchbox', { name: '搜索学习日志' })
  await search.fill('环境池')
  await journal.locator('.jr-list button').filter({ hasText: 'RL Infra' }).waitFor()
  await search.fill('')
  await button('补到专题').click()
  await journal.getByRole('combobox', { name: '选择已有专题' }).selectOption('专题笔记/RL Infra.md')
  await button('起草补充').click()
  const draft = journal.getByRole('textbox', { name: '日志草稿' })
  await draft.waitFor()
  assert.match(await draft.inputValue(), /2025-11-26/)
  await button('查看差异').click()
  await journal.locator('.lw-diff .added').waitFor()
  await button('确认保存').click()
  await journal.getByText('已保存到原 Markdown 文件').waitFor()
  assert.match(await readFile(join(f.base, '专题笔记/RL Infra.md'), 'utf8'), /\[\[每日日志\/2025-11-26/)
  await button('写今天').click()
  await draft.fill('今天的观察。')
  await button('确认保存').click()
  await journal.getByText('今天的观察。', { exact: true }).waitFor()
  await button('编辑正文').click()
  await draft.fill('我的草稿')
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  await writeFile(join(f.base, '每日日志', today + '.md'), '外部编辑器的新内容')
  await button('确认保存').click()
  await button('对照最新原文').waitFor()
  assert.equal(await draft.inputValue(), '我的草稿')
  await button('取消编辑').click()
  await journal.getByText('外部编辑器的新内容', { exact: true }).waitFor()
  const composer = root.locator('.lw-chat [data-composer-input]')
  await composer.fill('补一条待验证的假设')
  await composer.press('Enter')
  await button('审阅草稿').waitFor({ timeout: 35000 })
  assert.equal(await readFile(join(f.base, '每日日志', today + '.md'), 'utf8'), '外部编辑器的新内容')
  await button('审阅草稿').click()
  assert.match(await journal.locator('.lw-diff .added').textContent(), /助手待验证的假设/)
  await button('确认保存').click()
  await journal.getByText('已保存到原 Markdown 文件').waitFor()
  assert.match(await readFile(join(f.base, '每日日志', today + '.md'), 'utf8'), /助手待验证的假设/)
  await root
    .locator('.lw-nav')
    .getByRole('button', { name: /全部论文/ })
    .click()
  await root.getByLabel('检索论文库').waitFor()
  console.log(
    'Passed: daily and topic navigation, backlinks, full-text search, reviewed promotion, today, concurrent file edits, native chat and paper library.',
  )
}
