import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const WS_DIR = path.join(ROOT, 'workspace')

function computeArcGeometry(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2) {
  const dx2 = (x1 - x2) / 2
  const dy2 = (y1 - y2) / 2
  const phi = (phiDeg * Math.PI) / 180
  const x1p = Math.cos(phi) * dx2 + Math.sin(phi) * dy2
  const y1p = -Math.sin(phi) * dx2 + Math.cos(phi) * dy2
  let arx = Math.abs(rx)
  let ary = Math.abs(ry)
  const lam = (x1p * x1p) / (arx * arx) + (y1p * y1p) / (ary * ary)
  if (lam > 1) {
    const s = Math.sqrt(lam)
    arx *= s
    ary *= s
  }
  const num = Math.max(0, arx * arx * ary * ary - arx * arx * y1p * y1p - ary * ary * x1p * x1p)
  const den = arx * arx * y1p * y1p + ary * ary * x1p * x1p
  let coef = den > 0 ? Math.sqrt(num / den) : 0
  if (fa === fs) coef = -coef
  const cxp = coef * ((arx * y1p) / ary)
  const cyp = coef * ((-ary * x1p) / arx)
  const cx = Math.cos(phi) * cxp - Math.sin(phi) * cyp + (x1 + x2) / 2
  const cy = Math.sin(phi) * cxp + Math.cos(phi) * cyp + (y1 + y2) / 2
  return { cx, cy, rx: arx, ry: ary }
}

function extractIconBody(src, name) {
  const re = new RegExp(`export function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`)
  const match = src.match(re)
  assert.ok(match, `expected icon ${name} in uaw-icons.jsx`)
  return match[0]
}

test('RefreshIcon is centered on (12, 12), stays inside 24x24 viewBox, and points clockwise', () => {
  const iconsSrc = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-icons.jsx'), 'utf8')
  const refreshBody = extractIconBody(iconsSrc, 'RefreshIcon')

  assert.doesNotMatch(refreshBody, /M20 11a8 8 0 1 0 2 5\.3/, 'broken off-center RefreshIcon path must be removed')

  const arcMatch = refreshBody.match(
    /M\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*a\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([01])\s+([01])\s*([-+]?\d*\.?\d+)\s*([-+]?\d*\.?\d+)/,
  )
  assert.ok(arcMatch, 'RefreshIcon should define a circular arc path')
  const [, x1s, y1s, rxs, rys, rots, fas, fss, dxs, dys] = arcMatch
  const x1 = Number(x1s)
  const y1 = Number(y1s)
  const rx = Number(rxs)
  const ry = Number(rys)
  const rot = Number(rots)
  const fa = Number(fas)
  const fsFlag = Number(fss)
  const x2 = x1 + Number(dxs)
  const y2 = y1 + Number(dys)

  assert.equal(fsFlag, 1, 'RefreshIcon arc should sweep clockwise to match @keyframes uaw-spin')
  const geom = computeArcGeometry(x1, y1, rx, ry, rot, fa, fsFlag, x2, y2)
  assert.ok(Math.abs(geom.cx - 12) < 0.05, `expected RefreshIcon arc cx ≈ 12, got ${geom.cx}`)
  assert.ok(Math.abs(geom.cy - 12) < 0.05, `expected RefreshIcon arc cy ≈ 12, got ${geom.cy}`)
  assert.ok(geom.cx - geom.rx >= 2 && geom.cx + geom.rx <= 22, 'RefreshIcon x bounds should stay within [2, 22]')
  assert.ok(geom.cy - geom.ry >= 2 && geom.cy + geom.ry <= 22, 'RefreshIcon y bounds should stay within [2, 22]')
})

