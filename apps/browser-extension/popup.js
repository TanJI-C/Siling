/**
 * Siling Full-Web Upstream Companion & ChatGPT Bridge — Popup Controller (v0.5.0)
 */

const CHATGPT_URL_RE = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i
const HTTP_URL_RE = /^https?:\/\//i
const LOCAL_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i

const els = {
  statusPill: document.getElementById('status-pill'),
  // Full-web upstream controls
  webCard: document.getElementById('web-upstream-card'),
  webPageKind: document.getElementById('web-page-kind'),
  webPageTitle: document.getElementById('web-page-title'),
  webLookupBox: document.getElementById('web-lookup-box'),
  webScopeRow: document.getElementById('web-scope-row'),
  scopeSelection: document.getElementById('scope-selection'),
  scopeArticle: document.getElementById('scope-article'),
  btnWebChat: document.getElementById('btn-web-chat'),
  btnWebClip: document.getElementById('btn-web-clip'),
  btnWebIngest: document.getElementById('btn-web-ingest'),
  webFeedback: document.getElementById('web-feedback'),
  chkRadarAuto: document.getElementById('chk-radar-auto'),
  chkRadarAll: document.getElementById('chk-radar-all'),
  // ChatGPT bridge controls
  chatgptCard: document.getElementById('chatgpt-card'),
  bridgeBanner: document.getElementById('bridge-banner'),
  bridgeBannerText: document.getElementById('bridge-banner-text'),
  tabHint: document.getElementById('tab-hint'),
  btnSync: document.getElementById('btn-sync'),
  btnSyncOpen: document.getElementById('btn-sync-open'),
  actionFeedback: document.getElementById('action-feedback'),
  lastSyncCard: document.getElementById('last-sync-card'),
  lastSyncTitle: document.getElementById('last-sync-title'),
  lastSyncCount: document.getElementById('last-sync-count'),
  lastSyncTime: document.getElementById('last-sync-time'),
  healthMeta: document.getElementById('health-meta'),
  // Connection config
  configDetails: document.getElementById('config-details'),
  inputJson: document.getElementById('input-json'),
  inputBridgeUrl: document.getElementById('input-bridge-url'),
  inputToken: document.getElementById('input-token'),
  inputWorkspaceUrl: document.getElementById('input-workspace-url'),
  btnToggleToken: document.getElementById('btn-toggle-token'),
  btnSaveTest: document.getElementById('btn-save-test'),
  configFeedback: document.getElementById('config-feedback'),
}

let activeTab = null
let activeChatGptTab = null
let activePageInfo = null
let selectedScope = 'auto' // 'selection' | 'article' | 'auto'

function sendRuntimeMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
        return
      }
      resolve(response)
    })
  })
}

function sendTabMessage(tabId, payload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
        return
      }
      resolve(response)
    })
  })
}

async function injectScripts(tabId, files) {
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return false
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files })
    return true
  } catch {
    return false
  }
}

async function extractChatFromTab(tabId) {
  let extracted = null
  let firstError = null
  try {
    extracted = await sendTabMessage(tabId, { type: 'UAW_EXTRACT_CHAT' })
  } catch (err) {
    firstError = err
  }
  const needsFreshInject =
    !extracted ||
    !extracted.ok ||
    !extracted.conversation ||
    (!extracted.diagnostics && (!extracted.conversation.messages || extracted.conversation.messages.length === 0))
  if (needsFreshInject) {
    const injected = await injectScripts(tabId, ['content.js', 'web-controls.js'])
    if (injected) {
      try {
        extracted = await sendTabMessage(tabId, { type: 'UAW_EXTRACT_CHAT' })
        firstError = null
      } catch (retryErr) {
        firstError = retryErr
      }
    }
  }
  if (firstError) throw firstError
  return extracted
}

