import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  computeClampedExplorerHeight,
  computeMinPrimaryColumnWidth,
  DEFAULT_FILES_EXPLORER_HEIGHT,
  MAX_FILES_EXPLORER_HEIGHT,
  MIN_FILES_EXPLORER_HEIGHT,
  normalizeOpenOptionalTabs,
  resolveNextTabAfterClose,
} from '../workspace/agents/uaw-inspector-helpers.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const AGENTS_DIR = join(ROOT, 'workspace/agents')
const SHELL_DIR = join(ROOT, 'workspace/shell')

function extractDivSubtree(source, classMarker) {
  const markerIdx = source.indexOf(classMarker)
  if (markerIdx < 0) return ''
  const openIdx = source.lastIndexOf('<div', markerIdx)
  if (openIdx < 0) return ''
  const tagRe = /<\/?div\b/g
  tagRe.lastIndex = openIdx
  let depth = 0
  let m
  while ((m = tagRe.exec(source)) !== null) {
    if (m[0] === '<div') depth += 1
    else {
      depth -= 1
      if (depth === 0) return source.slice(openIdx, m.index + '</div>'.length)
    }
  }
  return source.slice(openIdx)
}

test('computeMinPrimaryColumnWidth honors open sidebar width and macOS titlebar inset', () => {
  assert.equal(computeMinPrimaryColumnWidth({ sidebarOpen: false, isNativeMac: false }), 340)
  assert.equal(computeMinPrimaryColumnWidth({ sidebarOpen: false, isNativeMac: true }), 420)
  assert.equal(computeMinPrimaryColumnWidth({ sidebarOpen: true, sidebarWidth: 272, isNativeMac: false }), 518)
  assert.equal(computeMinPrimaryColumnWidth({ sidebarOpen: true, sidebarWidth: 272, isNativeMac: true }), 518)
  assert.equal(computeMinPrimaryColumnWidth({ sidebarOpen: true, sidebarWidth: 400, isNativeMac: true }), 646)
})

test('normalizeOpenOptionalTabs filters invalid/pinned entries, deduplicates, preserves order, and appends activeTab', () => {
  assert.deepEqual(
    normalizeOpenOptionalTabs(['git', 'artifacts', 'unknown', 'terminal', 'artifacts', 'files'], 'files'),
    ['artifacts', 'terminal'],
  )
  assert.deepEqual(
    normalizeOpenOptionalTabs(['artifacts'], 'side-question'),
    ['artifacts', 'side-question'],
  )
  assert.deepEqual(
    normalizeOpenOptionalTabs(['terminal', 'side-question'], 'terminal'),
    ['terminal', 'side-question'],
  )
  assert.deepEqual(normalizeOpenOptionalTabs(null, 'artifacts'), ['artifacts'])
  assert.deepEqual(normalizeOpenOptionalTabs(undefined, 'git'), [])
})

test('resolveNextTabAfterClose keeps unrelated activeTab, selects previous tab, and falls back to files or git', () => {
  assert.equal(
    resolveNextTabAfterClose(['git', 'files', 'terminal', 'artifacts'], 'terminal', 'artifacts'),
    'artifacts',
  )
  assert.equal(
    resolveNextTabAfterClose(['git', 'files', 'terminal', 'artifacts', 'side-question'], 'side-question', 'side-question'),
    'artifacts',
  )
  assert.equal(
    resolveNextTabAfterClose(['git', 'files', 'terminal', 'artifacts'], 'artifacts', 'artifacts'),
    'terminal',
  )
  assert.equal(
    resolveNextTabAfterClose(['git', 'files', 'terminal'], 'terminal', 'terminal'),
    'files',
  )
  assert.equal(
    resolveNextTabAfterClose(['terminal'], 'terminal', 'terminal'),
    'files',
  )
  assert.equal(
    resolveNextTabAfterClose(['git', 'files', 'terminal'], 'terminal', ''),
    'git',
  )
})

test('computeClampedExplorerHeight clamps explorer height to [min, max] against viewport height', () => {
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: Number.NaN, paneHeight: 600 }),
    DEFAULT_FILES_EXPLORER_HEIGHT,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: Infinity, paneHeight: 600 }),
    DEFAULT_FILES_EXPLORER_HEIGHT,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: 500, paneHeight: 600 }),
    432,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: 260, paneHeight: 320 }),
    152,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: 120, paneHeight: 220 }),
    88,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: 20, paneHeight: 600 }),
    MIN_FILES_EXPLORER_HEIGHT,
  )
  assert.equal(
    computeClampedExplorerHeight({ desiredHeight: 900, paneHeight: 1200 }),
    MAX_FILES_EXPLORER_HEIGHT,
  )
})

