# Siling · ChatGPT 网页伴随扩展（v0.4.0 方式 B · 双向 DOM 桥接）

将您 Chrome 中已登录的 ChatGPT 网页与本地 **Siling（Unified Agent Workspace）** 双向连接：既可以一键同步现有网页对话（Markdown、代码块、表格、KaTeX 公式），也可以直接在 Siling 中向 ChatGPT 网页发消息、实时流式接收回复，或让 Codex CLI / Antigravity 通过 MCP 咨询 ChatGPT 网页优化 Prompt。

## 3 步安装 / 升级指南（Chrome / Edge / Arc）

1. 在浏览器地址栏打开 `chrome://extensions/`，开启右上角的 **「开发者模式」**。
2. 首次安装点击 **「加载已解压的扩展程序」** 选择当前 `apps/browser-extension/` 目录；若已安装旧版本，直接点击扩展卡片上的 **↻ 重新加载**（确认版本号变为 `0.4.0`）。
3. 在 UAW 界面打开 **「设置 → 协作与扩展」**，一键复制连接配置 JSON，粘贴到扩展弹窗并点击 **「保存并测试连接」**。

## 使用方式

在工作台输入框点击 **模型与推理深度**，可以读取并切换当前 ChatGPT 网页提供的选项。会话菜单里的 **归档会话** 和 **删除会话** 同步操作对应的 ChatGPT 对话。删除前会显示会话名并要求确认。桥接断开或网页未确认时，工作台保留本地记录。

- **双向实时对话**：保持浏览器中打开至少一个已登录的 `https://chatgpt.com/` 标签页（扩展弹窗显示 `● 双向桥接已就绪`），即可直接在 UAW 中新建或继续 `ChatGPT 网页` 会话并实时流式接收回复，或随时点击停止生成。
- **跨 Agent 咨询 ChatGPT 网页**：在 Codex CLI / Antigravity 会话中点击 **「✨ 优化 Prompt」** 或调用 MCP 工具 `uaw_consult_agent(target_provider: "chatgpt-web")`，即可直接向已登录的 ChatGPT 网页发起单跳咨询。
- **手动同步历史对话**：打开任意 `https://chatgpt.com/c/...` 页面，点击右下角 **「同步到 UAW」** 胶囊或扩展弹窗中的 **「同步当前 ChatGPT 对话」**。

## 工作台与扩展的控制协议

工作台打开选择器时调用 `chatgpt.config`，切换选项时调用 `config.update`。扩展 v0.4.0 通过轮询接收 `web_control` 指令，支持 `read`、`configure`、`archive`、`unarchive`、`delete`。网页模型名取自原生菜单，推理档位使用该模型滑块的 `aria-valuenow`。模型变化后，扩展会重新读取可用档位。

每条指令带有 `commandId`、`sessionId`、目标网页会话 ID 和截止时间。扩展核对页面后执行操作，用同一对标识提交 `control_result`，携带实际配置或错误信息。工作台收到成功回执后才保存变更。删除聊天时会取消勾选原网页的附带文件删除选项。

## 隐私与安全边界（严格不可逾越）

- **零 Cookie / 零私有接口**：`manifest.json` 仅申请 `storage`、`activeTab`、`scripting`、`tabs` 与 `alarms` 权限，**绝不申请 `cookies` 权限**，绝不读取浏览器 Cookie 或认证 Token，绝不请求 `chatgpt.com/backend-api/*`。
- **绝不绕过登录或人机验证**：若检测到登录失效、Cloudflare / Turnstile / CAPTCHA 验证或限流提示，扩展会立即中止发送并向 UAW 上报 `HUMAN_INTERVENTION_REQUIRED`，交由您切回 Chrome 标签页手动完成。
- **纯本地回环通信**：所有数据与控制指令仅通过带 Bearer Token 鉴权的 `http://127.0.0.1` 本地回环接口与您本机运行的 UAW 通信，绝不上传至任何第三方服务器。
