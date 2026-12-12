import React, { useMemo } from 'react'

const ASSEMBLY_LABELS = {
  prompt: '可编辑 Prompt',
  context: '运行时动态上下文',
  skill: '关联 Skill / 规范',
}

function Hotspot({
  id,
  activeId,
  compact,
  slotsById,
  onSelect,
  className = '',
  badge,
  children,
}) {
  const slot = slotsById.get(id)
  const isSelected = activeId === id
  const isDimmed = compact && activeId && !isSelected
  const customized = !!slot?.isCustomized
  return (
    <button
      type="button"
      className={`pm-hotspot ${className}`}
      data-slot={id}
      data-selected={isSelected ? 'true' : undefined}
      data-dimmed={isDimmed ? 'true' : undefined}
      data-custom={customized ? 'true' : undefined}
      title={slot ? `${slot.name}（${slot.id}）` : id}
      onClick={(e) => {
        e.stopPropagation()
        onSelect?.(id)
      }}
    >
      <span className="pm-hotspot-dot" aria-hidden="true" />
      <span className="pm-hotspot-label">{children}</span>
      {badge && <span className="pm-hotspot-tag">{badge}</span>}
    </button>
  )
}

function ScreenTopBar({ activeNav, slotsById, activeId, compact, onSelect }) {
  const items = ['全部', '待读', '在读', '已读', '具身日志', '普通笔记', '每日资讯', '深度调研', 'Prompt 管理']
  return (
    <div className="pm-mock-topbar">
      <div className="pm-mock-nav">
        <span className="pm-mock-logo" aria-hidden="true">▤</span>
        {items.map((item) => (
          <span key={item} className="pm-mock-navitem" data-active={activeNav === item ? 'true' : undefined}>
            {item}
          </span>
        ))}
      </div>
      <div className="pm-mock-toptools">
        <span className="pm-mock-ghost-btn">普通对话</span>
        <Hotspot
          id="queue.add"
          activeId={activeId}
          compact={compact}
          slotsById={slotsById}
          onSelect={onSelect}
          className="pm-hotspot-inline"
        >
          ＋导入论文
        </Hotspot>
      </div>
    </div>
  )
}

function CatalogScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="论文库首页与顶栏界面示意图">
      <ScreenTopBar activeNav="全部" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-split">
        <div className="pm-mock-main">
          <div className="pm-mock-row-between">
            <strong className="pm-mock-h">全部 · 论文库</strong>
            <div className="pm-mock-seg">
              <span>关键词</span>
              <Hotspot
                id="catalog.search"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-inline"
                badge="语义排序"
              >
                ✦ Agent 检索
              </Hotspot>
            </div>
          </div>
          <div className="pm-mock-searchbar">
            <span className="pm-mock-input">描述你要找的研究问题、方法或实验…</span>
            <span className="pm-mock-ghost-btn">筛选</span>
            <Hotspot
              id="catalog.search"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-inline"
            >
              开始检索
            </Hotspot>
          </div>
          <div className="pm-mock-list">
            <div className="pm-mock-cardline">
              <b>Visual-Language-Action Policy with Flow Matching</b>
              <small>匹配理由：语义检索结果会由 Agent 按相关性重排并在此显示中文理由</small>
            </div>
            <div className="pm-mock-cardline">
              <b>Dexterous Manipulation via Tactile World Models</b>
              <small>已读 · 含 First Impression 与完整阅读笔记</small>
            </div>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">浮动「研究助手」任务窗口</div>
          <div className="pm-mock-assistant-tabs">
            <span className="pm-mock-tab">论文库对话</span>
            <span className="pm-mock-tab">自由对话</span>
            <Hotspot
              id="queue.add"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-tab"
            >
              新增待读
            </Hotspot>
            <Hotspot
              id="queue.organize"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-tab"
            >
              整理笔记
            </Hotspot>
          </div>
          <div className="pm-mock-chatbox">
            <p>拖入 PDF、贴链接或发送草稿笔记，对应任务标签会自动注入专属 Prompt。</p>
            <div className="pm-mock-input-bar">输入消息或拖入附件…</div>
          </div>
        </aside>
      </div>
    </div>
  )
}

