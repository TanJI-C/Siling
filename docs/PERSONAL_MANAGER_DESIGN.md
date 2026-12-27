# Personal Manager 工作区设计规范（开发参考）

运行时行为由 [personal-manager/SKILL.md](../skills/personal-manager/SKILL.md) 定义；统一会话、导航、浮窗、配置与桥接以 [AGENT_BASE_WORKSPACE_SPEC.md](AGENT_BASE_WORKSPACE_SPEC.md) 为准。不要把本设计全文注入个人管家对话。

## 设计目标

降低录入、持续维护与界面信息负担。高频视角优先呈现今日聚焦、承诺、近期扣费和目标偏航；避免复杂表单、多入口重复及大屏过载。

借鉴 Things 3 的极简今日视角、Todoist 的自然语言快录、Akiflow 的统一收件箱、Sunsama 的晨晚仪式、Wallos 的多币种与续费管理，以及 Super Productivity/ActivityWatch 的客观活动信号。这些是设计借鉴，不是产品效果统计。

## 职责与数据

确定性本地逻辑负责单条快录、日期/金额/周期解析、折算、到期计算和状态投影；Agent 负责复杂语义拆解、查重、分类、建议与复盘，行为边界见 Skill。跨库活跃度只读，不修改论文库。

- Host API: `POST /api/siling.personal`（含 `calendar` 范围查询与 `scheduleEvent` 结构化排期）
- Agent Context: `siling:personal`（附带今日日程及未来 14 天日历与冲突提醒）
- Agent Tool: `personal_manager`（`snapshot` / `search` / `calendar` / `schedule` / `capture` / `propose` / `storage`）
- CLI: `apps/workspace/workspace/personal/personal-cli.mjs`（含 `calendar` / `schedule`）
- 权威状态：`data/user/personal-manager/state.json`（Git 忽略、原子替换、0600）；尽力投影 `overview.md`。
- 单条 `capture` / `schedule` 仅追加，多条/改期/修改/删除/规划走人工确认 Proposal；不静默删除或覆盖，不触碰 SQLite 或 `papers/`。

## 信息架构

共享唯一 AgentChatWindow，注册个人管家专属预设与隔离会话；不要新增顶栏重复入口、独立输入浮窗或独立运行时。通用几何、导航和交互见底座规范。

| 视角 | 核心内容与能力 |
| --- | --- |
| 今日 | 状态条提供精力打卡。左侧 FullCalendar v7 日历按窗口高度排版，切换视图时卡片保持等高。日概览用 24 小时时间条标出占用时段，依次列出全天事项和定时安排。周概览并排显示七天，月概览显示当月实际周数。同一天排满时可点「+N 项」查看其余安排。右侧显示今日聚焦、承诺与等待、续费及生活到期提醒和轻量偏航提醒。 |
| 日程日历 | 全宽日历与「今日」共用日、周、月概览和列表。日、周视图可切换到「时间轴」拖选时段、移动日程或拉伸时长。支持图层筛选（日程、待办与承诺、生活与订阅、已完成）、重复日程预览、冲突提示和可拖入日历的折叠式待排期事项托盘。 |
| 事项与承诺 | 统一收件箱、待办、日程、承诺、等待、周期事务；类型与状态筛选、内联编辑、可撤销快录。 |
| 订阅与生活 | 折合月/年固定支出、30 天续费；多币种、倒计时、已扣款顺延、待取消、周期任务滚动。 |
| 目标与防偏航 | 3–5 个活跃主线目标；7/14 天推进、停滞天数、7 天主线/杂事占比、精力点阵、Library 活跃信号。 |
| 存储管理 | 只读扫描、应用占用建议、出门前核对、外盘归档与恢复、单独确认后移到废纸篓。仅本机可操作，Agent 只读汇总。 |

存储索引与日程状态独立，接口见 [INTERFACES.md](INTERFACES.md#personal-manager-storage-macos)。首次在「目录与规则」选择本机范围并手动扫描。仅普通视频和归档包可复制。工作资料和应用内部数据受保护。出门前仅核对指定范围、工作目录和保留清单内已登记的归档，外盘离线时显示上次验证记录。目录字节数不代表可释放空间。

快捷动作见现有个人管理 UI 注册，不在设计文档复写 Prompt 或行为阈值。
