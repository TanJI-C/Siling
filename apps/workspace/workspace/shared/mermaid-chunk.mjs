/**
 * Lazy-loaded Mermaid Rendering Engine (`chunk-mermaid.<hash>.js`).
 *
 * Never imported directly by `client.js`. Loaded on demand via `loadLazyChunk('mermaid')`
 * only when a rendered Markdown document or chat message actually contains a Mermaid fence.
 *
 * Registers `@mermaid-js/layout-elk` (official Mermaid v11 ELK layered layout plugin)
 * so complex multi-subgraph flowcharts with cross-subgraph back-edges stay tightly packed
 * with clean orthogonal routing instead of being torn apart by Dagre.
 */

import mermaid from 'mermaid'
import elkLayouts from '@mermaid-js/layout-elk'

const FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"
const BASE_FONT_SIZE = 13.5

let elkRegistered = false
try {
  if (typeof mermaid.registerLayoutLoaders === 'function' && elkLayouts) {
    mermaid.registerLayoutLoaders(elkLayouts)
    elkRegistered = true
  }
} catch {
  elkRegistered = false
}

function buildThemeOverrides({ isDark = false, accent = 'crimson' } = {}) {
  const isBlue = accent === 'blue'

  if (isDark) {
    return {
      darkMode: true,
      background: 'transparent',
      fontFamily: FONT_FAMILY,
      fontSize: `${BASE_FONT_SIZE}px`,
      edgeLabelBackground: 'transparent',
      lineColor: '#8593a8',
      defaultLinkColor: '#8593a8',
      nodeTextColor: '#eef2f7',
      textColor: '#eef2f7',
      titleColor: '#f1f5f9',
      clusterBkg: '#1a1f28',
      clusterBorder: '#333d4e',
      mainBkg: isBlue ? '#1e283b' : '#232833',
      nodeBorder: isBlue ? '#60a5fa' : '#434f63',
    }
  }

  return {
    darkMode: false,
    background: 'transparent',
    fontFamily: FONT_FAMILY,
    fontSize: `${BASE_FONT_SIZE}px`,
    edgeLabelBackground: 'transparent',
    lineColor: '#64748b',
    defaultLinkColor: '#64748b',
    nodeTextColor: '#1f2328',
    textColor: '#1f2328',
    titleColor: '#0f172a',
    clusterBkg: '#f4f6fa',
    clusterBorder: '#d6deeb',
    mainBkg: '#ffffff',
    nodeBorder: isBlue ? '#60a5fa' : '#cbd5e1',
  }
}

let renderSeq = 0
let renderChain = Promise.resolve()

function safeDomId(prefix) {
  renderSeq += 1
  const cleanPrefix = String(prefix || 'siling-mmd').replace(/[^a-zA-Z0-9_-]/g, '')
  return `${cleanPrefix || 'siling-mmd'}-${renderSeq}`
}

function cleanupMermaidTemp(id) {
  if (typeof document === 'undefined') return
  try {
    document.getElementById(`d${id}`)?.remove()
  } catch {}
  try {
    document.getElementById(id)?.remove()
  } catch {}
}

/**
 * Render a Mermaid diagram definition into sanitized SVG markup.
 *
 * Calls are serialized through an internal promise queue so concurrent renders
 * with different theme/accent settings never race on `mermaid.initialize`.
 */
export function renderMermaidSvg({ code, id = 'siling-mmd', isDark = false, accent = 'crimson' } = {}) {
  const source = String(code || '').trim()
  if (!source) {
    return Promise.reject(new Error('图表源码为空'))
  }

  const run = async () => {
    const svgId = safeDomId(id)
    let sandbox = null
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        logLevel: 'fatal',
        fontFamily: FONT_FAMILY,
        fontSize: BASE_FONT_SIZE,
        htmlLabels: true,
        look: 'neo',
        layout: elkRegistered ? 'elk' : 'dagre',
        theme: isDark ? 'redux-dark-color' : 'redux-color',
        themeVariables: buildThemeOverrides({ isDark, accent }),
        elk: {
          mergeEdges: false,
          nodePlacementStrategy: 'NETWORK_SIMPLEX',
          considerModelOrder: 'NODES_AND_EDGES',
        },
        flowchart: {
          useMaxWidth: false,
          curve: 'rounded',
          wrappingWidth: 280,
          nodeSpacing: 28,
          rankSpacing: 46,
          padding: 12,
          subGraphTitleMargin: { top: 8, bottom: 10 },
        },
        sequence: {
          useMaxWidth: false,
          actorMargin: 56,
          boxMargin: 12,
          messageMargin: 40,
          mirrorActors: true,
        },
        state: { useMaxWidth: false },
        class: { useMaxWidth: false },
        er: { useMaxWidth: false },
        gantt: { useMaxWidth: false },
        journey: { useMaxWidth: false },
        gitGraph: { useMaxWidth: false },
        timeline: { useMaxWidth: false },
        mindmap: { useMaxWidth: false },
      })

      if (typeof document !== 'undefined' && document.body) {
        sandbox = document.createElement('div')
        sandbox.setAttribute('aria-hidden', 'true')
        sandbox.style.cssText =
          'position:fixed;left:-9999px;top:-9999px;width:4000px;visibility:hidden;pointer-events:none;overflow:visible;'
        document.body.appendChild(sandbox)
      }

      const result = await mermaid.render(svgId, source, sandbox || undefined)
      const svg = typeof result?.svg === 'string' ? result.svg.trim() : ''
      if (!svg || !svg.includes('<svg')) {
        throw new Error('未生成有效 SVG')
      }
      return { svg }
    } finally {
      cleanupMermaidTemp(svgId)
      if (sandbox && sandbox.parentNode) {
        sandbox.parentNode.removeChild(sandbox)
      }
    }
  }

  const job = renderChain.then(run, run)
  renderChain = job.catch(() => {})
  return job
}