function PaperScreen({ slotsById, activeId, compact, onSelect }) {
  const activeTab =
    activeId === 'paper.note'
      ? '笔记'
      : activeId === 'paper.insight'
        ? '洞察'
        : activeId === 'paper.deep' || activeId === 'paper.verify'
          ? '原文'
          : activeId === 'paper.chatExplain'
            ? 'PDF'
            : '速览'
  const tabs = ['PDF', '速览', '原文', '笔记', '洞察', '相关工作', '比较', '讨论', '历史']
  return (
    <div className="pm-mock-window" aria-label="论文详情页界面示意图">
      <ScreenTopBar activeNav="全部" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-split">
        <div className="pm-mock-main">
          <div className="pm-mock-crumb">‹ 返回列表 · 已读 · arxiv:2601.xxxxx</div>
          <strong className="pm-mock-h">论文详情页（单篇精读工作台）</strong>
          <div className="pm-mock-actionbar">
            <Hotspot
              id="paper.impression"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-inline"
              badge="主按钮"
            >
              生成 First Impression
            </Hotspot>
            <Hotspot
              id="paper.note"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-inline"
            >
              生成研究笔记
            </Hotspot>
            <div className="pm-mock-dropdown">
              <span className="pm-mock-dropdown-label">研究动作 ▾</span>
              <div className="pm-mock-dropdown-items">
                <Hotspot
                  id="paper.deep"
                  activeId={activeId}
                  compact={compact}
                  slotsById={slotsById}
                  onSelect={onSelect}
                  className="pm-hotspot-mini"
                >
                  深度解读
                </Hotspot>
                <Hotspot
                  id="paper.verify"
                  activeId={activeId}
                  compact={compact}
                  slotsById={slotsById}
                  onSelect={onSelect}
                  className="pm-hotspot-mini"
                >
                  核验依据
                </Hotspot>
              </div>
            </div>
          </div>

          <div className="pm-mock-tabs">
            {tabs.map((t) => (
              <span key={t} className="pm-mock-tab" data-active={activeTab === t ? 'true' : undefined}>
                {t}
              </span>
            ))}
          </div>

          <div className="pm-mock-selection-bar">
            <span>PDF 划词选区 · “该方法在长时域任务上提升 14%…”</span>
            <Hotspot
              id="paper.deep"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-mini"
            >
              论文导读
            </Hotspot>
            <Hotspot
              id="paper.chatExplain"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-mini"
            >
              解释选区
            </Hotspot>
            <Hotspot
              id="paper.verify"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-mini"
            >
              核验
            </Hotspot>
          </div>

          <div className="pm-mock-subpanels">
            <div className="pm-mock-panel">
              <div className="pm-mock-panel-head">
                <span>笔记 Tab 工具栏</span>
                <Hotspot
                  id="paper.note"
                  activeId={activeId}
                  compact={compact}
                  slotsById={slotsById}
                  onSelect={onSelect}
                  className="pm-hotspot-mini"
                >
                  让 Agent 更新笔记
                </Hotspot>
              </div>
              <small>输出带 Layer 0 YAML + 8 字段 First Impression 的待审阅草稿</small>
            </div>
            <div className="pm-mock-panel">
              <div className="pm-mock-panel-head">
                <span>洞察 Tab 工具栏</span>
                <Hotspot
                  id="paper.insight"
                  activeId={activeId}
                  compact={compact}
                  slotsById={slotsById}
                  onSelect={onSelect}
                  className="pm-hotspot-mini"
                >
                  从讨论提取洞察
                </Hotspot>
              </div>
              <small>按 Insight → Mechanism → Evidence 提取结构化洞察</small>
            </div>
          </div>
        </div>

        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">右侧浮动「研究助手」</div>
          <Hotspot
            id="paper.session"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="持续注入"
          >
            论文对话
          </Hotspot>
          <div className="pm-mock-chatbox">
            <div className="pm-mock-ctx-pill">当前页面 · {activeTab} · 划词选区</div>
            <p>所有一键动作也在此会话中运行，并持续携带论文上下文。</p>
          </div>
        </aside>
      </div>
    </div>
  )
}

function CompareScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="论文比较页界面示意图">
      <ScreenTopBar activeNav="全部" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body">
        <div className="pm-mock-main">
          <div className="pm-mock-tabs">
            {['速览', '原文', '笔记', '洞察', '相关工作', '比较', '讨论', '历史'].map((t) => (
              <span key={t} className="pm-mock-tab" data-active={t === '比较' ? 'true' : undefined}>
                {t}
              </span>
            ))}
          </div>
          <div className="pm-mock-actionbar">
            <Hotspot
              id="paper.delta"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-inline"
              badge="逐格填表"
            >
              分析当前比较
            </Hotspot>
            <Hotspot
              id="paper.comparisonNote"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-inline"
              badge="Synthesis"
            >
              生成比较笔记
            </Hotspot>
          </div>
          <div className="pm-mock-matrix">
            <div className="pm-mock-matrix-row pm-mock-matrix-head">
              <span>比较维度</span>
              <span>论文 A（主论文）</span>
              <span>论文 B（对比论文）</span>
            </div>
            <div className="pm-mock-matrix-row">
              <b>技术机制</b>
              <span>离散动作 Token + 自回归 ▸ 依据</span>
              <span>连续 Flow Matching ▸ 依据</span>
            </div>
            <div className="pm-mock-matrix-row">
              <b>实质增量</b>
              <span>继承预训练主干，新增高频控频 ▸ 依据</span>
              <span>对齐相同评测协议，缺真机消融 ▸ 依据</span>
            </div>
          </div>
          <div className="pm-mock-actionbar pm-mock-dim-bar">
            <span className="pm-mock-crumb">点击任意维度行后：</span>
            <Hotspot
              id="paper.delta"
              activeId={activeId}
              compact={compact}
              slotsById={slotsById}
              onSelect={onSelect}
              className="pm-hotspot-mini"
            >
              深入分析此维度
            </Hotspot>
            <span className="pm-mock-ghost-btn">保留跨论文洞察</span>
          </div>
        </div>
      </div>
    </div>
  )
}

function JournalScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="具身学习日志界面示意图">
      <ScreenTopBar activeNav="具身日志" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-journal">
        <aside className="pm-mock-side">
          <div className="pm-mock-tabs">
            <span className="pm-mock-tab" data-active="true">专题笔记</span>
            <span className="pm-mock-tab">每日日志</span>
          </div>
          <div className="pm-mock-cardline"><b>VLA 动作表示对比</b></div>
          <div className="pm-mock-cardline"><span>2026-12-05 实验记录</span></div>
        </aside>
        <div className="pm-mock-main">
          <div className="pm-mock-row-between">
            <strong className="pm-mock-h">具身学习日志</strong>
            <div className="pm-mock-actionbar">
              <Hotspot
                id="journal.metadata"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-mini"
                badge="批量"
              >
                补全元信息
              </Hotspot>
              <span className="pm-mock-ghost-btn">写今天</span>
            </div>
          </div>
          <div className="pm-mock-meta-box">
            <div className="pm-mock-panel-head">
              <span>▾ 检索元信息（YAML Frontmatter）</span>
              <Hotspot
                id="journal.metadata"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-inline"
                badge="直连 LLM / 手动触发"
              >
                生成 / 更新元信息
              </Hotspot>
            </div>
            <small>手动触发抽取 type、retrieval_summary、retrieval_keywords、research_problems 与 retrieval_questions</small>
          </div>
          <div className="pm-mock-editor-area">
            <p>## 核心观察</p>
            <p className="pm-mock-highlight-text">划选正文片段会自动同步到右侧日志对话，需更新检索元信息时可手动点击上方按钮。</p>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">浮动「研究助手」</div>
          <Hotspot
            id="notes.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="日志/笔记共用"
          >
            日志与笔记对话 · 共用指令
          </Hotspot>
          <div className="pm-mock-chatbox">
            <div className="pm-mock-ctx-pill">当前文档 + 自动/手动划词引用</div>
            <p>可检索全库日志并用 propose 生成待审阅追加草稿。</p>
          </div>
        </aside>
      </div>
    </div>
  )
}

function NotesScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="普通笔记界面示意图">
      <ScreenTopBar activeNav="普通笔记" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-journal">
        <aside className="pm-mock-side">
          <div className="pm-mock-tabs">
            <span className="pm-mock-tab" data-active="true">专题笔记</span>
            <span className="pm-mock-tab">每日日志</span>
          </div>
          <div className="pm-mock-cardline"><b>Agentic RL / GRPO 笔记</b></div>
          <div className="pm-mock-cardline"><span>FSDP 学习笔记</span></div>
        </aside>
        <div className="pm-mock-main">
          <div className="pm-mock-row-between">
            <strong className="pm-mock-h">普通笔记</strong>
            <div className="pm-mock-actionbar">
              <Hotspot
                id="journal.metadata"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-mini"
                badge="共用元信息"
              >
                补全元信息
              </Hotspot>
              <span className="pm-mock-ghost-btn">＋ 新建笔记</span>
              <span className="pm-mock-ghost-btn">写今天</span>
            </div>
          </div>
          <div className="pm-mock-meta-box">
            <div className="pm-mock-panel-head">
              <span>▾ 检索元信息（YAML Frontmatter）</span>
              <span className="pm-mock-ghost-btn">共用 journal.metadata</span>
            </div>
            <small>与具身日志共用统一 Layer 0 YAML 检索元信息规范</small>
          </div>
          <div className="pm-mock-editor-area">
            <p>## 核心原理</p>
            <p className="pm-mock-highlight-text">划选通用学习笔记内容自动同步到右侧「笔记对话」，支持独立检索与审阅追加。</p>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">浮动「研究助手」</div>
          <Hotspot
            id="notes.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="对话自动注入"
          >
            笔记对话 · 上下文指令
          </Hotspot>
          <div className="pm-mock-chatbox">
            <div className="pm-mock-ctx-pill">当前笔记 + 自动/手动划词引用</div>
            <p>通过 siling_notes 检索普通笔记并生成待审阅追加草稿。</p>
          </div>
          <Hotspot
            id="clip.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="随手剪藏浮窗"
          >
            随手剪藏 · 跨端整理指令
          </Hotspot>
          <Hotspot
            id="meeting.minutes"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="会议语音页"
          >
            会议语音 · 智能纪要指令
          </Hotspot>
        </aside>
      </div>
    </div>
  )
}

function NewsScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="每日资讯界面示意图">
      <ScreenTopBar activeNav="每日资讯" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-journal">
        <aside className="pm-mock-side">
          <div className="pm-mock-tabs">
            <span className="pm-mock-tab" data-active="true">全部</span>
            <span className="pm-mock-tab">未读</span>
            <span className="pm-mock-tab">收藏</span>
          </div>
          <div className="pm-mock-cardline"><b>2026-12-05</b><small>未读</small></div>
          <div className="pm-mock-cardline"><span>2026-12-04</span><small>已读</small></div>
        </aside>
        <div className="pm-mock-main">
          <div className="pm-mock-row-between">
            <strong className="pm-mock-h">2026-12-05 具身与 AI 日报</strong>
            <div className="pm-mock-actionbar">
              <Hotspot
                id="news.chat"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-inline"
                badge="带本期期号"
              >
                讨论本期
              </Hotspot>
              <span className="pm-mock-ghost-btn">标为已读</span>
            </div>
          </div>
          <div className="pm-mock-editor-area">
            <p>汇总 GitHub Trending、Hugging Face、arXiv 与中文媒体进展，保留来源链接与覆盖缺口。</p>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">浮动「研究助手」</div>
          <Hotspot
            id="news.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="对话自动注入"
          >
            资讯对话 · 本期上下文
          </Hotspot>
          <div className="pm-mock-chatbox">
            <div className="pm-mock-ctx-pill">当前日报 · 2026-12-05（archive）</div>
            <p>围绕当期日报追问、展开重点报道或与馆藏论文对照。</p>
          </div>
        </aside>
      </div>
    </div>
  )
}

function SurveyScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="深度调研界面示意图">
      <ScreenTopBar activeNav="深度调研" {...{ slotsById, activeId, compact, onSelect }} />
      <div className="pm-mock-body pm-mock-body-journal">
        <aside className="pm-mock-side">
          <div className="pm-mock-cardline"><b>＋ 新建深度调研</b></div>
          <div className="pm-mock-cardline"><b>VLA World Models 调研</b><small>12 篇论文 · 已完成</small></div>
          <div className="pm-mock-cardline"><span>Agentic RL 奖励验证</span><small>8 篇论文 · 草稿</small></div>
        </aside>
        <div className="pm-mock-main">
          <div className="pm-mock-row-between">
            <strong className="pm-mock-h">Research Landscape &amp; Open Problems</strong>
            <div className="pm-mock-actionbar">
              <Hotspot
                id="survey.report"
                activeId={activeId}
                compact={compact}
                slotsById={slotsById}
                onSelect={onSelect}
                className="pm-hotspot-inline"
                badge="7 章节报告"
              >
                开始 / 重新调研
              </Hotspot>
              <span className="pm-mock-ghost-btn">归档到专题</span>
            </div>
          </div>
          <div className="pm-mock-tabs">
            <span className="pm-mock-tab" data-active="true">调研报告</span>
            <span className="pm-mock-tab">关联论文 12</span>
          </div>
          <div className="pm-mock-subpanels">
            <div className="pm-mock-panel">
              <div className="pm-mock-panel-head">
                <span>报告结构（Intuition First）</span>
              </div>
              <small>Executive Summary · 研究演进 · 现状与前沿 · 核心瓶颈 · 已有共识 · 评估证据 · 研究机会</small>
            </div>
            <div className="pm-mock-panel">
              <div className="pm-mock-panel-head">
                <span>论文联动（检索结果直连论文库）</span>
              </div>
              <small>自动抽取报告引用论文 → 一键下载 PDF 入库 · 一键生成精读笔记 · 勾选进入论文比较</small>
            </div>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">浮动「研究助手」</div>
          <Hotspot
            id="survey.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="对话自动注入"
          >
            调研对话 · 迭代修订
          </Hotspot>
          <div className="pm-mock-chatbox">
            <div className="pm-mock-ctx-pill">当前调研 + 划词选区 + 本地馆藏工具</div>
            <p>支持追问某个技术路线、补充检索论文并实时回写主区报告。</p>
          </div>
        </aside>
      </div>
    </div>
  )
}

function PersonalScreen({ slotsById, activeId, compact, onSelect }) {
  return (
    <div className="pm-mock-window" aria-label="个人管理工作区界面示意图">
      <div className="pm-mock-topbar">
        <div className="pm-mock-nav">
          <span className="pm-mock-navitem">Agent 工作台</span>
          <span className="pm-mock-navitem">Library</span>
          <span className="pm-mock-navitem" data-active="true">个人管家</span>
          <span className="pm-mock-navitem" data-active="true">今日</span>
          <span className="pm-mock-navitem">日程日历</span>
          <span className="pm-mock-navitem">事项与承诺</span>
          <span className="pm-mock-navitem">订阅与生活</span>
          <span className="pm-mock-navitem">目标与防偏航</span>
        </div>
        <div className="pm-mock-toptools">
          <span className="pm-mock-ghost-btn">⚙ 设置</span>
        </div>
      </div>
      <div className="pm-mock-body pm-mock-body-split">
        <div className="pm-mock-main">
          <div className="pm-mock-list">
            <div className="pm-mock-cardline">
              <b>今日日程日历表 & 聚焦（≤3 项） · 承诺与等待雷达</b>
              <small>所有 AI 日程排期、随手记、晨晚规划与拆解提案统一经右下角「个人管家」操作</small>
            </div>
            <div className="pm-mock-cardline">
              <b>账户订阅月均支出 & 主线目标防偏航</b>
              <small>联动 Library 近 7 天日志活跃度、停滞天数与 7 天精力节律</small>
            </div>
          </div>
        </div>
        <aside className="pm-mock-assistant">
          <div className="pm-mock-assistant-head">右下角持久「个人管家」（与 Library 共用同一窗口）</div>
          <Hotspot
            id="personal.chat"
            activeId={activeId}
            compact={compact}
            slotsById={slotsById}
            onSelect={onSelect}
            className="pm-hotspot-block"
            badge="实时快照注入"
          >
            个人管家 · 随手记 / 晨晚规划 / 防偏航
          </Hotspot>
          <div className="pm-mock-chatbox">
            <p>支持随手记、账单识别、晨间规划、晚间收尾与防偏航体检，提案卡片推送主区一键采纳。</p>
          </div>
        </aside>
      </div>
    </div>
  )
}

