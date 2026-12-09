import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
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
  "@import './workspace/style.css';",
  "@import './workspace/uaw.css';",
  "@import './workspace/uaw-composer-v2.css';",
  "@import './workspace/uaw-sidebar-v2.css';",
  "@import './workspace/uaw-inspector-v2.css';",
  "@import './workspace/uaw-worktree-bots.css';",
  "@import './workspace/mail.css';",
  "@import './agent-chat-window/agent-chat-window.css';",
  "@import './workspace/siling-theme.css';",
].join('\n')

const [cssResult, result] = await Promise.all([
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
    loader: { '.woff2': 'dataurl' },
    plugins: [katexWoff2Only],
  }),
  build({
    entryPoints: ['workspace/client.jsx'],
    absWorkingDir: rootDir,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    external: ['react', 'react-dom'],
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
await writeFile(new URL('./workspace/client.js', import.meta.url), output)
