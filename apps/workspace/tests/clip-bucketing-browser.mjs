/**
 * Real-Chromium E2E + Visual Verification for Clip Auto-Bucketing & Bucket Tools.
 *
 * Usage:
 *   node tests/clip-bucketing-browser.mjs --shots /tmp/clip-bucket-shots
 */

import assert from 'node:assert/strict'
import { launchSilingBrowserEnv } from './helpers/siling-browser-harness.mjs'

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''

const env = await launchSilingBrowserEnv({
  prefix: 'siling-clip-bucket-ux-',
  viewport: { width: 1440, height: 900 },
  shotsDir,
})

try {
  const { page, origin } = env
  env.setStep('seed-clip-data')

  // Seed realistic baskets, clips, and rules via public /api/siling.clip API
  const postClip = async (body) => {
    const res = await page.request.post(`${origin}/api/siling.clip`, {
      data: { session: 'native-clipper', ...body },
    })
    assert.ok(res.ok(), `clip API ${body.op} failed: ${res.status()} ${await res.text()}`)
    return res.json()
  }

  const initView = await postClip({ op: 'view' })
  const inboxId = initView.basket.id
  await postClip({
    op: 'updateBasket',
    basketId: inboxId,
    title: '默认收件箱',
    description: '临时待整理的跨端剪藏片段',
    keywords: ['待整理'],
  })

  // Create a second active basket + an archived empty basket
  const paperBasketRes = await postClip({
    op: 'newBasket',
    archiveCurrent: false,
    force: true,
    title: 'VLA 论文',
    description: 'Vision-Language-Action 架构、动作分词与机器人策略论文',
    keywords: ['VLA', 'RT-2', 'OpenVLA', 'arxiv'],
    target: 'research-notes',
  })
  const paperId = paperBasketRes.basket.id

  await postClip({
    op: 'newBasket',
    archiveCurrent: false,
    force: true,
    title: '旧空桶',
    status: 'archived',
  })

  // Switch back to inbox and configure auto-bucket rules (enabled, rules-first)
  await postClip({ op: 'selectBasket', basketId: inboxId })
  await postClip({
    op: 'config',
    autoBucket: {
      enabled: true,
      autoOnIngest: true,
      mode: 'rules-only',
      source: 'dsh',
      allowCreateBucket: true,
      maxActiveBuckets: 12,
      minConfidence: 0.65,
      rules: [
        {
          name: 'arXiv 论文归桶',
          enabled: true,
          matchMode: 'any',
          domains: ['arxiv.org'],
          exts: ['pdf'],
          keywords: ['VLA', 'OpenVLA'],
          targetBasketId: paperId,
        },
        {
          name: 'GitHub 工具归桶',
          enabled: true,
          matchMode: 'any',
          domains: ['github.com'],
          keywords: ['SwiftUI'],
          newBasketTitle: '前端与工具',
        },
      ],
    },
  })

  // Add snippets: one matches arXiv rule immediately -> lands in VLA 论文;
  // two explicitly pinned to inbox (one matching GitHub rule so smart preview shows a rule hit!)
  await postClip({
    op: 'add',
    text: 'OpenVLA 是一个开源 7B VLA 机器人操作模型，支持高效微调。',
    url: 'https://arxiv.org/abs/2406.09246',
    appName: 'Google Chrome',
    windowTitle: 'OpenVLA: An Open-Source Vision-Language-Action Model',
  })
  await postClip({
    op: 'add',
    basketId: inboxId,
    text: 'React Portal + ResizeObserver 让弹窗与浮层在复杂 flex 容器中稳定定位，不被 overflow:hidden 裁切。',
    url: 'https://github.com/radix-ui/primitives',
    appName: 'Antigravity',
    windowTitle: 'Radix UI Dialog & Popover',
  })
  await postClip({
    op: 'add',
    basketId: inboxId,
    text: 'Codex CLI 支持通过 JSON-RPC 2.0 驱动只读临时会话，适合跨 Agent 审查。',
    appName: 'Codex',
    windowTitle: 'AgentHub 架构笔记',
  })

  // Navigate to Library -> 随手剪藏
  env.setStep('open-clip-view')
  await page.goto(`${origin}/#workspace=library`, { waitUntil: 'domcontentloaded' })
  const clipNavBtn = page.getByRole('button', { name: /随手剪藏/ }).first()
  await clipNavBtn.waitFor({ state: 'visible', timeout: 15_000 })
  await clipNavBtn.click()
  await page.locator('[data-open-smart-bucket]').waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForTimeout(300)

  // Verify no horizontal overflow in main ClipView
  const clipOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(clipOverflow <= 2, `ClipView page horizontal overflow: ${clipOverflow}px`)
  await env.captureShot(page, '01-clip-main-light.png')

  // Open Card "移桶" popover and check viewport bounds
  env.setStep('card-move-popover')
  const moveBtn = page.locator('.qc-card-actions button', { hasText: '移桶' }).first()
  await moveBtn.click()
  const movePop = page.locator('.qc-move-popover')
  await movePop.waitFor({ state: 'visible', timeout: 5_000 })
  const popRect = await movePop.boundingBox()
  assert.ok(popRect && popRect.x >= 0 && popRect.x + popRect.width <= 1440, `Move popover clipped horizontally: ${JSON.stringify(popRect)}`)
  assert.ok(popRect && popRect.y >= 0 && popRect.y + popRect.height <= 900, `Move popover clipped vertically: ${JSON.stringify(popRect)}`)
  await env.captureShot(page, '02-card-move-menu.png')
  await page.keyboard.press('Escape')
  await movePop.waitFor({ state: 'hidden', timeout: 4_000 })

  // Open 4-tab Bucket Tools Modal -> 智能分桶 (preview rule hit + apply + undo)
  env.setStep('smart-bucket-modal')
  await page.locator('[data-open-smart-bucket]').click()
  const modal = page.locator('[data-clip-bucket-modal]')
  await modal.waitFor({ state: 'visible', timeout: 6_000 })
  await page.waitForTimeout(400)
  await env.captureShot(page, '03-bucket-modal-smart.png')

  // Apply the matched rule row ("前端与工具")
  const applyBtn = modal.locator('.qc-bucket-modal-foot .lw-primary')
  assert.ok(await applyBtn.isEnabled(), 'Expected apply button enabled for matched GitHub rule')
  await applyBtn.click()
  await modal.waitFor({ state: 'hidden', timeout: 6_000 })
  await page.locator('.qc-notice', { hasText: '已分桶移动' }).waitFor({ state: 'visible', timeout: 6_000 })

  // Undo immediately via toast button
  env.setStep('undo-move')
  await page.locator('.qc-notice-action', { hasText: '撤销' }).click()
  await page.locator('.qc-notice', { hasText: '已撤销' }).waitFor({ state: 'visible', timeout: 6_000 })

  // Open 管理桶 tab -> verify empty archived bucket prune & dark theme
  env.setStep('manage-tab-light-dark')
  await page.locator('[data-open-bucket-manager]').click()
  await modal.waitFor({ state: 'visible', timeout: 5_000 })
  await env.captureShot(page, '04-bucket-modal-manage-light.png')
  await modal.locator('button', { hasText: /清理空归档/ }).click()
  await modal.locator('.qc-ab-alert.is-ok', { hasText: '已清理 1 个空归档桶' }).waitFor({ state: 'visible', timeout: 5_000 })

  // Check Rules tab
  await modal.locator('[data-bucket-tab="rules"]').click()
  await page.waitForTimeout(200)
  await env.captureShot(page, '05-bucket-modal-rules-light.png')

  // Check Settings tab & switch source to openai-compat
  await modal.locator('[data-bucket-tab="settings"]').click()
  await modal.locator('[data-clip-autobucket-settings]').waitFor({ state: 'visible', timeout: 5_000 })
  await modal.locator('select[aria-label="分桶策略"]').selectOption('rules-first')
  await modal.locator('select[aria-label="分桶模型来源"]').selectOption('openai-compat')
  await page.waitForTimeout(200)
  await env.captureShot(page, '06-bucket-modal-settings-openai.png')

  // Dark theme visual verification
  env.setStep('dark-theme-check')
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))
  await page.waitForTimeout(200)
  await env.captureShot(page, '07-bucket-modal-settings-dark.png')
  await modal.locator('[data-bucket-tab="manage"]').click()
  await page.waitForTimeout(200)
  await env.captureShot(page, '08-bucket-modal-manage-dark.png')
  await page.keyboard.press('Escape')
  await modal.waitFor({ state: 'hidden', timeout: 4_000 })

  // Switch back to light for narrow popup check
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

  // Multi-select toolbar check
  env.setStep('multi-select-bar')
  await page.locator('.qc-toolbar-group button', { hasText: '多选' }).click()
  await page.locator('.qc-batch-bar').waitFor({ state: 'visible', timeout: 4_000 })
  await page.locator('.qc-card-select').first().check()
  await env.captureShot(page, '09-multi-select-bar.png')
  await page.locator('.qc-toolbar-group button', { hasText: '退出多选' }).click()

  // Standalone clip popup at narrow 460px width
  env.setStep('narrow-popup')
  const popupPage = await env.openAuthedPage('/?view=clip', { viewport: { width: 460, height: 760 } })
  await popupPage.locator('[data-clip-popup="true"] [data-open-smart-bucket]').waitFor({ state: 'visible', timeout: 10_000 })
  const popOverflow = await popupPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(popOverflow <= 2, `Clip popup narrow horizontal overflow: ${popOverflow}px`)
  await env.captureShot(popupPage, '10-clip-popup-narrow.png')
  await popupPage.close()

  // Verify shared auto-bucket settings appear inside Unified Settings -> Library
  env.setStep('unified-settings-library-clip')
  const settingsBtn = page.locator('.lw-top [data-uaw-settings-open], .lw-top button[title*="设置"], .lw-top button[aria-label*="设置"]').first()
  if (await settingsBtn.isVisible().catch(() => false)) {
    await settingsBtn.click()
    const uModal = page.locator('[data-uaw-settings-tab="ws-library"]')
    await uModal.waitFor({ state: 'visible', timeout: 6_000 })
    await uModal.click()
    await page.locator('[data-settings-section="clip"] [data-clip-autobucket-settings]').waitFor({ state: 'visible', timeout: 6_000 })
    await page.locator('[data-settings-section="clip"] [data-clip-autobucket-settings]').scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await env.captureShot(page, '11-unified-settings-clip-autobucket.png')
    await page.keyboard.press('Escape')
  }

  env.assertNoRuntimeErrors('clip-bucketing-browser')
  console.log('✔ clip-bucketing-browser passed (all flows, undo, light/dark, narrow popup, 0 errors)')
} finally {
  await env.dispose()
}
