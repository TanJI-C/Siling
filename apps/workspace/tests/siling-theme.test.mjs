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
  assert.match(clientJs, /--siling-caret-color:\s*#e02424/i, 'built client.js should bundle light crimson caret token')
  assert.match(clientJs, /--siling-caret-color:\s*#ff6464/i, 'built client.js should bundle high-luminance dark crimson caret token')
  assert.match(clientJs, /--siling-selection-bg:\s*rgba\(255,\s*77,\s*79,\s*0?\.56\)/i, 'built client.js should bundle high-contrast dark selection token')
})

test('high-visibility cursors and text selection highlights cover global UI, CodeMirror, Crepe, PDF, terminal, and mail', () => {
  const themeCss = fs.readFileSync(path.join(ROOT, 'workspace/shell/siling-theme.css'), 'utf8')
  const shellCss = fs.readFileSync(path.join(ROOT, 'workspace/shell/style.css'), 'utf8')
  const scratchCss = fs.readFileSync(path.join(ROOT, 'workspace/notes/scratchpad.css'), 'utf8')
  const scratchJs = fs.readFileSync(path.join(ROOT, 'workspace/notes/scratchpad-editor.mjs'), 'utf8')
  const journalJs = fs.readFileSync(path.join(ROOT, 'workspace/notes/journal-editor.jsx'), 'utf8')
  const termJs = fs.readFileSync(path.join(ROOT, 'workspace/agents/uaw-inspector-terminal.jsx'), 'utf8')
  const mailJs = fs.readFileSync(path.join(ROOT, 'workspace/mail/mail-reader.jsx'), 'utf8')

  assert.match(themeCss, /--siling-caret-color:\s*#E02424;/, 'light crimson caret token defined')
  assert.match(themeCss, /--siling-caret-color:\s*#FF6464;/, 'dark crimson caret token boosted for dark surfaces')
  assert.match(themeCss, /--siling-caret-color:\s*#2563EB;/, 'light blue caret token defined')
  assert.match(themeCss, /--siling-caret-color:\s*#60A5FA;/, 'dark blue caret token defined')
  assert.match(themeCss, /::selection\s*\{[\s\S]*background-color:\s*var\(--siling-selection-bg\);[\s\S]*color:\s*var\(--siling-selection-text\);/, 'global ::selection uses semantic background and text tokens')
  assert.match(themeCss, /:where\([\s\S]*input[\s\S]*textarea[\s\S]*contenteditable[\s\S]*caret-color:\s*var\(--siling-caret-color\);/, 'universal zero-specificity caret rule covers all editable controls')

  assert.match(scratchJs, /\bdrawSelection\(/, 'scratchpad CodeMirror enables drawSelection for crisp custom cursor and selection')
  assert.match(scratchJs, /\bdropCursor\(/, 'scratchpad CodeMirror enables dropCursor')
  assert.match(scratchJs, /\bhighlightSelectionMatches\(/, 'scratchpad CodeMirror highlights matching words on selection')
  assert.match(journalJs, /\bdrawSelection\(/, 'journal source CodeMirror enables drawSelection')
  assert.match(scratchCss, /\.sp-cm-host \.cm-editor \.cm-cursor[\s\S]*border-left:\s*2\.2px solid var\(--siling-caret-color/, 'scratchpad CM6 cursor uses crisp 2.2px width')
  assert.doesNotMatch(scratchCss, /\.sp-cm-host \.cm-content ::selection\s*\{[^}]*!important/, 'scratchpad native ::selection fallback must not override CM6 drawSelection hideNativeSelection with !important')

  assert.match(shellCss, /--crepe-color-selected:\s*var\(--siling-selection-bg/, 'Crepe rich editor uses high-contrast selection token')
  assert.match(shellCss, /\.pdf-text-host ::selection\s*\{[\s\S]*--siling-doc-selection-bg[\s\S]*color:\s*transparent;/, 'PDF textLayer keeps transparent ink with translucent highlight')

  assert.match(termJs, /selectionInactiveBackground/, 'xterm terminal sets visible inactive selection highlight')
  assert.match(termJs, /data-siling-accent/, 'xterm terminal syncs live with Siling accent changes')
  assert.match(mailJs, /::selection\s*\{[\s\S]*rgba\(/, 'sandboxed mail HTML iframe injects crisp ::selection highlight')
})
