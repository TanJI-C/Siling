import React, { useCallback, useEffect, useRef, useState } from 'react'

const labels = { downloads: '下载', exports: '应用导出件', work: '工作目录（受保护）' }
const markLabels = { keep: '始终保留在本机', exclude: '排除', trip: '出门前检查范围' }
const status = { copy: '可以复制', app: '需在应用内处理', protected: '受保护', review: '需要复核', verified: '已校验' }
const tabs = { copy: '查看清单', trip: '出门前检查', restore: '恢复文件', trash: '清理本机副本', settings: '目录与规则' }
const actions = { transfer: '传输', copy: '复制归档', restore: '恢复到本机', trash: '移到废纸篓', bind: '绑定外盘' }
const size = (n) => {
  const unit = n >= 2 ** 30 ? 3 : n >= 2 ** 20 ? 2 : n >= 1024 ? 1 : 0
  return (n / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit]
}
const date = (ts) => ts ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '暂无'
const day = (ts) => {
  const d = new Date(ts * 1000)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}
const bytes = (rows) => rows.reduce((n, r) => n + r.size, 0)

function Folder({ label, value, change, choose, placeholder = '输入路径或选择已有文件夹' }) {
  return (
    <div className="pms-folder">
      <input aria-label={label} value={value} onChange={e => change(e.target.value)} placeholder={placeholder} />
      <button type="button" onClick={() => choose(change)}>选择…</button>
    </div>
  )
}

