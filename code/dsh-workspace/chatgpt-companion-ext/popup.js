/**
 * UAW ChatGPT Web Companion — Popup Controller (v0.4.0)
 */

const CHATGPT_URL_RE = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i

const els = {
  statusPill: document.getElementById('status-pill'),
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
  inputJson: document.getElementById('input-json'),
  inputBridgeUrl: document.getElementById('input-bridge-url'),
  inputToken: document.getElementById('input-token'),
  inputWorkspaceUrl: document.getElementById('input-workspace-url'),
  btnToggleToken: document.getElementById('btn-toggle-token'),
  btnSaveTest: document.getElementById('btn-save-test'),
  configFeedback: document.getElementById('config-feedback'),
}

let activeChatGptTab = null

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

async function injectContentScriptIfAllowed(tabId) {
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return false
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js', 'web-controls.js'],
    })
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
    const injected = await injectContentScriptIfAllowed(tabId)
    if (injected) {
      try {
        extracted = await sendTabMessage(tabId, { type: 'UAW_EXTRACT_CHAT' })
        firstError = null
      } catch (retryErr) {
        firstError = retryErr
      }
    }
  }

  if (firstError) {
    throw firstError
  }
  return extracted
}

function formatDiagnosticsHint(diag) {
  if (!diag || typeof diag !== 'object') return ''
  const parts = [
    `strategy=${diag.strategy || 'none'}`,
    `u=${diag.userCount ?? 0}`,
    `a=${diag.assistantCount ?? 0}`,
    `role=${diag.roleNodes ?? 0}`,
    `turns=${diag.turnNodes ?? 0}`,
    `mdStyle=${diag.markdownStyleNodes ?? 0}`,
    `start=${diag.dataStartNodes ?? 0}`,
    `mainChildren=${diag.mainChildCount ?? 0}`,
    `mainLen=${diag.mainTextLen ?? 0}`,
  ]
  return `（诊断：${parts.join(', ')}）`
}