async function extractWebPageFromTab(tabId, mode = 'auto') {
  try {
    const res = await sendTabMessage(tabId, { type: 'SILING_EXTRACT_PAGE', mode })
    if (res && res.ok) return res
  } catch {
    // try lazy injection
  }
  const injected = await injectScripts(tabId, ['web-extractor.js', 'web-radar.js'])
  if (injected) {
    try {
      const retry = await sendTabMessage(tabId, { type: 'SILING_EXTRACT_PAGE', mode })
      if (retry && retry.ok) return retry
    } catch {
      // ignore
    }
  }
  if (activeTab && HTTP_URL_RE.test(activeTab.url || '')) {
    const url = activeTab.url || ''
    const isPdf = /\.pdf(?:[?#]|$)/i.test(url) || /arxiv\.org\/(?:abs|pdf|html)\//i.test(url)
    return {
      ok: true,
      url,
      title: activeTab.title || url,
      text: `${activeTab.title || ''}\n${url}`.trim(),
      html: '',
      hasSelection: false,
      selectionLength: 0,
      isPaperPage: isPdf,
      pdfUrl: /\.pdf(?:[?#]|$)/i.test(url) ? url : '',
      mode: 'fallback',
    }
  }
  return null
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function setStatus(state, text) {
  els.statusPill.className = `uaw-status-pill is-${state}`
  els.statusPill.textContent = text
}

function showFeedback(targetEl, text, kind = 'ok') {
  if (!text) {
    targetEl.hidden = true
    targetEl.textContent = ''
    return
  }
  targetEl.hidden = false
  targetEl.className = `uaw-feedback is-${kind}`
  targetEl.textContent = text
}

function renderBridgeStatus(status) {
  if (!status || !status.ok) {
    els.bridgeBanner.className = 'uaw-bridge-banner is-err'
    els.bridgeBannerText.textContent = '双向桥接未就绪 · 请先配置并测试本地 Bridge'
    return
  }
  const count = Number(status.openTabCount) || 0
  if (status.connected && count > 0) {
    els.bridgeBanner.className = 'uaw-bridge-banner is-ready'
    els.bridgeBannerText.textContent = status.activeCommandId
      ? `双向桥接生成中 · ${count} 个 ChatGPT 标签页`
      : `双向桥接已就绪 · ${count} 个 ChatGPT 标签页`
  } else if (status.connected) {
    els.bridgeBanner.className = 'uaw-bridge-banner is-warn'
    els.bridgeBannerText.textContent = '桥接在线 · 打开 chatgpt.com 标签页即可双向对话'
  } else if (status.polling) {
    els.bridgeBanner.className = 'uaw-bridge-banner is-warn'
    els.bridgeBannerText.textContent = status.lastError || '正在重连本地 Siling Bridge…'
  } else {
    els.bridgeBanner.className = 'uaw-bridge-banner is-err'
    els.bridgeBannerText.textContent = status.lastError || '桥接未连接 · 请填写 Token 并测试连接'
  }
}

async function refreshBridgeStatus() {
  try {
    const status = await sendRuntimeMessage({ type: 'UAW_GET_STATUS' })
    renderBridgeStatus(status)
    return status
  } catch {
    renderBridgeStatus(null)
    return null
  }
}

function formatSyncTime(isoString) {
  if (!isoString) return ''
  try {
    const dt = new Date(isoString)
    if (Number.isNaN(dt.getTime())) return isoString
    return dt.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return isoString
  }
}

function renderLastSync(lastSync) {
  if (!lastSync || !lastSync.title) {
    els.lastSyncCard.hidden = true
    return
  }
  els.lastSyncCard.hidden = false
  els.lastSyncTitle.textContent = lastSync.title
  els.lastSyncTitle.title = lastSync.title
  els.lastSyncCount.textContent = `${lastSync.messageCount || 0} 条消息`
  els.lastSyncTime.textContent = `同步时间：${formatSyncTime(lastSync.syncedAt)}`
}

function renderLookupResult(lookup) {
  if (!lookup || !lookup.ok) {
    els.webLookupBox.hidden = true
    els.webLookupBox.innerHTML = ''
    return
  }

  if (lookup.canIngestPaper) {
    els.btnWebIngest.hidden = false
    els.btnWebIngest.disabled = false
    els.btnWebIngest.textContent = lookup.alreadyInLibrary
      ? '📚 重新下载 / 更新解析到 Library'
      : '📚 送进待读并自动解析 PDF'
  } else {
    els.btnWebIngest.hidden = true
  }

  if (lookup.matched && Array.isArray(lookup.matches) && lookup.matches.length > 0) {
    els.webLookupBox.hidden = false
    els.webLookupBox.className = 'uaw-lookup-box is-matched'
    const rows = lookup.matches
      .slice(0, 3)
      .map(
        (m, idx) => `
          <div class="uaw-lookup-row">
            <div class="uaw-lookup-main">
              <div class="uaw-lookup-meta">
                <span class="uaw-lookup-tag">${escapeHtml(m.status || '库内已有')}</span>
                ${m.relativeAge ? `<span>${escapeHtml(m.relativeAge)}</span>` : ''}
                ${Array.isArray(m.markers) && m.markers.length ? `<span class="uaw-lookup-marker">${escapeHtml(m.markers.join(' · '))}</span>` : ''}
              </div>
              <div class="uaw-lookup-title">${escapeHtml(m.title || '')}</div>
              ${m.excerpt ? `<div class="uaw-lookup-excerpt">${escapeHtml(m.excerpt)}</div>` : ''}
            </div>
            <button type="button" class="uaw-open-btn" data-open-match="${idx}">打开 ↗</button>
          </div>
        `,
      )
      .join('')
    els.webLookupBox.innerHTML = `
      <div class="uaw-lookup-head">✦ 馆藏记忆提醒 · ${escapeHtml(lookup.summaryBadge || '库内已有匹配')}</div>
      ${rows}
    `
    for (const btn of els.webLookupBox.querySelectorAll('[data-open-match]')) {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-open-match'))
        const match = lookup.matches[idx]
        if (!match) return
        await sendRuntimeMessage({
          type: 'SILING_WEB_OPEN_WORKSPACE',
          hash: match.openHash || '#workspace=library',
        })
      })
    }
  } else if (lookup.canIngestPaper) {
    els.webLookupBox.hidden = false
    els.webLookupBox.className = 'uaw-lookup-box is-paper'
    els.webLookupBox.innerHTML = `<div class="uaw-lookup-head">检测到论文 / PDF 页面（尚未入库）</div>`
  } else {
    els.webLookupBox.hidden = true
    els.webLookupBox.innerHTML = ''
  }
}

function updateScopeUI() {
  if (!activePageInfo || !activePageInfo.hasSelection) {
    els.webScopeRow.hidden = true
    selectedScope = 'article'
    return
  }
  els.webScopeRow.hidden = false
  if (selectedScope === 'auto') selectedScope = 'selection'
  els.scopeSelection.textContent = `当前划词 (${activePageInfo.selectionLength} 字)`
  els.scopeSelection.classList.toggle('is-active', selectedScope === 'selection')
  els.scopeArticle.classList.toggle('is-active', selectedScope === 'article')
}

async function detectActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const tab = tabs && tabs[0]
    activeTab = tab || null
    const url = (tab && tab.url) || ''

    // ChatGPT card state
    if (tab && CHATGPT_URL_RE.test(url)) {
      activeChatGptTab = tab
      const cleanTitle = String(tab.title || 'ChatGPT 对话').replace(/\s*(?:\||-|—)\s*ChatGPT\s*$/i, '').trim()
      els.tabHint.textContent = `当前对话：${cleanTitle || 'ChatGPT 网页'}`
      els.tabHint.className = 'uaw-tab-hint is-ready'
      els.btnSync.disabled = false
      els.btnSyncOpen.disabled = false
    } else {
      activeChatGptTab = null
      els.tabHint.textContent = '在 chatgpt.com 对话页可手动同步；双向收发在后台自动保持在线。'
      els.tabHint.className = 'uaw-tab-hint'
      els.btnSync.disabled = true
      els.btnSyncOpen.disabled = true
    }

    // Full-web upstream card state
    if (!tab || !HTTP_URL_RE.test(url) || LOCAL_URL_RE.test(url)) {
      activePageInfo = null
      els.webPageKind.textContent = '非普通网页'
      els.webPageKind.className = 'uaw-badge is-muted'
      els.webPageTitle.textContent = LOCAL_URL_RE.test(url)
        ? '当前正在浏览本地 Siling 工作台'
        : '请切换到任意网页（arXiv / GitHub / 技术文章等）使用全网页伴随'
      els.btnWebChat.disabled = true
      els.btnWebClip.disabled = true
      els.btnWebIngest.hidden = true
      els.webScopeRow.hidden = true
      return
    }

    activePageInfo = await extractWebPageFromTab(tab.id, 'auto')
    const kindText = activePageInfo?.isPaperPage
      ? '论文 / PDF'
      : activePageInfo?.githubRepo
        ? 'GitHub 仓库'
        : '普通网页'
    els.webPageKind.textContent = kindText
    els.webPageKind.className = 'uaw-badge' + (activePageInfo?.isPaperPage ? ' is-accent' : '')
    els.webPageTitle.textContent = activePageInfo?.title || tab.title || url
    els.webPageTitle.title = url
    els.btnWebChat.disabled = false
    els.btnWebClip.disabled = false
    if (activePageInfo?.isPaperPage) {
      els.btnWebIngest.hidden = false
      els.btnWebIngest.disabled = false
    }
    updateScopeUI()
  } catch (err) {
    activeChatGptTab = null
    activePageInfo = null
    els.webPageTitle.textContent = `无法读取当前标签页：${err.message}`
  }
}

async function runWebLookup(force = false) {
  if (!activePageInfo || !activePageInfo.url) return
  try {
    const res = await sendRuntimeMessage({
      type: 'SILING_WEB_LOOKUP',
      force,
      payload: {
        url: activePageInfo.url,
        title: activePageInfo.title || '',
        arxivId: activePageInfo.arxivId || '',
        doi: activePageInfo.doi || '',
        pdfUrl: activePageInfo.pdfUrl || '',
      },
    })
    renderLookupResult(res)
  } catch {
    // non-fatal
  }
}

async function handleWebAction(kind) {
  if (!activeTab || !activeTab.id) return
  showFeedback(els.webFeedback, '')
  const mode = selectedScope === 'selection' ? 'selection' : 'article'

  if (kind === 'ingest') {
    els.btnWebIngest.disabled = true
    const orig = els.btnWebIngest.textContent
    els.btnWebIngest.textContent = '正在下载 PDF、入库并解析…'
    try {
      const fresh = (await extractWebPageFromTab(activeTab.id, 'article')) || activePageInfo || {}
      const res = await sendRuntimeMessage({
        type: 'SILING_WEB_INGEST_PAPER',
        payload: {
          url: fresh.url || activeTab.url || '',
          pdfUrl: fresh.pdfUrl || '',
          arxivId: fresh.arxivId || '',
          doi: fresh.doi || '',
          title: fresh.title || activeTab.title || '',
          authors: fresh.authors || [],
          abstract: fresh.abstract || '',
          process: true,
          addToQueue: true,
        },
      })
      if (!res || !res.ok) {
        throw new Error((res && res.error) || '入库失败')
      }
      const parts = []
      if (res.downloaded) parts.push(res.processed ? 'PDF 已下载并完成解析' : 'PDF 已入库')
      if (res.queued) parts.push('已加入待读清单')
      showFeedback(
        els.webFeedback,
        `✓ ${parts.join('，') || '已完成'}${res.warning ? `（${res.warning}）` : ''}`,
        'ok',
      )
      await runWebLookup(true)
      try {
        await sendTabMessage(activeTab.id, { type: 'SILING_RADAR_REFRESH' })
      } catch {
        // ignore
      }
    } catch (err) {
      showFeedback(els.webFeedback, err.message || '入库失败', 'err')
    } finally {
      els.btnWebIngest.textContent = orig
      els.btnWebIngest.disabled = false
    }
    return
  }

  const btn = kind === 'chat' ? els.btnWebChat : els.btnWebClip
  const origLabel = btn.textContent
  btn.disabled = true
  btn.textContent = kind === 'chat' ? '正在打开随心聊…' : '正在收入剪藏…'
  try {
    const fresh = (await extractWebPageFromTab(activeTab.id, mode)) || activePageInfo
    if (!fresh) throw new Error('无法提取当前网页内容')
    if (kind === 'chat') {
      const res = await sendRuntimeMessage({
        type: 'SILING_WEB_QUICK_CHAT',
        payload: fresh,
      })
      if (!res || !res.ok) throw new Error((res && res.error) || '发送到随心聊失败')
      showFeedback(
        els.webFeedback,
        res.mode === 'native' ? '✓ 已带上下文打开桌面「随心聊」浮窗' : '✓ 已在新标签页打开「随心聊」',
        'ok',
      )
    } else {
      const res = await sendRuntimeMessage({
        type: 'SILING_WEB_CLIP',
        payload: fresh,
      })
      if (!res || !res.ok) throw new Error((res && res.error) || '收入随手剪藏失败')
      showFeedback(els.webFeedback, `✓ 已收入随手剪藏（当前 #${res.count ?? ''}）`, 'ok')
    }
  } catch (err) {
    showFeedback(els.webFeedback, err.message || '操作失败', 'err')
  } finally {
    btn.textContent = origLabel
    btn.disabled = false
  }
}

async function runConnectionTest(configOverride = null) {
  setStatus('idle', '检测中')
  els.healthMeta.textContent = ''
  try {
    const res = await sendRuntimeMessage({
      type: 'UAW_TEST_CONNECTION',
      config: configOverride,
    })
    if (res && res.ok) {
      setStatus('ok', '已连接')
      const count =
        res.health && typeof res.health.chatgptSyncedCount === 'number'
          ? res.health.chatgptSyncedCount
          : null
      els.healthMeta.textContent = count !== null ? `已同步 ${count} 个会话` : 'Bridge 在线'
      els.configDetails.open = false
      await refreshBridgeStatus()
      await runWebLookup(false)
      return { ok: true, res }
    }
    setStatus('err', '未连接')
    els.configDetails.open = true
    await refreshBridgeStatus()
    return { ok: false, error: (res && res.error) || '连接失败' }
  } catch (err) {
    setStatus('err', '未连接')
    els.configDetails.open = true
    await refreshBridgeStatus()
    return { ok: false, error: err.message }
  }
}

function tryApplyJsonConfig(rawText) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed || !trimmed.startsWith('{')) return false
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object') return false
    let updated = false
    if (typeof parsed.bridgeUrl === 'string' && parsed.bridgeUrl.trim()) {
      els.inputBridgeUrl.value = parsed.bridgeUrl.trim()
      updated = true
    } else if (typeof parsed.url === 'string' && parsed.url.trim()) {
      els.inputBridgeUrl.value = parsed.url.trim()
      updated = true
    }
    if (typeof parsed.token === 'string' && parsed.token.trim()) {
      els.inputToken.value = parsed.token.trim()
      updated = true
    }
    if (typeof parsed.workspaceUrl === 'string' && parsed.workspaceUrl.trim()) {
      els.inputWorkspaceUrl.value = parsed.workspaceUrl.trim()
      updated = true
    }
    if (updated) {
      showFeedback(els.configFeedback, '已自动解析 JSON 配置，请点击「保存并测试连接」', 'ok')
    }
    return updated
  } catch {
    return false
  }
}

