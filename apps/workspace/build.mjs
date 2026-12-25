import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCodeRoot } from './siling-paths.mjs'
import { activateRelease, clientPath, readRelease, stagedPath, writeRelease } from './workspace-release.mjs'

const rootDir = fileURLToPath(new URL('.', import.meta.url))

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
const cssEntry = [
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
  "@import 'fullcalendar/skeleton.css';",
  "@import 'fullcalendar/themes/breezy/theme.css';",
  "@import 'fullcalendar/themes/breezy/palettes/indigo.css';",
  "@import '@xterm/xterm/css/xterm.css';",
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
  "@import './workspace/shell/siling-theme.css';",
  "@import './workspace/shell/mobile.css';",
].join('\n')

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

const [cssResult, result, host] = await Promise.all([
  build({
    stdin: {
      contents: cssEntry,
      resolveDir: rootDir,
      loader: 'css',
      sourcefile: 'workspace-styles.css',
    },
    bundle: true,
    write: false,
    minify: true,
    nodePaths: extraNodePaths,
    loader: { '.woff2': 'dataurl' },
    plugins: [katexWoff2Only],
  }),
  build({
    entryPoints: ['workspace/shell/client.jsx'],
    absWorkingDir: rootDir,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    external: ['react', 'react-dom'],
    nodePaths: extraNodePaths,
    define: {
      __VUE_OPTIONS_API__: 'false',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    write: false,
    minify: true,
    target: 'es2022',
    legalComments: 'none',
  }),
  hostFingerprint(),
])
const css = cssResult.outputFiles[0].text
// Compatibility shim for macOS WKWebView / Safari < 18.4 where ES2025 global `Iterator`
// (accessed at top-level by pdfjs-dist via `Iterator.prototype.join`) is not exposed yet.
const webkitCompatPrelude =
  'if(typeof globalThis.Iterator==="undefined"){try{const _ip=Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));function _Iter(){}_Iter.prototype=_ip;globalThis.Iterator=_Iter;}catch{globalThis.Iterator=function(){};}}\n'
const output =
  'window.__ModuleLoader__.load({id:"siling-workspace",meta(){return {stylesheets:{"style.css":{text:()=>' +
  JSON.stringify(css) +
  '}}}},factory(require){const module={exports:{}}; const exports=module.exports;\n' +
  webkitCompatPrelude +
  result.outputFiles[0].text +
  '\nreturn module.exports;}});\n'
const announce = process.argv.includes('--notify-update')
const verify = process.argv.find((arg) => arg.startsWith('--verify-update='))?.slice('--verify-update='.length)
const version = await writeRelease(stagedPath, output, host, { announce, verify })
if (!announce) activateRelease(stagedPath, clientPath, version)
if (announce) {
  const live = readRelease(clientPath)
  const needsRestart = !live || live.host !== host
  console.log(
    `已发布工作台更新信号 · ${version.slice(0, 12)}（${needsRestart ? '含服务端改动，点击将自动重启工作台' : '仅前端改动，点击将快速热更新'}）`,
  )
}
