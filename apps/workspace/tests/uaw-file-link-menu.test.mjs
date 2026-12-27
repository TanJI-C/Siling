import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import esbuild from 'esbuild'
import {
  buildFileLinkMeta,
  computeRelativeFilePath,
  formatFileHref,
  formatFileMentionRef,
  getParentPosixDir,
  resolveFileLinkPath,
} from '../workspace/agents/uaw-file-link-helpers.mjs'
import { parseFileLocation } from '../workspace/agents/uaw-api.mjs'
import { revealInFileManager } from '../agent-hub/workspace-fs.mjs'

const UAW_MD_PATH = fileURLToPath(new URL('../workspace/agents/uaw-markdown.jsx', import.meta.url))

async function loadRenderUawMarkdownHtml() {
  const result = await esbuild.build({
    entryPoints: [UAW_MD_PATH],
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

test('uaw-file-link-helpers resolves absolute, relative, baseDir, and home paths without fake prefixes', () => {
  assert.equal(
    resolveFileLinkPath({
      filePath: 'docs/SINGLE_PAPER_WORKFLOW.md',
      cwd: '/Users/demo/Siling',
    }),
    '/Users/demo/Siling/docs/SINGLE_PAPER_WORKFLOW.md',
  )
  assert.equal(
    resolveFileLinkPath({
      filePath: '../SINGLE_PAPER_WORKFLOW.md',
      cwd: '/Users/demo/Siling',
      baseDir: '/Users/demo/Siling/docs/guides',
    }),
    '/Users/demo/Siling/docs/SINGLE_PAPER_WORKFLOW.md',
  )
  assert.equal(
    resolveFileLinkPath({
      filePath: '/abs/path/a/../b.md',
      cwd: '/Users/demo/Siling',
    }),
    '/abs/path/b.md',
  )
  assert.equal(
    resolveFileLinkPath({
      filePath: '~/Documents/note.md',
      cwd: '/Users/demo/Siling',
    }),
    '~/Documents/note.md',
  )
  assert.equal(getParentPosixDir('/Users/demo/Siling/docs/a.md'), '/Users/demo/Siling/docs')
  assert.equal(getParentPosixDir('/a.md'), '/')
})

test('computeRelativeFilePath avoids sibling prefix collisions', () => {
  assert.equal(computeRelativeFilePath('/repo/docs/a.md', '/repo'), 'docs/a.md')
  assert.equal(computeRelativeFilePath('/repo2/docs/a.md', '/repo'), '')
  assert.equal(computeRelativeFilePath('~/docs/a.md', '/repo'), '')
  assert.equal(computeRelativeFilePath('/a/b.md', '/'), 'a/b.md')
})

test('formatFileHref encodes special chars and round-trips with parseFileLocation while refusing relative paths', () => {
  const href = formatFileHref({
    filePath: '/Users/demo/测试 文档#1.md',
    line: 12,
    endLine: 28,
  })
  assert.equal(href, 'file:///Users/demo/%E6%B5%8B%E8%AF%95%20%E6%96%87%E6%A1%A3%231.md#L12-L28')
  assert.deepEqual(parseFileLocation(href), {
    filePath: '/Users/demo/测试 文档#1.md',
    line: 12,
    endLine: 28,
  })
  assert.equal(formatFileHref({ filePath: 'docs/SINGLE_PAPER_WORKFLOW.md' }), '')
  assert.equal(formatFileHref({ filePath: '~/Documents/a.md' }), '')
})

test('parseFileLocation handles file://localhost and malformed percent-encoding safely', () => {
  assert.deepEqual(parseFileLocation('file://localhost/Users/demo/My%20File.md#L7'), {
    filePath: '/Users/demo/My File.md',
    line: 7,
    endLine: null,
  })
  assert.deepEqual(parseFileLocation('file:///Users/demo/%ZZbad.md'), {
    filePath: '/Users/demo/%ZZbad.md',
    line: null,
    endLine: null,
  })
})

test('buildFileLinkMeta computes copy, relative, line-range, and remote Finder state accurately', () => {
  const absMeta = buildFileLinkMeta({
    filePath: '/repo/docs/SINGLE_PAPER_WORKFLOW.md',
    line: 42,
    endLine: 55,
    cwd: '/repo',
    targetId: 'local',
  })
  assert.equal(absMeta.copyPath, '/repo/docs/SINGLE_PAPER_WORKFLOW.md')
  assert.equal(absMeta.relativeCopyPath, 'docs/SINGLE_PAPER_WORKFLOW.md')
  assert.equal(absMeta.copyPathWithLine, '/repo/docs/SINGLE_PAPER_WORKFLOW.md:42-55')
  assert.equal(absMeta.headerLabel, 'SINGLE_PAPER_WORKFLOW.md:42-55')
  assert.equal(absMeta.isLocal, true)

  const remoteMeta = buildFileLinkMeta({
    filePath: 'src/main.py',
    cwd: '/srv/app',
    targetId: 'ssh-gpu-1',
  })
  assert.equal(remoteMeta.copyPath, '/srv/app/src/main.py')
  assert.equal(remoteMeta.relativeCopyPath, 'src/main.py')
  assert.equal(remoteMeta.isLocal, false)
})

test('buildFileLinkMeta and formatFileMentionRef handle directories, root dir, and line mentions cleanly', () => {
  const dirMeta = buildFileLinkMeta({
    filePath: '/repo/paper/',
    cwd: '/repo',
    targetId: 'local',
  })
  assert.equal(dirMeta.copyPath, '/repo/paper')
  assert.equal(dirMeta.relativeCopyPath, 'paper')
  assert.equal(dirMeta.baseName, 'paper')
  assert.equal(dirMeta.copyPathWithLine, '')

  const rootMeta = buildFileLinkMeta({
    filePath: '/repo',
    cwd: '/repo',
    targetId: 'local',
  })
  assert.equal(rootMeta.copyPath, '/repo')
  assert.equal(rootMeta.relativeCopyPath, '')
  assert.equal(rootMeta.baseName, 'repo')

  assert.equal(
    formatFileMentionRef(
      buildFileLinkMeta({ filePath: '/repo/paper/AGENTS.md', line: 11, cwd: '/repo' }),
    ),
    '@paper/AGENTS.md:11 ',
  )
  assert.equal(
    formatFileMentionRef(
      buildFileLinkMeta({ filePath: '/outside/note.md', cwd: '/repo' }),
    ),
    '@/outside/note.md ',
  )
})

test('UawMarkdown never emits fake href="#file" links and includes real file metadata', async () => {
  const renderUawMarkdownHtml = await loadRenderUawMarkdownHtml()
  const md = [
    '绝对链接 [SINGLE_PAPER_WORKFLOW.md](file:///Users/demo/Siling/docs/SINGLE_PAPER_WORKFLOW.md#L10-L20)',
    '',
    '相对链接 [SINGLE_PAPER_WORKFLOW.md](docs/SINGLE_PAPER_WORKFLOW.md)',
    '',
    '点相对链接 [README.md](./README.md)',
    '',
    '危险链接 [xss](javascript:alert(1))',
    '',
    '行内代码位置 `services/library-api/backend/cli.py:42`',
  ].join('\n')
  const html = renderUawMarkdownHtml(md, false)

  assert.doesNotMatch(html, /href="#file"/)
  assert.doesNotMatch(html, /href="javascript:/i)
  assert.match(
    html,
    /<a class="uaw-file-link" href="file:\/\/\/Users\/demo\/Siling\/docs\/SINGLE_PAPER_WORKFLOW\.md#L10-L20" data-uaw-file="\/Users\/demo\/Siling\/docs\/SINGLE_PAPER_WORKFLOW\.md" data-uaw-line="10" data-uaw-end-line="20"/,
  )
  assert.match(
    html,
    /<a class="uaw-file-link" role="link" tabindex="0" data-uaw-file="docs\/SINGLE_PAPER_WORKFLOW\.md"/,
  )
  assert.match(
    html,
    /<a class="uaw-file-link" role="link" tabindex="0" data-uaw-file="\.\/README\.md"/,
  )
  assert.match(
    html,
    /<button type="button" class="uaw-code-loc" data-uaw-file="services\/library-api\/backend\/cli\.py" data-uaw-line="42"/,
  )
  assert.match(html, /右键复制路径 \/ 在 Finder 中打开/)
})

test('revealInFileManager reports clear localized errors and decodes file://localhost paths', async () => {
  await assert.rejects(revealInFileManager({ filePath: '' }), /缺少文件路径/)
  const temp = await mkdtemp(join(tmpdir(), 'uaw-reveal-test-'))
  try {
    const missing = join(temp, 'My Missing File.md')
    const url = `file://localhost${missing.split('/').map(encodeURIComponent).join('/')}#L12`
    await assert.rejects(
      revealInFileManager({ filePath: url }),
      (err) => err instanceof Error && err.message.includes('文件或目录不存在') && err.message.includes(missing),
    )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
