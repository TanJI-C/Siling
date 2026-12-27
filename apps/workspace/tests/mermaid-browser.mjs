/**
 * Real Browser Verification for Lazy Mermaid Rendering (`Markdown` & `UawMarkdown`).
 *
 * Tests:
 * 1. Zero lazy chunk fetch when a page contains no Mermaid fence.
 * 2. Renders the real `flowchart LR` survey diagram, a sequence diagram, and a syntax-error
 *    diagram via the built `/api/siling.chunk?name=chunk-mermaid.<hash>.js`.
 * 3. Verifies zero Mermaid error bombs, zero console/page errors, zero horizontal page overflow
 *    at both 1440×900 desktop and 460×760 narrow viewports.
 * 4. Verifies 图表/源码 toggle, 放大 lightbox (zoom in/out/reset, Esc close + focus return),
 *    and live Dark ↔ Light theme re-rendering.
 */

import assert from 'node:assert/strict'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import { resolveDshDir } from './helpers/siling-browser-harness.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const chunksDir = join(pluginDir, 'workspace/dist/chunks')
const dshDir = resolveDshDir()
const { chromium } = createRequire(join(dshDir, 'apps/web/package.json'))('playwright')

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : ''
if (shotsDir) await mkdir(shotsDir, { recursive: true })

const chunkFiles = await readdir(chunksDir)
const mermaidChunkFile = chunkFiles.find((f) => /^chunk-mermaid\.[0-9a-f]{12}\.js$/.test(f))
assert.ok(mermaidChunkFile, 'expected built chunk-mermaid.<hash>.js in workspace/dist/chunks/')

const cssBundle = await esbuild.build({
  stdin: {
    contents: [
      "@import './workspace/shell/style.css';",
      "@import './workspace/agents/uaw.css';",
      "@import './workspace/shared/mermaid.css';",
      "@import './workspace/shell/siling-theme.css';",
    ].join('\n'),
    resolveDir: pluginDir,
    loader: 'css',
  },
  bundle: true,
  write: false,
  minify: true,
  loader: { '.woff2': 'dataurl' },
})