test('Gemini-style full-height right sidebar grid splits decluttered topbar left and preserves focus mode topbar', async () => {
  const [workspaceJsx, topbarJsx, sidebarJsx, inspectorJsx, uawCss, inspectorCss, mobileCss] = await Promise.all([
    readFile(join(AGENTS_DIR, 'uaw-workspace.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-topbar.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-sidebar.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw.css'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-v2.css'), 'utf8'),
    readFile(join(SHELL_DIR, 'mobile.css'), 'utf8'),
  ])

  // 1. Root grid layout & full-height inspector slot
  assert.match(workspaceJsx, /className=\{\s*'uaw-root'[\s\S]*is-inspector-open[\s\S]*is-inspector-focus/)
  assert.match(workspaceJsx, /<div className="uaw-inspector-slot">/)
  assert.match(workspaceJsx, /useUawPanelLayout\(\{\s*bodyRef:\s*rootRef\s*\}\)/)

  assert.match(uawCss, /\.uaw-root\.is-inspector-open:not\(\.is-inspector-focus\)\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+0px\s+auto/)
  assert.match(uawCss, /\.uaw-inspector-slot\s*\{[\s\S]*grid-row:\s*1\s*\/\s*-1/)
  assert.doesNotMatch(uawCss, /\.uaw-root\.is-inspector-focus\s*>\s*\.uaw-topbar\s*\{[\s\S]*grid-column:\s*1\s*\/\s*-1/)
  assert.match(uawCss, /\.uaw-root\.is-inspector-focus\s*>\s*\.uaw-inspector-slot\s*\{[\s\S]*grid-row:\s*1\s*\/\s*-1/)
  assert.match(uawCss, /\.uaw-root\.is-inspector-open\.is-inspector-focus:not\(\.is-sidebar-open\)\s*>\s*\.uaw-topbar\s*\{[\s\S]*display:\s*none/)
  assert.match(uawCss, /\.uaw-root\.is-inspector-focus\s*>\s*\.uaw-resize-handle\.is-right\.is-focus-edge\s*\{[^}]*margin-left:\s*0/)
  assert.match(workspaceJsx, /sidebarOpen\s*\?\s*' is-sidebar-open'\s*:\s*''/)
  assert.doesNotMatch(topbarJsx, /uaw-restore-chat-btn/)
  assert.match(topbarJsx, /\{!isFocusMode\s*&&\s*\([\s\S]*data-uaw-find-toggle=""[\s\S]*data-uaw-topbar-consult/)

  // 2. Single canonical toggle handoff: topbar renders toggle only while closed; inspector owns it while open
  assert.match(topbarJsx, /\{!inspectorOpen\s*&&\s*\([\s\S]*data-uaw-inspector-toggle/)
  assert.match(inspectorJsx, /data-uaw-inspector-toggle[\s\S]*<PanelRightIcon/)

  // 3. Flush 44px inspector header aligned with 44px topbar + mount-only animation (no replay after resize)
  assert.match(inspectorCss, /\.uaw-insp-header-v2\s*\{[^}]*height:\s*44px/)
  assert.doesNotMatch(inspectorCss, /:not\(\.is-resizing\)\s+\.uaw-inspector-v2/)
  assert.match(inspectorCss, /@container uaw-inspector \(max-width:\s*390px\)/)

  // 4. Decluttered topbar removes branch pill, running count, detailMode, subtopic, handoff, and Settings gear
  assert.match(topbarJsx, /parseFloat\(cs\.paddingLeft\)/)
  assert.match(topbarJsx, /data-uaw-find-toggle=""/)
  assert.match(topbarJsx, /<WorkspaceUpdateButton\s*\/>/)
  assert.doesNotMatch(topbarJsx, /uaw-branch-pill/)
  assert.doesNotMatch(topbarJsx, /uaw-parallel-pill/)
  assert.doesNotMatch(topbarJsx, /DETAIL_MODES/)
  assert.doesNotMatch(topbarJsx, /子话题/)
  assert.doesNotMatch(topbarJsx, /迁移 Agent/)
  assert.doesNotMatch(topbarJsx, /WorkspaceSettingsButton|WorkspaceToolbarActions/)
  assert.match(uawCss, /@media \(min-width:\s*769px\)\s*\{[\s\S]*\.uaw-topbar\.is-tight \.lw-ws-switch \.lw-ws-option\[aria-pressed='false'\] span/)

  // 5. Unified bottom-left Settings footer & context-menu Subtopic/Handoff in left sidebar
  assert.match(sidebarJsx, /<div className="uaw-side-footer">[\s\S]*<WorkspaceSettingsButton[\s\S]*workspace="agents"/)
  assert.match(sidebarJsx, /id:\s*'subtopic'[\s\S]*开启子话题/)
  assert.match(sidebarJsx, /id:\s*'handoff'[\s\S]*迁移到其他 Agent/)

  // 6. Mobile responsive overrides keep stacked grid, bounded drawer height, and zero min-width overflow
  assert.match(mobileCss, /\.uaw-root\.is-inspector-open,[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*!important/)
  assert.match(mobileCss, /\.uaw-inspector-slot\s*\{\s*display:\s*contents\s*!important/)
  assert.match(mobileCss, /\.uaw-inspector\.uaw-inspector-v2\.is-focus\s*\{[\s\S]*height:\s*auto\s*!important[\s\S]*min-width:\s*0\s*!important/)
})

test('Right sidebar tabs, keyboard nav, Esc hierarchy, macOS drag bridge, and decluttered sub-panels stay intact', async () => {
  const [inspectorJsx, gitJsx, sqJsx, termJsx, artifactsJsx, inspectorCss, themeCss] = await Promise.all([
    readFile(join(AGENTS_DIR, 'uaw-inspector.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-git-graph.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-side-question.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-terminal.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-artifacts.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-v2.css'), 'utf8'),
    readFile(join(SHELL_DIR, 'siling-theme.css'), 'utf8'),
  ])

  // Keyboard arrow navigation across tabs, Esc guard on popovers, wide<->compact popover reset, macOS drag
  assert.match(inspectorJsx, /handleTabListKeyDown/)
  assert.match(inspectorJsx, /data-uaw-insp-tools-menu/)
  assert.match(inspectorJsx, /handleHeaderMouseDown/)
  assert.match(inspectorJsx, /titlebarDrag/)
  assert.match(sqJsx, /\.uaw-menu-pop,\s*\.uaw-shortcuts-pop/)
  assert.match(sqJsx, /\[role="tablist"\]/)

  // Decluttered Git (no duplicate narrow changes header), Files (unified segmented track), Terminal (clean menu + pinned send)
  assert.match(gitJsx, /\{isWide && \(\s*<div className="uaw-vsc-sec-head is-changes-head">/)
  assert.match(termJsx, /data-uaw-term-menu=""/)
  assert.match(termJsx, /className="uaw-tiny-btn uaw-term-preset-send"/)
  assert.match(inspectorCss, /\.uaw-files-mode-row > \.uaw-files-mode-bar\s*\{/)

  // Artifacts empty state avoids duplicate subtopic CTA
  assert.match(artifactsJsx, /parallelCount > 0 && session && onCreateSubtopic/)

  // Crimson theme covers active tab underline and search focus ring
  assert.match(themeCss, /\.uaw-insp-header-v2 \.uaw-insp-tab\.is-active::after/)
  assert.match(themeCss, /\.uaw-files-search-box:focus-within/)
})

test('Git sidebar avoids duplicate status strip, aligns SVG graph rows, scrolls in both modes, and prevents wrapped diff actions', async () => {
  const [inspectorJsx, gitJsx, uawCss, inspectorCss] = await Promise.all([
    readFile(join(AGENTS_DIR, 'uaw-inspector.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-git-graph.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw.css'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-v2.css'), 'utf8'),
  ])

  // Duplicate status strip removed; compare shortcut suppressed while already on Git tab
  assert.doesNotMatch(gitJsx, /className="uaw-git-status-strip"/)
  assert.match(gitJsx, /className="uaw-git-subtabs-row"/)
  assert.match(inspectorJsx, /canCompare && activeTab !== 'git'/)
  assert.match(gitJsx, /stagedEntries\.length > 0 \? \(/)

  // Commit graph scrolls cleanly in both narrow and wide modes, and SVG heights match CSS
  assert.match(inspectorCss, /\.uaw-gg-wrap\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/)
  assert.match(inspectorCss, /\.uaw-gg-list\s*\{[\s\S]*?flex:\s*none;/)
  assert.match(inspectorCss, /\.uaw-gg-row\s*\{[\s\S]*?height:\s*44px;/)
  assert.match(inspectorCss, /\.uaw-gg-row\.has-refs\s*\{[\s\S]*?height:\s*62px;/)

  // Diff toolbar buttons stay single-line and grep prose hint renders as block text
  assert.match(uawCss, /\.uaw-tiny-btn\s*\{[\s\S]*?white-space:\s*nowrap;/)
  assert.match(inspectorCss, /\.uaw-git-diff-bar-acts\s*\{[\s\S]*?flex:\s*none;[\s\S]*?white-space:\s*nowrap;/)
  assert.match(inspectorCss, /\.uaw-files-empty\.is-prose\s*\{[\s\S]*?display:\s*block;/)
  assert.match(inspectorCss, /\.uaw-gg-ref\s*\{[\s\S]*?display:\s*block;[\s\S]*?text-overflow:\s*ellipsis;/)
  assert.match(inspectorCss, /\.uaw-vsc-wt-acts,\s*\.uaw-vsc-row-acts\s*\{[\s\S]*?display:\s*none;/)

  // Compare default avoids self-compare race and commit box offers stage-and-commit CTA
  assert.match(gitJsx, /cmpUserPickedBaseRef/)
  assert.match(gitJsx, /handleStageAllAndCommit/)
})

test('Right inspector keeps expand/focus visible, supports addable/closable optional tabs, resizes stacked Files, and merges compact preview header', async () => {
  const [inspectorJsx, panelLayoutMjs, inspectorCss] = await Promise.all([
    readFile(join(AGENTS_DIR, 'uaw-inspector.jsx'), 'utf8'),
    readFile(join(AGENTS_DIR, 'use-uaw-panel-layout.mjs'), 'utf8'),
    readFile(join(AGENTS_DIR, 'uaw-inspector-v2.css'), 'utf8'),
  ])

  // 1. Expand and focus buttons remain directly visible in .uaw-insp-head-acts outside .uaw-insp-tools-pop
  const headActsBlock = extractDivSubtree(inspectorJsx, 'className="uaw-insp-head-acts"')
  assert.ok(headActsBlock, 'Expected .uaw-insp-head-acts inside inspector header')
  assert.match(headActsBlock, /data-uaw-insp-expand/)
  assert.match(headActsBlock, /data-uaw-insp-focus/)
  const toolsPopBlock = extractDivSubtree(headActsBlock, 'uaw-insp-tools-pop')
  assert.doesNotMatch(toolsPopBlock, /data-uaw-insp-expand/)
  assert.doesNotMatch(toolsPopBlock, /data-uaw-insp-focus/)

  // 2. Add-page `+` button/menu, closable optional tabs, and INSPECTOR_OPEN_TABS_KEY persistence
  assert.match(inspectorJsx, /data-uaw-insp-add-tab/)
  assert.match(inspectorJsx, /data-uaw-insp-add-menu/)
  assert.match(inspectorJsx, /data-uaw-insp-tab-close/)
  assert.match(panelLayoutMjs, /export const INSPECTOR_OPEN_TABS_KEY\s*=/)
  assert.match(panelLayoutMjs, /localStorage\.getItem\(INSPECTOR_OPEN_TABS_KEY\)/)
  assert.match(panelLayoutMjs, /localStorage\.setItem\(INSPECTOR_OPEN_TABS_KEY/)

  // 3. Stacked Files horizontal resizer + persistence + CSS rules
  assert.match(inspectorJsx, /data-uaw-files-row-resizer/)
  assert.match(inspectorJsx, /uaw\.files\.explorerHeight\.v1/)
  assert.match(inspectorCss, /\.uaw-split-resizer\.is-horizontal\s*\{/)
  assert.match(inspectorCss, /\.uaw-files-list-scroll\.has-preview\s*\{[^}]*max-height:\s*none;/)

  // 4. Compact merged file preview header with inline breadcrumb and directory label (no duplicate bar)
  const previewHeadBlock = extractDivSubtree(inspectorJsx, 'uaw-files-preview-head')
  assert.match(previewHeadBlock, /is-compact/)
  assert.match(previewHeadBlock, /uaw-files-crumb-bar[\s\S]{0,80}is-inline/)
  assert.match(previewHeadBlock, /uaw-files-head-dir/)
  assert.doesNotMatch(inspectorJsx, /uaw-preview-path\s+uaw-files-crumb-bar/)

  // 5. Closing file preview clears parent state and never resurrects on worktrees/session refresh
  assert.match(inspectorJsx, /lastSyncedPreviewRef/)
  assert.match(inspectorJsx, /onClearFilePreview/)
  assert.doesNotMatch(inspectorJsx, /\},\s*\[filePreview,\s*worktrees,\s*cwd,\s*repoRoot\]\)/)
})
