# 每日研究阅读与 AI 资讯汇报

后台准备材料，当前阅读 Agent 直接总结；不调用后台模型代写。单篇即时解读见 [SINGLE_PAPER_WORKFLOW.md](SINGLE_PAPER_WORKFLOW.md)。通用证据与操作规则见 AGENTS.md。

## 每日任务

在原仓库与数据库上执行，不新建 worktree，不改代码。以 Asia/Shanghai 日期为准。

```bash
export PYTHONPATH=code TZ=Asia/Shanghai
python3 -m backend.cli worker --once --prepare-only --limit 20
python3 -m backend.cli daily-input --date YYYY-MM-DD --output data/output/codex/YYYY-MM-DD/input.json
```

`--limit 20` 是推荐数量，不是抓取或阅读上限；遵循现有 arXiv 窗口，不回填全历史。路径中的 `codex` 是既有存储契约，不表示绑定某种运行时。

1. 读 input 的 `preparation_runs`、`papers`、`preferences`、`pending_memory_proposals`、`human_memory`、`recent_reports`。待审偏好不是已确认偏好；冲突如实报告。
2. 阅读每篇实际 `evidence_file`，长文分批；记录覆盖范围。`metadata_only` 表示无正文。与近 14 天报告去重，仅在有新版本、证据或关联时重新展开。
3. 中文日报包含今日重点、优先/低优先阅读及理由、研究机会、后续问题。每篇介绍可独立理解问题、方法、证据、局限；低优先不代表质量差。术语与出处按 AGENTS.md。每篇保留真实「原文」「官方 PDF」（可用时）和「本地 Markdown 正文」链接，不用报告或 evidence JSON 冒充正文。
4. 执行 [COMMUNITY_RADAR.md](COMMUNITY_RADAR.md)；结合实验室一手研究与仓库 Releases 补充未知工作，候选去重后精选（初筛约 15 项、精读 3–5 项，兼顾个人相关性与探索性），不为栏目凑数。非论文条目只存报告 Markdown。
5. 保存 `data/output/codex/YYYY-MM-DD/report.md`；旧稿保留，冲突另存带时间戳文件。用 CLI 归档，`--paper-id` 对每篇真实库内 ID 重复传入：

```bash
python3 -m backend.cli archive-report --date YYYY-MM-DD --file data/output/codex/YYYY-MM-DD/report.md --paper-id PAPER_ID
```

抓取失败、正文不足或阅读不完整用 `--status partial` 并列缺口。同一天数据库只有一份当前日报，历史 Markdown 保留。交付简短摘要和实际报告链接；同日无实质变化不重复通知。

## AI 重大新闻与科学突破

每日检查主要实验室官方 News/Research（OpenAI、Anthropic、Google DeepMind 等）及 Nature、Science、Reuters 等可靠媒体。精选 0–3 条实质新闻，不受个人研究兴趣限制。关注 AI 辅助科学/数学发现、能力突破、重要开源、安全或重大产业事件。注明事件与发布日期、AI/人类各自贡献、重要性、原始链接及验证层级（官方声明、公开证明/代码、形式化、独立复核、同行评议或机构认定）。科学报道核对假设、维度、适用条件与证明/数值结果差异。合并同一事件，只跟进实质验证或修订。

现有跟踪项（用户指定）：OpenAI 2026-09-08 Navier–Stokes 声明 `https://openai.com/index/navier-stokes-solution/`。每次核对是否有独立验证/修订；其声称的光滑外力下有限时间奇点及 Lean 形式化不等同完整问题已获独立确认。

## 模型价格与优惠

关注 GLM、主要提供商和正规云平台的 API 价格、错峰优惠、Coding Plan/订阅、免费额度、配额变化。每日核验官方公告、定价与条款；精选 0–3 条有实际价值的新变化。旧活动仅在条款变化或即将结束且仍有价值时提醒。注明原价/优惠价、币种单位、有效期、时区（换算北京时间）、地区/账号/套餐门槛、配额/速率/并发、领取条件、续费与恢复价；区分输入/输出/缓存/批处理，估算注明负载，未知项据实标注。附官方链接和核验日期；不自动购买或充值。

## 失败与状态

准备模式不分析、不接受记忆、不清理语料、不覆盖日报。每次抓取独立写 `data/output/preparations/YYYY-MM-DD/*.json`；缺当日准备记录时 daily-input 可能回退旧日报或返回 `selection=no_preparation`，不能解释为无新论文。保留失败及部分产物。

## 反馈与偏好

按 research-library 的反馈/记忆规则执行：

```bash
python3 -m backend.cli feedback --paper-id PAPER_ID --event liked --no-model --note '用户理由'
python3 -m backend.cli feedback --paper-id PAPER_ID --event not_relevant --no-model --note '用户理由'
python3 -m backend.cli memory propose --file data/tmp/preference-proposal.json
python3 -m backend.cli memory pending
python3 -m backend.cli memory accept --proposal-id PROPOSAL_ID
python3 -m backend.cli memory reject --proposal-id PROPOSAL_ID --reason '用户理由'
```

提案文件示例（实际以 CLI 契约为准）：

```json
{"proposals":[{"operation":"add","memory_type":"preference","subject":"user","predicate":"interest","value":"查询优化","scope":"long_term","confidence":0.9,"rationale":"用户明确表达研究兴趣","evidence":[{"text":"用户原话","conversation":"实际任务标识或日期"}]}]}
```

## 调度契约

沿用现有每日北京时间 12:00、独立任务「YYYY-MM-DD｜AI 与文献日报」，串行准备 → 阅读，使用原 Library 数据；不要重复启动调度或假设继承上轮聊天。快照原配置为 GPT-6 Astra / Low；这是调度配置，不属于行为 Prompt，不在任务中强制切换模型。实际以现有调度器为准。
