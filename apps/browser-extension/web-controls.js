/* ChatGPT's visible model picker and current-conversation actions. */
(() => {
  if (globalThis.__uawWebControlListener) return
  globalThis.__uawWebControlListener = true
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const visible = el => el && el.checkVisibility({ visibilityProperty: true })
  const disabled = el => el.disabled || el.matches('[aria-disabled="true"],[data-disabled]:not([data-disabled="false"]),[data-locked="true"]')
  const elements = (node, selector) => Array.from(node.querySelectorAll(selector)).filter(visible)
  const label = el => (el.querySelector('[data-menu-row-content] > span')?.textContent ||
    el.innerText || el.getAttribute('aria-label') || '').trim().split('\n')[0].trim()
  const currentId = () => /^\/(?:g\/[\w-]+\/)?c\/([\w-]+)\/?$/.exec(location.pathname)?.[1]
  const keyboard = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }))
  async function wait(read, message, ms = 3200) {
    const end = Date.now() + ms
    do {
      const value = read()
      if (value) return value
      await pause(60)
    } while (Date.now() < end)
    throw new Error(message)
  }
  function guard(cmd) {
    if (!Number.isFinite(cmd.deadline) || Date.now() >= cmd.deadline) throw new Error('网页操作已过期')
    const expected = cmd.newChat ? location.pathname === '/' && !cmd.conversationId :
      Boolean(cmd.conversationId) && currentId() === cmd.conversationId
    if (!expected) throw new Error('ChatGPT 当前打开的会话与目标不符')
    if (globalThis.__UAW_ACTIVE_STREAM_RUN__) throw new Error('网页正在生成回复')
  }
  function menuFor(trigger) {
    return elements(document, '[role="menu"]').find(menu =>
      menu.id && menu.id === trigger.getAttribute('aria-controls') ||
      trigger.id && menu.getAttribute('aria-labelledby') === trigger.id)
  }
  async function openMenu(trigger) {
    if (!menuFor(trigger)) keyboard(trigger, 'ArrowDown')
    return wait(() => menuFor(trigger), '网页未打开目标菜单')
  }
  async function modelConfig(cmd) {
    const getTrigger = () => elements(document, 'main button[aria-label]').find(el =>
      /选择 ChatGPT 模型|select.*model|choose.*model|model selector/i.test(el.getAttribute('aria-label')))
    const trigger = await wait(getTrigger, '当前 ChatGPT 页面没有可用的模型选择器', 5500)
    const menu = () => openMenu(getTrigger() || trigger)
    const rows = m => Array.from(m.querySelectorAll('[role="menuitemradio"]'))
    const selected = row => row.getAttribute('aria-checked') === 'true' || row.getAttribute('data-model-selected') === 'true'
    async function view(advanced) {
      let m = await menu()
      const toggle = m.querySelector('[data-model-picker-view-toggle]')
      const viewName = advanced ? 'advanced' : 'simple'
      const inView = el => el?.querySelector('[data-model-picker-view]')?.getAttribute('data-model-picker-view') === viewName
      if (toggle && !inView(m)) {
        guard(cmd)
        if (advanced) toggle.click()
        else {
          keyboard(m, 'Escape')
          await wait(() => !menuFor(getTrigger() || trigger), '无法关闭网页模型菜单')
          m = await menu()
        }
        m = await wait(() => {
          const active = menuFor(getTrigger() || trigger)
          return inView(active) && active
        }, '网页模型菜单没有切换到' + (advanced ? '模型列表' : '推理深度'))
      }
      return m
    }
    try {
      let m = await menu()
      let options = rows(m)
      const patch = cmd.patch || {}
      if (patch.model) {
        let row = options.find(el => label(el) === patch.model)
        if (!row || disabled(row)) throw new Error('当前网页未提供所选模型')
        if (!selected(row)) {
          m = await view(true)
          row = rows(m).find(el => label(el) === patch.model && visible(el) && !disabled(el))
          if (!row) throw new Error('所选模型当前不可用')
          guard(cmd)
          row.click()
          await pause(180)
          m = await menu()
          options = rows(m)
          if (!options.some(el => label(el) === patch.model && selected(el))) throw new Error('网页未确认模型切换')
        }
      }
      const models = options.map(el => ({ id: label(el), label: label(el), disabled: Boolean(disabled(el)) }))
      const model = options.find(selected)
      const modelId = model ? label(model) : ''
      m = await view(false)
      const slider = () => m.querySelector('[role="slider"]')
      const row = m.querySelector('[data-reasoning-slider]')
      const canAdjust = row && visible(row) && !disabled(row) && slider()
      const efforts = []
      let effort = ''
      if (canAdjust) {
        const min = Number(slider().getAttribute('aria-valuemin'))
        const max = Number(slider().getAttribute('aria-valuemax'))
        const now = () => Number(slider().getAttribute('aria-valuenow'))
        if (!Number.isInteger(max - min) || max - min > 20) throw new Error('无法读取网页推理档位')
        if (patch.effort != null && patch.effort !== '') {
          const target = Number(patch.effort)
          if (!Number.isInteger(target) || target < min || target > max) throw new Error('当前模型不支持此推理档位')
          for (let i = 0; i <= max - min && now() !== target; i++) {
            const before = now()
            guard(cmd)
            keyboard(row, target > before ? 'ArrowRight' : 'ArrowLeft')
            await wait(() => now() !== before, '网页未确认推理深度切换')
          }
          if (now() !== target) throw new Error('网页未确认所选推理档位')
        }
        effort = String(now())
        const name = m.querySelector('[data-effort-only]')?.innerText.trim() || slider().getAttribute('aria-valuetext')
        for (let i = min; i <= max; i++) efforts.push({ id: String(i), label: i === now() && name ? name : '第 ' + (i - min + 1) + ' 档' })
      } else if (patch.effort) throw new Error('当前模型未提供推理深度控件')
      if (!models.length && !efforts.length) throw new Error('未能读取网页的模型或推理深度选项')
      return { current: { model: modelId, effort }, models, efforts }
    } finally {
      const opened = menuFor(getTrigger() || trigger)
      if (opened) keyboard(opened, 'Escape')
    }
  }
  const actions = {
    archive: /^(?:归档|封存|Archive)(?:聊天|对话| chat)?(?:A)?$/i,
    unarchive: /^(?:取消归档|解除归档|移出归档|取消封存|Unarchive)(?:聊天|对话| chat)?$/i,
    delete: /^(?:删除|Delete)(?:聊天|对话| chat)?$/i,
  }
  async function changeConversation(cmd) {
    const matcher = actions[cmd.action]
    if (!matcher || !cmd.conversationId) throw new Error('缺少有效的网页会话操作')
    const main = await wait(() => elements(document, 'main')[0], '网页会话尚未就绪')
    const restore = () => elements(main, 'button').find(el => actions.unarchive.test(label(el)))
    if (restore() && cmd.action === 'archive') return
    if (restore() && cmd.action === 'unarchive') {
      guard(cmd)
      restore().click()
      await wait(() => currentId() === cmd.conversationId && !restore() && main.querySelector('form'), '网页未确认取消归档', 6500)
      return
    }
    const trigger = () => elements(main, 'header button[aria-label]').find(el =>
      /^(聊天操作|对话操作|chat options|conversation options|open conversation options)$/i.test(el.getAttribute('aria-label')))
    const dialogs = () => elements(document, '[role="dialog"],[role="alertdialog"]')
    if (dialogs().length) throw new Error('请先关闭 ChatGPT 当前弹窗')
    const button = await wait(trigger, '未找到当前会话的操作菜单')
    guard(cmd)
    const menu = await openMenu(button)
    const items = elements(menu, '[role="menuitem"]')
    const item = items.find(el => matcher.test(label(el)))
    if (!item) {
      keyboard(menu, 'Escape')
      const opposite = cmd.action === 'archive' ? actions.unarchive : cmd.action === 'unarchive' ? actions.archive : null
      if (opposite && items.some(el => opposite.test(label(el)))) return
      throw new Error('ChatGPT 未提供此会话操作')
    }
    const notices = () => elements(document, '[role="status"],[role="alert"],[data-sonner-toast]').map(el => el.innerText.trim())
    const previous = new Set(notices())
    const success = { archive: /已归档|已封存|chat archived/i, unarchive: /已取消归档|已解除归档|已移出归档|chat unarchived/i, delete: /已删除|chat deleted/i }[cmd.action]
    const sidebarContainsTarget = () => Array.from(document.querySelectorAll('a[href]')).some(a => {
      try { return new URL(a.href).pathname === originalPath } catch { return false }
    })
    const originalPath = location.pathname
    const wasListed = sidebarContainsTarget()
    const confirmed = () => notices().some(text => !previous.has(text) && success.test(text)) ||
      (wasListed && location.pathname === '/' && !sidebarContainsTarget() && Boolean(document.querySelector('main form')))
    guard(cmd)
    item.click()
    const result = await wait(() => dialogs()[0] || confirmed(), '网页尚未确认会话操作', 5500)
    if (result !== true) {
      const confirm = elements(result, 'button').find(el => matcher.test(label(el)))
      if (!confirm || disabled(confirm)) throw new Error('未找到网页的确认按钮')
      if (cmd.action === 'delete') {
        // The native dialog may also offer to delete uploaded/generated files.
        const files = elements(result, 'input[type="checkbox"],[role="checkbox"]').find(el =>
          /文件|files/i.test(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.closest('label')?.innerText || ''))
        const checked = el => el?.getAttribute('aria-checked') === 'true' || Boolean(el?.checked)
        if (checked(files)) {
          guard(cmd)
          files.click()
          await wait(() => !checked(files), '无法确认保留聊天文件')
        } else if (!files && elements(result, 'input[type="checkbox"]:checked,[aria-checked="true"]').length) {
          throw new Error('请在 ChatGPT 删除确认框中核对文件选项')
        }
      }
      guard(cmd)
      confirm.click()
      await wait(confirmed, '网页未确认会话操作完成，请核对会话状态', 6500)
    }
  }
  let busy = false
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type !== 'UAW_WEB_CONTROL') return false
    if (busy) { reply({ ok: false, error: '网页正在处理另一项操作' }); return false }
    busy = true
    ;(async () => {
      guard(msg)
      const human = globalThis.__UAW_CHATGPT_EXTRACTOR__?.detectHumanIntervention(document, location)
      if (human?.required) throw new Error(human.reason)
      if (msg.action === 'read' || msg.action === 'configure') return modelConfig(msg)
      return changeConversation(msg)
    })().then(config => reply({ ok: true, config }), e => reply({ ok: false, error: e.message }))
      .finally(() => { busy = false })
    return true
  })
})()
