// The test copies this adapter to a disposable DSH profile, substituting the SDK import.
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { LlmAdapter } from 'DSH_LLM_ADAPTER'
export const inject = ['llm']
function visible(m) {
  return (m?.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}
function stringify(v) {
  return typeof v === 'string' ? v : JSON.stringify(v)
}
function decoded(m) {
  if (!m) return null
  const walk = (x) => {
    if (typeof x === 'string') {
      try {
        return walk(JSON.parse(x))
      } catch {
        return null
      }
    }
    if (!x || typeof x !== 'object') return null
    if (
      x.card ||
      x.current ||
      x.items ||
      x.title ||
      x.body ||
      ['research-library', 'paper-reading', 'paper-reading-note'].includes(x.name)
    )
      return x
    for (const v of Object.values(x)) {
      const got = walk(v)
      if (got) return got
    }
  }
  return walk(m)
}
class TestResearch extends LlmAdapter {
  async listModels(provider) {
    return [
      { provider, id: 'queue', name: 'Local research workflow test' },
      { provider, id: 'alternate', name: 'Local alternate' },
    ]
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: 'Local research workflow test', context: { contextWindow: 512000 } }
  }
  async *stream({ system, messages, model, signal }) {
    let i = messages.findLastIndex((m) => m.role === 'user' && (!m.source || m.source.kind === 'user'))
    if (i < 0) i = messages.findLastIndex((m) => m.role === 'user')
    const prompt = visible(messages[i]),
      after = messages.slice(i + 1),
      results = after.filter((m) => m.role === 'tool')
    if (typeof system === 'string' && system.includes('论文库') && prompt.startsWith('查询：')) {
      const rows = [...prompt.matchAll(/^(p\d+)\+?\s*\|\s*([^\n]+)$/gm)].map((m) => ({ id: m[1], line: m[2] }))
      if (prompt.includes('status:待读') && (rows.length !== 1 || !rows[0].line.includes('待读'))) {
        throw Error('Agent 检索范围未正确约束')
      }
      const payload = system.includes('粗筛器')
        ? JSON.stringify({ shortlist: rows.map((r) => r.id) })
        : JSON.stringify({
            matches: rows.map((r) => ({ id: r.id, reason: '该文讨论评测任务随环境变化的问题。' })),
          })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: payload }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    await appendFile(
      new URL('./routes.jsonl', import.meta.url),
      JSON.stringify({
        model, prompt: prompt.slice(0, 80),
        paperContext: messages.some((m) => stringify(m.content).includes('当前独立论文工作台')),
      }) + '\n',
    )
    if (prompt === '论文研究动作 · 深度解读' && existsSync(new URL('./await-cancel', import.meta.url))) {
      if (!signal.aborted) await once(signal, 'abort')
      return
    }
    const match = prompt.startsWith('论文研究动作 · ')
    const step = results.length,
      kind = decoded(results[0])?.state?.task?.kind,
      run = decoded(results[0])?.state?.task?.id
    let call,
      text = '已更新论文工作区。'
    const search = prompt.startsWith('检索论文库 · ')
    if (search) {
      if (!step) call = { action: 'candidates' }
      else if (step === 1) {
        const { items } = decoded(results[0])
        if (items.length !== 1 || items[0].status !== '待读') throw Error('Agent 检索范围未正确约束')
        call = { action: 'rank', matches: [{ id: items[0].id, reason: '该文讨论评测任务随环境变化的问题。' }] }
      }
    } else if (match) {
      const context = decoded(results[0]),
        source = decoded(results[1]),
        discussion = decoded(results[3])
      if (step === 0) call = { op: 'context' }
      else if (step === 1) call = { op: 'source', section: 1 }
      else if (step === 2) call = { op: 'skill', kind }
      else if (step === 3) call = { op: 'discussion', offset: 0 }
      else if (kind === 'delta' && step < 4 + 2 * (context.state.comparison.papers.length - 1)) {
        const index = step - 4,
          target = context.state.comparison.papers[1 + Math.floor(index / 2)]
        call = { op: index % 2 ? 'source' : 'preview', target, section: 1 }
      } else if (step === (kind === 'delta' ? 4 + 2 * (context.state.comparison.papers.length - 1) : 4)) {
        if (!context?.card || !source?.items || !decoded(results[2]) || !discussion?.items)
          throw Error(
            'Required tool data missing: ' + results.map((r) => stringify(r).slice(0, 160)).join('/'),
          )
        const quote =
          source.items[0]?.text
            .split('\n')
            .filter((l) => l.trim().length > 30)
            .slice(0, 1)
            .join(' ')
            .trim() || '本地未登记原文'
        const citation = '「' + quote + '」 · ' + (source.items[0]?.locator || '来源待核验')
        let result
        if (kind === 'impression')
          result = {
            body:
              '### 研究问题\n如何让计算机操作 Agent 的评测环境随任务演化？\n\n### 阅读依据\n' +
              citation +
              '\n\n### 待核验\n环境变化前后的任务难度与成功标准是否保持可比？',
          }
        else if (kind === 'note')
          result = {
            body:
              '---\ntitle: ' +
              JSON.stringify(context.card.title) +
              '\ntags: [计算机操作, 评测环境]\n---\n\n## First Impression\n' +
              (context.state.impression || citation) +
              '\n\n## Full Research Note\n### 原文依据\n' +
              citation +
              '\n\n### 用户评价与待验证假设\n' +
              context.state.insights
                .filter((x) => x.include)
                .map((x) => x.type + ' · ' + x.text)
                .join('\n') +
              '\n\n### 相关讨论\n' +
              discussion.items
                .map((v) => v.text)
                .join('\n')
                .slice(0, 2400),
          }
        else if (kind === 'delta') {
          const m = context.state.comparison
          const axes = context.state.task.dimension ? [context.state.task.dimension] : m.dimensions
          result = {
            cells: axes.flatMap((axis) =>
              m.papers.map((p, i) => {
                const row = i === 0 ? context.card : decoded(results[4 + 2 * (i - 1)])
                const original = i === 0 ? source : decoded(results[5 + 2 * (i - 1)])
                const excerpt = original.items[0]?.text
                  .split('\n')
                  .find((l) => l.trim().length > 30)
                  ?.trim()
                return {
                  paper: p,
                  dimension: axis,
                  text:
                    axis === '研究问题'
                      ? (row?.summary || row?.title || '待核对').slice(0, 110)
                      : '需要核对任务定义、评测协议及适用假设。',
                  evidence: excerpt
                    ? '「' + excerpt.slice(0, 160) + '」 · ' + original.items[0].locator
                    : '未取得可引用的本地原文，仅供筛选。',
                  ...(excerpt ? { section: 1 } : {}),
                }
              }),
            ),
          }
        } else if (kind === 'comparisonNote')
          result = {
            body:
              '# 跨论文综合\n\n' +
              context.state.comparison.cells
                .map((c) => c.dimension + ' · ' + c.text + ' ' + c.evidence)
                .join('\n'),
          }
        else result = { body: citation }
        call = { op: 'publish', run, result }
      }
    } else if (prompt.includes('相关工作') && !step) call = { op: 'related', query: 'evaluation agents' }
    else if (prompt.includes('pdf.local/cite') || prompt.includes('系统导读这篇论文')) {
      text =
        '一句话总结：本文提出面向 Computer-Use Agents 的自演化评测环境，用来解决静态 benchmark 快速过时与任务覆盖不足的问题。[第 1 页](https://pdf.local/cite?p=1&b=1)\n\n' +
        '拆开看：\n' +
        '1. **核心机制**：通过自动演化任务与评测环境来持续暴露 Agent 弱点。[第 2 页](https://pdf.local/cite?p=2&b=1)\n' +
        '2. **原文定位验证**：点击右侧引用胶囊即可直接跳到左侧对应页码并框选高亮原段落。[第 1 页](https://pdf.local/cite?p=1&b=2)'
    } else if (!prompt.includes('相关工作'))
      text = '这是一个待验证的问题。需要核对不同环境的任务难度与成功标准。'
    if (call) {
      const name = search ? 'library_catalog_search' : 'library_research'
      const args = JSON.stringify(call),
        id = 'research-' + i + '-' + step
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id, name, arguments: args },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}
export function apply(ctx) {
  ctx.effect(() => ctx.llm.registerAdapter(['queue-local'], new TestResearch()))
}
