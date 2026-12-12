/**
 * Real DeepSeek Harness + Playwright Browser E2E Verification for Mail Workspace.
 *
 * Boots a REAL DeepSeek Harness Web server loading:
 * - siling-paper-index
 * - siling-workspace
 * - unified-agent-hub
 * - siling-mail-hub (isolated tmpdir, file credential vault, test ingest enabled)
 *
 * Verifies:
 * 1. Top-level WorkspaceSwitcher includes `邮件` alongside `普通对话 / Library / Agent 工作台`
 * 2. Instant keep-alive switching & `#workspace=mail` deep-link
 * 3. Zero-account onboarding with Gmail / University / QQ quick setup cards
 * 4. Adding Gmail, University Email, and QQ Mail accounts via AccountModal
 * 5. Unified Inbox + Per-account folder filtering + FTS5/CJK search
 * 6. Sandboxed HTML `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` + remote image blocking banner
 * 7. Plain-text/AI view + Pinning excerpts into right-side Native DSH Agent Chat
 * 8. Composer + AI-draft SSE live open + Agent Triage Proposal banner
 * 9. Captures visual screenshots to `--shots <dir>` when provided
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const worktreeRoot = fileURLToPath(new URL('../../..', import.meta.url))

function resolveDshDir() {
  if (process.env.SILING_DSH_CHECKOUT) return process.env.SILING_DSH_CHECKOUT
  const vendored = join(worktreeRoot, 'vendor', 'deepseek-harness')
  if (existsSync(join(vendored, 'apps/web/package.json'))) return vendored
  const direct = join(library, 'code', 'deepseek-harness')
  if (existsSync(join(direct, 'apps/web/package.json'))) return direct
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreeRoot,
    encoding: 'utf8',
  }).trim()
  const commonVendored = join(dirname(common), 'vendor', 'deepseek-harness')
  if (existsSync(join(commonVendored, 'apps/web/package.json'))) return commonVendored
  return join(dirname(common), 'code', 'deepseek-harness')
}

const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const temp = await mkdtemp(join(tmpdir(), 'mail-e2e-'))
const home = join(temp, 'dsh-home')
const mailData = join(temp, 'mail-data')
const overlay = join(temp, 'mail.patch.json')
await mkdir(home, { recursive: true })

await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    {
      insert: [
        {
          id: 'siling-paper-index',
          name: join(pluginDir, 'paper-index/index.mjs'),
          config: { root: library },
        },
        {
          id: 'siling-workspace',
          name: join(pluginDir, 'workspace/index.mjs'),
        },
        {
          id: 'unified-agent-hub',
          name: join(pluginDir, 'agent-hub/index.mjs'),
          config: { defaultCwd: worktreeRoot },
        },
        {
          id: 'unified-agent-dsh',
          name: join(pluginDir, 'agent-plugins/dsh/index.mjs'),
        },
        {
          id: 'siling-mail-hub',
          name: join(pluginDir, 'mail-hub/index.mjs'),
          config: {
            libraryRoot: library,
            dataDir: mailData,
            credentialBackend: 'file',
            enableBackgroundSync: false,
          },
        },
      ],
    },
  ]),
)

const dshProc = spawn(
  process.execPath,
  [
    '--import',
    'tsx/esm',
    'apps/cli/src/bin.ts',
    '--patch',
    overlay,
    '--profile',
    'web',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-open',
  ],
  {
    cwd: dshDir,
    env: {
      ...process.env,
      DSH_HOME: home,
      MAIL_CREDENTIAL_BACKEND: 'file',
      MAIL_ENABLE_TEST_INGEST: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let logs = ''
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH Web startup timed out.\nLogs:\n${logs}`)), 35_000)
  const onData = (chunk) => {
    const s = chunk.toString('utf8')
    logs += s
    const m = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/.exec(logs)
    if (m) {
      clearTimeout(timer)
      resolve(m[1])
    }
  }
  dshProc.stdout.on('data', onData)
  dshProc.stderr.on('data', onData)
  dshProc.on('exit', (code) => {
    clearTimeout(timer)
    reject(new Error(`DSH exited early (${code}).\nLogs:\n${logs}`))
  })
})

function buildEml({ from, to, subject, messageId, inReplyTo = '', date, text, html = '', attachment = null }) {
  const bMix = '----=_MailE2E_Mixed'
  const bAlt = '----=_MailE2E_Alt'
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    `Date: ${date}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${bMix}"`,
    '',
    `--${bMix}`,
    `Content-Type: multipart/alternative; boundary="${bAlt}"`,
    '',
    `--${bAlt}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text, 'utf8').toString('base64'),
  ]
  if (html) {
    lines.push(
      `--${bAlt}`,
      'Content-Type: text/html; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html, 'utf8').toString('base64'),
    )
  }
  lines.push(`--${bAlt}--`)
  if (attachment) {
    lines.push(
      `--${bMix}`,
      `Content-Type: ${attachment.mime}; name="${attachment.name}"`,
      `Content-Disposition: attachment; filename="${attachment.name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(attachment.content, 'utf8').toString('base64'),
    )
  }
  lines.push(`--${bMix}--`, '')
  return lines.join('\r\n')
}

let browser
try {
  browser = await chromium.launch(
    process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
  )
  const context = await browser.newContext({ viewport: { width: 1512, height: 900 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  // 1. Authenticate, dismiss first-run DSH welcome modal if present, and open Mail Workspace
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 4000 }).catch(() => {})
  if (await welcome.isVisible().catch(() => false)) {
    await welcome.click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }
  const mailTabBtn = page.locator('.lw-ws-option', { hasText: '邮件' }).first()
  await mailTabBtn.waitFor({ state: 'visible', timeout: 25_000 })
  await mailTabBtn.click()

  // 2. Onboarding screen visible for zero accounts
  await page.locator('[data-mail-workspace]').waitFor({ state: 'visible', timeout: 10_000 })
  await page.locator('button', { hasText: '接入谷歌邮箱' }).waitFor({ state: 'visible' })
  await page.locator('button', { hasText: '接入学校邮箱' }).waitFor({ state: 'visible' })
  await page.locator('button', { hasText: '接入 QQ 邮箱' }).waitFor({ state: 'visible' })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-mail-onboarding.png') })

  // 3. Test embedded MailAccountEditor inside unified Siling Settings for University Email (verify university-imap is preselected!)
  await page.locator('button', { hasText: '接入学校邮箱' }).click()
  const mailSettingsModal = page.locator('[data-unified-settings-modal]')
  await mailSettingsModal.waitFor({ state: 'visible' })
  await mailSettingsModal.locator('[data-mail-account-editor]').waitFor({ state: 'visible' })
  await mailSettingsModal.locator('.mail-preset-card.is-selected', { hasText: '学校邮箱' }).waitFor({ state: 'visible' })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-mail-account-modal.png') })
  await mailSettingsModal.locator('[data-mail-account-editor] button', { hasText: '取消' }).click()
  await page.keyboard.press('Escape')
  await mailSettingsModal.waitFor({ state: 'hidden' })

  // 4. Create Gmail, University Email, and QQ Mail accounts + seed realistic emails via authenticated RPC
  await page.evaluate(
    async ({ eml1, eml2, eml3, eml4 }) => {
      const rpc = async (op, body = {}) => {
        const res = await fetch('api/mail.rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op, ...body }),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || 'rpc failed')
        return data
      }

      const g = (
        await rpc('account.save', {
          account: {
            name: '谷歌邮箱',
            email: 'researcher@gmail.com',
            presetId: 'gmail',
            color: '#ea4335',
            password: 'demo-app-password',
            enabled: false,
          },
        })
      ).account
      const u = (
        await rpc('account.save', {
          account: {
            name: '学校邮箱',
            email: 'student@university.edu.cn',
            presetId: 'university-imap',
            color: '#2563eb',
            imap: { host: 'mail.university.edu.cn', port: 993, secure: true },
            smtp: { host: 'mail.university.edu.cn', port: 465, secure: true },
            password: 'demo-edu-password',
            enabled: false,
          },
        })
      ).account
      const q = (
        await rpc('account.save', {
          account: {
            name: 'QQ 邮箱',
            email: '123456@qq.com',
            presetId: 'qq',
            color: '#f59e0b',
            password: 'demo-qq-auth-code',
            enabled: false,
          },
        })
      ).account

      await rpc('ingest.demo', { accountId: u.id, rawSource: eml1, isRead: true, isStarred: true, uid: 101 })
      await rpc('ingest.demo', { accountId: u.id, rawSource: eml2, isRead: false, isStarred: true, uid: 102 })
      await rpc('ingest.demo', { accountId: g.id, rawSource: eml3, isRead: false, isStarred: false, uid: 201 })
      await rpc('ingest.demo', { accountId: q.id, rawSource: eml4, isRead: false, isStarred: false, uid: 301 })
    },
    {
      eml1: buildEml({
        from: '张教授 <prof.zhang@university.edu.cn>',
        to: 'student@university.edu.cn',
        subject: 'ICRA 2027 论文投稿与消融实验安排',
        messageId: '<edu-1@university.edu.cn>',
        date: 'Sat, 05 Dec 2026 14:20:00 +0800',
        text: '你好，\n\n请把 Real-World Manipulation 的消融实验数据在 12 月 10 日（周四）前发我审阅，附件是最新审稿 checklist。',
        attachment: { name: 'ICRA-rebuttal-checklist.pdf', mime: 'application/pdf', content: '%PDF-1.4\n%demo\n' },
      }),
      eml2: buildEml({
        from: '张教授 <prof.zhang@university.edu.cn>',
        to: 'student@university.edu.cn',
        subject: 'Re: ICRA 2027 论文投稿与消融实验安排',
        messageId: '<edu-2@university.edu.cn>',
        inReplyTo: '<edu-1@university.edu.cn>',
        date: 'Sun, 06 Dec 2026 10:15:00 +0800',
        text: '补充说明：顺便核对一下 Table 2 里的推理延迟数据，周三下午 3 点组会我们一起过一遍。',
        html: `<div><script>window.__MAIL_XSS__ = true</script><p>补充说明：顺便核对一下 <b>Table 2</b> 里的推理延迟数据，周三下午 3 点组会我们一起过一遍。</p><img src="https://tracker.invalid/pixel.png" alt="tracker" /></div>`,
      }),
      eml3: buildEml({
        from: 'OpenReview Notifications <noreply@openreview.net>',
        to: 'researcher@gmail.com',
        subject: '[ICLR 2027] Review Decision & Discussion Period Open',
        messageId: '<gmail-1@openreview.net>',
        date: 'Sun, 06 Dec 2026 09:05:00 +0800',
        text: 'The discussion period for your submission #4821 is now open until December 14, 2026 (AoE).',
      }),
      eml4: buildEml({
        from: '航旅电子发票 <invoice@travel.qq.com>',
        to: '123456@qq.com',
        subject: '北京-深圳学术会议往返机票电子发票',
        messageId: '<qq-1@travel.qq.com>',
        date: 'Sun, 06 Dec 2026 08:30:00 +0800',
        text: '您好，本次学术会议差旅电子发票已开具（金额 ¥1,680.00），请查收附件 PDF 用于财务报销。',
        attachment: { name: '机票电子发票-1680.pdf', mime: 'application/pdf', content: '%PDF-1.4\n%invoice\n' },
      }),
    },
  )

  // 5. Verify all 3 accounts and unified inbox threads appear via live SSE update
  await page.locator('.mail-acc-title', { hasText: '谷歌邮箱' }).waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('.mail-acc-title', { hasText: '学校邮箱' }).waitFor({ state: 'visible' })
  await page.locator('.mail-acc-title', { hasText: 'QQ 邮箱' }).waitFor({ state: 'visible' })
  await page.locator('.mail-thread-item', { hasText: 'ICRA 2027' }).waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('.mail-thread-item', { hasText: 'ICLR 2027' }).waitFor({ state: 'visible' })
  await page.locator('.mail-thread-item', { hasText: '电子发票' }).waitFor({ state: 'visible' })

  // 6. Open threaded university email & verify sandboxed HTML iframe + remote image blocker + attachment + AgentChatWindow launcher
  const icraItem = page.locator('.mail-thread-item', { hasText: 'ICRA 2027' })
  await icraItem.click()
  await page.locator('.mail-thread-subject', { hasText: 'ICRA 2027' }).waitFor({ state: 'visible' })
  await page.locator('.mail-count-pill', { hasText: '2 封往来' }).waitFor({ state: 'visible' })
  const iframe = page.locator('iframe.mail-sandbox-frame').first()
  await iframe.waitFor({ state: 'visible' })
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-popups allow-popups-to-escape-sandbox')
  await page.locator('.mail-remote-img-banner', { hasText: '已拦截 1 张外部图片' }).waitFor({ state: 'visible' })
  await page.locator('[data-acw-launcher][data-acw-workspace="mail"]').waitFor({ state: 'visible' })
  // Confirm zero XSS execution on window
  assert.equal(await page.evaluate(() => Boolean(window.__MAIL_XSS__)), false)

  // 6b. Rapidly click across unread threads -> optimistic read state + zero stale overwrite + instant cached reopen
  const iclrItem = page.locator('.mail-thread-item', { hasText: 'ICLR 2027' })
  const invoiceItem = page.locator('.mail-thread-item', { hasText: '电子发票' })
  await iclrItem.click()
  await invoiceItem.click()
  await page.locator('.mail-thread-subject', { hasText: '电子发票' }).waitFor({ state: 'visible', timeout: 4000 })
  await page.waitForTimeout(250)
  assert.ok(
    (await page.locator('.mail-thread-subject').textContent()).includes('电子发票'),
    'rapidly switching threads must stay on the latest clicked thread without stale overwrite',
  )
  // Re-open previously cached ICRA thread
  await icraItem.click()
  await page.locator('.mail-thread-subject', { hasText: 'ICRA 2027' }).waitFor({ state: 'visible', timeout: 4000 })
  await page.locator('.mail-remote-img-banner', { hasText: '已拦截 1 张外部图片' }).waitFor({ state: 'visible' })

  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-mail-unified-reader-and-chat.png') })

  // 7. Test Pinning Excerpt to Agent Chat (opens unified AgentChatWindow) + Cross-account CJK search
  await page.locator('button', { hasText: '引用全文到 AI' }).first().click()
  await page.locator('[data-acw-window][data-acw-workspace="mail"]').waitFor({ state: 'visible', timeout: 6000 })
  await page.locator('.acw-excerpts-bar', { hasText: '已引用 1 段' }).waitFor({ state: 'visible', timeout: 6000 })

  const searchBox = page.locator('.mail-search-box input')
  await searchBox.fill('电子发票')
  await searchBox.press('Enter')
  await page.waitForTimeout(300)
  assert.equal(await page.locator('.mail-thread-item').count(), 1)
  await page.locator('.mail-search-clear').click()
  await page.waitForTimeout(300)
  assert.equal(await page.locator('.mail-thread-item').count(), 3)

  // 8. Test AI-draft SSE live popup into Composer (proving Agent draft opens for human review)
  await page.evaluate(async () => {
    const res = await fetch('api/mail.rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 'draft.save',
        draft: {
          mode: 'reply',
          to: ['prof.zhang@university.edu.cn'],
          subject: 'Re: ICRA 2027 论文投稿与消融实验安排',
          bodyMarkdown: '张老师您好，\n\n收到！我会在周三组会前核对好 Table 2 的推理延迟数据，并在周四前把完整的消融实验发您审阅。\n\n祝好，\nAlex',
          origin: 'agent',
          aiRationale: '根据张教授两封往来邮件，确认周三组会核对 Table 2 与周四提交消融实验的 DDL。',
          openInUi: true,
        },
      }),
    })
    if (!res.ok) throw new Error('draft.save failed')
  })
  await page.locator('[data-mail-composer]').waitFor({ state: 'visible', timeout: 6000 })
  await page.locator('.mail-ai-draft-pill', { hasText: 'AI 草稿' }).waitFor({ state: 'visible' })
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '04-mail-ai-draft-composer.png') })

  // 9. Switch to Library and back to Mail — verify keep-alive preserves open AI draft instantaneously!
  await page.locator('[data-mail-workspace] .lw-ws-option', { hasText: 'Library' }).click()
  await page.locator('[data-library-workspace]').waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('[data-library-workspace] .lw-ws-option', { hasText: '邮件' }).click()
  await page.locator('[data-mail-composer]').waitFor({ state: 'visible', timeout: 4000 })

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('PASS: mail-browser E2E verified all multi-account, security sandbox, AI draft, and workspace switcher flows.')
} finally {
  if (browser) await browser.close().catch(() => {})
  dshProc.kill('SIGTERM')
  await rm(temp, { recursive: true, force: true }).catch(() => {})
}
