import { build } from 'esbuild'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCodeRoot, resolveSilingHome } from './siling-paths.mjs'
import {
  activateRelease,
  clientPath,
  findRunningHostRecords,
  readRelease,
  stagedPath,
  writeRelease,
} from './workspace-release.mjs'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const chunksDir = join(rootDir, 'workspace/dist/chunks')

function resolveExtraNodePaths() {
  const codeRoot = resolveCodeRoot(import.meta.url)
  const roots = [codeRoot]
  try {
    const gitEntry = join(codeRoot, '.git')
    if (statSync(gitEntry).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitEntry, 'utf8'))
      if (m && m[1]) {
        const gitDir = resolve(codeRoot, m[1].trim())
        const marker = join('.git', 'worktrees')
        const idx = gitDir.indexOf(marker)
        if (idx > 0) roots.push(resolve(gitDir.slice(0, idx)))
      }
    }
  } catch {}
  const paths = []
  for (const r of roots) {
    for (const rel of [
      'vendor/deepseek-harness/node_modules/.pnpm/node_modules',
      'vendor/deepseek-harness/node_modules',
    ]) {
      const full = join(r, rel)
      if (existsSync(full) && !paths.includes(full)) paths.push(full)
    }
  }
  return paths
}

const extraNodePaths = resolveExtraNodePaths()
const katexWoff2Only = {
  name: 'katex-woff2-only',
  setup(b) {
    b.onLoad({ filter: /katex\/dist\/katex(?:\.min)?\.css$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const contents = raw.replace(
        /,url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("[^"]+"\)/g,
        '',
      )
      return { contents, loader: 'css' }
    })
  },
}

// Shared live singletons hosted by `client.js` so lazy chunks never duplicate React,
// SSE EventSource (`uaw-api.mjs`), Markdown/KaTeX, IME guards, or icon modules.
const SHARED_CHUNK_MODULES = new Map([
  [resolve(rootDir, 'workspace/agents/uaw-api.mjs'), '@siling/uaw-api'],
  [resolve(rootDir, 'workspace/shell/ime-guard.mjs'), '@siling/ime-guard'],
  [resolve(rootDir, 'workspace/shared/ime-guard.mjs'), '@siling/ime-guard'],
  [resolve(rootDir, 'workspace/shell/markdown.jsx'), '@siling/markdown'],
  [resolve(rootDir, 'workspace/shared/markdown.jsx'), '@siling/markdown'],
  [resolve(rootDir, 'workspace/agents/uaw-icons.jsx'), '@siling/uaw-icons'],
  [resolve(rootDir, 'workspace/shell/workbench.jsx'), '@siling/workbench'],
])

const silingChunkExternalsPlugin = {
  name: 'siling-chunk-externals',
  setup(b) {
    b.onResolve({ filter: /^\./ }, (args) => {
      if (!args.resolveDir) return null
      const abs = resolve(args.resolveDir, args.path)
      const mapped = SHARED_CHUNK_MODULES.get(abs)
      if (mapped) return { path: mapped, external: true }
      return null
    })
  },
}

const SHARED_CSS_ENTRY = [
  "@import './workspace/shell/style.css';",
  "@import './workspace/notes/scratchpad.css';",
  "@import './workspace/personal/storage.css';",
  "@import './workspace/agents/uaw.css';",
  "@import './workspace/agents/uaw-composer-v2.css';",
  "@import './workspace/agents/uaw-sidebar-v2.css';",
  "@import './workspace/agents/uaw-inspector-v2.css';",
  "@import './workspace/agents/uaw-worktree-bots.css';",
  "@import './workspace/mail/mail.css';",
  "@import './agent-chat-window/agent-chat-window.css';",
  "@import './workspace/shared/mermaid.css';",
  "@import './workspace/shell/siling-theme.css';",
  "@import './workspace/shell/mobile.css';",
].join('\n')

