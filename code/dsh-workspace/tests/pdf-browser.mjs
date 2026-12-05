import assert from 'node:assert/strict'
import { join } from 'node:path'

export async function pdfBrowser(page, root, f, screenshotPath = '') {
  const main = root.locator('main')
  const chat = root.locator('.lw-chat')
  const caption = 'Self-Evolving Evaluation Environments for Computer-Use Agents'

  // 1. Paper catalog shows PDF badge for bound paper and opens directly into PDF tab
  await main.locator('.rd-row').first().waitFor()
  const row = main.locator('.rd-row').filter({ hasText: caption }).first()
  await row.locator('.rd-pdf-badge', { hasText: 'PDF' }).waitFor()
  await row.getByRole('button', { name: new RegExp(caption) }).click()

  // 2. Opens in PDF tab with Agent Chat auto-docked side-by-side on the right
  await main.locator('.rd-tabs [aria-current="page"]').filter({ hasText: 'PDF' }).waitFor()
  await root.locator('.lw-chat.lw-docked').waitFor()
  await main.locator('[data-pdf-page="1"] .pdf-sheet:not([hidden]) canvas').waitFor({ timeout: 25000 })
  await main.locator('[data-pdf-page="1"] .textLayer span').first().waitFor({ timeout: 25000 })

  // Verify left PDF + right docked Chat sit side-by-side without overlapping
  const mainBox = await main.boundingBox()
  const chatBox = await chat.boundingBox()
  assert.ok(mainBox && chatBox, 'Expected visible side-by-side PDF and Chat boxes')
  assert.ok(mainBox.x + mainBox.width <= chatBox.x + 10, `PDF (${mainBox.width}) and Chat (${chatBox.x}) should not overlap`)

  // Verify ChatPanel still supports detach -> minimize -> reopen -> re-dock
  await chat.getByRole('button', { name: '悬浮聊天' }).click()
  await root.locator('.lw-chat.lw-floating').waitFor()
  await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
  await root.getByRole('button', { name: '唤出研究助手' }).click()
  await chat.getByRole('button', { name: '停靠到侧栏' }).click()
  await root.locator('.lw-chat.lw-docked').waitFor()

  // 3. Select real text inside PDF page 1 TextLayer -> floating quote bubble -> 追加到 Chat
  const selectedSample = await page.evaluate(() => {
    const page1 = document.querySelector('[data-pdf-page="1"]')
    const spans = [...page1.querySelectorAll('.textLayer span')].filter((s) => s.textContent.trim().length > 8)
    const target = spans[0]
    if (!target) return ''
    const range = document.createRange()
    range.selectNodeContents(target)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    const rect = target.getBoundingClientRect()
    const scroller = document.querySelector('.pdf-scroll')
    scroller.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 42, clientX: rect.left + 2, clientY: rect.top + 4 }))
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 42, clientX: rect.right - 2, clientY: rect.top + 4 }))
    return target.textContent.trim()
  })
  assert.ok(selectedSample.length > 0, 'Should select non-empty PDF text')
  const bubble = main.locator('.pdf-quote-bubble')
  await bubble.waitFor()
  await bubble.getByRole('button', { name: '追加到 Chat' }).click()
  await chat.locator('.jr-quotes summary').filter({ hasText: '手动引用 1 段' }).waitFor()

  // 4. Click Chat-window quick prompt button "论文导读" -> Agent replies with clickable PDF citations
  const promptsBar = chat.getByRole('toolbar', { name: '论文阅读快捷指令' })
  await promptsBar.waitFor()
  await promptsBar.getByRole('button', { name: '论文导读' }).click()

  // Wait for clickable inline citation pill rendered by DSH MarkdownText
  const citePage2 = chat.locator('.lw-chat-body a[href^="https://pdf.local/cite?p=2"]').first()
  await citePage2.waitFor({ timeout: 25000 })

  // 5. Click citation link -> stays in page (no popup), jumps to page 2 and draws BBox highlight
  let popupOpened = false
  page.once('popup', () => {
    popupOpened = true
  })
  await citePage2.click()
  await main.locator('[data-pdf-page="2"] .pdf-cite-box').first().waitFor({ timeout: 20000 })
  await main.locator('.pdf-cite-toast').filter({ hasText: /已精确定位：第 2 页/ }).waitFor()
  assert.equal(popupOpened, false, 'Clicking PDF citation must never open an external tab')

  if (screenshotPath) {
    await page.waitForTimeout(350)
    await page.screenshot({ path: screenshotPath })
  }

  // 6. Verify PDF bind dialog opens cleanly and lists local PDFs
  await main.getByRole('button', { name: '更换 PDF' }).click()
  const dialog = main.getByRole('dialog', { name: '绑定论文 PDF' })
  await dialog.waitFor()
  await dialog.getByText('方式 1：上传本地 PDF').waitFor()
  await dialog.locator('.pdf-candidate-row').first().waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // 7. Verify tab switching back and forth preserves PDF state cleanly
  await main.getByRole('navigation', { name: '论文视图' }).getByRole('button', { name: '速览', exact: true }).click()
  await main.getByRole('heading', { name: /First Impression|历史笔记摘录/ }).waitFor()
  await main.getByRole('navigation', { name: '论文视图' }).getByRole('button', { name: /PDF/ }).click()
  await main.locator('[data-pdf-page="1"] .pdf-sheet:not([hidden]) canvas').waitFor({ timeout: 25000 })

  console.log('Passed: PDF binding, side-by-side docked/floating Chat, PDF selection quote, Chat quick prompt, and click-to-PDF BBox citation highlight.')
}
