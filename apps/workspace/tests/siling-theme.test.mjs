import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveBrandAssetsDir } from '../siling-paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(ROOT, '../..')

test('Siling crimson theme uses the exact #E02424 brand logo red and overrides core DSH blue tokens', () => {
  const themeCss = fs.readFileSync(path.join(ROOT, 'workspace/shell/siling-theme.css'), 'utf8')
  const logoSvg = fs.readFileSync(path.join(resolveBrandAssetsDir(REPO_ROOT), 'siling-app-icon-dark.svg'), 'utf8')
  assert.match(logoSvg, /#E02424/i, 'brand SVG should define #E02424')
  assert.match(themeCss, /--siling-crimson:\s*#E02424;/i, 'theme CSS should define exact --siling-crimson: #E02424')
  assert.match(themeCss, /--dsw-alias-state-business-primary:\s*#E02424;/i, 'light mode should override DSH business primary token')
  assert.match(themeCss, /body:not\(\[data-ds-dark-theme\]\)/, 'light mode DSH tokens must not leak into dark theme')
  assert.match(themeCss, /body\[data-ds-dark-theme\][\s\S]*--dsw-specific-bubble:\s*#2e2022;/i, 'dark mode must define a dark crimson-charcoal user message bubble')
  assert.match(themeCss, /body\[data-ds-dark-theme\][\s\S]*--dsw-alias-state-business-primary:\s*#F04444;/i, 'dark mode should override DSH business primary token')
  assert.match(themeCss, /--dsw-alias-link:/, 'theme CSS should override DSH link token')
  assert.match(themeCss, /\.uaw-code-loc[\s\S]*\.uaw-file-link/, 'main chat file/code chips should use Siling crimson')
  assert.match(themeCss, /\.uaw-resize-handle:hover::after/, 'resize handle hover glow should use Siling crimson')
  assert.match(themeCss, /\.uaw-insp-tab-badge/, 'inspector tab badges should use Siling crimson')
  assert.match(themeCss, /\.uaw-art-ic\.is-doc/, 'inspector doc artifact icons should use Siling crimson')
  assert.match(themeCss, /\.uaw-files-mode-pill\.is-active/, 'inspector active filter pills should use Siling crimson')
  assert.match(themeCss, /@keyframes siling-diamond-breathe/, 'theme CSS should include 45° breathing diamond spinner')
  assert.match(themeCss, /:not\(\[data-siling-accent='blue'\]\)/, 'theme rules should remain switchable to native blue')
})

test('built client.js bundles Siling crimson tokens, favicon installer, and appearance accent toggle', () => {
  const clientJs = fs.readFileSync(path.join(ROOT, 'workspace/dist/client.js'), 'utf8')
  assert.match(clientJs, /--siling-crimson:\s*#e02424/i, 'built client.js should bundle --siling-crimson')
  assert.match(clientJs, /--dsw-alias-state-business-primary:\s*#e02424/i, 'built client.js should bundle DSH token remap')
  assert.match(clientJs, /uaw-resize-handle:hover::?after/, 'built client.js should bundle crimson resize glow')
  assert.match(clientJs, /uaw-insp-tab-badge/, 'built client.js should bundle crimson inspector badges')
  assert.match(clientJs, /uaw-art-ic\.is-doc/, 'built client.js should bundle crimson doc icons')
  assert.match(clientJs, /siling\.theme\.accent/, 'built client.js should persist accent preference')
  assert.match(clientJs, /data-siling-favicon/, 'built client.js should inject the Siling SVG favicon')
  assert.match(clientJs, /data-settings-accent/, 'built client.js should render the accent selector in Appearance settings')
  assert.match(clientJs, /司灵绯红|\\u53F8\\u7075\\u7EEF\\u7EA2/i, 'built client.js should expose the crimson accent option in Appearance settings')
})
