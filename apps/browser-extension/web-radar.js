/**
 * Siling Full-Web Upstream Radar (v0.5.0)
 *
 * Lightweight Shadow DOM corner companion that:
 * 1. Silently queries local Siling Library on research papers (arXiv / alphaXiv / HF Papers /
 *    OpenReview / ACL / PDF) and GitHub repos (or all pages if enabled in extension settings).
 * 2. Surfaces a subtle dismissible corner badge when Library already has matching papers,
 *    reading notes, journal entries, or surveys ("过去的自己主动提醒").
 * 3. Offers 1-click "送进待读并解析" on academic paper / PDF pages not yet in Library,
 *    plus 1-click "问随心聊" and "入剪藏".
 */

;(function installSilingWebRadar() {
  if (window.__SILING_WEB_RADAR_INSTALLED__) return
  window.__SILING_WEB_RADAR_INSTALLED__ = true

  const HOST_ID = 'siling-web-radar-host'
  const AUTO_RADAR_HOSTS = new Set([
    'arxiv.org',
    'alphaxiv.org',
    'ar5iv.labs.arxiv.org',
    'openreview.net',
    'aclanthology.org',
    'proceedings.neurips.cc',
    'proceedings.mlr.press',
    'openaccess.thecvf.com',
    'github.com',
  ])

  let lastCheckedUrl = ''
  let dismissedUrl = ''
  let hostEl = null
  let shadowRoot = null
  let currentLookup = null
  let drawerOpen = false
  let busyState = ''
  let statusBanner = null // { kind: 'ok'|'err', text: string }

  function currentHost() {
    return (window.location.hostname || '').toLowerCase().replace(/^www\./, '')
  }

  function isHighSignalPage() {
    const host = currentHost()
    const path = (window.location.pathname || '').toLowerCase()
    if (host === 'huggingface.co') return path.startsWith('/papers/')
    if (host === 'github.com') {
      const extractor = window.__SILING_WEB_EXTRACTOR__
      return Boolean(extractor && extractor.extractGitHubRepo(window.location.href))
    }
    if (AUTO_RADAR_HOSTS.has(host)) return true
    if (path.endsWith('.pdf') || document.contentType === 'application/pdf') return true
    const hasCitationPdf = Boolean(document.querySelector('meta[name="citation_pdf_url"]'))
    return hasCitationPdf
  }

  function sendRuntime(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message })
            return
          }
          resolve(resp || { ok: false })
        })
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : String(err) })
      }
    })
  }

  function removeWidget() {
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl)
    }
    hostEl = null
    shadowRoot = null
    drawerOpen = false
    busyState = ''
    statusBanner = null
  }

  function ensureShadowHost() {
    if (hostEl && shadowRoot && document.documentElement.contains(hostEl)) {
      return shadowRoot
    }
    removeWidget()
    hostEl = document.createElement('div')
    hostEl.id = HOST_ID
    hostEl.className = 'siling-web-radar-host'
    hostEl.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483640;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;'
    shadowRoot = hostEl.attachShadow({ mode: 'open' })
    document.documentElement.appendChild(hostEl)
    return shadowRoot
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function renderWidget() {
    if (!currentLookup || dismissedUrl === window.location.href) {
      removeWidget()
      return
    }
    const matched = Boolean(currentLookup.matched && Array.isArray(currentLookup.matches) && currentLookup.matches.length > 0)
    const canIngest = Boolean(currentLookup.canIngestPaper && !currentLookup.alreadyInLibrary)
    if (!matched && !canIngest) {
      removeWidget()
      return
    }

    const root = ensureShadowHost()
    const pillTone = matched ? 'is-matched' : 'is-ingest'
    const pillText = matched
      ? `Siling · ${currentLookup.summaryBadge || '馆藏已有'}`
      : busyState === 'ingest'
        ? 'Siling · 正在下载并解析…'
        : 'Siling · 送进待读并解析'

    const matchesHtml = matched
      ? currentLookup.matches
          .slice(0, 4)
          .map((m, idx) => {
            const age = m.relativeAge ? `<span>${escapeHtml(m.relativeAge)}</span>` : ''
            const markers =
              Array.isArray(m.markers) && m.markers.length
                ? `<span class="sr-chip is-accent">${escapeHtml(m.markers.join(' · '))}</span>`
                : ''
            const excerpt = m.excerpt ? `<div class="sr-excerpt">${escapeHtml(m.excerpt)}</div>` : ''
            return `
              <div class="sr-match">
                <div class="sr-match-head">
                  <span class="sr-chip">${escapeHtml(m.status || '库内记录')}</span>
                  ${markers}
                  ${age}
                </div>
                <div class="sr-match-title">${escapeHtml(m.title || '')}</div>
                ${excerpt}
                <div class="sr-match-actions">
                  <button type="button" class="sr-link-btn" data-open-idx="${idx}">在 Siling 打开 ↗</button>
                </div>
              </div>
            `
          })
          .join('')
      : `<div class="sr-empty-note">当前论文尚未收录到你的本地 Library；点击下方即可下载 PDF、入库解析并加入待读清单。</div>`

    const bannerHtml = statusBanner
      ? `<div class="sr-banner is-${statusBanner.kind}">${escapeHtml(statusBanner.text)}</div>`
      : ''

    root.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; }
        .sr-wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .sr-pill {
          display: inline-flex; align-items: center; gap: 7px;
          height: 34px; padding: 0 10px 0 12px; border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.22);
          background: rgba(20, 23, 30, 0.88); color: #f8fafc;
          backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
          box-shadow: 0 8px 24px rgba(0,0,0,0.28);
          font-size: 12px; font-weight: 600; cursor: pointer;
          transition: transform 0.14s ease, border-color 0.14s ease, background 0.14s ease;
        }
        .sr-pill:hover { transform: translateY(-1px); border-color: rgba(224,36,36,0.65); }
        .sr-pill.is-matched .sr-dot { background: #22c55e; box-shadow: 0 0 0 3px rgba(34,197,94,0.22); }
        .sr-pill.is-ingest .sr-dot { background: #e02424; box-shadow: 0 0 0 3px rgba(224,36,36,0.22); }
        .sr-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; }
        .sr-pill-label { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .sr-dismiss {
          border: none; background: transparent; color: rgba(248,250,252,0.62);
          width: 20px; height: 20px; border-radius: 999px; cursor: pointer;
          display: inline-flex; align-items: center; justify-content: center; font-size: 12px; padding: 0;
        }
        .sr-dismiss:hover { background: rgba(255,255,255,0.14); color: #fff; }
        .sr-card {
          width: 330px; max-height: 440px; overflow-y: auto;
          border-radius: 14px; padding: 12px;
          border: 1px solid rgba(255,255,255,0.18);
          background: rgba(20, 23, 30, 0.94); color: #f1f5f9;
          backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
          box-shadow: 0 14px 36px rgba(0,0,0,0.38);
          display: flex; flex-direction: column; gap: 9px;
        }
        .sr-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .sr-card-title { font-size: 13px; font-weight: 700; color: #fff; display: flex; align-items: center; gap: 6px; }
        .sr-match {
          padding: 9px 10px; border-radius: 10px;
          background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.09);
          display: flex; flex-direction: column; gap: 5px;
        }
        .sr-match-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: #94a3b8; }
        .sr-chip {
          padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600;
          background: rgba(34,197,94,0.16); color: #86efac;
        }
        .sr-chip.is-accent { background: rgba(224,36,36,0.22); color: #fca5a5; }
        .sr-match-title { font-size: 12.5px; font-weight: 600; color: #f8fafc; line-height: 1.38; }
        .sr-excerpt { font-size: 11.5px; color: #cbd5e1; line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
        .sr-match-actions { display: flex; justify-content: flex-end; margin-top: 2px; }
        .sr-link-btn {
          border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.08);
          color: #f8fafc; border-radius: 7px; padding: 4px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer;
        }
        .sr-link-btn:hover { border-color: #e02424; background: rgba(224,36,36,0.22); }
        .sr-empty-note { font-size: 12px; color: #cbd5e1; line-height: 1.5; }
        .sr-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
        .sr-btn {
          height: 32px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.16);
          background: rgba(255,255,255,0.08); color: #f8fafc;
          font-size: 12px; font-weight: 600; cursor: pointer; padding: 0 10px;
          transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
        }
        .sr-btn:hover:not(:disabled) { background: rgba(255,255,255,0.15); border-color: rgba(255,255,255,0.34); }
        .sr-btn:disabled { opacity: 0.5; cursor: wait; }
        .sr-btn.is-primary { background: #e02424; border-color: #e02424; color: #fff; grid-column: 1 / -1; }
        .sr-btn.is-primary:hover:not(:disabled) { background: #c81e1e; }
        .sr-banner {
          font-size: 11.5px; padding: 6px 8px; border-radius: 8px; line-height: 1.4;
        }
        .sr-banner.is-ok { background: rgba(34,197,94,0.16); color: #86efac; }
        .sr-banner.is-err { background: rgba(224,36,36,0.2); color: #fca5a5; }
      </style>
      <div class="sr-wrap">
        ${
          drawerOpen
            ? `<div class="sr-card" role="dialog" aria-label="Siling 馆藏提醒与上游操作">
                <div class="sr-card-head">
                  <div class="sr-card-title">✦ Siling · 网页上游伴随</div>
                  <button type="button" class="sr-dismiss" data-action="collapse" title="收起">✕</button>
                </div>
                ${matchesHtml}
                ${bannerHtml}
                <div class="sr-actions">
                  ${
                    canIngest
                      ? `<button type="button" class="sr-btn is-primary" data-action="ingest" ${busyState ? 'disabled' : ''}>
                          ${busyState === 'ingest' ? '正在下载并解析 PDF…' : '📚 送进待读并自动解析'}
                        </button>`
                      : ''
                  }
                  <button type="button" class="sr-btn" data-action="quick-chat" ${busyState ? 'disabled' : ''}>
                    ${busyState === 'quick-chat' ? '正在发送…' : '✦ 问随心聊'}
                  </button>
                  <button type="button" class="sr-btn" data-action="clip" ${busyState ? 'disabled' : ''}>
                    ${busyState === 'clip' ? '正在入篮…' : '📥 收入剪藏'}
                  </button>
                </div>
              </div>`
            : ''
        }
        <div class="sr-pill ${pillTone}" role="button" tabindex="0" data-action="toggle-pill">
          <span class="sr-dot"></span>
          <span class="sr-pill-label">${escapeHtml(pillText)}</span>
          <button type="button" class="sr-dismiss" data-action="dismiss" title="在本页隐藏">✕</button>
        </div>
      </div>
    `

    const togglePill = root.querySelector('[data-action="toggle-pill"]')
    if (togglePill) {
      togglePill.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-action="dismiss"]')) return
        if (!matched && canIngest && !drawerOpen) {
          drawerOpen = true
          renderWidget()
          return
        }
        drawerOpen = !drawerOpen
        renderWidget()
      })
    }

    const dismissBtn = root.querySelector('[data-action="dismiss"]')
    if (dismissBtn) {
      dismissBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        dismissedUrl = window.location.href
        removeWidget()
      })
    }

    const collapseBtn = root.querySelector('[data-action="collapse"]')
    if (collapseBtn) {
      collapseBtn.addEventListener('click', () => {
        drawerOpen = false
        renderWidget()
      })
    }

    for (const btn of root.querySelectorAll('[data-open-idx]')) {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-open-idx'))
        const match = currentLookup && currentLookup.matches && currentLookup.matches[idx]
        if (!match) return
        await sendRuntime({
          type: 'SILING_WEB_OPEN_WORKSPACE',
          hash: match.openHash || '#workspace=library',
        })
      })
    }

    const ingestBtn = root.querySelector('[data-action="ingest"]')
    if (ingestBtn) {
      ingestBtn.addEventListener('click', async () => {
        busyState = 'ingest'
        statusBanner = null
        renderWidget()
        const ext = window.__SILING_WEB_EXTRACTOR__
        const page = ext ? ext.extractPagePayload({ mode: 'article' }) : { url: window.location.href, title: document.title }
        const res = await sendRuntime({
          type: 'SILING_WEB_INGEST_PAPER',
          payload: {
            url: page.url,
            pdfUrl: page.pdfUrl || '',
            arxivId: page.arxivId || '',
            doi: page.doi || '',
            title: page.title || '',
            authors: page.authors || [],
            abstract: page.abstract || '',
            process: true,
            addToQueue: true,
          },
        })
        busyState = ''
        if (res && res.ok) {
          const msgParts = []
          if (res.downloaded) msgParts.push(res.processed ? 'PDF 已下载并解析' : 'PDF 已入库')
          if (res.queued) msgParts.push('已加入待读清单')
          statusBanner = {
            kind: 'ok',
            text: `✓ ${msgParts.join('，') || '已收录'}${res.warning ? `（${res.warning}）` : ''}`,
          }
          // Refresh lookup so the badge immediately upgrades to "馆藏已有"
          await runRadarLookup(true)
          drawerOpen = true
          renderWidget()
        } else {
          statusBanner = { kind: 'err', text: (res && res.error) || '入库失败，请检查 Siling 连接' }
          renderWidget()
        }
      })
    }

    const chatBtn = root.querySelector('[data-action="quick-chat"]')
    if (chatBtn) {
      chatBtn.addEventListener('click', async () => {
        busyState = 'quick-chat'
        statusBanner = null
        renderWidget()
        const ext = window.__SILING_WEB_EXTRACTOR__
        const page = ext ? ext.extractPagePayload({ mode: 'auto' }) : { url: window.location.href, title: document.title, text: '' }
        const res = await sendRuntime({
          type: 'SILING_WEB_QUICK_CHAT',
          payload: page,
        })
        busyState = ''
        statusBanner = res && res.ok
          ? { kind: 'ok', text: res.mode === 'native' ? '✓ 已发送到桌面「随心聊」浮窗' : '✓ 已在浏览器打开「随心聊」' }
          : { kind: 'err', text: (res && res.error) || '发送失败' }
        renderWidget()
      })
    }

    const clipBtn = root.querySelector('[data-action="clip"]')
    if (clipBtn) {
      clipBtn.addEventListener('click', async () => {
        busyState = 'clip'
        statusBanner = null
        renderWidget()
        const ext = window.__SILING_WEB_EXTRACTOR__
        const page = ext ? ext.extractPagePayload({ mode: 'auto' }) : { url: window.location.href, title: document.title, text: '' }
        const res = await sendRuntime({
          type: 'SILING_WEB_CLIP',
          payload: page,
        })
        busyState = ''
        statusBanner = res && res.ok
          ? { kind: 'ok', text: `✓ 已收入随手剪藏（当前 #${res.count ?? ''}）` }
          : { kind: 'err', text: (res && res.error) || '收入剪藏失败' }
        renderWidget()
      })
    }
  }

  async function runRadarLookup(force = false) {
    const url = window.location.href || ''
    if (!/^https?:\/\//i.test(url)) return
    if (!force && url === lastCheckedUrl) return
    if (dismissedUrl === url && !force) return

    const cfg = await sendRuntime({ type: 'UAW_GET_CONFIG' })
    if (!cfg || !cfg.ok || !cfg.token) return
    if (cfg.radarAutoBadge === false) {
      removeWidget()
      return
    }
    const shouldCheck = Boolean(cfg.radarAllSites) || isHighSignalPage()
    if (!shouldCheck) {
      lastCheckedUrl = url
      removeWidget()
      return
    }

    lastCheckedUrl = url
    const ext = window.__SILING_WEB_EXTRACTOR__
    const meta = ext ? ext.detectPaperMetadata() : {}
    const res = await sendRuntime({
      type: 'SILING_WEB_LOOKUP',
      force,
      payload: {
        url,
        title: meta.citationTitle || document.title || '',
        arxivId: meta.arxivId || '',
        doi: meta.doi || '',
        pdfUrl: meta.pdfUrl || '',
      },
    })
    if (!res || !res.ok) return
    currentLookup = res
    renderWidget()
  }

  // Handle SPA route transitions (e.g., GitHub / Hugging Face client-side navigation)
  let spaTimer = null
  const scheduleCheck = () => {
    if (window.location.href === lastCheckedUrl) return
    clearTimeout(spaTimer)
    spaTimer = setTimeout(() => {
      dismissedUrl = ''
      drawerOpen = false
      statusBanner = null
      void runRadarLookup(false)
    }, 550)
  }

  const origPush = history.pushState
  history.pushState = function (...args) {
    const r = origPush.apply(this, args)
    scheduleCheck()
    return r
  }
  const origReplace = history.replaceState
  history.replaceState = function (...args) {
    const r = origReplace.apply(this, args)
    scheduleCheck()
    return r
  }
  window.addEventListener('popstate', scheduleCheck)
  window.addEventListener('siling:radar-refresh', () => {
    dismissedUrl = ''
    void runRadarLookup(true)
  })

  // Kick off once idle
  setTimeout(() => {
    void runRadarLookup(false)
  }, 350)
})()
