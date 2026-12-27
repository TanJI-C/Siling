import { randomUUID } from 'node:crypto'
import { commitDestinationNote, searchDestinationNotes, readDestinationNote } from '../capture/clip.mjs'
import { notesCli } from '../notes/notes.mjs'
import { paperIdFromSession } from './research.mjs'

export const LIBRARY_ACTION_SPECS = Object.freeze([
  // ── Clip (随手剪藏) ──
  {
    name: 'clip.context',
    module: 'clip',
    mutating: false,
    description: '读取收集篮片段、来源与待审提案',
    params: '{ basketId? }',
  },
  {
    name: 'clip.search_notes',
    module: 'clip',
    mutating: false,
    description: '检索普通笔记/日志/研究笔记以避免重复',
    params: '{ target?, query? }',
  },
  {
    name: 'clip.read_note',
    module: 'clip',
    mutating: false,
    description: '分页读取目标笔记',
    params: '{ target, id, offset? }',
  },
  {
    name: 'clip.propose',
    module: 'clip',
    mutating: true,
    humanGated: true,
    description: '提交新建/追加/更新草稿供界面 Diff 审阅',
    params: '{ mode?, target?, group?, targetId?, title?, body, noteType?, topics?, tags?, summary?, reason?, basketId? }',
  },
  {
    name: 'clip.save_note',
    module: 'clip',
    mutating: true,
    humanGated: false,
    description: '直接新建并保存新笔记（不覆盖旧文）',
    params: '{ target?, group?, title, body, noteType?, topics?, tags?, summary?, archiveBasket?, basketId? }',
  },
  {
    name: 'clip.manage_basket',
    module: 'clip',
    mutating: true,
    humanGated: false,
    description: '更新篮元数据/归档状态或片段批注',
    params: '{ basketId?, target?, group?, title?, description?, keywords?, status?, itemId?, note? }',
  },
  {
    name: 'clip.auto_bucket',
    module: 'clip',
    mutating: true,
    humanGated: false,
    description: '自动分桶（默认 dryRun 预览，false 执行）',
    params: '{ basketId?, itemIds?, dryRun?, mode?, source?, model? }',
  },
  {
    name: 'clip.move_items',
    module: 'clip',
    mutating: true,
    humanGated: false,
    description: '移片段至指定篮或新建桶',
    params: '{ fromBasketId?, toBasketId?, itemId?, itemIds?, createNew?, newTitle?, activateTarget? }',
  },
  {
    name: 'clip.merge_baskets',
    module: 'clip',
    mutating: true,
    humanGated: false,
    description: '合并源篮片段与附件到目标篮',
    params: '{ sourceBasketId?, targetBasketId, deleteSource? }',
  },

  // ── Notes (普通笔记) ──
  {
    name: 'notes.search',
    module: 'notes',
    mutating: false,
    description: '检索普通笔记目录与检索元信息',
    params: '{ query?, group?: "每日日志"|"专题笔记"|"外部资料" }',
  },
  {
    name: 'notes.read',
    module: 'notes',
    mutating: false,
    description: '分页读取普通笔记正文与元信息',
    params: '{ id?: "<相对路径>|today", offset? }',
  },
  {
    name: 'notes.propose',
    module: 'notes',
    mutating: true,
    humanGated: true,
    description: '向当前或指定普通笔记提交追加或全文修订草稿供界面 Diff 审阅',
    params: '{ id?, mode?: "append"|"edit", text, replaceProposal?, chatSessionId? }',
  },
  {
    name: 'notes.create',
    module: 'notes',
    mutating: true,
    humanGated: false,
    description: '在普通笔记中直接新建一篇 Markdown 笔记',
    params: '{ group?: "每日日志"|"专题笔记"|"外部资料", title, body }',
  },

  // ── Journal (具身学习日志) ──
  {
    name: 'journal.search',
    module: 'journal',
    mutating: false,
    description: '检索具身学习日志目录与检索元信息',
    params: '{ query?, group?: "每日日志"|"专题笔记"|"外部资料" }',
  },
  {
    name: 'journal.read',
    module: 'journal',
    mutating: false,
    description: '分页读取具身学习日志正文与元信息',
    params: '{ id?: "<相对路径>|today", offset? }',
  },
  {
    name: 'journal.propose',
    module: 'journal',
    mutating: true,
    humanGated: true,
    description: '向当前或指定具身学习日志提交追加或全文修订草稿供界面 Diff 审阅',
    params: '{ id?, mode?: "append"|"edit", text, replaceProposal?, chatSessionId? }',
  },
  {
    name: 'journal.create',
    module: 'journal',
    mutating: true,
    humanGated: false,
    description: '在具身学习日志中直接新建一篇 Markdown 笔记',
    params: '{ group?: "每日日志"|"专题笔记"|"外部资料", title, body }',
  },

  // ── Meeting (会议语音) ──
  {
    name: 'meeting.list',
    module: 'meeting',
    mutating: false,
    description: '列出所有会议录音与转写记录',
    params: '{}',
  },
  {
    name: 'meeting.context',
    module: 'meeting',
    mutating: false,
    description: '读取当前会议标题、参会人、发言人映射、会中标记与转写统计',
    params: '{ meetingId? }',
  },
  {
    name: 'meeting.read_transcript',
    module: 'meeting',
    mutating: false,
    description: '分页读取带时间戳与发言人的会议逐字稿',
    params: '{ meetingId?, offset?, limit?, query? }',
  },
  {
    name: 'meeting.search_notes',
    module: 'meeting',
    mutating: false,
    description: '检索已有日志/普通笔记/研究笔记以校词或补充背景',
    params: '{ target?: "journal"|"notes"|"research-notes"|"all", query? }',
  },
  {
    name: 'meeting.read_note',
    module: 'meeting',
    mutating: false,
    description: '读取相关旧笔记正文',
    params: '{ target, id, offset? }',
  },
  {
    name: 'meeting.update_meta',
    module: 'meeting',
    mutating: true,
    humanGated: false,
    description: '更新会议标题、发言人名称映射、参会人、主题、热词、备注或追加时间标记',
    params: '{ meetingId?, title?, participants?, speakers?: { speakerId: name }, topics?, hotwords?, notes?, addMarkers?: [{ timeMs, text }] }',
  },
  {
    name: 'meeting.propose',
    module: 'meeting',
    mutating: true,
    humanGated: true,
    description: '提交结构化会议纪要草稿至界面 Diff 审阅',
    params: '{ meetingId?, mode?: "create"|"append"|"update", target?: "journal"|"notes"|"research-notes", group?, targetId?, title?, body, topics?, tags?, summary?, reason? }',
  },
  {
    name: 'meeting.save_minutes',
    module: 'meeting',
    mutating: true,
    humanGated: false,
    description: '直接归档保存新会议纪要及逐字稿附件到目标笔记库（仅新建）',
    params: '{ meetingId?, target?: "journal"|"notes"|"research-notes", group?, title?, body, topics?, tags?, summary? }',
  },

  // ── Paper (论文工作台) ──
  {
    name: 'paper.context',
    module: 'paper',
    mutating: false,
    description: '读取当前论文卡片、页面/选区/引用、洞察、相关论文与待审草稿状态',
    params: '{ paper }',
  },
  {
    name: 'paper.source',
    module: 'paper',
    mutating: false,
    description: '按页码(section)、关键词(query)或单页字符偏移(offset)读取原文（含 [pX-bY]）；整篇优先读 parsedPath',
    params: '{ paper, section?: "1-indexed 页码", query?: "关键词", offset?: "页内字符偏移(非页码)", format?: "pdf"|"markdown", target? }',
  },
  {
    name: 'paper.note',
    module: 'paper',
    mutating: false,
    description: '分页读取当前或关联论文的既有研究笔记',
    params: '{ paper, version?, offset?, target? }',
  },
  {
    name: 'paper.preview',
    module: 'paper',
    mutating: false,
    description: '读取指定关联论文卡片摘要',
    params: '{ paper, target }',
  },
  {
    name: 'paper.skill',
    module: 'paper',
    mutating: false,
    description: '获取论文研读/笔记/速览/比较的 Skill 规范与模板',
    params: '{ paper, kind: "impression"|"deep"|"verify"|"insight"|"note"|"delta"|"comparisonNote" }',
  },
  {
    name: 'paper.related',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '检索并更新论文界面的「相关工作」列表',
    params: '{ paper, query? }',
  },
  {
    name: 'paper.matrix',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '设置论文界面的跨论文比较矩阵',
    params: '{ paper, papers: [id...], dimensions: [dim...] }',
  },
  {
    name: 'paper.insight',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '新增或更新论文界面的结构化洞察条目',
    params: '{ paper, insight: { type, text, evidence?, source?, related?, include? } }',
  },
  {
    name: 'paper.propose_note',
    module: 'paper',
    mutating: true,
    humanGated: true,
    description: '一步提交论文精读笔记或比较笔记草稿至论文界面审阅区',
    params: '{ paper, body, kind?: "note"|"comparisonNote", replaceDraft?: boolean }',
  },
  {
    name: 'paper.edit_draft',
    module: 'paper',
    mutating: true,
    humanGated: true,
    description: '修订论文界面当前待审阅的笔记草稿正文',
    params: '{ paper, body }',
  },
  {
    name: 'paper.begin',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '启动结构化论文动作（impression/deep/verify/insight/note/delta/comparisonNote）并返回 run ID',
    params: '{ paper, kind, dimension? }',
  },
  {
    name: 'paper.publish',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '为已启动的 paper.begin run 提交结构化结果（笔记类自动进入审阅区）',
    params: '{ paper, run, result: { body?, cells?, insight?, section? } }',
  },
  {
    name: 'paper.mark_read',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '勾选或取消论文在待读清单中的已读状态',
    params: '{ paper, done: boolean }',
  },
  {
    name: 'paper.save_to_notes',
    module: 'paper',
    mutating: true,
    humanGated: false,
    description: '将围绕本论文讨论提炼的专题摘要直接新建保存到普通笔记或具身学习日志',
    params: '{ paper?, target?: "notes"|"journal", group?: "专题笔记"|"每日日志"|"外部资料", title, body, topics?, tags?, summary? }',
  },

  // ── Survey (深度调研) ──
  {
    name: 'survey.list',
    module: 'survey',
    mutating: false,
    description: '列出所有深度调研报告',
    params: '{}',
  },
  {
    name: 'survey.create',
    module: 'survey',
    mutating: true,
    humanGated: false,
    description: '新建深度调研主题/报告壳（返回 surveyId，随后可调用 survey.skill 与 survey.publish 发布正文和论文清单）',
    params: '{ topic, title?, focus?, scope?: "hybrid"|"local", cutoffDate?, body?, papers?: [{ title, url?, arxivId?, section?, role?, whyMatters? }] }',
  },
  {
    name: 'survey.context',
    module: 'survey',
    mutating: false,
    description: '读取当前调研主题、统计与关联论文清单',
    params: '{ surveyId }',
  },
  {
    name: 'survey.skill',
    module: 'survey',
    mutating: false,
    description: '读取 RESEARCH_SURVEY_GUIDE.md 与 NOTE_METADATA_SPEC.md',
    params: '{}',
  },
  {
    name: 'survey.read',
    module: 'survey',
    mutating: false,
    description: '分页读取当前调研报告完整 Markdown 正文',
    params: '{ surveyId, offset? }',
  },
  {
    name: 'survey.catalog',
    module: 'survey',
    mutating: false,
    description: '按关键词检索本地论文馆藏',
    params: '{ query?, offset? }',
  },
  {
    name: 'survey.read_paper',
    module: 'survey',
    mutating: false,
    description: '读取本地馆藏中某篇论文的研究笔记',
    params: '{ paper, offset? }',
  },
  {
    name: 'survey.publish',
    module: 'survey',
    mutating: true,
    humanGated: false,
    description: '发布/更新完整深度调研报告正文与结构化论文清单到调研界面',
    params: '{ surveyId, body, title?, scope?, cutoffDate?, papers?: [{ title, url?, arxivId?, section?, role?, whyMatters? }] }',
  },
  {
    name: 'survey.add_papers',
    module: 'survey',
    mutating: true,
    humanGated: false,
    description: '向调研报告增量追加结构化关联论文',
    params: '{ surveyId, papers: [{ title, url?, arxivId?, section?, role?, whyMatters? }] }',
  },
  {
    name: 'survey.update_meta',
    module: 'survey',
    mutating: true,
    humanGated: false,
    description: '更新调研标题、主题、聚焦问题、范围或截止日期',
    params: '{ surveyId, title?, topic?, focus?, scope?, cutoffDate? }',
  },
  {
    name: 'survey.export_note',
    module: 'survey',
    mutating: true,
    humanGated: false,
    description: '将当前调研报告直接导出到具身学习日志或普通笔记的专题笔记目录',
    params: '{ surveyId, target?: "journal"|"notes", title? }',
  },

  // ── News (每日资讯) ──
  {
    name: 'news.list',
    module: 'news',
    mutating: false,
    description: '列出每日资讯归档期号、状态、已读/收藏标记',
    params: '{}',
  },
  {
    name: 'news.read',
    module: 'news',
    mutating: false,
    description: '分页读取指定或当前每日资讯正文',
    params: '{ date?, version?, offset? }',
  },
  {
    name: 'news.mark',
    module: 'news',
    mutating: true,
    humanGated: false,
    description: '标记某期每日资讯为已读/未读或收藏/取消收藏',
    params: '{ date?, field: "read"|"starred", value: boolean }',
  },
  {
    name: 'news.save_to_note',
    module: 'news',
    mutating: true,
    humanGated: false,
    description: '将本期资讯提炼的重点直接新建保存到普通笔记/具身日志/研究笔记库',
    params: '{ date?, target?: "notes"|"journal"|"research-notes", group?: "外部资料"|"专题笔记"|"每日日志", title, body, topics?, tags?, summary? }',
  },
  {
    name: 'news.add_to_queue',
    module: 'news',
    mutating: true,
    humanGated: false,
    description: '将资讯中发现的论文/文章直接加入 papers/待读/待读清单.md',
    params: '{ title, url?, related?: [{ title, url? }] }',
  },

  // ── Cross-module Catalog / Queue / Research Notes ──
  {
    name: 'catalog',
    module: '*',
    mutating: false,
    description: '检索 Library 论文馆藏目录（支持关键词过滤）',
    params: '{ query?, limit? }',
  },
  {
    name: 'paper_preview',
    module: '*',
    mutating: false,
    description: '查看单篇论文卡片与摘要',
    params: '{ paperId }',
  },
  {
    name: 'queue.list',
    module: '*',
    mutating: false,
    description: '读取待读清单（papers/待读/待读清单.md）所有条目',
    params: '{}',
  },
  {
    name: 'queue.add',
    module: '*',
    mutating: true,
    humanGated: false,
    description: '新增一条主读论文/资料及关联材料到待读清单',
    params: '{ title, url?, files?: [path...], related?: [{ title, url?, files? }] }',
  },
  {
    name: 'queue.organize',
    module: 'organize',
    mutating: true,
    humanGated: false,
    description: '按规范保存论文研究笔记并自动勾选对应待读条目',
    params: '{ title, body, url?, files?, related?, paperId? }',
  },
  {
    name: 'queue.mark',
    module: '*',
    mutating: true,
    humanGated: false,
    description: '勾选或取消待读清单条目为已读',
    params: '{ id, done: boolean }',
  },
  {
    name: 'research_notes.search',
    module: '*',
    mutating: false,
    description: '检索 SQLite 研究笔记库（knowledge/idea/discussion/paper/synthesis）',
    params: '{ query?, limit? }',
  },
  {
    name: 'research_notes.read',
    module: '*',
    mutating: false,
    description: '读取指定研究笔记正文与修订号',
    params: '{ id, offset? }',
  },
  {
    name: 'research_notes.create',
    module: '*',
    mutating: true,
    humanGated: false,
    description: '在研究笔记库中新建一条结构化笔记',
    params: '{ title, body, noteType?: "discussion"|"idea"|"knowledge"|"paper"|"synthesis", topics?, tags?, summary? }',
  },
])

