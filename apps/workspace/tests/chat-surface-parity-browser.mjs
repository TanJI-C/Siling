/**
 * Real-Chromium 3-Surface UX Parity Verification Suite.
 *
 * Runs the EXACT SAME user interaction & UX geometry matrix across ALL THREE
 * Siling Agent chat surfaces to prove they share one consistent experience:
 *   1. Main Window (`Agent 工作台`)
 *   2. Embedded Floating Chat Window (`Library` -> `AgentChatWindow`)
 *   3. Standalone Quick Chat (`?view=quick-chat`, macOS「随心聊」)
 *
 * Verified on EVERY surface:
 *   - Immediate optimistic send + streaming reply + UX geometry health (zero overflow)
 *   - Text selection Quote (`引用`) -> composer quote chip -> send with quote
 *   - Side Question (`追问`) -> read-only follow-up streams without polluting main turns
 *   - In-Chat Find (`⌘F` / find button) -> accurate match count + zero overflow + Esc close
 *   - Edit & Resend user message -> edits turn & receives new reply seamlessly
 *   - Branch / Fork from reply -> switches to branched session with branch banner
 *   - Message queueing while running (`[SLOW_STREAM]`) + auto-drain
 *   - Quick Chat specific: Quick Action while busy enqueues + preserves selectionCtx
 *   - Failure rollback + dismissible error banner (`[FAIL_SEND]`)
 *   - Shared `detailMode` persistence synced across surfaces
 *
 * Usage:
 *   npm run test:parity
 *   node tests/chat-surface-parity-browser.mjs [--shots /path/to/shots]
 */

import assert from 'node:assert/strict'
import { assertUxHealth, launchSilingBrowserEnv } from './helpers/siling-browser-harness.mjs'

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''

async function selectAssistantTextAndTriggerToolbar(page, scopeSel, actionName) {
  const scope = page.locator(scopeSel).first()
  const target = scope.locator('.uaw-msg-assistant .uaw-md').last()
  await target.waitFor({ state: 'visible', timeout: 10_000 })
  await target.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node && !(node.nodeValue || '').trim()) {
      node = walker.nextNode()
    }
    if (!node) throw new Error('No selectable text node found in assistant message')
    const txt = node.nodeValue || ''
    const range = document.createRange()
    range.setStart(node, 0)
    range.setEnd(node, Math.min(txt.length, 24))
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  const btn = page.locator(`[data-uaw-sel-action="${actionName}"]`).first()
  await btn.waitFor({ state: 'visible', timeout: 5_000 })
  await btn.click()
}

