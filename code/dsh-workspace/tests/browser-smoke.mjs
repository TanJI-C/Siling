// Run a real DSH Web profile in a temporary home. Its model-free probe is scoped
// to this test process and exercises the registered tool with the active Agent.
import { library } from './library-root.mjs'
import { journalFixture, journalBrowser } from './journal-browser.mjs'
import { newsFixture, newsBrowser } from './news-browser.mjs'
import { personalFixture, personalBrowser } from './personal-browser.mjs'
import { researchFixture, researchBrowser, restoreLegacyWorkspace } from './research-browser.mjs'
import { pdfBrowser } from './pdf-browser.mjs'
import assert from 'node:assert/strict'
import { queueFixture, queueBrowser } from './queue-browser.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const dsh = process.env.LIBRARY_DSH_CHECKOUT || join(library, 'code', 'deepseek-harness')
const { chromium } = createRequire(join(dsh, 'apps/web/package.json'))('playwright')
const temp = await mkdtemp(join(tmpdir(), 'library-browser-'))
const research = process.argv.includes('--research')
const pdfMode = process.argv.includes('--pdf')
const journal = process.argv.includes("--journal")
const news = process.argv.includes('--news')
const personal = process.argv.includes('--personal')
const fixture = personal ? await personalFixture(temp, library, dsh) : news ? await newsFixture(temp, library, dsh) : journal ? await journalFixture(temp, library, dsh) : (research || pdfMode)
  ? await researchFixture(temp, library, dsh)
  : process.argv.includes('--queue')
    ? await queueFixture(temp, library, dsh)
    : null
const probe = join(temp, 'probe.mjs'),
  overlay = join(temp, 'smoke.json'),
  home = join(temp, 'home')
await mkdir(home)
// Redirect only this process's notes CLI to disposable storage while using the
// real paper archive for browser reading. A failed isolation check stops the test.
const bin = join(temp, 'bin'),
  database = join(temp, 'notes.sqlite'),
  views = join(temp, 'notes')