function specsForModule(moduleName = '') {
  const mod = String(moduleName || '').trim().toLowerCase()
  if (mod === 'general') return []
  if (!mod || mod === 'catalog' || mod === 'search') {
    return LIBRARY_ACTION_SPECS.filter(
      (s) =>
        s.module === '*' ||
        s.name === 'notes.search' ||
        s.name === 'notes.create' ||
        s.name === 'journal.search' ||
        s.name === 'journal.create',
    )
  }
  if (mod === 'add') {
    return LIBRARY_ACTION_SPECS.filter((s) => s.name === 'queue.list' || s.name === 'queue.add' || s.name === 'queue.mark' || s.name === 'catalog')
  }
  if (mod === 'organize') {
    return LIBRARY_ACTION_SPECS.filter((s) => s.name.startsWith('queue.') || s.name === 'catalog' || s.name === 'paper_preview')
  }
  const modSpecs = LIBRARY_ACTION_SPECS.filter((s) => s.module === mod)
  return modSpecs.length > 0 ? modSpecs : LIBRARY_ACTION_SPECS.filter((s) => s.module === '*')
}

function prunePaperSummary(summaryObj) {
  const out = {}
  for (const [k, v] of Object.entries(summaryObj || {})) {
    if (v === '' || v === null || v === undefined || v === false) continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

export function createLibraryWorkspaceAdapter({
  papers,
  ensurePrompts,
  ensureEmbodied,
  ensureNotes,
  ensureClip,
  ensureMeeting,
  ensureNews,
  ensureResearch,
  ensureSurvey,
  ensureQueue,
}) {
  async function getContext({ module = '', entityId = '', entityTitle = '', sessionId = '', extra = {} } = {}) {
    const mod = String(module || '').trim().toLowerCase()
    // Free-chat tab inside Library explicitly opts out of workspace context & tool injection
    if (mod === 'general') return null
    const availableActions = specsForModule(mod)
    const compact = Boolean(extra?.promptCompact)

    if (mod === 'clip') {
      const clipMod = await ensureClip()
      const ctxData = await clipMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'journal') {
      const journalMod = await ensureEmbodied()
      const ctxData = await journalMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'notes') {
      const notesMod = await ensureNotes()
      const ctxData = await notesMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'meeting') {
      const meetingMod = await ensureMeeting()
      const ctxData = await meetingMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'news') {
      const newsMod = await ensureNews()
      const ctxData = await newsMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'survey') {
      const surveyMod = await ensureSurvey()
      const ctxData = await surveyMod.getBridgeContext({ entityId, sessionId, extra })
      return { ...ctxData, availableActions }
    }
    if (mod === 'paper') {
      const [prompts, work] = await Promise.all([ensurePrompts(), ensureResearch()])
      const paperId = entityId || paperIdFromSession(sessionId) || ''
      const baseGuide = prompts.getTextSyncFallback?.('paper.session') || ''
      const guide = extra?.noLocalFiles
        ? baseGuide.replace(
            '优先读 parsedPath 全文；图表/公式存疑看原 PDF 页图。无本地权限或查 `[pX-bY]` 用',
            '读取原文用',
          )
        : baseGuide
      const bridgeSessionId = paperId ? `siling-paper-${paperId}` : sessionId || ''
      let summaryObj = prunePaperSummary({ paperId, title: entityTitle || '' })
      let compactLines = null
      if (paperId) {
        try {
          const ctxSnapshot = await work.apply({ op: 'context', paper: paperId }, true)
          const card = ctxSnapshot?.card || {}
          const src = ctxSnapshot?.src || {}
          const st = ctxSnapshot?.state || {}
          const cur = ctxSnapshot?.current || {}
          if (compact) {
            const title = card.title || entityTitle || cur.title || ''
            const extId = card.paperId || ''
            const view = extra?.view || cur.view || ''
            const pageNum = extra?.page || cur.page || 0
            const totalPages = src.numPages || 0
            const metaParts = [
              card.status ? `状态: ${card.status}` : '',
              view ? `视图: ${view}` : '',
              pageNum ? `当前页: 第 ${pageNum} 页${totalPages ? ` (${totalPages} 页)` : ''}` : totalPages ? `共 ${totalPages} 页` : '',
              st.draft ? `待审稿: ${st.draft.kind || 'note'}` : '',
              Array.isArray(st.insights) && st.insights.length ? `洞察: ${st.insights.length}` : '',
              Array.isArray(st.related) && st.related.length ? `相关: ${st.related.length}` : '',
            ].filter(Boolean)
            compactLines = [
              [`paperId: ${paperId}`, extId, title].filter(Boolean).join(' | '),
              metaParts.join(' | '),
              src.parsedPath ? `parsedPath: ${src.parsedPath}` : '',
              src.pdfAbsPath ? `pdfAbsPath: ${src.pdfAbsPath}` : '',
              (extra?.selection || cur.selection) ? `当前选区: ${String(extra?.selection || cur.selection).trim().slice(0, 600)}` : '',
            ].filter(Boolean)
            if (!extra?.hasTopLevelExcerpts && Array.isArray(cur.excerpts) && cur.excerpts.length) {
              for (const ex of cur.excerpts.slice(0, 6)) {
                const txt = String(ex?.text || '').trim().slice(0, 400)
                if (txt) compactLines.push(`引用${ex.page ? `[p.${ex.page}]` : ''}: ${txt}`)
              }
            }
          } else {
            summaryObj = {
              paperId,
              ...ctxSnapshot,
              ...(extra?.view ? { activeView: extra.view } : {}),
              ...(extra?.page ? { pdfPage: extra.page } : {}),
              ...(extra?.selection ? { activeSelection: extra.selection } : {}),
            }
          }
        } catch {}
      }
      if (compact) {
        return {
          promptGuide: guide,
          summaryText: compactLines?.length ? compactLines.join('\n') : [`paperId: ${paperId}`, entityTitle].filter(Boolean).join(' | '),
          availableActions,
          bridgeSessionId,
          skipEntityHeader: true,
          compactActions: true,
          compactActionLines: [
            '- 只读: paper.source(section=页码|query|offset=字符偏移)、paper.note、paper.context',
            '- 写入: paper.propose_note/edit_draft [审阅]、paper.insight、paper.related、paper.matrix、paper.save_to_notes（其余见 uaw_workspace_list）',
          ],
        }
      }
      return {
        promptGuide: guide,
        summaryText: JSON.stringify(summaryObj),
        availableActions,
        bridgeSessionId,
      }
    }
    if (mod === 'add' || mod === 'organize') {
      const [prompts, queueMod] = await Promise.all([ensurePrompts(), ensureQueue()])
      const guide = prompts.getTextSyncFallback?.(`queue.${mod}`) || ''
      const items = await queueMod.queueCommand(papers.root, { op: 'list' }).catch(() => [])
      const unread = items.filter((r) => !r.done)
      const listSample = compact ? (unread.length ? unread : items).slice(0, 8) : items.slice(0, 15)
      return {
        promptGuide: guide,
        summaryText: JSON.stringify(
          prunePaperSummary({
            ...(compact ? {} : { root: papers.root }),
            module: mod,
            queueCount: items.length,
            unreadCount: unread.length,
            recentItems: listSample.map((r) =>
              prunePaperSummary({ id: r.id, title: r.title, done: r.done, date: r.date }),
            ),
          }),
        ),
        availableActions,
      }
    }

    const summaryLines = []
    if (!compact) summaryLines.push(`Library 根目录：${papers.root}`)
    if (mod) summaryLines.push(`当前模块：${mod}`)
    if (entityTitle || entityId) summaryLines.push(`当前对象：${entityTitle || entityId}`)
    return {
      promptGuide:
        '你是 Library 研究工作台助手。可直接调用工作区动作检索论文馆藏、加入待读清单，或将整理好的内容直接新建/写入普通笔记、具身学习日志与研究笔记库，不要仅停留在对话文本中。',
      summaryText: summaryLines.join('\n'),
      availableActions,
    }
  }

  async function executeAction({ action, args = {}, sessionId = '' } = {}) {
    const act = String(action || '').trim()

    // ── Legacy / Catalog actions ──
    if (act === 'catalog') {
      const work = await ensureResearch().catch(() => null)
      if (work?.catalog) {
        await work.catalog.refresh().catch(() => {})
        const cards = await work.cards()
        const q = String(args.query || '').trim().toLowerCase()
        const filtered = q
          ? cards.filter((c) =>
              [c.title, c.paperId, ...(c.tags || []), c.summary].join(' ').toLowerCase().includes(q),
            )
          : cards
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 25))
        return {
          total: filtered.length,
          items: filtered.slice(0, limit).map((c) => ({
            id: c.id,
            paperId: c.paperId,
            title: c.title,
            status: c.status,
            tags: (c.tags || []).slice(0, 10),
            summary: c.summary,
          })),
        }
      }
      await papers.refresh()
      return papers.catalog(args.query || '')
    }
    if (act === 'paper_preview' && (args.paperId || args.id)) {
      const pid = args.paperId || args.id
      const work = await ensureResearch().catch(() => null)
      if (work?.catalog?.items?.has(pid)) {
        return (await work.detail(work.catalog.get(pid))).card
      }
      return papers.preview(pid)
    }

    // ── Clip actions ──
    if (act.startsWith('clip.')) {
      const clipMod = await ensureClip()
      const subAction = act.slice('clip.'.length)
      return clipMod.executeAction({ ...args, action: subAction }, { sessionId })
    }

    // ── Notes (普通笔记) actions ──
    if (act.startsWith('notes.')) {
      const notesMod = await ensureNotes()
      const subAction = act.slice('notes.'.length)
      return notesMod.executeAction(
        { ...args, action: subAction },
        { sessionId, allowFallbackSession: true },
      )
    }

    // ── Journal (具身学习日志) actions ──
    if (act.startsWith('journal.')) {
      const journalMod = await ensureEmbodied()
      const subAction = act.slice('journal.'.length)
      return journalMod.executeAction(
        { ...args, action: subAction },
        { sessionId, allowFallbackSession: true },
      )
    }

    // ── Research Notes (研究笔记库) actions ──
    if (act.startsWith('research_notes.')) {
      const sub = act.slice('research_notes.'.length)
      if (sub === 'search') {
        const items = await searchDestinationNotes({
          root: papers.root,
          journals: {},
          target: 'research-notes',
          query: args.query || '',
          limit: args.limit || 25,
        })
        return { target: 'research-notes', count: items.length, items }
      }
      if (sub === 'read') {
        if (!args.id) throw new Error('research_notes.read 需要提供 id (note_id)')
        return readDestinationNote({
          root: papers.root,
          journals: {},
          target: 'research-notes',
          id: args.id,
          offset: args.offset || 0,
        })
      }
      if (sub === 'create') {
        const receipt = await commitDestinationNote({
          root: papers.root,
          journals: {},
          basket: { items: [] },
          target: 'research-notes',
          mode: 'create',
          title: args.title || '',
          body: args.body || '',
          noteType: args.noteType || 'discussion',
          topics: args.topics || [],
          tags: args.tags || [],
          summary: args.summary || '',
          requestId: 'bridge-rnote-' + randomUUID(),
        })
        return { status: '已创建研究笔记', receipt }
      }
      if (sub === 'append') {
        if (!args.id || !args.body) throw new Error('research_notes.append 需要 id 和 body')
        const current = await readDestinationNote({
          root: papers.root,
          journals: {},
          target: 'research-notes',
          id: args.id,
        })
        const rev = args.revision ?? current.revision
        const res = await notesCli(
          papers.root,
          ['append', args.id, '--revision', String(rev), '--file', '-', '--request-id', 'bridge-rnote-' + randomUUID()],
          {},
          String(args.body).trim(),
        )
        return { status: '已追加到研究笔记', note: res.note, path: res.path || '' }
      }
      throw new Error(`未知研究笔记动作: ${act}`)
    }

    // ── Meeting actions ──
    if (act.startsWith('meeting.')) {
      const meetingMod = await ensureMeeting()
      const subAction = act.slice('meeting.'.length)
      return meetingMod.executeAction({ ...args, action: subAction }, { sessionId })
    }

    // ── Paper actions ──
    if (act.startsWith('paper.')) {
      const sub = act.slice('paper.'.length)
      if (sub === 'save_to_notes') {
        const [embodied, notes] = await Promise.all([ensureEmbodied(), ensureNotes()])
        const target = args.target === 'journal' ? 'journal' : 'notes'
        const receipt = await commitDestinationNote({
          root: papers.root,
          journals: { journal: embodied, notes },
          basket: { items: [] },
          target,
          mode: 'create',
          group: args.group || '专题笔记',
          title: args.title || '论文讨论摘录',
          body: args.body || '',
          topics: args.topics || [],
          tags: args.tags || [],
          summary: args.summary || '',
          requestId: 'paper-note-' + randomUUID(),
          addFrontmatterIfMissing: true,
        })
        return { status: '已保存到工作区笔记', receipt }
      }
      const work = await ensureResearch()
      const paperId = args.paper || args.paperId || paperIdFromSession(sessionId) || ''
      if (!paperId) throw new Error(`${act} 需要提供 paper 编号`)
      const mappedOp = sub === 'mark_read' ? 'mark' : sub
      const allowedOps = new Set([
        'context',
        'preview',
        'source',
        'note',
        'history',
        'discussion',
        'skill',
        'related',
        'matrix',
        'insight',
        'begin',
        'publish',
        'propose_note',
        'edit_draft',
        'mark',
      ])
      if (!allowedOps.has(mappedOp)) throw new Error(`未知论文动作: ${act}`)
      return work.apply({ ...args, op: mappedOp, paper: paperId, chat: sessionId }, true)
    }

    // ── Survey actions ──
    if (act.startsWith('survey.')) {
      const surveyMod = await ensureSurvey()
      const subMap = {
        list: 'listSurveys',
        read: 'readSurvey',
        read_paper: 'readPaper',
        add_papers: 'addPapers',
        update_meta: 'updateMeta',
        export_note: 'exportNote',
      }
      const rawSub = act.slice('survey.'.length)
      const op = subMap[rawSub] || rawSub
      return surveyMod.executeAction({ ...args, op }, { sessionId })
    }

    // ── News actions ──
    if (act.startsWith('news.')) {
      const newsMod = await ensureNews()
      const subAction = act.slice('news.'.length)
      return newsMod.executeAction({ ...args, action: subAction }, { sessionId })
    }

    // ── Queue actions ──
    if (act.startsWith('queue.')) {
      const queueMod = await ensureQueue()
      const subAction = act.slice('queue.'.length)
      return queueMod.executeBridgeAction({ ...args, action: subAction })
    }

    throw new Error(`未知 Library 动作: ${act}`)
  }

  return {
    actions: LIBRARY_ACTION_SPECS.map((s) => s.name),
    actionSpecs: LIBRARY_ACTION_SPECS,
    getContext,
    executeAction,
  }
}
