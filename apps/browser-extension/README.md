# Siling · 全网页上游伴随与 ChatGPT 桥接扩展（v0.5.0）

将 Chrome / Edge / Arc 升级为本地 **Siling** 的全网页上游感知层，同时完整保留 `chatgpt.com` 双向 DOM 桥接：

- **全网页上游伴随（任意 `http(s)` 网页）**：
  - **一键带正文 / 选区问随心聊**：自动提取当前划词或清洗后的网页主正文（保留代码块、表格、KaTeX 公式与来源链接），若原生 `Siling.app` 在线则直接弹起桌面置顶「随心聊」浮窗，离线时自动降级到浏览器「随心聊」页。
  - **一键高保真收入随手剪藏**：跳过剪贴板中转，将当前网页正文/选区 HTML、URL 与标题直接送入 Siling「随手剪藏」收集篮。
  - **“过去的自己主动提醒”（Shadow DOM 角落雷达角标）**：打开 arXiv、alphaXiv、ar5iv、Hugging Face Papers、OpenReview、ACL Anthology、PDF 或 GitHub 仓库页时（亦可在弹窗开启「所有网页静默检索」），通过本地回环静默检索 Library 论文库、待读清单、普通笔记、具身学习日志与深度调研；命中时自动在右下角浮现轻量角标（展示笔记数、星标/赞状态、上次阅读时间与摘要），点「在 Siling 打开 ↗」直达对应论文或笔记。
  - **arXiv / PDF 一键「送进待读并自动解析」**：在论文页或右键论文链接点击一键入库，后端自动下载校验 `%PDF-` 存入 `papers/inbox/`、调用公开 `backend.cli ingest & process` 解析正文并写入 `papers/待读/待读清单.md`（若遇需登录页面则优雅降级为保留待读链接并提示原因）。
  - **右键菜单直达**：在任意网页、选中文本或链接上右键即可选择「问随心聊」「收入随手剪藏」或「送进论文待读并自动解析」。
- **ChatGPT 网页双向 DOM 桥接（保留 v0.4.0 全部能力）**：
  - 支持在 Siling Agent 工作台与已登录 `chatgpt.com` 标签页实时流式双向对话、同步模型/推理档位、归档/删除同步、跨 Agent 咨询优化 Prompt 以及一键同步历史会话。

## 3 步安装 / 升级指南（Chrome / Edge / Arc）

1. 在浏览器地址栏打开 `chrome://extensions/`，开启右上角的 **「开发者模式」**。
2. 首次安装点击 **「加载已解压的扩展程序」** 选择当前 `apps/browser-extension/` 目录；若已安装旧版本，点击扩展卡片上的 **↻ 重新加载**（确认版本号变为 `0.5.0`）。
3. 在 Siling 界面打开 **「Siling 设置 → 协作与扩展」**，一键复制连接配置 JSON，粘贴到扩展弹窗并点击 **「保存并测试连接」**。

## 隐私与安全边界（严格不可逾越）

- **零 Cookie / 零私有接口**：`manifest.json` 仅申请 `storage`、`activeTab`、`scripting`、`tabs`、`alarms` 与 `contextMenus` 权限，**绝不申请 `cookies` 权限**，绝不读取浏览器 Cookie 或认证 Token，绝不请求 `chatgpt.com/backend-api/*`。
- **绝不绕过登录或人机验证**：遇到登录失效、Cloudflare / Turnstile / CAPTCHA 验证或限流时立即中止并交由用户手动处理。
- **纯本地回环通信**：所有查询、剪藏、入库与控制指令仅通过带 Bearer Token 鉴权的 `http://127.0.0.1` 本地回环接口与您本机运行的 Siling 通信，绝不上传至任何第三方服务器。
