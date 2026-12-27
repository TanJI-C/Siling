import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import esbuild from 'esbuild'

const WS_DIR = fileURLToPath(new URL('../workspace', import.meta.url))
const MD_JSX_PATH = fileURLToPath(new URL('../workspace/agents/uaw-markdown.jsx', import.meta.url))
const UAW_CSS_PATH = fileURLToPath(new URL('../workspace/agents/uaw.css', import.meta.url))

async function loadRenderUawMarkdownHtml() {
  const result = await esbuild.build({
    entryPoints: [MD_JSX_PATH],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'stub-react',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }))
          build.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
            contents: `
              const React = { memo: (fn) => fn };
              export default React;
              export const forwardRef = (fn) => fn;
              export const useCallback = (fn) => fn;
              export const useEffect = () => {};
              export const useMemo = (fn) => fn();
              export const useRef = (v) => ({ current: v });
              export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
            `,
            loader: 'js',
          }))
        },
      },
    ],
  })
  const code = result.outputFiles[0].text
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)
  return mod.renderUawMarkdownHtml
}

test('UawMarkdown wraps GFM tables in .uaw-table-wrap horizontal scroll container', async () => {
  const renderUawMarkdownHtml = await loadRenderUawMarkdownHtml()
  const sample = [
    '说明段落。',
    '',
    '| 令牌 | 服务端赋予的角色 | 目标使用方 | 权限边界 |',
    '| --- | --- | --- | --- |',
    '| `auth_token` | `role="full"` | 考官（examiner）、RL 训练器（trainer） | **控制面全权限**：可调用所有 RPC 方法 |',
    '| `exam_token` | `role="exam"` | 闭卷评测的被测策略 / 第三方不可信 Agent | **服务端强约束的最小权限**：仅放行 `EXAM_ALLOWED_METHODS` |',
    '',
    '| 键 | 值 |',
    '| --- | --- |',
    '| `port` | `3081` |',
  ].join('\n')

  for (const streaming of [false, true]) {
    const html = renderUawMarkdownHtml(sample, streaming)
    const openWraps = html.match(/<div class="uaw-table-wrap"><table>/g) || []
    const closeWraps = html.match(/<\/table><\/div>/g) || []
    assert.equal(openWraps.length, 2, `expected 2 wrapped tables (streaming=${streaming})`)
    assert.equal(closeWraps.length, 2, `expected 2 closed table wrappers (streaming=${streaming})`)
    assert.match(html, /<td><code class="uaw-inline-code">auth_token<\/code><\/td>/)
    assert.match(html, /<td><code class="uaw-inline-code">role=&quot;full&quot;<\/code><\/td>/)
  }

  const plainHtml = renderUawMarkdownHtml('普通段落与 `inline_code`，无表格。', false)
  assert.doesNotMatch(plainHtml, /uaw-table-wrap/)
})

test('uaw.css configures horizontal scrolling and non-squished cells for .uaw-table-wrap tables', async () => {
  const css = await readFile(UAW_CSS_PATH, 'utf8')
  const wrapBlock = css.match(/\.uaw-table-wrap\s*\{([^}]*)\}/)?.[1] || ''
  assert.match(wrapBlock, /overflow-x:\s*auto\s*;/)
  assert.match(wrapBlock, /max-width:\s*100%\s*;/)
  assert.match(wrapBlock, /overscroll-behavior-x:\s*contain\s*;/)

  const mdBlock = css.match(/\.uaw-md\s*\{([^}]*)\}/)?.[1] || ''
  assert.match(mdBlock, /min-width:\s*0\s*;/)
  assert.match(mdBlock, /max-width:\s*100%\s*;/)

  const tableBlock = css.match(/\.uaw-md table\s*\{([^}]*)\}/)?.[1] || ''
  assert.match(tableBlock, /width:\s*max-content\s*;/)
  assert.match(tableBlock, /min-width:\s*100%\s*;/)

  const cellBlock = css.match(/\.uaw-md th,\s*\.uaw-md td\s*\{([^}]*)\}/)?.[1] || ''
  assert.match(cellBlock, /word-break:\s*normal\s*;/)
  assert.match(cellBlock, /overflow-wrap:\s*break-word\s*;/)
  assert.match(cellBlock, /min-width:\s*\d+px\s*;/)
  assert.match(cellBlock, /max-width:\s*min\(72vw,\s*380px\)\s*;/)

  assert.match(
    css,
    /\.uaw-table-wrap:not\(:has\(th:nth-child\(4\),\s*td:nth-child\(4\)\)\)\s*>\s*table\s*\{[^}]*width:\s*100%\s*;/,
  )
  assert.ok(WS_DIR.length > 0)
})