export function ScreenCanvas({ screenId, slots, activeId, compact = false, onSelect }) {
  const slotsById = useMemo(() => new Map((slots || []).map((s) => [s.id, s])), [slots])
  const props = { slotsById, activeId, compact, onSelect }
  if (screenId === 'catalog') return <CatalogScreen {...props} />
  if (screenId === 'paper') return <PaperScreen {...props} />
  if (screenId === 'compare') return <CompareScreen {...props} />
  if (screenId === 'journal') return <JournalScreen {...props} />
  if (screenId === 'notes') return <NotesScreen {...props} />
  if (screenId === 'news') return <NewsScreen {...props} />
  if (screenId === 'survey') return <SurveyScreen {...props} />
  if (screenId === 'personal') return <PersonalScreen {...props} />
  return <CatalogScreen {...props} />
}

export function InjectionDetails({ slot, onJumpSkill }) {
  const v = slot?.visual
  const primaryInj = slot?.injections?.[0]
  if (!v && !primaryInj) return null
  return (
    <details className="pm-tech-details">
      <summary>展开注入流向与底层定位（{primaryInj?.contextName || 'runtime'}）</summary>
      <div className="pm-tech-body">
        {v && (
          <div className="pm-pipe-steps">
            <div className="pm-pipe-step">
              <div className="pm-pipe-num">1 · 界面触发</div>
              <strong>{v.triggerLabel}</strong>
              <p>{v.triggerLocation}</p>
            </div>
            <div className="pm-pipe-step">
              <div className="pm-pipe-num">2 · 拼装发给模型</div>
              <div className="pm-assembly-stack">
                {(v.assembly || []).map((block, idx) => (
                  <div key={idx} className="pm-assembly-block" data-kind={block.kind}>
                    <span className="pm-assembly-kicker">{ASSEMBLY_LABELS[block.kind] || block.kind}</span>
                    <strong>{block.label}</strong>
                    <span>{block.detail}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="pm-pipe-step">
              <div className="pm-pipe-num">3 · 注入与产出</div>
              <strong>{primaryInj?.mode === 'direct_llm' ? '直连 LLM System' : '对话会话自动注入'}</strong>
              <p>{v.channelHuman}</p>
              <p className="pm-pipe-out-line">落点：{v.outputTarget}</p>
            </div>
          </div>
        )}
        {primaryInj && (
          <div className="pm-tech-meta">
            <span>通道：<code>{primaryInj.channel}</code></span>
            <span>代码：<code>{primaryInj.codeRef}</code></span>
            {slot.linkedSkills?.length > 0 && onJumpSkill && (
              <span className="pm-tech-skills">
                Skill：
                {slot.linkedSkills.map((sk) => (
                  <button
                    key={sk.name}
                    type="button"
                    className="lw-link"
                    onClick={() => onJumpSkill(sk.name)}
                  >
                    {sk.name}
                  </button>
                ))}
              </span>
            )}
          </div>
        )}
      </div>
    </details>
  )
}

export function WorkspaceVisualMap({
  screens,
  slots,
  activeScreenId,
  onSelectScreen,
  selectedSlotId,
  onSelectSlot,
  onEditSlot,
  onLocateSlot,
  onJumpSkill,
}) {
  const slotsById = useMemo(() => new Map((slots || []).map((s) => [s.id, s])), [slots])
  const screen = screens.find((s) => s.id === activeScreenId) || screens[0]
  const screenSlots = useMemo(
    () => (screen?.slots || []).map((id) => slotsById.get(id)).filter(Boolean),
    [screen, slotsById],
  )
  const activeSlot =
    screenSlots.find((s) => s.id === selectedSlotId) || screenSlots[0] || slots[0] || null
  const activeVisual = activeSlot?.visual
  const contextBlocks = (activeVisual?.assembly || []).filter((b) => b.kind === 'context')

  return (
    <section className="pm-map-root" aria-label="工作台界面可视化地图">
      <div className="pm-screen-bar">
        <div className="pm-screen-strip" role="tablist" aria-label="选择工作台界面">
          {screens.map((sc) => {
            const scSlots = sc.slots.map((id) => slotsById.get(id)).filter(Boolean)
            const customCount = scSlots.filter((s) => s.isCustomized).length
            const isCurrent = sc.id === screen?.id
            return (
              <button
                key={sc.id}
                type="button"
                role="tab"
                className="pm-screen-pill"
                aria-selected={isCurrent}
                onClick={() => {
                  onSelectScreen(sc.id)
                  if (!sc.slots.includes(selectedSlotId) && sc.slots[0]) {
                    onSelectSlot(sc.slots[0])
                  }
                }}
              >
                <span>{sc.shortName}</span>
                <small>{scSlots.length}</small>
                {customCount > 0 && <i className="pm-legend-dot" data-kind="custom" aria-label="含已自定义项" />}
              </button>
            )
          })}
        </div>
        <div className="pm-map-legend" aria-label="图例">
          <span><i className="pm-legend-dot" data-kind="spot" />点击高亮控件查看对应 Prompt</span>
          <span><i className="pm-legend-dot" data-kind="custom" />已自定义</span>
        </div>
      </div>

      {screen && (
        <div className="pm-map-stage">
          <div className="pm-map-canvas-col">
            <ScreenCanvas
              screenId={screen.id}
              slots={slots}
              activeId={activeSlot?.id}
              onSelect={(id) => {
                const target = slotsById.get(id)
                if (target?.visual?.screen && target.visual.screen !== screen.id) {
                  onSelectScreen(target.visual.screen)
                }
                onSelectSlot(id)
              }}
            />
          </div>

          <aside className="pm-map-inspector" aria-label="已选触发点详情">
            {activeSlot ? (
              <>
                <div className="pm-inspector-head">
                  <div className="pm-detail-kicker">
                    <code>{activeSlot.id}</code>
                    {activeSlot.isCustomized && <span className="pm-status" data-kind="custom">已自定义</span>}
                  </div>
                  <h3>{activeSlot.name}</h3>
                  <div className="pm-inspector-actions">
                    <button
                      type="button"
                      className="lw-primary"
                      onClick={() => onEditSlot(activeSlot.id)}
                    >
                      编辑此 Prompt
                    </button>
                    {onLocateSlot && (
                      <button
                        type="button"
                        onClick={() => onLocateSlot(activeSlot)}
                      >
                        去真实界面定位 ↗
                      </button>
                    )}
                  </div>
                </div>

                <dl className="pm-kv">
                  {activeVisual?.triggerLocation && (
                    <>
                      <dt>触发位置</dt>
                      <dd>{activeVisual.triggerLocation}</dd>
                    </>
                  )}
                  {contextBlocks.length > 0 && (
                    <>
                      <dt>附带上下文</dt>
                      <dd>{contextBlocks.map((b) => b.detail).join('；')}</dd>
                    </>
                  )}
                  {activeVisual?.outputTarget && (
                    <>
                      <dt>产出落点</dt>
                      <dd>{activeVisual.outputTarget}</dd>
                    </>
                  )}
                  {activeSlot.linkedSkills?.length > 0 && (
                    <>
                      <dt>关联 Skill</dt>
                      <dd className="pm-inline-chips">
                        {activeSlot.linkedSkills.map((sk) => (
                          <button
                            key={sk.name}
                            type="button"
                            className="jr-meta-chip"
                            onClick={() => onJumpSkill?.(sk.name)}
                          >
                            {sk.name}
                          </button>
                        ))}
                      </dd>
                    </>
                  )}
                </dl>

                <div className="pm-inspector-preview">
                  <span className="pm-preview-label">当前生效指令</span>
                  <pre className="pm-readonly-pre pm-preview-snippet">{activeSlot.activePrompt}</pre>
                </div>
              </>
            ) : (
              <p className="lw-empty">点击左侧界面图中的高亮按钮查看对应 Prompt。</p>
            )}
          </aside>
        </div>
      )}
    </section>
  )
}
