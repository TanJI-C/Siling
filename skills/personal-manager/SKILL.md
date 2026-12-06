---
name: personal-manager
description: "个人管理（Personal Manager）工作区与 CLI 操作指南：负责自然语言随手记（待办、日程、我欠谁的承诺、谁欠我的等待、周期生活事务、账户订阅）、晨间规划与晚间收尾、账单拆解、以及结合 Library 活跃度的精力与目标防偏航体检。"
---

# Personal Manager（个人管理工作区与 CLI 指南）

本 Skill 服务于与 Library 共用同一 DSH 底座的「个人管理」工作区。设计规范与数据边界见 [docs/PERSONAL_MANAGER_DESIGN.md](../../docs/PERSONAL_MANAGER_DESIGN.md)。

## 一、日常使用原则

1. **随手记零表单**：用户发来一句自然语言（如“下周三前把数据发给王老师”“Cursor Pro 每月 20 美元 15 号扣款”“周四下午 3 点牙医复诊”），直接调用 CLI 或 `personal_manager` 归类，不反问多余表单字段。
2. **多行/复杂文本走提案确认**：当用户粘贴整段聊天记录、会议纪要、邮件或账单列表时：
   - 先通过 `personal_manager(action: "search")` / `snapshot` 核对已有记录防重复；
   - 拆出结构化的 `todo` / `event` / `commitment` / `waiting` / `life` / `subscription`；
   - 在 DSH 工作区中调用 `personal_manager(action: "propose")` 提交可勾选提案卡片由用户一键确认，**不得静默覆盖或删除已有记录**。
3. **晨间克制，晚间减负**：每日聚焦建议 **≤3 项主线任务**；晚间收尾优先把未完成事项建议顺延或放回收件箱，并记录当日精力（`high` / `medium` / `low`）。
4. **防偏航严守证据边界**：输出目标防偏航体检时，明确区分：
   - **Source facts**：真实完成数、各目标停滞天数、未归类杂事占比、近 7 天精力记录、Library 近 7 天笔记活跃度；
   - **Model inferences**：偏航原因判断与下周 15 分钟微行动建议。

## 二、常用入口

### 1. DSH Web 工作区（推荐日常视觉交互）
- 在顶栏三向工作区切换器中选择 **「个人管理」**（或访问 `#workspace=personal`）。
- 遵循全站统一的 **单 Agent Chat 原则**：右下角常驻可浮动/停靠/最大化的共享 Agent Chat 窗口（切换工作区时保持窗口状态不重置，同时自动切换为当前工作区的预设按钮与严格隔离的会话列表）。在个人管理中点击右下角「个人管家」，即可使用「✦ 随手记/拆解」「✦ 晨间规划」「✦ 晚间收尾」「✦ 整理收件箱」「✦ 贴账单录入」「✦ 订阅体检」「✦ 防偏航体检」等预设；单条随手记由 `personal_manager(action: "capture")` 快速落库，多行文本/账单/规划由 `personal_manager(action: "propose")` 生成可勾选提案卡片。

### 2. 命令行入口（与 Web 工作区同源共享 `data/user/personal-manager/state.json`）

```bash
node code/dsh-workspace/workspace/personal-cli.mjs capture "下周三前把实验数据发给王老师"
node code/dsh-workspace/workspace/personal-cli.mjs today
node code/dsh-workspace/workspace/personal-cli.mjs list --kind commitment
node code/dsh-workspace/workspace/personal-cli.mjs subs
node code/dsh-workspace/workspace/personal-cli.mjs drift
node code/dsh-workspace/workspace/personal-cli.mjs checkin --energy high --note "上午完成实验脚本"
node code/dsh-workspace/workspace/personal-cli.mjs proposals
```

所有命令支持 `--json` 输出。权威数据文件位于 `data/user/personal-manager/state.json`，同时自动投影人类可读概览 `data/user/personal-manager/overview.md`。
