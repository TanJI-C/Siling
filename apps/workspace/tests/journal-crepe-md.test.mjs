import assert from 'node:assert/strict'
import test from 'node:test'
import {
  crepeToMd,
  mdToCrepe,
  normalizeHeadingText,
  resolveJournalImageUrl,
  resolveJournalLink,
  WIKI_IMAGE_PREFIX,
  WIKI_LINK_PREFIX,
} from '../workspace/notes/journal-crepe-md.mjs'

test('mdToCrepe and crepeToMd round-trip Obsidian wikilinks and wiki-images cleanly', () => {
  const input = [
    '实验观察 [[RL Infra]] 与 [[每日日志/2025-11-26|2025-11-26]]。',
    '',
    '![[图 1.png]]',
    '',
    '![[attachments/plot (v2).png|实验曲线]]',
    '',
    '行内代码 `[[不要转换]]` 和 `![[图 1.png]]` 必须原样保留。',
    '',
    '```markdown',
    '[[代码块里也不要转换]]',
    '![[代码块图片.png]]',
    '```',
  ].join('\n')

  const crepe = mdToCrepe(input)
  assert.ok(crepe.includes(`[RL Infra](${WIKI_LINK_PREFIX}RL%20Infra)`))
  assert.ok(crepe.includes(`[2025-11-26](${WIKI_LINK_PREFIX}${encodeURIComponent('每日日志/2025-11-26')})`))
  assert.ok(crepe.includes(`![图 1.png](${WIKI_IMAGE_PREFIX}${encodeURIComponent('图 1.png')})`))
  assert.ok(crepe.includes(`![实验曲线](${WIKI_IMAGE_PREFIX}attachments%2Fplot%20%28v2%29.png)`))
  assert.ok(crepe.includes('`[[不要转换]]`'))
  assert.ok(crepe.includes('[[代码块里也不要转换]]'))

  const back = crepeToMd(crepe)
  assert.equal(back, input)
})

test('crepeToMd restores escaped wikilinks typed directly in WYSIWYG mode', () => {
  const fromRemark = '参考 \\[\\[RL Infra\\]\\] 和 !\\[\\[图 1.png\\]\\]，但 `\\[\\[code\\]\\]` 不动。\n'
  assert.equal(
    crepeToMd(fromRemark),
    '参考 [[RL Infra]] 和 ![[图 1.png]]，但 `\\[\\[code\\]\\]` 不动。\n',
  )
  assert.equal(crepeToMd('\n'), '')
})

test('resolveJournalImageUrl and resolveJournalLink resolve local wiki assets and doc links', () => {
  const journal = {
    links: {
      '图 1.png': { kind: 'asset', id: 'attachments/图 1.png', image: true },
      'RL Infra': { kind: 'doc', id: '专题笔记/RL Infra.md' },
    },
    asset: (id) => '/api/siling.journal-asset?id=' + encodeURIComponent(id),
  }

  assert.equal(
    resolveJournalImageUrl(WIKI_IMAGE_PREFIX + encodeURIComponent('图 1.png'), journal),
    '/api/siling.journal-asset?id=' + encodeURIComponent('attachments/图 1.png'),
  )
  assert.equal(
    resolveJournalImageUrl('图 1.png', journal),
    '/api/siling.journal-asset?id=' + encodeURIComponent('attachments/图 1.png'),
  )
  assert.deepEqual(resolveJournalLink(WIKI_LINK_PREFIX + 'RL%20Infra', journal), {
    raw: 'RL Infra',
    dest: { kind: 'doc', id: '专题笔记/RL Infra.md' },
    isWiki: true,
  })
  assert.equal(normalizeHeadingText('## **小节 49**'), '小节 49')
})
