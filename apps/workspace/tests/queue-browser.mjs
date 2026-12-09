// The scripted adapter uses the real DSH turn loop and tool registry, with no external provider.
import assert from 'node:assert/strict'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function queueFixture(temp, source, dsh) {
  const root = join(temp, 'research'),
    provider = join(temp, 'queue-provider.mjs')
  await mkdir(join(root, 'papers/待读'), { recursive: true })
  await cp(join(source, 'services/library-api/backend'), join(root, 'services/library-api/backend'), { recursive: true })
  await writeFile(
    join(root, 'papers/待读/待读清单.md'),
    '# 待读清单\n\n## 我的清单\n\n<!-- 保留说明 -->\n\n## 怎样收一条\n',
  )
  const adapter = pathToFileURL(join(dsh, 'packages/llm/llm/lib/index.js')).href
  await writeFile(
    provider,
    `
    import {LlmAdapter} from ${JSON.stringify(adapter)}
    export const inject=['llm']
    class QueueModel extends LlmAdapter {
      async listModels(provider){return [{provider,id:'queue',name:'Queue Fixture'}]}
      async resolveModel(provider,model){return {provider,id:model,name:'Queue Fixture',contextWindow:64000}}
      async *stream({messages}){

        const complete=messages.some(m=>m.role==='tool')
        if(complete){
          const text='测试回合结束'
          yield {type:'block-start',index:0,blockType:'text'}
          yield {type:'text-delta',index:0,text}
          yield {type:'block-end',index:0,block:{type:'text',text}}
          yield {type:'finish',reason:{kind:'stop'}}
          return
        }
        const organize = messages.filter(m=>m.role==='user').some(m=>JSON.stringify(m).includes('fixture notes'))
        const args={action:organize?'organize':'add',title:'Fixture Paper',url:'https://arxiv.org/abs/2401.12345',
          files:organize?['notes.md']:['fixture.pdf'],...(organize?{body:'A researcher-authored experiment note.'}:{})}
        const calls=organize?[args]:[args,{action:'add',title:'Second Paper',url:'https://example.org/second'}]
        for(const [index,call] of calls.entries()){
        const id='queue-call-'+index,name='library_reading_queue',argsJson=JSON.stringify(call)
        yield {type:'block-start',index,blockType:'tool-call'}
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:argsJson}
        yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:argsJson}}
        }
        yield {type:'finish',reason:{kind:'tool-calls'}}
      }
    }
    export function apply(ctx){ctx.effect(()=>ctx.llm.registerAdapter(['queue-local'],new QueueModel()))}
  `,
  )
  return { root, provider }
}