async function handleSync(openWorkspace) {
  if (!activeChatGptTab || !activeChatGptTab.id) return
  showFeedback(els.actionFeedback, '')
  els.btnSync.disabled = true
  els.btnSyncOpen.disabled = true
  const originalLabel = openWorkspace ? '同步并打开 Agent 工作台' : '同步当前 ChatGPT 对话'
  const activeBtn = openWorkspace ? els.btnSyncOpen : els.btnSync
  activeBtn.textContent = '正在提取并同步…'

  try {
    const extracted = await extractChatFromTab(activeChatGptTab.id)
    if (!extracted || !extracted.ok || !extracted.conversation) {
      throw new Error((extracted && extracted.error) || '页面内容脚本未响应，请刷新 ChatGPT 页面后重试')
    }
    const conversation = extracted.conversation
    if (!Array.isArray(conversation.messages) || conversation.messages.length === 0) {
      throw new Error('当前页面未检测到可同步的对话消息，请确认已打开具体对话内容后重试。')
    }
    const synced = await sendRuntimeMessage({
      type: 'UAW_SYNC_CONVERSATION',
      conversation,
      openWorkspace,
    })
    if (!synced || !synced.ok) {
      throw new Error((synced && synced.error) || '同步到本地 UAW Bridge 失败')
    }
    renderLastSync(synced.lastSync)
    setStatus('ok', '已连接')
    showFeedback(
      els.actionFeedback,
      `✓ 已同步「${conversation.title}」（${conversation.messages.length} 条消息）`,
      'ok',
    )
    await refreshBridgeStatus()
  } catch (err) {
    showFeedback(els.actionFeedback, (err && err.message) || String(err), 'err')
  } finally {
    activeBtn.textContent = originalLabel
    els.btnSync.disabled = !activeChatGptTab
    els.btnSyncOpen.disabled = !activeChatGptTab
  }
}

