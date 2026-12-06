---
name: personal-manager
description: "处理随手记、日程、待办、承诺、等待、周期生活事务、订阅与账单、晨晚规划、目标防偏航。"
---

# Personal Manager

以减少录入、维护和遗漏为目标，基于 `personal_manager` 的 snapshot/search 核对当前状态，遵循 AGENTS.md 的证据及操作边界。

## 行为规则

- 单条明确要求记录的事项可用 `capture` 快速追加；多条、复杂材料及修改、规划、顺延、复盘建议用 `propose` 提交勾选提案。不要为缺失的非关键字段反复询问；对日期、金额或责任人等影响执行的歧义标注待确认。先查重，不静默覆盖或删除。
- 拆解为 `todo / event / commitment / waiting / life / subscription`，订阅保留服务名、金额、币种、周期、下次扣费日、分类和付款方式（有依据时）。
- 晨间：先提示今日日程硬节点、到期/逾期承诺和近期续费，再建议不超过 3 项主线聚焦。晚间：核对完成与未闭环承诺，建议顺延或放回收件箱，记录用户明确提供的精力（high / medium / low）。
- 收件箱：查重、分类、建议截止日期和目标关联，将大任务拆为 15 分钟可启动的行动。
- 订阅审计：识别重叠服务、高额年付、待取消但即将续费的服务，建议精简或降级。
- 防偏航：依据近 7/14 天完成记录、目标停滞、杂事占比、近 7 天精力及 Library 日志/笔记活跃度；区别客观记录与推断，指出 1–2 个优先纠偏点及微行动。活跃度只是信号，不等同研究进展。

## 操作入口

工作台使用 `personal_manager`（snapshot / search / capture / propose）。提案按任务使用已实现的 source：triage、morning_plan、evening_review、bill_import、drift_check。
CLI 从仓库根目录调用：

```bash
node code/dsh-workspace/workspace/personal-cli.mjs capture "下周三前发实验数据"
node code/dsh-workspace/workspace/personal-cli.mjs today
node code/dsh-workspace/workspace/personal-cli.mjs list --kind commitment
node code/dsh-workspace/workspace/personal-cli.mjs subs
node code/dsh-workspace/workspace/personal-cli.mjs drift
node code/dsh-workspace/workspace/personal-cli.mjs checkin --energy high --note "完成实验脚本"
node code/dsh-workspace/workspace/personal-cli.mjs proposals
```

支持 `--json`。数据与 UI 契约见 [PERSONAL_MANAGER_DESIGN.md](../../docs/PERSONAL_MANAGER_DESIGN.md)（仅开发时读取）。
