/**
 * Real-Chromium E2E + Visual Verification for Siling's Three-Pane Study Workbench
 * (媒体页 | 笔记页 | 会话窗) and Unified Library Tab Design Language.
 *
 * Usage:
 *   node tests/study-workbench-browser.mjs --shots <dir>
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertUxHealth, launchSilingBrowserEnv } from './helpers/siling-browser-harness.mjs'

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const env = await launchSilingBrowserEnv({
  prefix: 'siling-study-workbench-',
  viewport: { width: 1440, height: 900 },
  shotsDir,
})

async function capture(page, name) {
  if (!shotsDir) return
  await page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: false })
}

try {
  const { page, origin, demoLib } = env
  mkdirSync(join(demoLib, '普通笔记', '专题笔记'), { recursive: true })
  mkdirSync(join(demoLib, '具身学习日志', '专题笔记'), { recursive: true })
  mkdirSync(join(demoLib, 'papers', '待读'), { recursive: true })

  // Seed a minimal valid 1-page PDF paper into the demo reading queue
  const minimalPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n5 0 obj<</Length 56>>stream\nBT /F1 18 Tf 72 700 Td (Qwen-RobotManip Demo Paper) Tj ET\nendstream\nendobj\nxref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000056 00000 n \n0000000111 00000 n \n0000000212 00000 n \n0000000280 00000 n \ntrailer<</Size 6/Root 1 0 R>>\nstartxref\n386\n%%EOF\n',
    'latin1',
  )
  const pdfPath = join(demoLib, 'papers', '待读', 'Qwen-RobotManip-Demo.pdf')
  writeFileSync(pdfPath, minimalPdf)
  writeFileSync(
    join(demoLib, 'papers', '待读', '待读清单.md'),
    '# 待读清单\n\n## 我的清单\n\n### 2026-12-26\n- [ ] [Qwen-RobotManip｜多源异构操作数据三维对齐与 VLA Scaling](<./Qwen-RobotManip-Demo.pdf>)\n',
    'utf8',
  )

  env.setStep('seed-library-data')
  const postClip = async (body) => {
    const res = await page.request.post(`${origin}/api/siling.clip`, {
      data: { session: 'native-clipper', ...body },
    })
    assert.ok(res.ok(), `clip API ${body.op} failed: ${res.status()} ${await res.text()}`)
    return res.json()
  }

  const initView = await postClip({ op: 'view' })
  const basketId = initView.basket.id
  await postClip({
    op: 'updateBasket',
    basketId,
    title: 'VLA 架构调研',
    description: 'OpenVLA 与动作分词机制整理',
    keywords: ['VLA', 'OpenVLA'],
    target: 'notes',
    group: '专题笔记',
  })

  await postClip({
    op: 'add',
    basketId,
    force: true,
    skipAutoBucket: true,
    appName: 'arXiv',
    windowTitle: 'OpenVLA: An Open-Source Vision-Language-Action Model - arXiv',
    url: 'https://arxiv.org/abs/2406.09246',
    text: 'OpenVLA is a 7B-parameter open-source VLA model trained on 970k real-world robot episodes.',
  })

  await postClip({
    op: 'add',
    basketId,
    force: true,
    skipAutoBucket: true,
    appName: 'ChatGPT',
    windowTitle: '动作分词方案对比',
    url: 'https://example.org/action-tokens',
    markdown: '对比离散分桶（RT-2）与连续扩散动作头（π0 / Diffusion Policy），详见 https://arxiv.org/abs/2410.24164 。',
  })

  // Create 4 notes from this same clip basket (proves >3 savedLinks are all visible!)
  const savedNotes = []
  for (let i = 1; i <= 4; i++) {
    const res = await postClip({
      op: 'quickSave',
      basketId,
      target: i === 2 ? 'journal' : 'notes',
      group: '专题笔记',
      mode: 'create',
      title: `VLA 总结笔记 ${i}`,
      body: `# VLA 总结笔记 ${i}\n\n这是从「VLA 架构调研」剪藏篮整理的第 ${i} 篇笔记。\n\n参考论文：https://arxiv.org/abs/2406.09246`,
    })
    savedNotes.push(res.receipt)
  }

  // Create a second basket so unified document tabs show multiple baskets
  await postClip({
    op: 'newBasket',
    archiveCurrent: false,
    force: true,
    title: '控制策略备忘',
    keywords: ['MPC', 'WBC'],
  })
  await postClip({ op: 'selectBasket', basketId })

  env.setStep('open-study-workbench')
  await page.goto(`${origin}/#workspace=library`, { waitUntil: 'domcontentloaded' })
  await page.locator('.rd-catalog-bar').waitFor({ timeout: 20000 })

  // Switch to Study Workbench via topbar 「研究台」
  await page.locator('.rd-nav-study').click()
  await page.locator('[data-study-workbench="true"]').waitFor({ timeout: 15000 })
  await page.locator('.qc-saved-pill').first().waitFor({ timeout: 10000 })

  // Verify ALL 4 saved links are visible (old code sliced to 3!)
  const savedCount = await page.locator('.qc-saved-pill').count()
  assert.equal(savedCount, 4, `expected 4 saved note links, got ${savedCount}`)

  // Verify paper link detection chip appears on ClipCard
  const paperBtnCount = await page.locator('.qc-paper-link-btn').count()
  assert.ok(paperBtnCount >= 2, `expected at least 2 detected paper link chips, got ${paperBtnCount}`)

  // Verify NO redundant qc-topbar inside embedded ClipView
  const embeddedTopbarCount = await page.locator('[data-sw-pane="media"] .qc-topbar').count()
  assert.equal(embeddedTopbarCount, 0, 'embedded ClipView must omit duplicate qc-topbar')

  // Verify unified document tab bars exist in both Media Pane & Clip Basket Strip
  const mediaTabBarCount = await page.locator('[data-sw-pane="media"] .lib-doctabbar').count()
  assert.ok(mediaTabBarCount >= 2, `expected unified document tab bars in media & basket strip, got ${mediaTabBarCount}`)

  await page.waitForTimeout(450)
  await capture(page, '01-study-clip-empty-note-light')

  // Open Note 1 from savedLinks -> should open Note Pane tab AND dedicated NEW note session!
  env.setStep('open-note-from-clip')
  await page.locator('.qc-saved-pill').filter({ hasText: 'VLA 总结笔记 1' }).click()
  await page.locator('[data-sw-pane="note"] .lib-doctab.is-active').filter({ hasText: 'VLA 总结笔记 1' }).waitFor({ timeout: 15000 })
  await page.locator('.jr-provenance-bar').waitFor({ timeout: 15000 })

  // Verify provenance bar shows originating clip basket + sibling notes
  const provText = await page.locator('.jr-provenance-bar').textContent()
  assert.ok(provText?.includes('VLA 架构调研'), `expected provenance bar to mention clip basket, got: ${provText}`)
  assert.ok(provText?.includes('同篮笔记'), `expected sibling notes label in provenance bar, got: ${provText}`)
  assert.ok(provText?.includes('VLA 总结笔记 2'), `expected sibling note 2 in provenance bar, got: ${provText}`)

  // Verify chat window switched to dedicated note session (focus = note!)
  const focusAttr = await page.locator('[data-study-workbench="true"]').getAttribute('data-chat-focus')
  assert.equal(focusAttr, 'note', 'opening a note from clip must switch chat focus to note (dedicated session)')

  await page.waitForTimeout(500)
  await assertUxHealth(page, '.acw-window', 'study-dual-chat', { expectBubble: false })
  await capture(page, '02-study-dual-clip-note-light')

  // Click sibling Note 2 (journal) -> opens a second tab in Note Pane
  env.setStep('open-sibling-note')
  await page.locator('.jr-prov-chip').filter({ hasText: 'VLA 总结笔记 2' }).click()
  await page.locator('[data-sw-pane="note"] .lib-doctab.is-active').filter({ hasText: 'VLA 总结笔记 2' }).waitFor({ timeout: 15000 })
  const noteTabCount = await page.locator('[data-sw-pane="note"] .lib-doctab').count()
  assert.equal(noteTabCount, 2, `expected 2 note tabs open, got ${noteTabCount}`)

  // Verify dark theme contrast & unified tabs
  env.setStep('check-dark-theme')
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.waitForTimeout(300)
  await capture(page, '03-study-dual-dark')
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // Open Clip Bucket Modal to verify unified strip tabs
  env.setStep('check-bucket-modal-tabs')
  await page.locator('[data-open-bucket-manager]').click()
  await page.locator('.qc-bucket-tabs.lib-striptabs').waitFor({ timeout: 10000 })
  await page.waitForTimeout(250)
  await capture(page, '04-bucket-modal-unified-tabs')
  await page.locator('.qc-move-close').click()

  // Open Prompts Management to verify unified strip tabs there too
  env.setStep('check-prompts-tabs')
  await page.locator('.rd-catalog-bar .lw-nav button').filter({ hasText: 'Prompt 管理' }).click()
  await page.locator('.lib-striptabs').first().waitFor({ timeout: 10000 })
  await page.waitForTimeout(350)
  await capture(page, '05-prompts-unified-tabs')

  // Return to Study Workbench & test narrow viewport (1024x768)
  env.setStep('check-narrow-viewport')
  await page.locator('.rd-nav-study').click()
  await page.locator('[data-study-workbench="true"]').waitFor({ timeout: 10000 })
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.waitForTimeout(450)
  // No redundant narrow switch row; toggle button lives inside active pane tabbar!
  assert.equal(await page.locator('.sw-narrow-switch').count(), 0, 'redundant narrow switch row must be removed')
  await page.locator('.sw-narrow-toggle').waitFor({ timeout: 10000 })
  await capture(page, '06-study-narrow-1024')

  // Open the seeded PDF paper inside Media Pane and verify compact single-row header!
  env.setStep('check-compact-paper-header')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('.rd-catalog-bar .lw-nav button').filter({ hasText: '全部论文' }).click()
  await page.locator('.rd-row').filter({ hasText: 'Qwen-RobotManip' }).first().getByRole('button', { name: /Qwen-RobotManip/ }).click({ position: { x: 40, y: 12 } })
  await page.locator('[data-paper-embedded-bar]').waitFor({ timeout: 15000 })
  assert.equal(await page.locator('[data-sw-pane="media"] .rd-breadcrumb').count(), 0, 'embedded paper must omit rd-breadcrumb')
  assert.equal(await page.locator('[data-sw-pane="media"] .rd-actionbar').count(), 0, 'embedded paper must omit rd-actionbar')
  await page.waitForTimeout(400)
  await capture(page, '08-paper-compact-dual-light')

  // Check narrow 1024px paper view (exact scenario from user screenshot!)
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.waitForTimeout(400)
  assert.equal(await page.locator('.sw-narrow-switch').count(), 0, 'redundant narrow switch row must be removed')
  await capture(page, '08b-paper-compact-narrow-light')

  // Open actions popover, verify content & Escape close
  await page.locator('[data-paper-actions-trigger]').click()
  await page.locator('.rd-actions-popover').waitFor({ timeout: 5000 })
  await capture(page, '09-paper-actions-popover')
  await page.keyboard.press('Escape')
  await page.locator('.rd-actions-popover').waitFor({ state: 'hidden', timeout: 5000 })

  // Switch to PDF tab to verify single-line embedded PDF toolbar & focus toggle (only offered when PDF is bound!)
  await page.locator('[data-paper-embedded-bar] [role="tab"]', { hasText: 'PDF' }).click()
  const focusBtn = page.locator('[data-paper-embedded-bar] button', { hasText: '专注' })
  if (await focusBtn.isVisible().catch(() => false)) {
    await focusBtn.click()
    await page.locator('.pdf-restore-tabs-btn').waitFor({ timeout: 5000 })
    await capture(page, '09b-paper-focus-mode')
    await page.locator('.pdf-restore-tabs-btn').click()
    await page.locator('[data-paper-embedded-bar]').waitFor({ timeout: 5000 })
  }

  // Check dark mode on 1440px dual-pane paper + note!
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.waitForTimeout(400)
  await capture(page, '10-paper-compact-dual-dark')
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // Verify zero horizontal overflow
  const overflow = await page.evaluate(() => {
    const sw = document.querySelector('[data-study-workbench="true"]')
    return sw ? sw.scrollWidth - sw.clientWidth : 0
  })
  assert.ok(overflow <= 2, `study workbench overflowed horizontally by ${overflow}px`)

  // Test opening experimental web media tab
  await page.locator('[data-sw-pane="media"] .lib-doctab-add').click()
  await page.getByLabel('网页地址').fill('https://arxiv.org/html/2406.09246')
  await page.getByRole('button', { name: '网页标签打开' }).click()
  await page.locator('[data-web-pane]').waitFor({ timeout: 10000 })
  await capture(page, '07-study-media-web-slot')

  env.assertNoRuntimeErrors('study-workbench-browser')
  console.log('study-workbench-browser: ALL CHECKS PASSED')
} catch (err) {
  console.error('BROWSER TEST ERRORS:', JSON.stringify(env.getErrors(), null, 2))
  throw err
} finally {
  await env.dispose()
}