async function handleSaveAndTest() {
  showFeedback(els.configFeedback, '')
  if (els.inputJson.value.trim()) {
    tryApplyJsonConfig(els.inputJson.value)
  }
  const config = {
    bridgeUrl: els.inputBridgeUrl.value.trim(),
    token: els.inputToken.value.trim(),
    workspaceUrl: els.inputWorkspaceUrl.value.trim(),
    radarAutoBadge: els.chkRadarAuto.checked,
    radarAllSites: els.chkRadarAll.checked,
  }
  els.btnSaveTest.disabled = true
  els.btnSaveTest.textContent = '保存并测试中…'
  try {
    const saved = await sendRuntimeMessage({ type: 'UAW_SAVE_CONFIG', config })
    if (!saved || !saved.ok) throw new Error((saved && saved.error) || '保存配置失败')
    els.inputBridgeUrl.value = saved.bridgeUrl
    els.inputToken.value = saved.token
    els.inputWorkspaceUrl.value = saved.workspaceUrl
    els.inputJson.value = ''
    const tested = await runConnectionTest(saved)
    if (tested.ok) {
      showFeedback(els.configFeedback, '✓ 配置已保存，本地 Bridge 与全网页雷达已就绪', 'ok')
    } else {
      showFeedback(els.configFeedback, tested.error || '连接测试失败', 'err')
    }
  } catch (err) {
    showFeedback(els.configFeedback, err.message || String(err), 'err')
  } finally {
    els.btnSaveTest.disabled = false
    els.btnSaveTest.textContent = '保存并测试连接'
  }
}