const LAZY_CHUNKS = [
  {
    id: 'pdf',
    entryCode: "export { PdfReader, PdfBindDialog, WorkspacePdfPreview } from './workspace/library/pdf-reader.jsx';",
    cssEntry: '',
  },
  {
    id: 'terminal',
    entryCode: "export { UawTerminalPanel } from './workspace/agents/uaw-inspector-terminal.jsx';",
    cssEntry: "@import '@xterm/xterm/css/xterm.css';",
  },
  {
    id: 'calendar',
    entryCode: "export { PersonalCalendar } from './workspace/personal/personal-calendar.jsx';",
    cssEntry: [
      "@import 'fullcalendar/skeleton.css';",
      "@import 'fullcalendar/themes/breezy/theme.css';",
      "@import 'fullcalendar/themes/breezy/palettes/indigo.css';",
    ].join('\n'),
  },
  {
    id: 'mermaid',
    entryCode: "export { renderMermaidSvg } from './workspace/shared/mermaid-chunk.mjs';",
    cssEntry: '',
  },
  {
    id: 'editors',
    entryCode: [
      "export { JournalEditor } from './workspace/notes/journal-editor.jsx';",
      "export { ScratchpadView } from './workspace/notes/scratchpad-view.jsx';",
    ].join('\n'),
    cssEntry: [
      "@import '@milkdown/crepe/theme/common/prosemirror.css';",
      "@import '@milkdown/crepe/theme/common/reset.css';",
      "@import '@milkdown/crepe/theme/common/block-edit.css';",
      "@import '@milkdown/crepe/theme/common/code-mirror.css';",
      "@import '@milkdown/crepe/theme/common/cursor.css';",
      "@import '@milkdown/crepe/theme/common/image-block.css';",
      "@import '@milkdown/crepe/theme/common/link-tooltip.css';",
      "@import '@milkdown/crepe/theme/common/list-item.css';",
      "@import '@milkdown/crepe/theme/common/placeholder.css';",
      "@import '@milkdown/crepe/theme/common/toolbar.css';",
      "@import '@milkdown/crepe/theme/common/table.css';",
      "@import '@milkdown/crepe/theme/common/latex.css';",
    ].join('\n'),
  },
]

const COMMON_BROWSER_DEFINE = {
  __VUE_OPTIONS_API__: 'false',
  __VUE_PROD_DEVTOOLS__: 'false',
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
}

async function buildCssString(contents, sourcefile) {
  if (!contents) return ''
  const res = await build({
    stdin: { contents, resolveDir: rootDir, loader: 'css', sourcefile },
    bundle: true,
    write: false,
    minify: true,
    nodePaths: extraNodePaths,
    loader: { '.woff2': 'dataurl' },
    plugins: [katexWoff2Only],
  })
  return res.outputFiles[0].text
}

async function buildLazyChunk(spec) {
  const [jsRes, cssText] = await Promise.all([
    build({
      stdin: {
        contents: spec.entryCode,
        resolveDir: rootDir,
        loader: 'js',
        sourcefile: `chunk-${spec.id}-entry.js`,
      },
      absWorkingDir: rootDir,
      bundle: true,
      platform: 'browser',
      format: 'cjs',
      external: ['react', 'react-dom', ...new Set(SHARED_CHUNK_MODULES.values())],
      nodePaths: extraNodePaths,
      define: COMMON_BROWSER_DEFINE,
      write: false,
      minify: true,
      target: 'es2022',
      legalComments: 'none',
      plugins: [silingChunkExternalsPlugin],
    }),
    buildCssString(spec.cssEntry, `chunk-${spec.id}.css`),
  ])
  const body =
    `window.__SilingChunks__.define(${JSON.stringify(spec.id)},function(require,module,exports){\n` +
    jsRes.outputFiles[0].text +
    `\n},${cssText ? JSON.stringify(cssText) : '""'});\n`
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 12)
  const fileName = `chunk-${spec.id}.${hash}.js`
  return { id: spec.id, fileName, body }
}