test('all spinning SVG selectors, project sync visibility, and crimson primary spinner contrast are defined', () => {
  const uawCss = fs.readFileSync(path.join(WS_DIR, 'agents/uaw.css'), 'utf8')
  const inspectorCss = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-inspector-v2.css'), 'utf8')
  const mailCss = fs.readFileSync(path.join(WS_DIR, 'mail/mail.css'), 'utf8')
  const themeCss = fs.readFileSync(path.join(WS_DIR, 'shell/siling-theme.css'), 'utf8')

  for (const selector of [
    '.uaw-ghost-icon.is-spinning svg',
    '.uaw-project-more-btn.is-spinning svg',
    '.uaw-mini-btn.is-spinning svg',
    '.uaw-project-empty-sync.is-spinning svg',
    'svg.is-spinning',
    '.uaw-spin-svg',
  ]) {
    assert.ok(uawCss.includes(selector), `uaw.css must style ${selector}`)
  }
  assert.match(uawCss, /transform-origin:\s*50%\s+50%;/, 'uaw.css spinning icons must rotate around 50% 50%')
  assert.match(uawCss, /\.uaw-project-actions:has\(\.is-spinning\)/, 'syncing project row action must remain visible')
  assert.match(inspectorCss, /\.uaw-spin-svg[\s\S]*transform-origin:\s*50%\s+50%;/, 'uaw-spin-svg must set transform-origin')
  assert.match(mailCss, /\.mail-spinner[\s\S]*transform-origin:\s*50%\s+50%;/, 'mail-spinner must set transform-origin')
  assert.match(
    themeCss,
    /\.uaw-spin-xs\.uaw-consult-btn-spin[\s\S]*border-color:\s*#ffffff/i,
    'crimson theme must keep primary button spinner high-contrast white',
  )
})

test('refresh buttons across Bot Studio, Git, Inspector, and Desktop Assistant wire spinning states', () => {
  const botStudio = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-bot-studio.jsx'), 'utf8')
  const gitGraph = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-git-graph.jsx'), 'utf8')
  const inspector = fs.readFileSync(path.join(WS_DIR, 'agents/uaw-inspector.jsx'), 'utf8')
  const settingsPanels = fs.readFileSync(path.join(WS_DIR, 'shell/settings-desktop-panel.jsx'), 'utf8')

  assert.match(
    botStudio,
    /className=\{'uaw-ghost-icon'\s*\+\s*\(loadingTree\s*\?\s*' is-spinning'\s*:\s*''\)\}/,
    'Bot Studio refresh button should toggle is-spinning on the ghost button',
  )
  assert.match(gitGraph, /className=\{'uaw-ghost-icon is-sm'\s*\+\s*\((?:activeGitLoading|gitLoading)\s*\?\s*' is-spinning'\s*:\s*''\)\}[\s\S]*disabled=\{(?:activeGitLoading|gitLoading)\}/)
  assert.match(
    inspector,
    /className=\{'uaw-ghost-icon is-sm'\s*\+\s*\(loadingDirs\[cwd\]\s*\?\s*' is-spinning'\s*:\s*''\)\}/,
    'Inspector file tree refresh button should spin while loadingDirs[cwd] is active',
  )
  assert.match(
    settingsPanels,
    /<RefreshIcon size=\{12\} className=\{refreshingPets \? 'uaw-spin-svg' : ''\} \/>/,
    'Desktop Assistant refreshPets button should spin while refreshingPets is active',
  )
})

test('built client.js bundles the centered RefreshIcon and unified spin rules', () => {
  const clientJs = fs.readFileSync(path.join(WS_DIR, 'dist/client.js'), 'utf8')
  assert.ok(clientJs.includes('M21 12a9 9 0 1 1-3-6.71L21 8'), 'built client.js must contain fixed RefreshIcon path')
  assert.ok(!clientJs.includes('M20 11a8 8 0 1 0 2 5.3'), 'built client.js must not contain broken RefreshIcon path')
  assert.ok(clientJs.includes('svg.is-spinning'), 'built client.js must bundle svg.is-spinning rule')
})
