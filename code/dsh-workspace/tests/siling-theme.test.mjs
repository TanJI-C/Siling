import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

test('siling-theme.css uses exact Logo crimson #E02424 and clean crimson/blue accent scoping', async () => {
  const css = await readFile(join(root, 'workspace/siling-theme.css'), 'utf8')
  const logoSvg = await readFile(join(root, '../mac-clipper/Assets/brand/siling-app-icon-dark.svg'), 'utf8')

  assert.match(logoSvg, /#E02424/i, 'brand logo SVG should define exact #E02424 crimson')
  assert.match(css, /--siling-crimson:\s*#E02424/i, 'theme token must match exact Logo crimson #E02424')
  assert.match(css, /:root:not\(\[data-siling-accent='blue'\]\)/, 'crimson theme must be cleanly opt-out via data-siling-accent=blue')
  assert.match(css, /\.siling-ws-brand/, 'topbar brand emblem styles present')
  assert.match(css, /@keyframes siling-diamond-breathe/, '45-degree breathing diamond spinner present')
  assert.match(css, /\.uaw-session-row\.is-active::before/, 'active sidebar crimson silk ribbon present')
  assert.match(css, /\.uaw-send-btn/, 'send button crimson seal styling present')
  assert.match(css, /\.uaw-hero-badge::before/, 'hero badge 45-degree diamond dot present')
})

test('built client.js bundles Siling theme CSS, favicon, brand mark, and Appearance accent toggle', async () => {
  const bundle = await readFile(join(root, 'workspace/client.js'), 'utf8')
  assert.match(bundle, /--siling-crimson:\s*#e02424/i, 'bundled CSS should include #E02424 token')
  assert.match(bundle, /data-siling-favicon/, 'bundled JS should install Siling SVG favicon')
  assert.match(bundle, /data-settings-accent/, 'bundled JS should expose accent toggle in Appearance settings')
  assert.match(bundle, /siling-ws-brand/, 'bundled JS should include topbar Siling brand mark')
})
