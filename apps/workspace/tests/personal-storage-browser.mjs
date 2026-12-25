// Run against a real DSH host with a disposable HOME. Never select the user's Downloads.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { library } from './library-root.mjs'

const dsh = process.env.SILING_DSH_CHECKOUT || join(library, 'vendor/deepseek-harness')
const { chromium } = createRequire(join(dsh, 'apps/web/package.json'))('playwright')
const plugin = fileURLToPath(new URL('..', import.meta.url))
const temp = await realpath(await mkdtemp(join(tmpdir(), 'siling-storage-')))
const root = join(temp, 'library')
const home = join(temp, 'home')
const overlay = join(temp, 'plugins.json')
const sample = join(home, 'Downloads/小组视频.mp4')
const archive = join(temp, 'external')
await mkdir(archive)
await mkdir(join(home, 'Downloads'), { recursive: true })
await mkdir(join(home, 'Trash'))
await mkdir(join(root, 'papers/待读'), { recursive: true })
await writeFile(sample, 'simulated attachment')
await writeFile(join(home, 'Downloads/工作计划.docx'), 'protected')
// Inject only the volume and Trash adapter in this disposable child process.
const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()
await writeFile(join(temp, 'python3'), `#!${python}
import os, runpy, sys
if len(sys.argv) != 5 or sys.argv[3] != ${JSON.stringify(join(plugin, 'workspace/personal/storage.py'))}:
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(join(plugin, 'tests'))})
from personal_storage_test import SimulatedMac, files
files.Mac = SimulatedMac
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name="__main__")
`, { mode: 0o700 })
await writeFile(overlay, JSON.stringify([
  { id: 'ui-settings-models', config: { credentialOnboarding: false } },
  { insert: [
    { id: 'siling-paper-index', name: join(plugin, 'paper-index/index.mjs'), config: { root } },
    { id: 'unified-agent-hub', name: join(plugin, 'agent-hub/index.mjs'), config: { defaultCwd: root } },
    { id: 'unified-agent-dsh', name: join(plugin, 'agent-plugins/dsh/index.mjs') },
    { id: 'siling-workspace', name: join(plugin, 'workspace/index.mjs') },
  ] },
]))
const proc = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--patch', overlay,
  '--profile', 'web', '--host', '127.0.0.1', '--port', process.env.STORAGE_TEST_PORT || '0', '--no-open'], {
  cwd: dsh, env: { ...process.env, PATH: temp + ':' + process.env.PATH, HOME: home, DSH_HOME: join(temp, 'dsh-home'), SILING_HOME: root },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let browser
let page
try {
  const url = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(Error('DSH start timed out')), 30000)
    const onData = chunk => {
      output += chunk
      const found = output.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/m)
      if (found) { clearTimeout(timer); resolve(found[1]) }
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.on('exit', code => { clearTimeout(timer); reject(Error('DSH exit ' + code + output.slice(-600))) })
  })
  browser = await chromium.launch(process.platform === 'darwin' ? { channel: 'chrome', headless: true } : { headless: true })
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1320, height: 840 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(10000)
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 5000 }).catch(() => {})
  if (await welcome.isVisible()) await welcome.click()
  await page.locator('.uaw-topbar .lw-ws-option', { hasText: '个人管家' }).click()
  const rootUI = page.locator('[data-personal-workspace]')
  const click = name => rootUI.getByRole('button', { name, exact: true }).click()
  await click('存储管理')
  await click('出门前检查')
  await click('选择范围')
  await click('＋ 下载目录')
  await rootUI.getByLabel('保留天数').fill('0')
  await rootUI.getByLabel('最小 MiB').fill('0')
  await click('保存并只读扫描')
  const film = rootUI.getByRole('checkbox', { name: '小组视频.mp4' })
  await film.waitFor()
  assert.ok(await rootUI.getByRole('checkbox', { name: '工作计划.docx' }).isDisabled())
  await film.check()
  await click('复制归档…')
  await rootUI.getByRole('alert').filter({ hasText: '请先绑定外盘' }).waitFor()
  const approve = async name => {
    const dialog = rootUI.getByRole('dialog')
    const confirm = dialog.getByRole('button', { name: '确认' + name })
    await confirm.waitFor()
    assert.ok(await confirm.isDisabled())
    await dialog.getByRole('checkbox').check()
    await confirm.click()
    await rootUI.getByText('正在处理…').waitFor({ state: 'hidden' })
  }
  await click('目录与规则')
  await rootUI.getByLabel('归档目录').fill(archive)
  await click('绑定外盘')
  await approve('绑定外盘')
  await rootUI.getByText('已连接，可写').waitFor()
  await click('查看清单')
  await film.check()
  await click('复制归档…')
  await click('取消')
  await click('复制归档…')
  await approve('复制归档')
  await rootUI.locator('.pms-file').getByText('已校验', { exact: true }).waitFor()
  assert.equal(await readFile(sample, 'utf8'), 'simulated attachment')
  await click('清理本机副本')
  await film.check()
  await click('移到废纸篓…')
  await approve('移到废纸篓')
  await rootUI.getByText('本机未找到或已变化', { exact: false }).waitFor()
  assert.equal(await readFile(join(home, 'Trash/小组视频.mp4'), 'utf8'), 'simulated attachment')
  await rootUI.locator('.pms-file').filter({ hasText: '小组视频' }).getByText('始终保留').click()
  await rootUI.getByText('已更新标记', { exact: false }).waitFor()
  assert.ok(await film.isDisabled())
  await click('出门前检查')
  await film.check()
  await click('恢复到本机…')
  await approve('恢复到本机')
  await rootUI.getByText('指定范围的归档索引中没有待带回项。', { exact: false }).waitFor()
  await click('恢复文件')
  await rootUI.getByText('已校验 · 本机可用').waitFor()
  await click('查看清单')
  for (const width of [1320, 820, 420]) {
    await page.setViewportSize({ width, height: 810 })
    await page.waitForTimeout(250)
    assert.ok(await rootUI.locator('.pms').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    if (process.env.STORAGE_SHOTS) await page.screenshot({ path: join(process.env.STORAGE_SHOTS, 'storage-' + width + '.png') })
  }
  assert.deepEqual(errors, [])
  assert.equal(await readFile(sample, 'utf8'), 'simulated attachment')
  console.log('Personal storage browser smoke passed')
} catch (error) {
  console.error(await page?.locator('.pmw-main').innerText({ timeout: 1000 }).catch(() => ''))
  throw error
} finally {
  await browser?.close()
  if (proc.exitCode == null && !proc.signalCode) {
    const stopped = once(proc, 'exit')
    proc.kill('SIGTERM')
    await stopped
  }
  await rm(temp, { recursive: true, force: true })
}