async function saveRadarPrefs() {
  try {
    await sendRuntimeMessage({
      type: 'UAW_SAVE_CONFIG',
      config: {
        radarAutoBadge: els.chkRadarAuto.checked,
        radarAllSites: els.chkRadarAll.checked,
      },
    })
    if (activeTab && activeTab.id) {
      try {
        await sendTabMessage(activeTab.id, { type: 'SILING_RADAR_REFRESH' })
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

els.scopeSelection.addEventListener('click', () => {
  selectedScope = 'selection'
  updateScopeUI()
})
els.scopeArticle.addEventListener('click', () => {
  selectedScope = 'article'
  updateScopeUI()
})
els.btnWebChat.addEventListener('click', () => void handleWebAction('chat'))
els.btnWebClip.addEventListener('click', () => void handleWebAction('clip'))
els.btnWebIngest.addEventListener('click', () => void handleWebAction('ingest'))
els.chkRadarAuto.addEventListener('change', () => void saveRadarPrefs())
els.chkRadarAll.addEventListener('change', () => void saveRadarPrefs())

els.inputJson.addEventListener('input', () => {
  tryApplyJsonConfig(els.inputJson.value)
})
els.btnToggleToken.addEventListener('click', () => {
  const isPassword = els.inputToken.type === 'password'
  els.inputToken.type = isPassword ? 'text' : 'password'
  els.btnToggleToken.textContent = isPassword ? '隐藏' : '显示'
})
els.btnSync.addEventListener('click', () => void handleSync(false))
els.btnSyncOpen.addEventListener('click', () => void handleSync(true))
els.btnSaveTest.addEventListener('click', () => void handleSaveAndTest())

;(async function bootstrapPopup() {
  await detectActiveTab()
  try {
    const state = await sendRuntimeMessage({ type: 'UAW_GET_CONFIG' })
    if (state && state.ok) {
      els.inputBridgeUrl.value = state.bridgeUrl || 'http://127.0.0.1:3084'
      els.inputToken.value = state.token || ''
      els.inputWorkspaceUrl.value = state.workspaceUrl || 'http://127.0.0.1:3081/#workspace=agents'
      els.chkRadarAuto.checked = state.radarAutoBadge !== false
      els.chkRadarAll.checked = Boolean(state.radarAllSites)
      renderLastSync(state.lastSync)
      if (state.token) {
        await runConnectionTest()
      } else {
        setStatus('idle', '未配置')
        els.configDetails.open = true
        await refreshBridgeStatus()
      }
    }
  } catch (err) {
    setStatus('err', '异常')
    showFeedback(els.configFeedback, err.message || String(err), 'err')
  }
})()
