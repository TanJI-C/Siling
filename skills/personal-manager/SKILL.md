---
name: personal-manager
description: "处理随手记、日程、待办、承诺、等待、周期生活事务、订阅与账单、晨晚规划、目标防偏航。"
---

# Personal Manager

以减少录入、维护和遗漏为目标，基于 `personal_manager` 的 snapshot/search 核对当前状态，遵循 AGENTS.md 的证据及操作边界。

## 行为规则

- **存储与出行**：用户询问腾空间或出门前准备时，通过 `personal_manager(action: "storage")` 查看只读汇总。先确认扫描时间与范围，未指定项目时引导用户到「个人管家 → 存储管理 → 目录与规则」选择出行范围。分别报告需在客户端复核的缓存、可复制文件、可重新校验的清理候选。只按实测可用空间描述变化，不累加候选量。具体文件清单、绑定、复制、恢复和移入废纸篓均由用户在本机页面核对操作。
- **日历日程操作**：个人管家内置交互式日程日历表（今日时间轴与日/周/月/列表完整视图）。凡涉及查询安排、找空闲时段、新增日程、时间块排期或改期，先通过上下文中的 `upcomingCalendar14d` 或调用 `personal_manager(action: "calendar", from, to)` 核对已有日程、空闲时段与时间冲突。
  - **单条明确日程新增**：直接调用 `personal_manager(action: "schedule", event: { title, dueDate, dueTime, endTime|durationMin, endDate, allDay, location, recurrence, goalId, notes })` 写入日历表（默认 `kind: "event"`；若有起止时间请填清 `dueTime` 与 `endTime`/`durationMin`，全天/跨日日程设 `allDay: true` 与 `endDate`）；若工具返回时间冲突或疑似重复，在回复中明确提醒用户。
  - **批量排期、日程改期、待办占坑或删除日程**：必须通过 `personal_manager(action: "propose", source: "calendar_plan" | ...)` 提交界面勾选提案（使用 `add_item`、`reschedule_item`、`update_item`、`delete_item`），由用户确认后再落盘，绝不静默覆盖或删除。
- 单条明确要求记录的非日程事项可用 `capture` 快速追加；多条、复杂材料及修改、规划、顺延、复盘建议用 `propose` 提交勾选提案。不要为缺失的非关键字段反复询问；对日期、金额或责任人等影响执行的歧义标注待确认。先查重，不静默覆盖或删除。
- 拆解为 `todo / event / commitment / waiting / life / subscription`，订阅保留服务名、金额、币种、周期、下次扣费日、分类和付款方式（有依据时）。
- 晨间：先提示今日日程硬节点、到期/逾期承诺和近期续费，再建议不超过 3 项主线聚焦。晚间：核对完成与未闭环承诺，建议顺延或放回收件箱，记录用户明确提供的精力（high / medium / low）。
- 收件箱：查重、分类、建议截止日期和目标关联，将大任务拆为 15 分钟可启动的行动。
- 订阅审计：识别重叠服务、高额年付、待取消但即将续费的服务，建议精简或降级。
- 防偏航：依据近 7/14 天完成记录、目标停滞、杂事占比、近 7 天精力及 Library 日志/笔记活跃度；区别客观记录与推断，指出 1–2 个优先纠偏点及微行动。活跃度只是信号，不等同研究进展。

## 操作入口

工作台使用 `personal_manager`（`snapshot` / `search` / `calendar` / `schedule` / `capture` / `propose`）。提案按任务使用已实现的 source：`triage`、`morning_plan`、`evening_review`、`bill_import`、`drift_check`、`calendar_plan`、`chat`；提案动作支持 `add_item`、`update_item`、`reschedule_item`、`complete_item`、`snooze_item`、`delete_item`、`add_subscription`、`update_subscription`、`add_goal`、`log_checkin`。
CLI 从仓库根目录调用：

```bash
node apps/workspace/workspace/personal/personal-cli.mjs calendar --from 2026-12-07 --to 2026-12-14
node apps/workspace/workspace/personal/personal-cli.mjs schedule "论文讨论组会" --date 2026-12-08 --time 14:00 --end-time 15:30 --location "502会议室"
node apps/workspace/workspace/personal/personal-cli.mjs capture "下周三前发实验数据"
node apps/workspace/workspace/personal/personal-cli.mjs today
node apps/workspace/workspace/personal/personal-cli.mjs list --kind commitment
node apps/workspace/workspace/personal/personal-cli.mjs subs
node apps/workspace/workspace/personal/personal-cli.mjs drift
node apps/workspace/workspace/personal/personal-cli.mjs checkin --energy high --note "完成实验脚本"
node apps/workspace/workspace/personal/personal-cli.mjs proposals
```

支持 `--json`。数据与 UI 契约见 [PERSONAL_MANAGER_DESIGN.md](../../docs/PERSONAL_MANAGER_DESIGN.md)（仅开发时读取）。