function Rules({ data, run, choose, onSaved }) {
  const [config, setConfig] = useState(data.config)
  const [target, setTarget] = useState(data.drive.path || '')
  const [mark, setMark] = useState('')
  const [markType, setMarkType] = useState('keep')
  const edit = (patch) => setConfig(c => ({ ...c, ...patch }))
  const update = (key, index, patch) => edit({
    [key]: config[key].flatMap((v, i) => i !== index ? [v] : patch ? [{ ...v, ...patch }] : []),
  })
  const number = (obj, key, title, change) => (
    <label>{title}
      <input type="number" min="0" step="1" required value={obj[key]}
        onChange={e => change({ [key]: e.target.value === '' ? '' : Number(e.target.value) })} />
    </label>
  )
  const limits = (obj, change) => (
    <>
      {number(obj, 'days', '保留天数', change)}
      {number(obj, 'mib', '最小 MiB', change)}
    </>
  )
  const save = async (scan) => {
    const result = await run({ op: 'settings', config })
    if (result) {
      setConfig(result.config)
      if (scan && await run({ op: 'scan' })) onSaved()
    }
  }
  return (
    <div className="pms-stack">
      <form className="pmw-card pms-stack" onSubmit={e => { e.preventDefault(); save(true) }}>
        <h2>本机扫描范围</h2>
        <p>仅查看目录和文件属性。请选择个人主目录下的下载、导出件或工作目录。工作目录仅用于核对出门前所需资料。</p>
        {config.roots.map((r, i) => (
          <div className="pms-line" key={i}>
            <select aria-label="目录用途" value={r.kind} onChange={e => update('roots', i, { kind: e.target.value })}>
              {Object.entries(labels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <Folder label="扫描目录" value={r.path} choose={choose} change={path => update('roots', i, { path })} />
            <button type="button" onClick={() => update('roots', i)}>移除</button>
          </div>
        ))}
        <div className="pms-line">
          <button type="button" onClick={() => edit({ roots: [...config.roots, { kind: 'downloads', path: '~/Downloads' }] })}>＋ 下载目录</button>
          <button type="button" onClick={() => edit({ roots: [...config.roots, { kind: 'exports', path: '' }] })}>＋ 其他目录</button>
          <label><input type="checkbox" checked={config.apps} onChange={e => edit({ apps: e.target.checked })} />
            检查微信、QQ、飞书、Chrome、VS Code 和 QQ 音乐占用</label>
        </div>
        <h2>筛选与空间</h2>
        <div className="pms-line">
          {limits(config, edit)}
          {number(config, 'warning', '本机预警 GiB', edit)}
          {number(config, 'reserve', '外盘预留 GiB', edit)}
        </div>
        <p>以创建和修改中较晚的时间为准。文件夹规则优先，其次为扩展名、来源。变更筛选或范围后需重新扫描、确认待复制项。</p>
        {config.overrides.map((rule, i) => {
          const change = patch => update('overrides', i, patch)
          return (
            <div className="pms-line" key={i}>
              <select aria-label="覆盖条件" value={rule.field} onChange={e => change({ field: e.target.value, value: e.target.value === 'source' ? 'downloads' : '' })}>
                <option value="extension">扩展名</option><option value="source">来源</option><option value="folder">文件夹</option>
              </select>
              {rule.field === 'source' ? (
                <select aria-label="来源" value={rule.value} onChange={e => change({ value: e.target.value })}>
                  {Object.entries({ ...labels, 微信: '微信' }).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              ) : rule.field === 'folder' ? (
                <Folder label="覆盖目录" choose={choose} value={rule.value} change={value => change({ value })} />
              ) : <input required aria-label="扩展名" value={rule.value} placeholder="例如 mp4" onChange={e => change({ value: e.target.value })} />}
              {limits(rule, change)}
              <button type="button" onClick={() => update('overrides', i)}>移除</button>
            </div>
          )
        })}
        <div className="pms-line">
          <button type="button" onClick={() => edit({ overrides: [...config.overrides, { field: 'extension', value: '', days: config.days, mib: config.mib }] })}>＋ 添加覆盖规则</button>
          <label><input type="checkbox" checked={config.daily} onChange={e => edit({ daily: e.target.checked })} />每日扫描</label>
          <label><input type="checkbox" checked={config.reconnect} onChange={e => edit({ reconnect: e.target.checked, auto: config.auto && e.target.checked })} />接盘复查</label>
          <label><input type="checkbox" disabled={!config.reconnect} checked={config.auto} onChange={e => edit({ auto: e.target.checked })} />重连时自动继续已确认的复制和恢复</label>
        </div>
        <div className="pms-line">
          <button className="lw-primary" type="submit">保存并只读扫描</button>
          <button type="button" onClick={() => save(false)}>保存规则</button>
        </div>
      </form>
      <section className="pmw-card pms-stack">
        <h2>始终保留、排除与出行范围</h2>
        <div className="pms-line">
          <select aria-label="标记方式" value={markType} onChange={e => setMarkType(e.target.value)}>
            {Object.entries(markLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <Folder label="保留或排除位置" value={mark} choose={choose} change={setMark} placeholder="文件或文件夹路径" />
          <button disabled={!mark} onClick={async () => { if (await run({ op: 'mark', field: markType, path: mark })) setMark('') }}>添加标记</button>
        </div>
        {Object.keys(markLabels).map(field => data[field].map(path => (
          <div className="pms-line" key={field + path}>
            <strong>{markLabels[field]}</strong><span className="pms-grow">{path}</span>
            <button onClick={() => run({ op: 'mark', field, path, remove: true })}>取消标记</button>
          </div>
        )))}
      </section>
      <section className="pmw-card pms-stack">
        <h2>外盘归档目录</h2>
        <p>选择 /Volumes 下已挂载外盘内的专用文件夹。确认后会在其中创建或核对隐藏标记。重新绑定后，旧记录仍可查询，恢复需绑定回原目录。</p>
        <div className="pms-line">
          <Folder label="归档目录" value={target} choose={choose} change={setTarget} />
          <button disabled={!target} onClick={() => run({ op: 'prepare', action: 'bind', path: target })}>{data.drive.path ? '重新绑定' : '绑定外盘'}</button>
        </div>
      </section>
    </div>
  )
}

function Confirmation({ plan, close, submit }) {
  const ref = useRef(null)
  const [approved, setApproved] = useState(false)
  const { binding, action, items } = plan
  useEffect(() => {
    const node = ref.current
    node.showModal()
    return () => node.close()
  }, [])
  const title = binding?.rebind ? '重新绑定外盘' : actions[action]
  return (
    <dialog ref={ref} className="pms-dialog" aria-label={title} onCancel={close}>
      <div className="pms-stack">
        <h2>确认{title}</h2>
        {binding ? (
          <>
            <strong>{binding.path}</strong>
            <p>外置卷 UUID　{binding.uuid}</p>
            <p>仅在此专用目录创建或核对标记。{binding.rebind && '原外盘的待处理操作将停止。'}</p>
          </>
        ) : (
          <>
            <strong>{items.length} 项 · {size(plan.size)} · {plan.online ? plan.archive : '外盘离线，确认后将加入待办'}</strong>
            <div className="pms-preview">
              {items.map(i => <div key={i.id}>{i.path} · {size(i.size)}<p>{i.relative}</p></div>)}
            </div>
            {action === 'copy' && <p>复制后保留原件。请确认敏感文件适合存放在所选外盘，外盘可能未加密。</p>}
            {action === 'restore' && <p>恢复至{plan.destination || '原目录'}，同名文件另存。应用导出件只恢复为普通文件。</p>}
            {action === 'trash' && <strong className="pms-warn">移入废纸篓后，清单中的原件可能只剩外盘副本。请另做独立备份。助手不会清空废纸篓。</strong>}
          </>
        )}
        <label><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />我已核对{binding ? '外盘及目录' : '上述清单和位置'}</label>
        <div className="pms-line">
          <button onClick={close}>取消</button>
          <button disabled={!approved} className="lw-primary" onClick={submit}>确认{title}</button>
        </div>
      </div>
    </dialog>
  )
}

function Usage({ report }) {
  if (!report.at) return null
  return (
    <section className="pmw-card pms-stack">
      <div className="pms-line">
        <h2>目录占用与缓存建议</h2>
        <span className="pms-muted">按文件大小统计，各项可能重叠 · 跳过 {report.skipped} 项</span>
      </div>
      <div className="pms-usage">
        {report.usage.map(u => (
          <div key={u.path || u.label}>
            <div className="pms-line"><strong className="pms-grow" title={u.path}>{u.label}</strong>
              <b>{u.count ? size(u.bytes) : '未找到文件'}</b></div>
            <p>{u.path || '需在应用内处理'} · {u.hint}</p>
            {Object.entries(u.groups).map(([name, value]) => <span className="pms-stat" key={name}>{name} {size(value)}</span>)}
          </div>
        ))}
      </div>
      {!!report.unavailable.length && <details className="pms-warn">
        <summary>未扫描 {report.unavailable.length} 处，请检查访问权限</summary>
        {report.unavailable.map((path, i) => <p key={i}>{path}</p>)}
      </details>}
    </section>
  )
}

function Files({ tab, data, run, choose, go }) {
  const [selected, setSelected] = useState([])
  const [query, setQuery] = useState('')
  const [ext, setExt] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(80)
  const [destination, setDestination] = useState('')
  const action = tab === 'trip' ? 'restore' : tab
  const copy = tab === 'copy'
  const scope = [...data.trip, ...data.keep, ...data.config.roots.filter(r => r.kind === 'work').map(r => r.path)]
  const list = copy ? data.scan.rows : data.index.filter(r => tab === 'trip' ? r.trip : tab === 'trash' ? r.sha256 : true)
  const available = r => copy ? r.status === 'copy' : action === 'trash' ? r.canTrash : r.sha256 && r.bound && !r.pending
  const rows = list.filter(r => (!query || r.path.toLowerCase().includes(query.toLowerCase())) &&
    (!ext || r.ext === ext) && (!start || day(r.modified) >= start) && (!end || day(r.modified) <= end) &&
    (!filter || (filter === 'pending' ? r.pending : filter === 'eligible' ? available(r) : r.status === filter)))
  const checked = rows.filter(r => selected.includes(r.id) && available(r))
  if (tab === 'trip' && !scope.length) return (
    <section className="pmw-card pms-stack">
      <h2>本次出门需要带哪些资料？</h2>
      <p>请先添加「出门前检查范围」、工作目录或标记「始终保留在本机」。只核对这些范围的归档记录。</p>
      <div><button className="lw-primary" onClick={() => go('settings')}>选择范围</button></div>
    </section>
  )
  return (
    <>
      {copy && <Usage report={data.scan} />}
      <section className="pmw-card pms-stack">
        {tab === 'trip' && <details>
          <summary>本次核对 {scope.length} 个位置 · 只检查已登记的归档</summary>
          {scope.map((path, i) => <p key={i}>{path}</p>)}
          <button onClick={() => go('settings')}>调整范围</button>
        </details>}
        <div className="pms-line">
          <h2>{copy ? '文件清单' : tabs[tab]} · {rows.length} 项</h2>
          <span className="pms-muted">{tab === 'trip' ? '索引中本机缺少或需复核的资料，全部恢复需 ' + size(bytes(list)) :
            copy ? '仅勾选需要复制的普通文件。文件年龄不代表最后使用时间。' :
            tab === 'trash' ? '仅可选择已校验且通过当前保护规则的原件。移入废纸篓不等于空间已释放。' :
            '离线可查上次验证记录，连接原外盘后可恢复。'}</span>
        </div>
        {list.length > 0 && <>
          <div className="pms-line">
            <input className="pms-grow" type="search" placeholder="搜索文件名或来源路径" value={query} onChange={e => setQuery(e.target.value)} />
            <select aria-label="文件类型" value={ext} onChange={e => setExt(e.target.value)}>
              <option value="">所有类型</option>
              {[...new Set(list.map(r => r.ext).filter(Boolean))].sort().map(v => <option key={v}>{v}</option>)}
            </select>
            <select aria-label="处理状态" value={filter} onChange={e => setFilter(e.target.value)}>
              <option value="">全部状态</option>
              {copy ? Object.entries(status).map(([k, v]) => <option key={k} value={k}>{v}</option>) :
                <><option value="pending">待处理</option><option value="eligible">可操作</option><option>需要复核</option><option>已校验</option></>}
            </select>
            <input aria-label="起始修改日期" type="date" value={start} onChange={e => setStart(e.target.value)} />
            <span>至</span><input aria-label="截止修改日期" type="date" value={end} onChange={e => setEnd(e.target.value)} />
          </div>
          <div className="pms-line pms-selection">
            <strong>已选 {checked.length} 项 · {size(bytes(checked))}</strong>
            {action === 'restore' && <Folder label="恢复位置" value={destination} change={setDestination} choose={choose} placeholder="留空恢复到原目录" />}
            <button disabled={!checked.length || data.running} className="lw-primary" onClick={() => run({
              op: 'prepare', action, destination, ids: checked.map(r => r.id),
            })}>{actions[action]}…</button>
          </div>
        </>}
        {!rows.length && <p className="pms-empty">{!list.length && tab === 'trip' ? '指定范围的归档索引中没有待带回项。未归档文件不在核对范围。' :
          copy && !data.scan.at ? '尚未扫描。先选定本机目录，无需连接外盘。' :
          copy ? '没有符合筛选条件的文件。' : '暂无匹配的归档记录。'}</p>}
        {rows.slice(0, limit).map(r => (
          <div className="pms-file" key={r.id}>
            <input type="checkbox" aria-label={r.name} disabled={!available(r)} checked={!!available(r) && selected.includes(r.id)}
              onChange={e => setSelected(e.target.checked ? [...selected, r.id] : selected.filter(id => id !== r.id))} />
            <div>
              <strong>{r.name}</strong>
              <p>{r.label} · {r.type} · {size(r.size)} · 修改于 {day(r.modified)}{r.days != null && ' · ' + r.days + ' 天'}</p>
              <details>
                <summary>位置与详情</summary>
                <p>{r.path}</p>
                {r.relative && <p>{r.uuid && r.uuid + ' · '}{r.relative}</p>}
                {r.restored && <p>已恢复到 {r.restored}</p>}
                {r.sha256 && <p>SHA-256　{r.sha256}</p>}
              </details>
            </div>
            <div>
              <strong className={available(r) ? 'pms-good' : ''}>{copy ? status[r.status] : r.status + ' · ' + r.local}</strong>
              <p>{copy ? r.reason : (r.pending ? '待' + actions[r.pending] + ' · ' : '') + '上次校验 ' + date(r.verifiedAt)}</p>
              {!copy && <p>{!r.bound ? '请绑定原归档目录' : r.protected || r.note}</p>}
            </div>
            <div className="pms-line">
              {r.source !== '微信' && <>
                <button disabled={data.keep.includes(r.path)} onClick={() => run({ op: 'mark', field: 'keep', path: r.path })}>始终保留</button>
                {copy && <button disabled={data.exclude.includes(r.path)} onClick={() => run({ op: 'mark', field: 'exclude', path: r.path })}>排除</button>}
              </>}
            </div>
          </div>
        ))}
        {rows.length > limit && <button onClick={() => setLimit(limit + 80)}>显示更多</button>}
      </section>
    </>
  )
}

export function StorageView({ session, api }) {
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('copy')
  const [plan, setPlan] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const active = useRef(false)
  const call = useCallback(command => api(session, 'storage', { command }), [api, session])
  const refresh = useCallback(async () => {
    try {
      const next = await call({ op: 'view' })
      setData(prev => prev && prev.revision > next.revision ? prev : next)
    } catch (e) { setError(e.message) }
  }, [call])
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === 'visible') refresh() }, busy || data?.running ? 2000 : 15000)
    return () => clearInterval(timer)
  }, [refresh, busy, data?.running])
  useEffect(() => { refresh() }, [refresh])
  const run = async command => {
    const { op } = command
    const interrupt = op === 'cancel' || op === 'mark'
    if (active.current && !interrupt) return
    if (!interrupt) {
      active.current = true
      setBusy(op)
    }
    setError('')
    setNotice('')
    try {
      const next = await call(command)
      if (op === 'prepare') setPlan(next)
      else if (next.config) {
        setData(next)
        if (op === 'settings') setNotice('已保存规则')
        if (op === 'mark') setNotice('已更新标记，原确认已失效')
        if (op === 'scan') setNotice('只读扫描完成')
      }
      return next
    } catch (e) {
      setError(e.message)
      refresh()
    } finally {
      if (!interrupt) {
        active.current = false
        setBusy('')
      }
    }
  }
  const choose = async change => {
    const result = await run({ op: 'choose' })
    if (result?.path) change(result.path)
  }
  if (!data) return error ? <div role="alert">{error} <button onClick={refresh}>重试</button></div> : <p>正在读取本机索引…</p>
  const { local, drive, scan, config, pending, history } = data
  const last = history.at(-1)
  const running = busy || data.running
  const configured = config.roots.length > 0 || config.apps
  const go = next => {
    setTab(next)
    setError('')
    setNotice('')
    if (!busy) refresh()
  }
  return (
    <div className="pms pms-stack">
      <header className="pms-line">
        <h1 className="pms-grow">存储管理</h1>
        <button disabled={!!running} onClick={refresh}>刷新状态</button>
        <button disabled={!!running} className="lw-primary" onClick={() => configured ? run({ op: 'scan' }) : go('settings')}>
          {configured ? '只读扫描' : '选择扫描范围'}
        </button>
      </header>
      <div className="pms-metrics pmw-card">
        <div><p>本机可用空间</p><strong>{size(local.free)}</strong>
          <div className="pms-track"><i style={{ width: (100 - 100 * local.free / local.total) + '%' }} /></div>
          <p>共 {size(local.total)} · 预警 {config.warning} GiB</p></div>
        <div><p>外盘归档</p><strong className={drive.online && !drive.readonly ? 'pms-good' : ''}>{drive.status}</strong>
          {drive.online && <p>可用 {size(drive.free)} · 预留 {config.reserve} GiB</p>}
          <button className="lw-link" onClick={() => go('settings')}>{drive.path || '选择外盘目录'}</button>
        </div>
        <div><p>上次扫描</p><strong>{date(scan.at)}</strong>
          <p>{scan.at ? '可复制 ' + size(bytes(scan.rows.filter(r => r.status === 'copy'))) : '首次扫描需手动授权'}</p></div>
        <div><p>待处理</p><strong>{pending} 项</strong><p>已校验 {data.index.filter(i => i.status === '已校验').length} · 需复核 {data.review}</p></div>
      </div>
      {error && <div className="pms-warn" role="alert">{error}</div>}
      {(notice || running) && <div role="status" className="pms-line">
        {running ? (busy === 'scan' ? '正在只读扫描…' : '正在处理…') : notice}
        {running && <button onClick={() => run({ op: 'cancel' })}>取消任务</button>}
      </div>}
      {(last || pending > 0) && <section className="pmw-card pms-line">
        <div className="pms-grow">
          {last && <>
            <strong>{actions[last.action]}{last.status} · {last.done}/{last.total} 项 · {size(last.bytes)}</strong> {last.reason}
            <p>{date(last.at)} · 本机可用 {size(last.before)} → {last.after != null ? size(last.after) : '核对中'} · 仅显示实测变化</p>
            {history.length > 1 && <details>
              <summary>近期任务记录</summary>
              {history.slice().reverse().map(job => (
                <p key={job.id}>{date(job.at)} · {actions[job.action]}{job.status} · {job.done}/{job.total} 项 · {size(job.bytes)} · {job.id.slice(0, 8)} {job.reason}</p>
              ))}
            </details>}
          </>}
        </div>
        {pending > 0 && <>
          <button disabled={!!running || !drive.online} onClick={() => run({ op: 'resume' })}>继续待办</button>
          <button disabled={!!running} onClick={() => run({ op: 'cancelPending' })}>取消待办</button>
        </>}
      </section>}
      <div className="pms-line pms-nav" role="group" aria-label="存储操作">
        {Object.entries(tabs).map(([key, label]) => (
          <button aria-pressed={tab === key} key={key} onClick={() => go(key)}>{label}</button>
        ))}
      </div>
      {tab === 'settings' ? <Rules data={data} run={run} choose={choose} onSaved={() => go('copy')} /> :
        <Files key={tab} tab={tab} data={data} run={run} go={go} choose={choose} />}
      {plan && <Confirmation plan={plan} close={() => setPlan(null)} submit={() => {
        setPlan(null)
        run({ op: 'confirm', action: plan.action, token: plan.token, approved: true })
      }} />}
    </div>
  )
}