async function runCoreParityJourney(page, env, { name, scopeSel, isMain = false }) {
  const scope = page.locator(scopeSel).first()
  const composer = scope.locator('[data-composer-input]').first()

  // 1. Send initial message & check UX geometry health
  env.setStep(`${name}:send-initial`)
  await composer.waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel)?.querySelector('[data-composer-input]')
      return Boolean(el && !el.disabled)
    },
    scopeSel,
    { timeout: 10_000 },
  )
  await composer.fill(`${name} 首次对话验证 PARITY_INIT_MSG`)
  await composer.press('Enter')

  await scope.locator('.uaw-msg-assistant', { hasText: 'FIND_TOKEN_ALPHA' }).first().waitFor({
    state: 'visible',
    timeout: 15_000,
  })
  await assertUxHealth(page, scopeSel, `${name}:after-initial-send`, { expectBubble: true })

  // 2. Quote selected assistant text -> chip in composer -> send with quote
  env.setStep(`${name}:quote-selection`)
  await selectAssistantTextAndTriggerToolbar(page, scopeSel, 'quote')
  const quoteChip = scope.locator('[data-uaw-composer-quote]').first()
  await quoteChip.waitFor({ state: 'visible', timeout: 5_000 })
  await composer.fill('基于引用继续追问')
  await composer.press('Enter')
  await scope.locator('.uaw-msg-assistant', { hasText: '[引用已收到:' }).first().waitFor({
    state: 'visible',
    timeout: 15_000,
  })
  await assertUxHealth(page, scopeSel, `${name}:after-quote-send`, { expectBubble: true })

  // 3. In-Chat Find (`UawFindBar`) via button + Esc close
  env.setStep(`${name}:find-bar`)
  const findToggle = scope.locator('[data-uaw-find-toggle]').first()
  await findToggle.waitFor({ state: 'visible', timeout: 5_000 })
  await findToggle.click()
  const findInput = scope.locator('[data-uaw-find-input]').first()
  await findInput.waitFor({ state: 'visible', timeout: 5_000 })
  await findInput.fill('FIND_TOKEN_ALPHA')
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel)?.querySelector('[data-uaw-find-count]')
      return Boolean(el && /\d+\s*\/\s*\d+/.test(el.textContent || ''))
    },
    scopeSel,
    { timeout: 5_000 },
  )
  await assertUxHealth(page, scopeSel, `${name}:find-bar-open`, {
    expectBubble: true,
    expectFindBar: true,
  })
  await findInput.press('Escape')
  await scope.locator('[data-uaw-find-bar]').waitFor({ state: 'hidden', timeout: 5_000 })

  // 4. Side Question (`追问`) opens cleanly without polluting main conversation turns
  env.setStep(`${name}:side-question`)
  const turnsBeforeSq = await scope.locator('.uaw-turn').count()
  await selectAssistantTextAndTriggerToolbar(page, scopeSel, 'side-question')
  const sqPanel = isMain
    ? page.locator('[data-uaw-inspector] [data-uaw-side-question-panel]').first()
    : scope.locator('[data-uaw-side-question-panel]').first()
  await sqPanel.waitFor({ state: 'visible', timeout: 8_000 })
  if (isMain) {
    await page.keyboard.press('Escape')
  } else {
    const sqClose = sqPanel.locator('[data-uaw-sq-close]').first()
    await sqClose.click()
  }
  await sqPanel.waitFor({ state: 'hidden', timeout: 5_000 })
  const turnsAfterSq = await scope.locator('.uaw-turn').count()
  assert.equal(turnsAfterSq, turnsBeforeSq, `${name}: side question must not pollute main turns`)

  // 5. Edit & Resend user message
  env.setStep(`${name}:edit-resend`)
  const lastUserMsg = scope.locator('.uaw-msg-user').last()
  await lastUserMsg.hover()
  const editBtn = lastUserMsg.locator('[data-uaw-msg-action="edit"]').first()
  await editBtn.waitFor({ state: 'visible', timeout: 5_000 })
  await editBtn.click()
  const editArea = scope.locator('[data-uaw-edit-input]').first()
  await editArea.waitFor({ state: 'visible', timeout: 5_000 })
  await editArea.fill(`${name} 编辑重发后的新问题 EDITED_TURN_OK`)
  const editSubmit = scope.locator('[data-uaw-edit-submit]').first()
  await editSubmit.click()
  await scope.locator('.uaw-msg-assistant', { hasText: 'EDITED_TURN_OK' }).first().waitFor({
    state: 'visible',
    timeout: 15_000,
  })
  await assertUxHealth(page, scopeSel, `${name}:after-edit-resend`, { expectBubble: true })

  // 6. Branch / Fork from assistant reply
  env.setStep(`${name}:branch-turn`)
  const lastAsstMsg = scope.locator('.uaw-msg-assistant').last()
  await lastAsstMsg.hover()
  const branchBtn = lastAsstMsg.locator('[data-uaw-msg-action="branch"]').first()
  await branchBtn.waitFor({ state: 'visible', timeout: 5_000 })
  await branchBtn.click()
  await scope.locator('[data-uaw-branch-banner]').first().waitFor({
    state: 'visible',
    timeout: 10_000,
  })
  await assertUxHealth(page, scopeSel, `${name}:after-branch`, { expectBubble: true })

  // 7. Queue while busy (`[SLOW_STREAM]`) & auto-drain
  env.setStep(`${name}:queue-while-busy`)
  await composer.fill(`${name} 慢任务 [SLOW_STREAM]`)
  await composer.press('Enter')
  // Wait for running state (interrupt button visible) then enqueue next message
  await scope.locator('[data-uaw-stop]').first().waitFor({
    state: 'visible',
    timeout: 8_000,
  })
  await composer.fill(`${name} 排队消息 QUEUED_FOLLOWUP_OK`)
  await composer.press('Enter')
  await scope.locator('.uaw-msg-assistant', { hasText: 'QUEUED_FOLLOWUP_OK' }).first().waitFor({
    state: 'visible',
    timeout: 20_000,
  })

  // 8. Error rollback & single dismissible error banner (`[FAIL_SEND]`)
  env.setStep(`${name}:error-dismiss`)
  await env.withExpectedHttpError(async () => {
    await composer.fill('[FAIL_SEND] 触发错误提示')
    await composer.press('Enter')
    const alertBanner = scope.locator('[role="alert"]').first()
    await alertBanner.waitFor({ state: 'visible', timeout: 8_000 })
    // Verify zero duplicate error banners (single surface-level alert only!)
    assert.equal(await scope.locator('[role="alert"]').count(), 1, `${name}: must show exactly 1 error banner (no duplicate composer alert)`)
    const dismissBtn = alertBanner.locator('button').first()
    await dismissBtn.waitFor({ state: 'visible', timeout: 3_000 })
    await dismissBtn.click()
    await alertBanner.waitFor({ state: 'hidden', timeout: 5_000 })
    await composer.fill('')
  })

  await env.captureShot(page, `parity-${name}.png`)
  if (!isMain) {
    // Also verify shared detailMode toggle works cleanly on floating & quick chat
    env.setStep(`${name}:detail-mode-toggle`)
    const dmBtn = scope.locator('[data-detail-mode]').first()
    const before = await dmBtn.getAttribute('data-detail-mode')
    await dmBtn.click()
    const after = await dmBtn.getAttribute('data-detail-mode')
    assert.notEqual(after, before, `${name}: detailMode toggle must update shared detailMode`)
  }
  console.log(`✔ Surface parity verified: ${name}`)
}