async function writeChunkAtomic(fileName, body) {
  await mkdir(chunksDir, { recursive: true })
  const dest = join(chunksDir, fileName)
  if (existsSync(dest)) return
  const tmp = `${dest}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, body, { flag: 'wx' })
    await rename(tmp, dest)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function pruneUnusedChunks(activeFileNames) {
  const keep = new Set(activeFileNames)
  for (const bundlePath of [clientPath, stagedPath]) {
    try {
      const content = await readFile(bundlePath, 'utf8')
      const matches = content.match(/chunk-[a-z0-9-]+\.[0-9a-f]{12}\.js/g) || []
      for (const m of matches) keep.add(m)
    } catch {}
  }
  try {
    const existing = await readdir(chunksDir)
    for (const file of existing) {
      if (/^chunk-[a-z0-9-]+\.[0-9a-f]{12}\.js$/.test(file) && !keep.has(file)) {
        await rm(join(chunksDir, file), { force: true }).catch(() => {})
      }
    }
  } catch {}
}

// Follow the same host entry points as launch.py, including lazy imports and
// shared modules. A browser-only edit can then keep the running host and PTYs.
async function hostFingerprint() {
  const providers = await readdir(join(rootDir, 'agent-plugins'), { withFileTypes: true })
  const entries = providers
    .filter((dir) => dir.isDirectory() && existsSync(join(rootDir, `agent-plugins/${dir.name}/index.mjs`)))
    .map((dir) => `agent-plugins/${dir.name}/index.mjs`)
  const graph = await build({
    absWorkingDir: rootDir,
    entryPoints: ['workspace/index.mjs', 'agent-hub/index.mjs', 'paper-index/index.mjs', 'mail-hub/index.mjs', 'runtime-loader.mjs', ...entries],
    bundle: true, packages: 'external', platform: 'node', format: 'esm',
    outdir: 'out', write: false, metafile: true,
  })
  const inputs = [...Object.keys(graph.metafile.inputs),
    'workspace/personal/storage.py', 'workspace/personal/storage_scan.py', 'workspace/personal/storage_files.py',
    'launch.py', 'build-runtime-cache.mjs', 'package.json', 'package-lock.json', 'workspace/package.json', 'paper-index/package.json'].sort()
  const hash = createHash('sha256')
  for (const file of inputs) {
    hash.update(file).update('\0').update(await readFile(join(rootDir, file))).update('\0')
  }
  return hash.digest('hex')
}

const [css, result, host, builtChunks] = await Promise.all([
  buildCssString(SHARED_CSS_ENTRY, 'workspace-styles.css'),
  build({
    entryPoints: ['workspace/shell/client.jsx'],
    absWorkingDir: rootDir,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    external: ['react', 'react-dom'],
    nodePaths: extraNodePaths,
    define: COMMON_BROWSER_DEFINE,
    write: false,
    minify: true,
    target: 'es2022',
    legalComments: 'none',
  }),
  hostFingerprint(),
  Promise.all(LAZY_CHUNKS.map(buildLazyChunk)),
])

const chunkManifest = {}
for (const c of builtChunks) {
  chunkManifest[c.id] = c.fileName
  await writeChunkAtomic(c.fileName, c.body)
}

// Compatibility shim for macOS WKWebView / Safari < 18.4 where ES2025 global `Iterator`
// (accessed at top-level by pdfjs-dist via `Iterator.prototype.join`) is not exposed yet.
const webkitCompatPrelude =
  'if(typeof globalThis.Iterator==="undefined"){try{const _ip=Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));function _Iter(){}_Iter.prototype=_ip;globalThis.Iterator=_Iter;}catch{globalThis.Iterator=function(){};}}\n'
const chunkManifestPrelude =
  `window.__SILING_CHUNKS__=${JSON.stringify(chunkManifest)};window.__SILING_HOST_REQUIRE__=require;\n`
const output =
  'window.__ModuleLoader__.load({id:"siling-workspace",meta(){return {stylesheets:{"style.css":{text:()=>' +
  JSON.stringify(css) +
  '}}}},factory(require){const module={exports:{}}; const exports=module.exports;\n' +
  webkitCompatPrelude +
  chunkManifestPrelude +
  result.outputFiles[0].text +
  '\nreturn module.exports;}});\n'
const announce = process.argv.includes('--notify-update')
const verify = process.argv.find((arg) => arg.startsWith('--verify-update='))?.slice('--verify-update='.length)
const version = await writeRelease(stagedPath, output, host, { announce, verify })
if (!announce) activateRelease(stagedPath, clientPath, version)
await pruneUnusedChunks(Object.values(chunkManifest))
if (announce) {
  const codeRoot = resolveCodeRoot(import.meta.url)
  const silingHome = resolveSilingHome(codeRoot)
  const runningRecords = findRunningHostRecords({ silingHome, codeRoot })
  let needsRestart = false
  let reason = ''
  if (runningRecords.length > 0) {
    needsRestart = runningRecords.some((rec) => rec.host !== host)
    reason = needsRestart ? '与运行中进程宿主指纹不同' : ''
  } else {
    const live = readRelease(clientPath)
    needsRestart = !live || live.host !== host
  }
  console.log(
    `已发布工作台更新信号 · ${version.slice(0, 12)}（${needsRestart ? '含服务端改动，点击将自动重启工作台' : '仅前端改动，点击将快速热更新'}${reason ? ` · ${reason}` : ''}）`,
  )
}
