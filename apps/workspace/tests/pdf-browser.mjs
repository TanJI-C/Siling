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

  // 8. Verify zooming in/out, fit-width toggle, and Ctrl+Wheel keep the exact page and reading position anchored
  const targetPage = await page.evaluate(() => {
    const pages = [...document.querySelectorAll('[data-pdf-page]')]
    const picked = pages.length >= 4 ? 4 : pages.length >= 2 ? 2 : 1
    const el = document.querySelector(`[data-pdf-page="${picked}"]`)
    const scroller = document.querySelector('.pdf-scroll')
    if (el && scroller) {
      const sr = scroller.getBoundingClientRect()
      const pr = el.getBoundingClientRect()
      scroller.scrollTop += pr.top - sr.top + pr.height * 0.45 - sr.height / 2
    }
    return picked
  })
  await page.waitForTimeout(250)

  const readCenterAnchor = async (pNum) =>
    page.evaluate((num) => {
      const scroller = document.querySelector('.pdf-scroll')
      const el = document.querySelector(`[data-pdf-page="${num}"]`)
      const sr = scroller.getBoundingClientRect()
      const pr = el.getBoundingClientRect()
      const centerY = sr.top + sr.height / 2
      return {
        pageWidth: pr.width,
        pageHeight: pr.height,
        yFrac: (centerY - pr.top) / pr.height,
        scrollTop: scroller.scrollTop,
        pageInput: Number(document.querySelector('.pdf-page-jump input')?.value || 0),
        readout: document.querySelector('.pdf-zoom-readout')?.textContent?.trim() || '',
      }
    }, pNum)

  const beforeZoom = await readCenterAnchor(targetPage)
  const zoomInBtn = main.getByRole('button', { name: '放大', exact: true })
  const zoomOutBtn = main.getByRole('button', { name: '缩小', exact: true })
  const zoomToggleBtn = main.locator('.pdf-zoom-readout')

  // Zoom in twice from fit-width: width must strictly increase and centered line must stay on same page
  await zoomInBtn.click()
  await page.waitForTimeout(180)
  const afterIn1 = await readCenterAnchor(targetPage)
  assert.ok(afterIn1.pageWidth > beforeZoom.pageWidth + 5, `Zoom in should enlarge (${beforeZoom.pageWidth} -> ${afterIn1.pageWidth})`)
  assert.equal(afterIn1.pageInput, targetPage, `Zoom in jumped page (${targetPage} -> ${afterIn1.pageInput})`)
  assert.ok(Math.abs(afterIn1.yFrac - beforeZoom.yFrac) < 0.03, `Zoom in shifted center line (${beforeZoom.yFrac} -> ${afterIn1.yFrac})`)

  await zoomInBtn.click()
  await page.waitForTimeout(180)
  const afterIn2 = await readCenterAnchor(targetPage)
  assert.ok(afterIn2.pageWidth > afterIn1.pageWidth + 5, `Second zoom in should enlarge (${afterIn1.pageWidth} -> ${afterIn2.pageWidth})`)
  assert.equal(afterIn2.pageInput, targetPage, `Second zoom in jumped page (${targetPage} -> ${afterIn2.pageInput})`)
  assert.ok(Math.abs(afterIn2.yFrac - beforeZoom.yFrac) < 0.03, `Second zoom in shifted center line (${beforeZoom.yFrac} -> ${afterIn2.yFrac})`)

  // Zoom out three times: width must strictly decrease and stay anchored on same page
  await zoomOutBtn.click()
  await zoomOutBtn.click()
  await zoomOutBtn.click()
  await page.waitForTimeout(180)
  const afterOut = await readCenterAnchor(targetPage)
  assert.ok(afterOut.pageWidth < afterIn2.pageWidth - 20, `Zoom out should shrink (${afterIn2.pageWidth} -> ${afterOut.pageWidth})`)
  assert.ok(Math.abs(afterOut.yFrac - beforeZoom.yFrac) < 0.04, `Zoom out shifted center line (${beforeZoom.yFrac} -> ${afterOut.yFrac})`)
  assert.equal(afterOut.pageInput, targetPage, `Zoom out jumped page (${targetPage} -> ${afterOut.pageInput})`)

  // Toggle back to fit-width and confirm anchor stays on same page
  await zoomToggleBtn.click()
  await page.waitForTimeout(180)
  const afterFit = await readCenterAnchor(targetPage)
  assert.equal(afterFit.readout, '适宽')
  assert.equal(afterFit.pageInput, targetPage, `Fit-width toggle jumped page (${targetPage} -> ${afterFit.pageInput})`)
  assert.ok(Math.abs(afterFit.yFrac - beforeZoom.yFrac) < 0.04, `Fit-width toggle shifted center line (${beforeZoom.yFrac} -> ${afterFit.yFrac})`)

  // Ctrl+Wheel zoom in & out over a specific off-center point on the target page
  const wheelCheck = await page.evaluate(async (num) => {
    const scroller = document.querySelector('.pdf-scroll')
    const el = document.querySelector(`[data-pdf-page="${num}"]`)
    const sr = scroller.getBoundingClientRect()
    const prBefore = el.getBoundingClientRect()
    const clientX = sr.left + sr.width * 0.45
    const clientY = sr.top + sr.height * 0.3
    const yFracBefore = (clientY - prBefore.top) / prBefore.height
    for (let i = 0; i < 3; i++) {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120, clientX, clientY }))
    }
    await new Promise((r) => setTimeout(r, 220))
    const prAfterIn = el.getBoundingClientRect()
    const yFracAfterIn = (clientY - prAfterIn.top) / prAfterIn.height
    for (let i = 0; i < 4; i++) {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: 120, clientX, clientY }))
    }
    await new Promise((r) => setTimeout(r, 220))
    const prAfterOut = el.getBoundingClientRect()
    const yFracAfterOut = (clientY - prAfterOut.top) / prAfterOut.height
    return { widthBefore: prBefore.width, widthAfterIn: prAfterIn.width, widthAfterOut: prAfterOut.width, yFracBefore, yFracAfterIn, yFracAfterOut }
  }, targetPage)
  assert.ok(wheelCheck.widthAfterIn > wheelCheck.widthBefore + 20, `Ctrl+Wheel in should enlarge`)
  assert.ok(wheelCheck.widthAfterOut < wheelCheck.widthAfterIn - 20, `Ctrl+Wheel out should shrink`)
  assert.ok(Math.abs(wheelCheck.yFracAfterIn - wheelCheck.yFracBefore) < 0.03, `Ctrl+Wheel in shifted cursor line (${wheelCheck.yFracBefore} -> ${wheelCheck.yFracAfterIn})`)
  assert.ok(Math.abs(wheelCheck.yFracAfterOut - wheelCheck.yFracBefore) < 0.04, `Ctrl+Wheel out shifted cursor line (${wheelCheck.yFracBefore} -> ${wheelCheck.yFracAfterOut})`)

  console.log('Passed: PDF binding, side-by-side docked/floating Chat, PDF selection quote, Chat quick prompt, click-to-PDF BBox citation highlight, and zoom anchor preservation.')
}