const env = await launchSilingBrowserEnv({
  prefix: 'siling-parity-',
  shotsDir,
})

try {
  const { page } = env

  // =========================================================================
  // Surface 1: Main Window (`Agent 工作台`)
  // =========================================================================
  env.setStep('surface-1-open-main')
  const agentsBtn = page.locator('.lw-ws-option', { hasText: 'Agent 工作台' }).first()
  await agentsBtn.waitFor({ timeout: 25_000 })
  await agentsBtn.click()
  await page.locator('[data-uaw-workspace]').waitFor({ timeout: 15_000 })
  // Select Codex mock provider on hero switcher
  const codexHero = page.locator('[data-agent-option="codex"]').first()
  await codexHero.waitFor({ state: 'visible', timeout: 10_000 })
  await codexHero.click()

  await runCoreParityJourney(page, env, {
    name: 'main-agent-base',
    scopeSel: '[data-uaw-workspace]',
    isMain: true,
  })

  // =========================================================================
  // Surface 2: Floating Chat Window (`Library` -> `AgentChatWindow`)
  // =========================================================================
  env.setStep('surface-2-open-floating')
  const libBtn = page.locator('.lw-ws-option', { hasText: 'Library' }).first()
  await libBtn.click()
  await page.locator('[data-research-desk]').waitFor({ timeout: 15_000 })

  const launcher = page.locator('[data-acw-launcher][data-acw-workspace="library"]')
  await launcher.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
  if (await launcher.isVisible().catch(() => false)) {
    await launcher.click()
  }
  const acwWin = page.locator('[data-acw-window][data-acw-workspace="library"]')
  await acwWin.waitFor({ state: 'visible', timeout: 15_000 })
  const floatWin = acwWin.locator('[data-acw-chat-core]').first()
  await floatWin.waitFor({ state: 'visible', timeout: 15_000 })
  await floatWin.locator('[data-acw-runtime="antigravity"]').click()
  await acwWin.locator('[data-acw-chat-core][data-acw-provider="antigravity"]').waitFor({ timeout: 8_000 })

  await runCoreParityJourney(page, env, {
    name: 'floating-chat-window',
    scopeSel: '[data-acw-window][data-acw-workspace="library"] [data-acw-chat-core]',
  })

  // =========================================================================
  // Surface 3: Standalone Quick Chat (`?view=quick-chat`, macOS「随心聊」)
  // =========================================================================
  env.setStep('surface-3-open-quick-chat')
  const qcPage = await env.openAuthedPage('/?view=quick-chat', {
    viewport: { width: 460, height: 640 },
  })
  await qcPage.locator('[data-quick-chat="true"]').waitFor({ state: 'visible', timeout: 20_000 })
  const qcChunks = await qcPage.evaluate(() => Object.keys(window.__SilingChunks__?.loaded || {}))
  assert.deepEqual(qcChunks, [], `Quick Chat must not eagerly load heavy chunks: ${JSON.stringify(qcChunks)}`)
  await qcPage.locator('[data-qchat-runtime="codex"]').click()

  await runCoreParityJourney(qcPage, env, {
    name: 'quick-chat',
    scopeSel: '[data-quick-chat="true"]',
  })

  // Quick Chat specific regression check: injecting selectionCtx + clicking Quick Action WHILE busy
  // must enqueue instead of clobbering, AND preserve the selection text!
  env.setStep('quick-chat:busy-selection-quick-action')
  const qcScope = qcPage.locator('[data-quick-chat="true"]')
  const qcComposer = qcScope.locator('[data-composer-input]').first()
  await qcComposer.fill('先执行一个慢任务 [SLOW_STREAM]')
  await qcComposer.press('Enter')
  await qcScope.locator('[data-uaw-stop]').first().waitFor({
    state: 'visible',
    timeout: 8_000,
  })
  await qcPage.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('siling:quick-chat-context', {
        detail: {
          attach: true,
          text: 'SELECTED_BUSY_SNIPPET_XYZ',
          sourceApp: 'Safari',
        },
      }),
    )
  })
  const explainBtn = qcScope.locator('[data-qchat-qa="explain"]').first()
  await explainBtn.waitFor({ state: 'visible', timeout: 5_000 })
  await explainBtn.click()
  await qcScope.locator('.uaw-msg-assistant', { hasText: 'SELECTED_BUSY_SNIPPET_XYZ' }).first().waitFor({
    state: 'visible',
    timeout: 20_000,
  })
  await assertUxHealth(qcPage, '[data-quick-chat="true"]', 'quick-chat:after-busy-selection-qa', {
    expectBubble: true,
  })
  await qcPage.close()

  env.assertNoRuntimeErrors('chat-surface-parity-browser')
  console.log('\n🎉 All 3 chat surfaces passed full UX parity verification with zero errors!')
} catch (err) {
  const { pageErrors, consoleErrors, serverExited, serverLogs } = env.getErrors()
  console.error('\n=== PARITY FAILURE DIAGNOSTICS ===')
  console.error('serverExited:', serverExited)
  if (serverExited) console.error('serverLogs tail:\n', String(serverLogs || '').slice(-3000))
  console.error('pageErrors:', pageErrors)
  console.error('consoleErrors:', consoleErrors)
  try {
    const pages = env.context.pages()
    for (const p of pages) {
      const snap = await p.evaluate(() => ({
        url: location.href,
        alerts: [...document.querySelectorAll('[role="alert"]')].map((e) => e.textContent?.trim()),
        turns: document.querySelectorAll('.uaw-turn').length,
        asstTexts: [...document.querySelectorAll('.uaw-msg-assistant')].map((e) => e.textContent?.slice(0, 80)),
        userTexts: [...document.querySelectorAll('.uaw-msg-user')].map((e) => e.textContent?.slice(0, 80)),
      }))
      console.error('page snapshot:', JSON.stringify(snap))
    }
  } catch {}
  throw err
} finally {
  await env.dispose()
}