function setStatus(state, text) {
  els.statusPill.className = `uaw-status-pill is-${state}`
  els.statusPill.textContent = text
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
    els.bridgeBannerText.textContent = '桥接在线 · 请保持打开 chatgpt.com 标签页'
  } else if (status.polling) {
    els.bridgeBanner.className = 'uaw-bridge-banner is-warn'
    els.bridgeBannerText.textContent = status.lastError || '正在重连本地 UAW 双向桥接…'
  } else {
    els.bridgeBanner.className = 'uaw-bridge-banner is-err'
    els.bridgeBannerText.textContent = status.lastError || '双向桥接未连接 · 请填写 Token 并测试连接'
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

async function detectActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const tab = tabs && tabs[0]
    if (tab && typeof tab.url === 'string' && CHATGPT_URL_RE.test(tab.url)) {
      activeChatGptTab = tab
      const cleanTitle = String(tab.title || 'ChatGPT 对话').replace(/\s*(?:\||-|—)\s*ChatGPT\s*$/i, '').trim()
      els.tabHint.textContent = `当前对话：${cleanTitle || 'ChatGPT 网页'}`
      els.tabHint.className = 'uaw-tab-hint is-ready'
      els.btnSync.disabled = false
      els.btnSyncOpen.disabled = false
    } else {
      activeChatGptTab = null
      els.tabHint.textContent = '请先打开 chatgpt.com 对话页面，再点击手动同步（双向收发可在任意页面工作）。'
      els.tabHint.className = 'uaw-tab-hint'
      els.btnSync.disabled = true
      els.btnSyncOpen.disabled = true
    }
  } catch (err) {
    activeChatGptTab = null
    els.tabHint.textContent = `无法读取当前标签页：${err.message}`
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
      const count = res.health && typeof res.health.chatgptSyncedCount === 'number'
        ? res.health.chatgptSyncedCount
        : null
      els.healthMeta.textContent = count !== null ? `已同步 ${count} 个会话` : 'Bridge 在线'
      await refreshBridgeStatus()
      return { ok: true, res }
    }
    setStatus('err', '未连接')
    await refreshBridgeStatus()
    return { ok: false, error: (res && res.error) || '连接失败' }
  } catch (err) {
    setStatus('err', '未连接')
    await refreshBridgeStatus()
    return { ok: false, error: err.message }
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
      const hint = formatDiagnosticsHint(extracted.diagnostics)
      throw new Error(
        `当前页面未检测到可同步的对话消息${hint}。请确认已打开具体对话内容并刷新页面后重试。`,
      )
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
    const diag = extracted.diagnostics
    const assistantCount =
      diag && typeof diag.assistantCount === 'number'
        ? diag.assistantCount
        : conversation.messages.filter((m) => m.role === 'assistant').length
    if (assistantCount === 0 && conversation.messages.length > 0) {
      showFeedback(
        els.actionFeedback,
        `⚠ 已同步 ${conversation.messages.length} 条，但仅提取到用户消息、未识别到回复（strategy=${(diag && diag.strategy) || 'unknown'}，attrs=${((diag && diag.sampleTurnAttrs) || []).join('/') || 'none'}）`,
        'err',
      )
    } else {
      showFeedback(
        els.actionFeedback,
        `✓ 已同步「${conversation.title}」（${conversation.messages.length} 条消息）`,
        'ok',
      )
    }
    await refreshBridgeStatus()
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    if (/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      showFeedback(
        els.actionFeedback,
        '扩展刚更新或未注入当前标签页：请先在 chrome://extensions 点击 ↻ 重新加载，再刷新 ChatGPT 页面后重试。',
        'err',
      )
    } else {
      showFeedback(els.actionFeedback, msg, 'err')
    }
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
  }

  els.btnSaveTest.disabled = true
  els.btnSaveTest.textContent = '保存并测试中…'

  try {
    const saved = await sendRuntimeMessage({ type: 'UAW_SAVE_CONFIG', config })
    if (!saved || !saved.ok) {
      throw new Error((saved && saved.error) || '保存配置失败')
    }
    els.inputBridgeUrl.value = saved.bridgeUrl
    els.inputToken.value = saved.token
    els.inputWorkspaceUrl.value = saved.workspaceUrl
    els.inputJson.value = ''

    const tested = await runConnectionTest(saved)
    if (tested.ok) {
      showFeedback(els.configFeedback, '✓ 配置已保存，本地 UAW 双向桥接已启动', 'ok')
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

els.inputJson.addEventListener('input', () => {
  tryApplyJsonConfig(els.inputJson.value)
})

els.btnToggleToken.addEventListener('click', () => {
  const isPassword = els.inputToken.type === 'password'
  els.inputToken.type = isPassword ? 'text' : 'password'
  els.btnToggleToken.textContent = isPassword ? '隐藏' : '显示'
})

els.btnSync.addEventListener('click', () => {
  void handleSync(false)
})

els.btnSyncOpen.addEventListener('click', () => {
  void handleSync(true)
})

els.btnSaveTest.addEventListener('click', () => {
  void handleSaveAndTest()
})

;(async function bootstrapPopup() {
  await detectActiveTab()
  try {
    const state = await sendRuntimeMessage({ type: 'UAW_GET_CONFIG' })
    if (state && state.ok) {
      els.inputBridgeUrl.value = state.bridgeUrl || 'http://127.0.0.1:3084'
      els.inputToken.value = state.token || ''
      els.inputWorkspaceUrl.value = state.workspaceUrl || 'http://127.0.0.1:3083/#workspace=agents'
      renderLastSync(state.lastSync)
      if (state.token) {
        await runConnectionTest()
      } else {
        setStatus('idle', '未配置')
        await refreshBridgeStatus()
      }
    }
  } catch (err) {
    setStatus('err', '异常')
    showFeedback(els.configFeedback, err.message || String(err), 'err')
  }
})()
