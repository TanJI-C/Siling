import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { queueFixture } from './queue-browser.mjs'

export async function personalFixture(temp, library, dsh) {
  const fixture = await queueFixture(temp, library, dsh)
  await mkdir(join(fixture.root, '具身学习日志/每日日志'), { recursive: true })
  await writeFile(
    join(fixture.root, '具身学习日志/每日日志/2026-12-06-具身实验.md'),
    '# 具身实验记录\n今天完成 VLA 实验复盘。\n',
  )
  return { ...fixture, api: 'http://127.0.0.1:1' }
}

async function measureBox(locator) {
  await locator.waitFor()
  for (let i = 0; i < 10; i++) {
    const box = await locator.boundingBox()
    if (box && box.height > 0) return box
    await locator.page().waitForTimeout(50)
  }
  return locator.boundingBox()
}

export async function personalBrowser(page, _libraryRoot) {
  // Measure Library header height first to guarantee zero height jump across workspaces.
  const libHeader = page.locator('[data-research-desk] header.lw-top')
  const libHeaderBox = await measureBox(libHeader)
  assert.ok(libHeaderBox && libHeaderBox.height > 0, 'Library header should be visible')

  // 1. Switch from Library to Personal Manager via the shared five-way switcher.
  await page.locator('.lw-top').getByRole('button', { name: '个人管理' }).click()
  const root = page.locator('[data-personal-workspace]')
  await root.waitFor()

  // Verify exact top bar height parity, no top-bar 个人管家 button, and no redundant Omni-Capture bar.
  const pmHeader = root.locator('header.lw-top')
  const pmHeaderBox = await measureBox(pmHeader)
  assert.equal(
    Math.round(pmHeaderBox.height),
    Math.round(libHeaderBox.height),
    `Header height should not jump between Library (${libHeaderBox.height}) and Personal Manager (${pmHeaderBox.height})`,
  )
  assert.equal(await pmHeader.getByRole('button', { name: /个人管家/ }).count(), 0, 'Top bar should not duplicate 个人管家 button')
  assert.equal(await root.getByRole('textbox', { name: '随手记输入框' }).count(), 0, 'Main page should not have a separate Omni-Capture bar')
  assert.equal(await root.getByRole('button', { name: /AI 拆解/ }).count(), 0, 'Main page should not have a separate AI 拆解 button')

  // 2. Verify #workspace=personal deep-link still allows clicking 普通对话 cleanly on first try.
  const deepUrl = new URL(page.url())
  deepUrl.hash = '#workspace=personal'
  await page.goto(deepUrl.href)
  await root.waitFor()
  await pmHeader.getByRole('button', { name: '普通对话' }).click()
  await page.locator('[data-conversation-header-leading]').waitFor()
  assert.equal(await root.count(), 0, 'Clicking 普通对话 must leave Personal Manager workspace')
  const ordHeaderBox = await measureBox(page.locator('header[data-window-drag]').first())
  assert.equal(
    Math.round(ordHeaderBox.height),
    Math.round(libHeaderBox.height),
    `Ordinary header height (${ordHeaderBox.height}) should match workspace header height (${libHeaderBox.height})`,
  )

  // Switch back to Personal Manager from ordinary header.
  await page.locator('[data-conversation-header-leading]').getByRole('button', { name: '个人管理' }).click()
  await root.waitFor()

  // 3. Daily energy 1-click checkin
  await root.getByRole('button', { name: '充沛' }).click()
  await root.getByRole('button', { name: '充沛', pressed: true }).waitFor()

  // 4. Manual task add on 事项与承诺 tab
  const nav = root.getByRole('navigation', { name: '个人管理导航' })
  await nav.getByRole('button', { name: /事项与承诺/ }).click()
  await root.getByRole('button', { name: '＋ 新增事项' }).click()
  await root.getByPlaceholder('如：把实验数据发给王老师 / 下午3点看牙').fill('把实验数据发给王老师')
  await root.getByPlaceholder('如：王老师').fill('王老师')
  await root.getByRole('button', { name: '保存事项' }).click()
  await root.getByText('把实验数据发给王老师').first().waitFor()

  // 5. Subscriptions tab: manual add + Wallos-style monthly/annual burn + advance action
  await nav.getByRole('button', { name: /订阅与生活/ }).click()
  await root.getByText('折合月固定支出').waitFor()
  await root.getByRole('button', { name: '＋ 新增订阅' }).click()
  await root.getByPlaceholder('如：Cursor Pro / iCloud+').fill('Cursor Pro')
  await root.getByPlaceholder('20').fill('20')
  await root.locator('form select').first().selectOption('USD')
  await root.getByRole('button', { name: '保存订阅' }).click()
  await root.getByText('Cursor Pro').first().waitFor()
  await root.getByRole('button', { name: '已扣款→下期' }).first().click()
  await root.getByText(/上次扣款：/).waitFor()

  // 6. Goals & Drift tab links Library activity and allows creating a goal
  await nav.getByRole('button', { name: /目标与防偏航/ }).click()
  await root.getByText('Library 底座联动信号').waitFor()
  await root.getByText(/篇近 7 天笔记改动/).waitFor()
  await root.getByRole('button', { name: '＋ 新建主线目标' }).click()
  await root.getByPlaceholder('如：完成具身自进化实验与初稿').fill('推进具身研究主线')
  await root.getByPlaceholder('如：具身, VLA, Harness').fill('具身')
  await root.getByRole('button', { name: '创建目标' }).click()
  await root.getByText('推进具身研究主线').waitFor()

  // 7. Single bottom-right Agent Chat window: open via launcher, dock it, verify presets,
  //    then verify it persists open & docked across Library <-> Personal <-> Ordinary with isolated sessions.
  await nav.getByRole('button', { name: /今日/ }).click()
  await root.getByRole('button', { name: '唤出个人管家' }).click()
  const pmPanel = root.getByRole('complementary', { name: '个人管家' })
  await pmPanel.waitFor()
  await pmPanel.getByRole('button', { name: '停靠到侧栏' }).click()
  await page.locator('[data-library-workspace][data-agent-docked]').waitFor()

  // Verify Personal Manager preset buttons live inside the bottom-right Agent Chat and fill the composer
  await pmPanel.getByRole('button', { name: '✦ 随手记/拆解' }).waitFor()
  await pmPanel.getByRole('button', { name: '✦ 晨间规划' }).click()
  const pane = pmPanel.locator('[data-conversation-kind="main"]')
  await pane.locator('[data-composer-input]').waitFor()
  const session = await pane.locator('[data-conversation-session]').getAttribute('data-conversation-session')
  assert.match(session, /^library-personal-/)

  // Check Personal Session Drawer shows personal session only
  await pmPanel.getByRole('button', { name: '会话列表' }).click()
  const pmDrawer = pmPanel.getByRole('region', { name: '个人管家会话列表' })
  await pmDrawer.waitFor()
  assert.equal(
    await pmDrawer.locator('[data-library-session-item^="library-catalog-"], [data-library-session-item^="library-paper-"]').count(),
    0,
    'Personal session drawer must not show Library sessions',
  )
  await pmDrawer.getByRole('button', { name: '收起会话列表' }).click()

  // Switch to Library -> SAME Agent Chat stays open and docked, but switches presets/tabs & isolates sessions!
  await pmHeader.getByRole('button', { name: 'Library' }).click()
  const libRoot = page.locator('[data-research-desk][data-agent-docked]')
  await libRoot.waitFor()
  const libPanel = libRoot.getByRole('complementary', { name: '研究助手' })
  await libPanel.waitFor()
  await libPanel.getByRole('button', { name: '新增待读' }).waitFor()
  assert.equal(
    await libPanel.getByRole('button', { name: '✦ 晨间规划' }).count(),
    0,
    'Library Agent Chat should not show Personal Manager presets',
  )
  await libPanel.getByRole('button', { name: '会话列表' }).click()
  const libDrawer = libPanel.getByRole('region', { name: '研究助手会话列表' })
  await libDrawer.waitFor()
  assert.equal(
    await libDrawer.locator('[data-library-session-item^="library-personal-"]').count(),
    0,
    'Library session drawer must not leak Personal Manager sessions',
  )
  await libDrawer.getByRole('button', { name: '收起会话列表' }).click()

  // Switch Library -> 普通对话 -> 个人管理 -> Agent Chat STILL preserves open & docked state!
  await libRoot.locator('header.lw-top').getByRole('button', { name: '普通对话' }).click()
  await page.locator('[data-conversation-header-leading]').waitFor()
  await page.locator('[data-conversation-header-leading]').getByRole('button', { name: '个人管理' }).click()
  await page.locator('[data-personal-workspace][data-agent-docked]').waitFor()
  await root.getByRole('complementary', { name: '个人管家' }).waitFor()

  // 8. Verify live context injection + personal_manager(propose) tool -> 1-click Proposal Card
  const probe = await page.request.post(new URL('api/library.test-personal', page.url()).href, {
    data: { session },
  })
  assert.equal(probe.status(), 200)
  const probed = await probe.json()
  assert.equal(probed.declared, true)
  assert.match(probed.snapshot, /Cursor Pro/)
  assert.match(probed.snapshot, /推进具身研究主线/)

  await root.getByText('AI 拆解测试提案').waitFor()
  await root.getByRole('button', { name: /采纳已选/ }).click()
  await root.getByText('回复李教授合作邮件').first().waitFor()

  // 9. Reload restores Personal Manager workspace cleanly
  await page.reload()
  await page.locator('[data-personal-workspace]').waitFor()
  await page.locator('[data-personal-workspace]').getByText('回复李教授合作邮件').first().waitFor()

  // 10. Switch back to Library -> Prompt Management shows 个人管理工作区 screen
  await page.locator('.lw-top').getByRole('button', { name: 'Library' }).click()
  await page.locator('[data-research-desk]').waitFor()
  await page.locator('[data-research-desk]').getByRole('navigation', { name: '论文库导航' }).getByRole('button', { name: 'Prompt 管理' }).click()
  await page.locator('[data-research-desk]').getByRole('tab', { name: /个人管理/ }).click()
  await page.locator('[data-research-desk]').getByText('个人管理 · 随手记拆解与防偏航管家').first().waitFor()

  console.log('Passed: Personal Manager unified 44px header, ordinary-chat switch, persistent cross-workspace bottom-right Agent Chat with isolated sessions, subscriptions, goals+Library bridge, proposals, reload, and Prompt center.')
}