const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], {
  encoding: 'utf8',
}).trim()
await mkdir(bin)
await writeFile(
  join(bin, 'python3'),
  '#!' +
    python +
    '\nimport os,sys\na=sys.argv[1:]\nif a[:3]==["-m","backend.cli","notes"]:\n a=a[:2]+["--db",' +
    JSON.stringify(database) +
    ',"notes","--notes-dir",' +
    JSON.stringify(views) +
    ']+a[3:]\nos.execv(sys.executable,[sys.executable,*a])\n',
  { mode: 0o700 },
)
await writeFile(
  probe,
  `
export const inject=['agents','tools','connection','systemPrompt']
export function apply(ctx){
  ctx.connection.fetch.register({path:'/api/library.test-personal',methods:['POST'],requestBody:'buffered',async fetch(request){
    const {session}=await request.json(), agent=ctx.agents.get(session)
    const assembly=await ctx.systemPrompt.assemble({agent,signal:request.signal})
    const snapshot=assembly.contexts.find(r=>r.name==='library:personal')?.text || ''
    const result=await ctx.tools.execute({agent,signal:request.signal,calls:[{type:'tool-call',id:'test-personal-propose',name:'personal_manager',arguments:JSON.stringify({
      action:'propose',
      title:'AI 拆解测试提案',
      summary:'自动识别出 1 条承诺事项',
      source:'triage',
      actions:[{op:'add_item',label:'回复李教授合作邮件',reason:'来自聊天记录',payload:{kind:'commitment',title:'回复李教授合作邮件',person:'李教授',focusToday:true}}]
    })}]})
    return Response.json({snapshot, declared:assembly.tools.some(t=>t.name==='personal_manager'), result})
  }})
  ctx.connection.fetch.register({path:'/api/library.test-news',methods:['POST'],requestBody:'buffered',async fetch(request){
    const {session}=await request.json(), agent=ctx.agents.get(session)
    const {contexts}=await ctx.systemPrompt.assemble({agent,signal:request.signal})
    const result=await ctx.tools.execute({agent,signal:request.signal,calls:[{type:'tool-call',id:'test-read-news',name:'library_daily_news',arguments:'{"action":"read"}'}]})
    return Response.json({snapshot:contexts.find(r=>r.name==='library:news')?.text,result})
  }})
  ctx.connection.fetch.register({path:'/api/library.test-journal',methods:['POST'],requestBody:'buffered',async fetch(request){
    const {session}=await request.json(), agent=ctx.agents.get(session)
    const assembly=await ctx.systemPrompt.assemble({agent,signal:request.signal})
    const snapshot=assembly.contexts.find(r=>r.name==='library:journal')
    return Response.json(JSON.parse(snapshot.text.slice(snapshot.text.indexOf('\\n')+1)))
  }})
  ctx.connection.fetch.register({path:'/api/library.test-compare',methods:['POST'],requestBody:'buffered',async fetch(request){
    const {session}=await request.json(), agent=ctx.agents.get(session)
    if(!agent)return Response.json({error:'no active agent'},{status:400})
    const assembly=await ctx.systemPrompt.assemble({agent,signal:request.signal})
    const snapshot=assembly.contexts.find(r=>r.name==='library:workspace')
    const result=await ctx.tools.execute({agent,signal:request.signal,calls:[{type:'tool-call',id:'library-test-compare',name:'library_workspace',arguments:JSON.stringify({action:'compare'})}]})
    return Response.json({snapshot, declared:assembly.tools.some(t=>t.name==='library_workspace'),result})
  }})
}`,
)
await writeFile(
  overlay,
  JSON.stringify([
    { id: 'ui-settings-models', config: { credentialOnboarding: false } },
    ...(fixture ? [{ id: 'agent-default-model', config: { provider: 'queue-local', model: 'queue' } }] : []),
    {
      insert: [
        {
          id: 'test-library-papers',
          name: join(plugin, 'paper-index/index.mjs'),
          config: { root: fixture?.root || library, ...(fixture?.api && { api: fixture.api }) },
        },
        { id: 'test-library-workspace', name: join(plugin, 'workspace/index.mjs') },
        { id: 'library-test-probe', name: probe },
        ...(fixture ? [{ id: 'queue-fixture', name: fixture.provider }] : []),
      ],
    },
  ]),
)
const proc = spawn(
  process.execPath,
  [
    '--import',
    'tsx/esm',
    'apps/cli/src/bin.ts',
    '--patch',
    overlay,
    '--patch',
    join(dsh, 'apps/web/tests/pin-browse-picker.overlay.yml'),
    '--profile',
    'web',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-open',
  ],
  {
    cwd: dsh,
    env: { ...process.env, PATH: fixture ? process.env.PATH : bin + ':' + process.env.PATH, DSH_HOME: home,
      ...(fixture?.codexHome && { CODEX_HOME: fixture.codexHome }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let logs = '',
  browser,
  debugPage
const errors = []
for (const stream of [proc.stdout, proc.stderr])
  stream.on('data', (chunk) => {
    logs += chunk
  })
try {
  let entry
  for (let n = 0; n < 300; n++) {
    entry = logs.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)/m)?.[1]
    if (entry || proc.exitCode !== null) break
    await sleep(100)
  }
  assert.ok(entry, logs.replace(/https?:\/\/\S+/g, '[local URL]'))
  browser = await chromium.launch(
    process.platform === 'darwin' ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] } : { headless: true },
  )
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1480, height: 950 } })
  debugPage = page
  page.setDefaultTimeout(12000)
  let session
  page.on('pageerror', (e) => errors.push(e.message.replace(/https?:\/\/\S+/g, '[local URL]')))
  page.on('request', (r) => {
    if (r.url().includes('api/library.workspace') && r.method() === 'POST') {
      const q = r.postDataJSON()
      if (q.session && !q.session.startsWith('browse-')) session = q.session
    }
  })
  await page.goto(entry)
  const root = page.locator('[data-library-workspace]'),
    rows = root.locator('.lw-row')
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 5000 }).catch(() => {})
  if (await welcome.isVisible()) await welcome.click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' }).catch(() => {})
  const chooser = page.locator('[data-conversation-header-leading]').getByRole('group', { name: '切换工作区' })
  await chooser.waitFor()
  await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {})
  const native = page.locator('[data-conversation-content]')
  await chooser.getByRole('button', { name: '普通对话', exact: true }).click()
  await native.waitFor()
  assert.equal(await root.count(), 0)
  // Hold the first catalog response so a fast machine cannot mask a missing startup entry.
  const catalogPattern = '**/api/library.research'
  let loadCatalog
  const loading = new Promise((resolve) => {
    loadCatalog = resolve
  })
  const delayList = async (route) => {
    if (route.request().postDataJSON()?.op === 'list') await loading
    await route.continue()
  }
  await page.route(catalogPattern, delayList, { times: 1 })
  const launcher = root.getByRole('button', { name: '唤出研究助手' })
  const navToggle = root.locator('.lw-top').getByRole('button', { name: /^(展开|收起)\s*Agent$/ })
  const panel = root.getByRole('complementary', { name: '研究助手' })
  try {
    await chooser.getByRole('button', { name: 'Library', exact: true }).click()
    await launcher.waitFor()
    assert.equal(await navToggle.count(), 0)
    assert.equal(await panel.count(), 0)
    await launcher.click()
    await panel.getByRole('button', { name: '论文库对话', pressed: true }).waitFor()
    await panel.getByText('正在连接论文库对话…').waitFor()
  } finally {
    loadCatalog()
  }
  const catalog = panel.locator('[data-conversation-kind="catalog"]')
  const input = catalog.locator('[data-composer-input]')
  await input.fill('首次进入论文库的草稿')
  const catalogId = await catalog
    .locator('[data-conversation-session]')
    .getAttribute('data-conversation-session')
  assert.match(catalogId, /^library-catalog-/)
  assert.equal(await panel.getByRole('button', { name: '关闭聊天窗口' }).count(), 0)
  assert.equal(await navToggle.count(), 0)
  await panel.getByRole('button', { name: '最小化聊天窗口' }).click()
  await page.waitForFunction(() => document.activeElement?.matches('.lw-chat-launcher'))
  await page.keyboard.press('Enter')
  assert.equal(await input.innerText(), '首次进入论文库的草稿')
  assert.equal(
    await catalog.locator('[data-conversation-session]').getAttribute('data-conversation-session'),
    catalogId,
  )
  // DSH New Session must always lead back to its own blank home, even if it
  // reuses the previous blank workspace Session.
  const newChat = page.getByRole('button', { name: '新会话', exact: true }).first()
  if (await newChat.isVisible()) await newChat.click()
  else await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+n' : 'Control+Alt+n')
  await chooser.waitFor()
  await chooser.getByRole('button', { name: 'Library', exact: true }).click()
  const libraryNav = root.getByRole('navigation', { name: '论文库导航' })
  await libraryNav.waitFor()
  await root.locator('.lw-top').getByRole('button', { name: '普通对话' }).click()
  await chooser.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.libraryWorkspaceActive || ''), '')
  // Top-bar WorkspaceSwitcher in ordinary mode switches straight into Library Workspace.
  await chooser.getByRole('button', { name: 'Library', exact: true }).click()
  await libraryNav.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.libraryWorkspaceActive || ''), 'true')
  assert.equal(await page.locator('[data-slot="sidebar"]').isVisible(), false)
  // Remember last opened workspace across a new tab (empty sessionStorage, preserved localStorage).
  await page.evaluate(() => sessionStorage.clear())
  await page.reload()
  await libraryNav.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.libraryWorkspaceActive || ''), 'true')
  // Agent Chat in-window Session Drawer + New Session works right inside Library without leaving it.
  await launcher.click()
  const beforeCatalogId = await panel
    .locator('[data-conversation-kind="catalog"] [data-conversation-session]')
    .getAttribute('data-conversation-session')
  await panel.getByRole('button', { name: '会话列表', exact: true }).click()
  const drawer = panel.getByRole('region', { name: '研究助手会话列表' })
  await drawer.waitFor()
  await drawer.getByRole('button', { name: '新建论文库对话' }).click()
  await drawer.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (prev) => {
      const el = document.querySelector('[data-conversation-kind="catalog"] [data-conversation-session]')
      return el && el.getAttribute('data-conversation-session') !== prev
    },
    beforeCatalogId,
  )
  await panel.getByRole('button', { name: '最小化聊天窗口' }).click()
  // Switching back to ordinary workspace is also remembered across fresh tabs.
  await root.locator('.lw-top').getByRole('button', { name: '普通对话' }).click()
  await chooser.waitFor()
  await page.evaluate(() => sessionStorage.clear())
  await page.reload()
  await chooser.waitFor()
  await chooser.getByRole('button', { name: 'Library', exact: true }).click()
  await libraryNav.waitFor()
  assert.equal(await libraryNav.getByRole('button', { name: /^(整理笔记|历史工作区)$/ }).count(), 0)
  if (!research && !pdfMode && !journal && !news && !personal) await restoreLegacyWorkspace(page, root)
  if (personal) {
    await personalBrowser(page, root)
    assert.deepEqual(errors, [])
  } else if (news) {
    await newsBrowser(page, root)
    assert.deepEqual(errors, [])
  } else if (journal) {
    await journalBrowser(page, root, fixture)
    assert.deepEqual(errors, [])
  } else if (pdfMode) {
    await pdfBrowser(page, root, fixture, process.env.PDF_BROWSER_SCREENSHOT || '')
    assert.deepEqual(errors, [])
  } else if (research) {
    await researchBrowser(page, root, fixture, library)
    assert.deepEqual(errors, [])
  } else if (fixture) {
    await queueBrowser(page, root, fixture)
    assert.deepEqual(errors, [])
    console.log(
      'Passed: shared Agent window, isolated native task sessions, uploaded files, Agent turns, queue write, toggles and linked paper note.',
    )
  } else {
    await root.getByRole('textbox', { name: '检索阅读笔记' }).fill('Robo')
    await root.getByRole('button', { name: '检索', exact: true }).click()
    await root.locator('.lw-listhead').filter({ hasText: '检索结果' }).waitFor()
    for (const i of [0, 1]) {
      await rows.nth(i).getByRole('checkbox').click()
      await rows.nth(i).locator('input:checked').waitFor()
    }
    await root.getByRole('button', { name: '连接 Library 会话' }).click()
    await root.locator('[data-composer-input]').waitFor()
    await root.getByRole('button', { name: '起草比较问题' }).click()
    assert.match(await root.locator('[data-composer-input]').innerText(), /技术路线/)
    assert.ok(session)
    const call = await page.evaluate(async (session) => {
      const r = await fetch('api/library.test-compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session }),
      })
      return r.json()
    }, session)
    assert.ok(call.declared, JSON.stringify(call).slice(0, 1800))
    assert.match(JSON.stringify(call.snapshot), /selected/)
    await root.locator('table').waitFor()
    assert.equal(await root.locator('thead th').count(), 3)
    const panel = root.getByRole('complementary', { name: '研究助手' })
    const composer = root.locator('[data-composer-input]')
    const originalComposer = await composer.elementHandle()
    const main = root.locator('.lw-main')
    assert.ok(await panel.evaluate((el) => el.classList.contains('lw-floating')))
    const freeWidth = (await main.boundingBox()).width
    const layout = root.locator('.lw-agent-surface')
    const launcher = root.getByRole('button', { name: '唤出研究助手' })
    const move = panel.getByRole('button', { name: '移动聊天浮窗' })
    const size = panel.getByRole('button', { name: '调整聊天浮窗大小' })
    async function drag(control, dx, dy) {
      const box = await control.boundingBox(),
        x = box.x + box.width / 2,
        y = box.y + box.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + dx, y + dy, { steps: 5 })
      await page.mouse.up()
    }
    const initial = await panel.boundingBox()
    await drag(move, -120, -56)
    await drag(size, 50, 32)
    await move.press('ArrowLeft')
    await size.press('ArrowDown')
    const moved = await panel.boundingBox()
    for (const [key, delta] of Object.entries({ x: -136, y: -56, width: 50, height: 48 })) {
      assert.ok(
        Math.abs(moved[key] - initial[key] - delta) < 2,
        key + ': ' + JSON.stringify({ initial, moved }),
      )
    }
    await panel.getByRole('button', { name: '最大化聊天窗口' }).click()
    assert.deepEqual(await panel.boundingBox(), await layout.boundingBox())
    await panel.getByRole('button', { name: '最小化聊天窗口' }).click()
    await panel.waitFor({ state: 'hidden' })
    const bubble = await launcher.boundingBox(),
      bounds = await layout.boundingBox()
    assert.ok(Math.abs(bubble.x + bubble.width - bounds.x - bounds.width) <= 20)
    assert.ok(Math.abs(bubble.y + bubble.height - bounds.y - bounds.height) <= 20)
    await launcher.click()
    assert.deepEqual(await panel.boundingBox(), bounds)
    await panel.getByRole('button', { name: '还原聊天窗口' }).click()
    assert.deepEqual(await panel.boundingBox(), moved)
    assert.equal(await navToggle.count(), 0)
    assert.ok(
      await originalComposer.evaluate(
        (node) => node === document.querySelector('[data-library-workspace] [data-composer-input]'),
      ),
    )
    assert.match(await composer.innerText(), /技术路线/)

    await root.locator('.lw-top').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    async function checkTheme(dark) {
      await page.waitForFunction((dark) => document.body.hasAttribute('data-ds-dark-theme') === dark, dark)
      // Resolve the tokens independently against the host body, including alpha and color spaces.
      const pairs = await root.evaluate((node) => {
        const probe = document.createElement('span')
        document.body.append(probe)
        const pairs = [
          ['', 'backgroundColor', '--dsw-alias-bg-base'],
          ['.lw-top', 'backgroundColor', '--dsw-alias-bg-base'],
          ['.lw-nav', 'backgroundColor', '--dsw-specific-sidebar-fill'],
          ['.lw-main', 'color', '--dsw-alias-label-primary'],
          ['.lw-floating', 'backgroundColor', '--dsw-alias-bg-layer-1'],
          ['.lw-main th', 'backgroundColor', '--dsw-alias-bg-module-platform'],
          ['.lw-chat .lw-context b', 'color', '--dsw-alias-link'],
          ['.lw-ask', 'color', '--dsw-alias-label-primary'],
          ['.lw-ask', 'backgroundColor', '--dsw-alias-button-tool-bar-fill'],
        ].map(([selector, prop, token]) => {
          probe.style[prop] = 'var(' + token + ')'
          return [
            selector,
            getComputedStyle(selector ? node.querySelector(selector) : node)[prop],
            getComputedStyle(probe)[prop],
          ]
        })
        probe.remove()
        return pairs
      })
      for (const [selector, actual, expected] of pairs)
        assert.equal(actual, expected, selector || 'workspace')
      return pairs[0][1]
    }
    await page.emulateMedia({ colorScheme: 'dark' })
    await settings.getByRole('button', { name: '浅色', exact: true }).click()
    const light = await checkTheme(false)
    await page.emulateMedia({ colorScheme: 'light' })
    await settings.getByRole('button', { name: '深色', exact: true }).click()
    assert.notEqual(await checkTheme(true), light)
    await settings.getByRole('button', { name: '跟随系统', exact: true }).click()
    assert.equal(await checkTheme(false), light)
    await page.emulateMedia({ colorScheme: 'dark' })
    await checkTheme(true)
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden' })
    if (process.env.LIBRARY_FLOAT_SCREENSHOT)
      await page.screenshot({ path: process.env.LIBRARY_FLOAT_SCREENSHOT })
    const title = await move.boundingBox(),
      host = await layout.boundingBox(),
      box = await panel.boundingBox()
    const grabX = title.x + title.width / 2,
      grabY = title.y + title.height / 2
    await page.mouse.move(grabX, grabY)
    await page.mouse.down()
    await page.mouse.move(grabX + host.x + host.width - box.x - box.width, grabY, { steps: 6 })
    await root.locator('.lw-snap-preview').waitFor()
    assert.equal((await main.boundingBox()).width, freeWidth)
    await page.mouse.up()
    await root.getByRole('separator').waitFor()
    assert.ok((await main.boundingBox()).width < freeWidth - 200)
    const dockBox = await panel.boundingBox()
    assert.ok(Math.abs(dockBox.x + dockBox.width - host.x - host.width) < 1)
    await panel.getByRole('button', { name: '最大化聊天窗口' }).click()
    await panel.getByRole('button', { name: '还原聊天窗口' }).click()
    assert.deepEqual(await panel.boundingBox(), dockBox)
    await drag(move, -100, 30)
    await panel.getByRole('button', { name: '停靠到侧栏' }).waitFor()
    assert.equal((await main.boundingBox()).width, freeWidth)
    await panel.getByRole('button', { name: '停靠到侧栏' }).click()
    assert.match(await composer.innerText(), /技术路线/)
    assert.ok(
      await originalComposer.evaluate(
        (node) => node === document.querySelector('[data-library-workspace] [data-composer-input]'),
      ),
    )
    await page.emulateMedia({ colorScheme: 'light' })
    if (process.env.LIBRARY_WORKSPACE_SCREENSHOT)
      await page.screenshot({ path: process.env.LIBRARY_WORKSPACE_SCREENSHOT })
    await root.getByRole('button', { name: '整理为比较笔记' }).click()
    await root.getByRole('button', { name: '确认保存到 Library' }).waitFor()
    const data = await page.evaluate(
      async (session) =>
        (
          await (
            await fetch('api/library.workspace', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'view', session }),
            })
          ).json()
        ).state.draft,
      session,
    )
    for (const id of data.paperIds)
      execFileSync(python, ['-m', 'backend.cli', '--db', database, 'ingest', '--id', id, '--title', id], {
        cwd: library,
        env: { ...process.env, PYTHONPATH: join(library, 'code') },
      })
    await root.getByRole('button', { name: '确认保存到 Library' }).click()
    await root.getByRole('button', { name: '修订这份笔记' }).click()
    const body = root.getByLabel('正文', { exact: true })
    await body.fill((await body.inputValue()) + '\n\n在测试库核对第二版。')
    await root.getByText('查看逐行差异及来源', { exact: true }).click()
    await root.locator('.lw-diff .added').filter({ hasText: '在测试库核对第二版' }).waitFor()
    await root.getByRole('button', { name: '更新待审草稿' }).click()
    await root.getByRole('button', { name: '确认保存到 Library' }).click()
    await root.locator('.lw-main .lw-md').getByText('在测试库核对第二版。', { exact: true }).waitFor()
    assert.match(await root.locator('.lw-main').innerText(), /r2/)
    await root.getByRole('button', { name: '阅读档案', exact: true }).click()
    await rows.first().locator('.lw-rowbody').click()
    await root.locator('.lw-md').waitFor()
    await root.getByText('核对原文片段', { exact: true }).click()
    await root.getByRole('textbox', { name: '原文检索词' }).fill('model')
    await root.getByRole('button', { name: '查原文', exact: true }).click()
    await root.locator('.lw-evidence blockquote').first().waitFor()
    const sep = root.getByRole('separator'),
      before = await sep.getAttribute('aria-valuenow')
    await sep.focus()
    await sep.press('ArrowLeft')
    assert.notEqual(await sep.getAttribute('aria-valuenow'), before)
    await panel.getByRole('button', { name: '最小化聊天窗口' }).click()
    await panel.waitFor({ state: 'hidden' })
    await launcher.click()
    await page.setViewportSize({ width: 390, height: 800 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    await panel.getByRole('button', { name: '悬浮聊天' }).click()
    const onScreen = async () => {
      const box = await panel.boundingBox(),
        bounds = await root.locator('.lw-agent-surface').boundingBox()
      assert.ok(
        box.x >= bounds.x &&
          box.y >= bounds.y &&
          box.x + box.width <= bounds.x + bounds.width + 1 &&
          box.y + box.height <= bounds.y + bounds.height + 1,
      )
    }
    await onScreen()
    await move.press('ArrowRight')
    await onScreen()
    await page.reload()
    await panel.getByRole('button', { name: '停靠到侧栏' }).waitFor()
    await onScreen()
    assert.deepEqual(errors, [])
    console.log(
      'Passed: authenticated Web UI, query, multiselect, DSH composer, assembled Agent context and real tool dispatch, comparison, isolated note creation and revision with diff, original-text fallback, dock and float with the same composer, pointer and keyboard geometry, host light/dark/system palettes, mobile bounds and restored layout.',
    )
  }
} catch (error) {
  console.error('Failed step:', error.message.replace(/https?:\/\/\S+/g, '[local URL]'))
  if (errors.length) console.error('Page errors:', errors)
  if (debugPage)
    console.error(
      'UI diagnostic:',
      await debugPage
        .locator(
          '.lw-error,.lw-listhead,.lw-main h1,.lw-main summary,.lw-main button,.lw-chat,.lw-top,[role=dialog]',
        )
        .allTextContents()
        .then((v) => v.join(' ').slice(0, 1200)),
    )
  throw error
} finally {
  await Promise.race([browser?.close(), sleep(3500)])
  const stopped = new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode) resolve()
    else proc.once('exit', resolve)
  })
  proc.kill('SIGTERM')
  await Promise.race([stopped, sleep(4000)])
  if (proc.exitCode === null && !proc.signalCode) {
    proc.kill('SIGKILL')
    await stopped
  }
  proc.stdout.destroy()
  proc.stderr.destroy()
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