const appBundle = await esbuild.build({
  stdin: {
    contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Markdown } from './workspace/shared/markdown.jsx';
      import { UawMarkdown } from './workspace/agents/uaw-markdown.jsx';

      window.__SILING_CHUNKS__ = { mermaid: ${JSON.stringify(mermaidChunkFile)} };

      const mode = new URLSearchParams(location.search).get('mode') || 'diagrams';
      const surveyMd = window.__FIXTURE_MD__;

      function App() {
        if (mode === 'plain') {
          return React.createElement('main', { style: { padding: 24, maxWidth: 760, margin: '0 auto' } },
            React.createElement(Markdown, { text: '# 普通文档\\n\\n这里没有任何 Mermaid 图表。\\n\\n\`\`\`js\\nconsole.log(1)\\n\`\`\`' })
          );
        }
        return React.createElement('main', { style: { padding: '24px 32px', maxWidth: 960, margin: '0 auto' } },
          React.createElement('section', { id: 'lw-section' },
            React.createElement(Markdown, { text: surveyMd })
          ),
          React.createElement('hr', { style: { margin: '28px 0', opacity: 0.2 } }),
          React.createElement('section', { id: 'uaw-section' },
            React.createElement('h3', { style: { marginBottom: 12 } }, 'Agent 对话区 (.uaw-md)'),
            React.createElement(UawMarkdown, { text: window.__FIXTURE_UAW__ })
          )
        );
      }

      createRoot(document.getElementById('root')).render(React.createElement(App));
    `,
    resolveDir: pluginDir,
    loader: 'jsx',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  minify: false,
  target: 'es2022',
  nodePaths: [
    join(dshDir, 'node_modules/.pnpm/node_modules'),
    join(dshDir, 'node_modules'),
    join(pluginDir, 'node_modules'),
  ],
  alias: {
    react: join(dshDir, 'node_modules/.pnpm/node_modules/react'),
    'react-dom/client': join(dshDir, 'node_modules/.pnpm/node_modules/react-dom/client.js'),
  },
})

const SURVEY_MD = `过去一年多（含 2025 下半年直接前史），相关技术并非线性迭代，而是三条独立演化的支流在 2026 年 12 月刚刚发生第一次碰撞：

\`\`\`mermaid
flowchart LR
    subgraph L1["支流 A: CUA 大体量在线 RL（回合制）"]
        A1["2025-05~09: ARPO / ComputerRL / UI-TARS-2 / DART"] --> A2["2026-05~09: PRO-CUA / AutoEval / CUA-Sandbox / UI-Venus-2"]
        A2 --> A3["2026-07: Qwen-UI-Agent (27B & 35B-A3B, >10k并发 GRPO)"]
        A3 --> A4["2026-11: BunshinRL / CUA-SEE"]
    end

    subgraph L2["支流 B: 全双工语音与全模态 RL（无 GUI）"]
        B1["2025-08~09: ORISE / Qwen3-Omni"] --> B2["2026-04~07: ASPIRin / DuplexPO / Multi-Faceted Alignment (7B)"]
        B2 --> B3["2026-04~09: Relax (30B异步) / StepAudio 2.5 / Qwen3.8-Omni / CharDuplex (9B)"]
    end

    subgraph L3["支流 C: 实时/全双工桌面代理架构"]
        C1["2026-04~09: MiniCPM-o 4.5 / MOSS-VL / Realtime-Venus / Gander"] --> C2["2026-12-14: OpenAI Skydive (GPT-6.1 Terra, RL细节未公开)"]
        C2 --> C3["2026-12: MiniSkydive (无训练) / Skydive Duo & Neo (27B-313B 蒸馏)"]
    end

    A3 -. "尚未合流的大体量能力" .-> X["2026-12-24: DuplexOne (9.5B, 单策略全双工 + 闭环 GRPO)"]
    B2 -. "时序与打断奖励未完全迁移" .-> X
    C2 -. "产品范式催化" .-> X
    C2 --> C3
    C3 -. "理解-执行断层 (DuplexGUI)" .-> E["2026-12: DuplexGUI / DuplexCUA-Bench"]
    X --> E
\`\`\`

### 范式转变的三个关键节点

1. 分布式异步在线 CUA RL
2. 交互动态与语义解耦的 RL

\`\`\`mermaid
sequenceDiagram
    actor U as 用户
    participant P as 全双工策略
    participant G as Ubuntu 桌面
    U->>P: 边说边打断指令
    P->>G: 1 Hz 屏幕观测 + GUI 动作
    G-->>P: 终态结果
    P-->>U: 实时语音反馈
\`\`\`

\`\`\`mermaid
flowchart LR
    BROKEN[unclosed quote -->
\`\`\`
`

const DUPLEX_ARCH_MD = `全双工架构总览：

\`\`\`mermaid
flowchart LR
    subgraph Producers["① 上游生产者（非阻塞 try_push）"]
        CAM["FrameSource / LiveVideoPump / FrameSamplerShim"]
        AUD["rtp_audio 媒体块（预留）"]
        VIS["VisionStreamService + stream_guard.py"]
        OP["SessionService.claim_inputs()"]
        SUP_E["DuplexSupervisor.wake() 常规事件"]
        SYS["IdleNudgeShim / TimelineDriver 提示"]
    end

    subgraph Queues["② DUPLEX_QUEUES（DuplexQueueRegistry · 7 轨 · TrackEvent）"]
        QV["video: latest_only · Out: VideoFreshnessGate"]
        QA["audio: drop_oldest(64, 0.3s) · 未默认挂 AudioAgeGate"]
        QVIS["vision: coalesce_by_key(32) · In/Out: VisionGates（仅收 steer）"]
        QOP["operator: lossless_fifo · 未默认挂 OperatorGate"]
        QS["safety: lossless_fifo · Out: SafetyGate（含 vision_notice）"]
        QSYS["system: drop_oldest(64) · 无默认 Gate"]
        QT["tool_result: lossless_fifo（强制） · Out: SyntheticCancelResultGate"]
        PB["PreemptBus（旁路硬抢占 · 不自增 epoch）"]
    end

    subgraph Driver["③ DUPLEX_DRIVER / AGENT_LOOP（TimelineDriver）"]
        MUX["双通路出队: MediaChunk 直通 + 离散事件/Obs 合流"]
        BAR["EgressBarrier（sync 工具屏障 · tool_result/PreemptBus 豁免）"]
        DISP["交付水印 hand_over / confirm_delivered + 原子下行分发"]
    end

    subgraph Session["④ DUPLEX_MODEL_SESSION（5 个可插拔适配器）"]
        NS["NativeStreamSession（骨架 · micro_tick / rtp_video+audio）"]
        RS["ResponsesSteerSession（item / steer / starts_clock / holds_events）"]
        RT["RealtimeWsSession（item / frames+rtp_video / LiveVideoPump）"]
        CX["CodexSession（独立拆分 · item / steer / MCP）"]
        TB["TurnBasedSession（默认 · turn / pauses_media / holds_events）"]
    end

    subgraph Control["⑤ 下行执行与回执闭环（无独立出站 Action 队列）"]
        ACT["DUPLEX_ACTUATOR（DuplexActuator）"]
        TOOLS["ToolService / EpisodeRuntime"]
        SUP["DUPLEX_SUPERVISOR（DuplexSupervisor）"]
        AQ["ActionQueue（supervisor.action_queue · call_id + 排队运动）"]
    end

    CAM --> QV
    AUD --> QA
    VIS -->|"steer"| QVIS
    VIS -.->|"vision_notice"| QS
    VIS -.->|"preempt: 先 _fence epoch++"| PB
    OP --> QOP
    SUP_E --> QS
    SUP_E -.->|"HARD_PREEMPT_WAKES（6 类）"| PB
    SYS --> QSYS

    QV -->|"MediaChunk 直通"| MUX
    QV -->|"SampledObservation"| MUX
    QA -->|"RTP"| MUX
    QVIS --> MUX
    QOP --> MUX
    QS --> MUX
    QSYS --> MUX
    QT -->|"豁免屏障"| DISP
    PB -.->|"清屏障 / 取消在途 / truncate"| BAR

    MUX --> BAR --> DISP
    DISP -->|"5 上行: open / append_media / ingest / reply_tool / signal"| Session
    Session -->|"7 原语: events()"| DISP
    RS -.->|"superseded_by_urgent_steer (epoch=0)"| PB

    DISP -->|"ToolCallEvent / OverlaySpec"| ACT
    ACT -->|"直接调用 execute/call"| TOOLS
    TOOLS -.->|"委托校验并驱动现场"| SUP
    ACT -.->|"register_call / emit_receipt / reject_call"| AQ
    AQ --- SUP
    AQ -->|"真实或合成回执（1-to-1 call_id）"| QT

    classDef dashed stroke-dasharray: 5 4
    class AUD,QA,QOP,NS,PB dashed
\`\`\`
`

const UAW_MD = `Agent 回复中的流程图：

\`\`\`mermaid
graph TD
    Start["用户输入"] --> Parse["Markdown 解析"]
    Parse --> Lazy["按需加载 chunk-mermaid"]
    Lazy --> Render["主题自适应 SVG"]
\`\`\`

${DUPLEX_ARCH_MD}`

const htmlPage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Mermaid Verification</title>
  <link rel="stylesheet" href="/app.css" />
  <style>
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', sans-serif;
      background: #ffffff;
      color: #0f1115;
    }
    body[data-ds-dark-theme] {
      background: #141518;
      color: #f4f4f5;
      --dsw-alias-bg-base: #141518;
      --dsw-alias-bg-layer-1: #1e2025;
      --dsw-alias-bg-layer-2: #272930;
      --dsw-alias-label-primary: #f4f4f5;
      --dsw-alias-label-secondary: #a1a1aa;
      --dsw-alias-label-tertiary: #71717a;
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.07);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-markdown-code-block: #1b1c20;
      --dsw-alias-markdown-code-block-banner: #202227;
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    window.__FIXTURE_MD__ = ${JSON.stringify(SURVEY_MD)};
    window.__FIXTURE_UAW__ = ${JSON.stringify(UAW_MD)};
  </script>
  <script src="/app.js"></script>
</body>
</html>`

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/api/siling.chunk') {
    const name = url.searchParams.get('name') || ''
    try {
      const body = await readFile(join(chunksDir, name), 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
    return
  }
  if (url.pathname === '/app.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
    res.end(cssBundle.outputFiles[0].text)
    return
  }
  if (url.pathname === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(appBundle.outputFiles[0].text)
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(htmlPage)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}`

const browser = await chromium.launch(
  process.platform === 'darwin'
    ? { channel: 'chrome', headless: true, args: ['--disable-gpu'] }
    : { headless: true },
)
const consoleErrors = []
const pageErrors = []
const chunkRequests = []

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('request', (req) => {
    if (req.url().includes('/api/siling.chunk')) chunkRequests.push(req.url())
  })

  // 1. Plain page without Mermaid must NOT load chunk-mermaid
  await page.goto(`${baseUrl}/?mode=plain`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(150)
  assert.equal(chunkRequests.length, 0, `expected 0 chunk requests on plain page, got ${chunkRequests.join(', ')}`)

  // 2. Diagrams page in Dark mode (matching user screenshot)
  await page.goto(`${baseUrl}/?mode=diagrams`, { waitUntil: 'domcontentloaded' })
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', 'true'))

  await page.waitForFunction(() => {
    const blocks = [...document.querySelectorAll('.siling-mermaid-block')]
    return blocks.length === 5 && blocks.every((b) => {
      const s = b.getAttribute('data-mermaid-state')
      return s === 'ready' || s === 'error'
    })
  }, { timeout: 25000 })

  const summary = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll('.siling-mermaid-block')]
    const duplexBlock = blocks[4]
    const duplexSvg = duplexBlock?.querySelector('.siling-mermaid-stage svg')
    const duplexStage = duplexBlock?.querySelector('.siling-mermaid-stage')
    const duplexNatW = Number(duplexSvg?.dataset.naturalWidth || 0)
    const duplexNatH = Number(duplexSvg?.dataset.naturalHeight || 0)
    const clusterRects = duplexSvg
      ? [...duplexSvg.querySelectorAll('g.cluster')].map((c) => {
          const r = c.querySelector('rect')
          const span = c.querySelector('.cluster-label .nodeLabel')
          const sr = span?.getBoundingClientRect()
          const rr = r?.getBoundingClientRect()
          return {
            title: span?.textContent?.trim() || '',
            rectW: Math.round(Number(r?.getAttribute('width') || 0)),
            labelOverflowPx: sr && rr ? Math.round((sr.right - rr.right) * 10) / 10 : 0,
          }
        })
      : []
    return {
      states: blocks.map((b) => b.getAttribute('data-mermaid-state')),
      svgSizes: blocks.map((b) => {
        const svg = b.querySelector('.siling-mermaid-stage svg')
        if (!svg) return null
        const r = svg.getBoundingClientRect()
        return { w: Math.round(r.width), h: Math.round(r.height), natW: svg.dataset.naturalWidth, natH: svg.dataset.naturalHeight }
      }),
      duplex: {
        ratio: duplexNatH ? Number((duplexNatW / duplexNatH).toFixed(2)) : 0,
        status: duplexBlock?.querySelector('.siling-mermaid-status')?.textContent || '',
        fitToggleVisible: !duplexBlock?.querySelector('[data-mermaid-fit-toggle]')?.hidden,
        stageOverflow: duplexStage ? duplexStage.scrollWidth - duplexStage.clientWidth : 0,
        clusterRects,
      },
      errorText: blocks[2]?.querySelector('.siling-mermaid-error-text')?.textContent || '',
      bodyBombCount: document.body.querySelectorAll('[id^="dsiling-mmd"]').length,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })

  assert.equal(chunkRequests.length, 1, `expected exactly 1 lazy chunk fetch, got ${chunkRequests.length}`)
  assert.deepEqual(summary.states, ['ready', 'ready', 'error', 'ready', 'ready'])
  assert.ok(summary.svgSizes[0].w > 200 && summary.svgSizes[0].h > 80, `unexpected flowchart svg size: ${JSON.stringify(summary.svgSizes[0])}`)
  assert.ok(summary.svgSizes[1].w > 150 && summary.svgSizes[1].h > 100, `unexpected sequence svg size: ${JSON.stringify(summary.svgSizes[1])}`)
  assert.ok(summary.svgSizes[3].w > 100 && summary.svgSizes[3].h > 100, `unexpected uaw svg size: ${JSON.stringify(summary.svgSizes[3])}`)
  assert.ok(summary.duplex.ratio >= 2.5, `expected ELK horizontal layout ratio >= 2.5, got ${summary.duplex.ratio}`)
  assert.ok(summary.duplex.stageOverflow <= 1, `expected wide duplex flowchart fitted inline by default, got overflow=${summary.duplex.stageOverflow}px`)
  assert.equal(summary.duplex.fitToggleVisible, true, 'expected inline 原大/适应 toggle visible on scaled-down diagram')
  assert.match(summary.duplex.status, /已缩放/)
  for (const c of summary.duplex.clusterRects) {
    assert.ok(c.labelOverflowPx <= 2, `cluster title clipped for "${c.title}": overflow=${c.labelOverflowPx}px`)
  }
  assert.match(summary.errorText, /已显示源码/)
  assert.equal(summary.bodyBombCount, 0, 'Mermaid must not leak temp error elements onto document.body')
  assert.ok(summary.docOverflow <= 1, `horizontal page overflow in desktop dark mode: ${summary.docOverflow}px`)

  if (shotsDir) {
    await page.screenshot({ path: join(shotsDir, 'mermaid-dark-desktop.png'), fullPage: true })
    await page.locator('.siling-mermaid-block').nth(4).screenshot({ path: join(shotsDir, 'mermaid-duplex-dark.png') })
  }

  // 3. Inline 原大/适应 toggle on wide duplex flowchart
  const duplexBlock = page.locator('.siling-mermaid-block').nth(4)
  await duplexBlock.locator('[data-mermaid-fit-toggle]').click()
  const actualInfo = await duplexBlock.evaluate((b) => {
    const stage = b.querySelector('.siling-mermaid-stage')
    return {
      fit: b.getAttribute('data-mermaid-fit'),
      overflow: stage ? stage.scrollWidth - stage.clientWidth : 0,
      btnText: b.querySelector('[data-mermaid-fit-toggle]')?.textContent,
    }
  })
  assert.equal(actualInfo.fit, 'actual')
  assert.ok(actualInfo.overflow > 200, `expected horizontal scroll in actual mode, got overflow=${actualInfo.overflow}`)
  assert.equal(actualInfo.btnText, '适应')
  await duplexBlock.locator('[data-mermaid-fit-toggle]').click()
  assert.equal(await duplexBlock.getAttribute('data-mermaid-fit'), 'fit')

  // 4. Toggle Source / Diagram on first flowchart
  const firstBlock = page.locator('.siling-mermaid-block').first()
  await firstBlock.locator('[data-mermaid-mode="source"]').click()
  assert.equal(await firstBlock.locator('.siling-mermaid-source').isVisible(), true)
  assert.equal(await firstBlock.locator('.siling-mermaid-stage').isVisible(), false)
  await firstBlock.locator('[data-mermaid-mode="diagram"]').click()
  assert.equal(await firstBlock.locator('.siling-mermaid-stage').isVisible(), true)
  assert.equal(await firstBlock.locator('.siling-mermaid-source').isVisible(), false)

  // 5. Open Zoom Lightbox on duplex diagram (starts fitted, unique SVG IDs, drag pan, zoom, Esc close + focus return)
  const expandBtn = duplexBlock.locator('[data-mermaid-expand]')
  await expandBtn.click()
  const lightbox = page.locator('[data-mermaid-lightbox]')
  await lightbox.waitFor({ state: 'visible' })
  const lbAudit = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('svg[id]')].map((s) => s.id)
    const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i)
    return {
      dupIds,
      bodyOverflow: document.body.style.overflow,
      scale: Number(document.querySelector('[data-mermaid-lightbox]')?.getAttribute('data-mermaid-lb-scale')),
    }
  })
  assert.deepEqual(lbAudit.dupIds, [], `expected unique SVG IDs between inline and lightbox, got duplicates: ${lbAudit.dupIds}`)
  assert.equal(lbAudit.bodyOverflow, 'hidden')
  const initialScale = lbAudit.scale
  assert.ok(initialScale < 1 && initialScale >= 0.2, `expected auto-fit scale for wide duplex flowchart, got ${initialScale}`)
  if (shotsDir) {
    await page.screenshot({ path: join(shotsDir, 'mermaid-dark-lightbox.png') })
  }
  await lightbox.locator('[data-mermaid-lb-zoom-in]').click()
  const zoomedInScale = Number(await lightbox.getAttribute('data-mermaid-lb-scale'))
  assert.ok(zoomedInScale > initialScale, `expected zoom in (${zoomedInScale}) > initial (${initialScale})`)
  await lightbox.locator('[data-mermaid-lb-reset]').click()
  assert.equal(await lightbox.getAttribute('data-mermaid-lb-scale'), '1')
  // Drag pan smoke check at 100% scale
  const stageBox = await lightbox.locator('.siling-mermaid-lightbox-stage').boundingBox()
  await page.mouse.move(stageBox.x + 200, stageBox.y + 200)
  await page.mouse.down()
  await page.mouse.move(stageBox.x + 80, stageBox.y + 140)
  await page.mouse.up()
  const pannedLeft = await lightbox.locator('.siling-mermaid-lightbox-stage').evaluate((el) => el.scrollLeft)
  assert.ok(pannedLeft > 0, `expected drag-to-pan to advance scrollLeft, got ${pannedLeft}`)
  await lightbox.locator('[data-mermaid-lb-fit]').click()
  assert.equal(Number(await lightbox.getAttribute('data-mermaid-lb-scale')), initialScale)
  await page.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'detached' })
  assert.equal(await page.evaluate(() => document.body.style.overflow), '', 'expected body overflow restored after Esc')
  const focusedBack = await page.evaluate(() => document.activeElement?.hasAttribute('data-mermaid-expand'))
  assert.equal(focusedBack, true, 'expected focus returned to expand button after Esc')

  // 6. Switch to Light mode live & verify automatic re-render
  const prevKey = await duplexBlock.getAttribute('data-mermaid-render-key')
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
  await page.waitForFunction(
    (oldKey) => {
      const els = [...document.querySelectorAll('.siling-mermaid-block')]
      const el = els[4]
      return el && el.getAttribute('data-mermaid-state') === 'ready' && el.getAttribute('data-mermaid-render-key') !== oldKey
    },
    prevKey,
    { timeout: 15000 },
  )
  await page.waitForTimeout(220)
  if (shotsDir) {
    await page.screenshot({ path: join(shotsDir, 'mermaid-light-desktop.png'), fullPage: true })
    await duplexBlock.screenshot({ path: join(shotsDir, 'mermaid-duplex-light.png') })
  }

  // 7. Narrow viewport (460px floating/quick-chat width) must not overflow document or inline stage
  await page.setViewportSize({ width: 460, height: 760 })
  await page.waitForTimeout(160)
  const narrowAudit = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll('.siling-mermaid-block')]
    const duplexStage = blocks[4]?.querySelector('.siling-mermaid-stage')
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      duplexStageOverflow: duplexStage ? duplexStage.scrollWidth - duplexStage.clientWidth : 0,
    }
  })
  assert.ok(narrowAudit.docOverflow <= 1, `horizontal page overflow at 460px: ${narrowAudit.docOverflow}px`)
  assert.ok(narrowAudit.duplexStageOverflow <= 1, `duplex inline stage overflow at 460px: ${narrowAudit.duplexStageOverflow}px`)

  assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join(' | ')}`)
  assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(' | ')}`)

  console.log('✔ mermaid-browser passed:', JSON.stringify({ chunkRequests: chunkRequests.length, summary, narrowAudit }))
} finally {
  await browser.close()
  server.close()
}