export async function queueBrowser(page, root, fixture) {
  const chat = root.locator('.lw-chat')
  await root.getByRole('button', { name: '待读清单', exact: true }).click()
  await root.getByRole('heading', { name: '待读清单', exact: true }).waitFor()
  await chat.getByRole('button', { name: '连接 Library 会话' }).click()
  const mainPane = chat.locator('[data-conversation-kind="main"]')
  const parentInput = mainPane.locator('[data-composer-input]')
  const shell = await chat.elementHandle()
  const tabs = chat.getByRole('group', { name: '助手会话' })
  async function sameWindow() {
    assert.equal(await root.locator('.lw-chat').count(), 1)
    assert.equal(await root.locator('.lw-conversation-pane:visible [data-composer-input]:visible').count(), 1)
    assert.ok(
      await shell.evaluate((el) => el === document.querySelector('[data-library-workspace] .lw-chat')),
    )
  }
  await parentInput.fill('主会话草稿')
  let savedSession
  async function submit(kind, file, bytes, prompt) {
    await tabs.getByRole('button', { name: kind, exact: true }).click()
    const pane = chat.locator('.lw-conversation-pane:visible')
    const input = pane.locator('[data-composer-input]')
    await input.waitFor()
    const original = await input.elementHandle()
    await input.fill(prompt)
    await sameWindow()
    await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
    await root.getByRole('button', { name: '唤出研究助手' }).click()
    await tabs.getByRole('button', { name: '工作区对话' }).click()
    assert.equal(await parentInput.innerText(), '主会话草稿')
    await tabs.getByRole('button', { name: kind, exact: true }).click()
    assert.equal(await input.innerText(), prompt)
    assert.ok(
      await original.evaluate(
        (el) => el === document.querySelector('.lw-conversation-pane:not([hidden]) [data-composer-input]'),
      ),
    )
    // Chromium pastes the same File objects as a drag/drop or native attachment picker.
    const transfer = await page.evaluateHandle(
      ({ name, data }) => {
        const transfer = new DataTransfer()
        transfer.items.add(
          new File([data], name, { type: name.endsWith('.pdf') ? 'application/pdf' : 'text/markdown' }),
        )
        return transfer
      },
      { name: file, data: bytes },
    )
    if (kind === '新增待读') await input.dispatchEvent('drop', { dataTransfer: transfer })
    else
      await input.evaluate(
        (el, dt) =>
          el.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
          ),
        transfer,
      )
    await pane.getByTitle(file, { exact: true }).first().waitFor()
    assert.equal(await mainPane.getByTitle(file, { exact: true }).count(), 0)
    await pane.getByRole('button', { name: '发送消息', exact: true }).click()
    await pane.getByText('测试回合结束', { exact: true }).first().waitFor({ timeout: 25000 })
    savedSession = await pane.locator('[data-conversation-session]').getAttribute('data-conversation-session')
    await chat.getByRole('button', { name: '最小化聊天窗口' }).click()
    await root.getByRole('button', { name: '唤出研究助手' }).click()
    await pane.getByText('测试回合结束', { exact: true }).first().waitFor()
    await tabs.getByRole('button', { name: '工作区对话' }).click()
    await sameWindow()
  }
  await submit(
    '新增待读',
    'fixture.pdf',
    '%PDF-fixture',
    'fixture paper https://arxiv.org/abs/2401.12345 https://example.org/second',
  )
  const box = root.getByRole('checkbox', { name: '已读：Fixture Paper', exact: true })
  await box.waitFor()
  await root.getByRole('checkbox', { name: '已读：Second Paper' }).waitFor()
  assert.equal(await box.isChecked(), false)
  await box.check()
  await page.waitForFunction(() =>
    document.querySelector('input[aria-label="已读：Fixture Paper"]:checked:enabled'),
  )
  await box.uncheck()
  await page.waitForFunction(() =>
    document.querySelector('input[aria-label="已读：Fixture Paper"]:not(:checked):enabled'),
  )
  await submit(
    '整理笔记',
    'notes.md',
    '# Fixture Paper\nA researcher-authored experiment note.',
    'fixture notes',
  )
  await page.waitForFunction(() =>
    document.querySelector('input[aria-label="已读：Fixture Paper"]:checked:enabled'),
  )
  await root.getByText('Fixture Paper', { exact: true }).click()
  const asset = await root.getByRole('link', { name: 'fixture.pdf' }).getAttribute('href')
  const response = await page.request.get(new URL(asset, page.url()).href)
  assert.equal(response.status(), 200)
  assert.equal(await response.text(), '%PDF-fixture')
  await root.getByRole('button', { name: '查看研究笔记' }).click()
  await root.getByText('A researcher-authored experiment note.', { exact: true }).waitFor()
  assert.equal(await parentInput.innerText(), '主会话草稿')
  assert.equal(await root.getByRole('checkbox', { name: '已读：Second Paper' }).isChecked(), false)
  assert.match(await readFile(join(fixture.root, 'papers/待读/待读清单.md'), 'utf8'), /^- \[x\].*研究笔记/m)
  await root.getByRole('button', { name: '关闭笔记' }).click()
  await tabs.getByRole('button', { name: '整理笔记' }).click()
  await chat.getByRole('button', { name: '新建会话' }).click()
  const newTask = chat.locator('.lw-conversation-pane:visible [data-conversation-session]')
  await newTask.waitFor()
  assert.notEqual(await newTask.getAttribute('data-conversation-session'), savedSession)
  await root.locator('.lw-top').getByRole('button', { name: '普通对话' }).click()
  const historyRow = page.locator('[data-row-key="session:' + savedSession + '"]')
  const sidebar = page.getByRole('button', { name: '打开侧边栏', exact: true })
  if (await sidebar.isVisible()) await sidebar.click()
  for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
    if (await group.isVisible()) await group.click()
  }
  await historyRow.click()
  const restored = chat.locator('.lw-conversation-pane:visible [data-conversation-session]')
  await restored.getByText('测试回合结束', { exact: true }).first().waitFor()
  assert.equal(await restored.getAttribute('data-conversation-session'), savedSession)
  assert.equal(await tabs.getByRole('button', { name: '整理笔记' }).getAttribute('aria-pressed'), 'true')
}
