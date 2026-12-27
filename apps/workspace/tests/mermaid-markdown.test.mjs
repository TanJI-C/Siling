import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import esbuild from 'esbuild'

const HOST_PATH = fileURLToPath(new URL('../workspace/shared/mermaid-host.mjs', import.meta.url))
const SHARED_MD_PATH = fileURLToPath(new URL('../workspace/shared/markdown.jsx', import.meta.url))
const UAW_MD_PATH = fileURLToPath(new URL('../workspace/agents/uaw-markdown.jsx', import.meta.url))

const REACT_STUB_PLUGIN = {
  name: 'stub-react',
  setup(build) {
    build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }))
    build.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
      contents: `
        const React = {
          memo: (fn) => fn,
          createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
          Fragment: Symbol.for('react.fragment'),
        };
        export default React;
        export const forwardRef = (fn) => fn;
        export const useCallback = (fn) => fn;
        export const useEffect = () => {};
        export const useId = () => 'test-id';
        export const useMemo = (fn) => fn();
        export const useRef = (v) => ({ current: v });
        export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
      `,
      loader: 'js',
    }))
  },
}

async function importBundled(entryPath) {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [REACT_STUB_PLUGIN],
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)
}

const SAMPLE_FLOWCHART = [
  'flowchart LR',
  '    subgraph L1["支流 A: CUA 大体量在线 RL（回合制）"]',
  '        A1["2025-05~09: ARPO / ComputerRL"] --> A2["2026-07: Qwen-UI-Agent (27B & 35B-A3B, >10k并发)"]',
  '    end',
  '    A2 -. "尚未合流" .-> X["2026-12-24: DuplexOne (9.5B)"]',
].join('\n')

test('mermaid-host detects mermaid/mmd fences and escapes placeholder markup safely', async () => {
  const host = await importBundled(HOST_PATH)
  assert.equal(host.isMermaidLanguage('mermaid'), true)
  assert.equal(host.isMermaidLanguage('MERMAID'), true)
  assert.equal(host.isMermaidLanguage('mmd'), true)
  assert.equal(host.isMermaidLanguage('flowchart'), false)
  assert.equal(host.isMermaidLanguage('javascript'), false)
  assert.equal(host.isMermaidLanguage(''), false)

  const html = host.renderMermaidPlaceholderHtml('graph TD\n  A["<b>xss</b>"] --> B')
  assert.match(html, /class="siling-mermaid-block"/)
  assert.match(html, /data-mermaid-state="idle"/)
  assert.match(html, /data-mermaid-mode="diagram"/)
  assert.match(html, /data-mermaid-mode="source"/)
  assert.match(html, /data-mermaid-expand="1"/)
  assert.match(html, /data-mermaid-copy="1"/)
  assert.doesNotMatch(html, /<b>xss<\/b>/)
  assert.match(html, /&lt;b&gt;xss&lt;\/b&gt;/)
  assert.doesNotMatch(html, /data-copy-code=/)

  const pendingHtml = host.renderMermaidPlaceholderHtml('flowchart LR\n  A --> B', { pending: true })
  assert.match(pendingHtml, /data-mermaid-state="streaming"/)
  assert.match(pendingHtml, /生成中…/)
})

test('UawMarkdown renders mermaid fences into diagram placeholders and defers unclosed streaming blocks', async () => {
  const mod = await importBundled(UAW_MD_PATH)

  const settled = mod.renderUawMarkdownHtml(
    `前导文字\n\n\`\`\`mermaid\n${SAMPLE_FLOWCHART}\n\`\`\`\n\n\`\`\`js\nconst x = 1\n\`\`\``,
    false,
  )
  assert.match(settled, /class="siling-mermaid-block"/)
  assert.match(settled, /data-mermaid-state="idle"/)
  assert.match(settled, /class="uaw-codeblock" data-lang="js"/)
  assert.match(settled, /&gt;10k并发/)
  const decoded = decodeURIComponent(settled.match(/data-mermaid-source="([^"]+)"/)[1])
  assert.equal(decoded, `${SAMPLE_FLOWCHART}\n`)

  // Unclosed mermaid fence while streaming stays in streaming state
  const streamingOpen = mod.renderUawMarkdownHtml('```mermaid\nflowchart LR\n  A --> B', true)
  assert.match(streamingOpen, /data-mermaid-state="streaming"/)

  // Closed mermaid fence while streaming later text can render immediately
  const streamingClosed = mod.renderUawMarkdownHtml(
    '```mermaid\nflowchart LR\n  A --> B\n```\n\n继续输出中…',
    true,
  )
  assert.match(streamingClosed, /data-mermaid-state="idle"/)
})

test('shared Markdown (.lw-md) renders mermaid fences into shared placeholders', async () => {
  const mod = await importBundled(SHARED_MD_PATH)
  const tree = mod.Markdown({ text: `说明\n\n\`\`\`mermaid\n${SAMPLE_FLOWCHART}\n\`\`\`\n` })
  const article = Array.isArray(tree.children)
    ? tree.children.find((child) => child && child.type === 'article')
    : null
  const html = article?.props?.dangerouslySetInnerHTML?.__html || ''
  assert.match(html, /class="siling-mermaid-block"/)
  assert.match(html, /data-lang="mermaid"/)
  assert.match(html, /data-mermaid-state="idle"/)
  assert.match(html, /data-mermaid-copy="1"/)
  const decoded = decodeURIComponent(html.match(/data-mermaid-source="([^"]+)"/)[1])
  assert.equal(decoded, `${SAMPLE_FLOWCHART}\n`)
})
