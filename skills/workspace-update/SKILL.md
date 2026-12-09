---
name: workspace-update
description: "发布司灵工作台（apps/workspace）快速更新信号或执行首次/手动重启，让浏览器与桌面端导航栏右上角出现「快速更新」按钮并切换到最新版本。在完成工作台前端或服务端代码修改并准备推送更新、用户要求发送更新信号/发布工作台更新/让前端出现快速更新按钮，或工作台需要重启生效时使用。普通代码修改或常规 npm run build 不自动触发。"
---

# Workspace Update

目标：在完成 `apps/workspace/` 代码改动与必要验证后，以最小中断方式向正在运行的司灵工作台发送快速更新信号（或按需重启服务），让用户在浏览器 / 桌面端右上角点击 **「快速更新」** 即可切换到最新版本。

## 适用边界

- **覆盖范围**：`apps/workspace/` 下的前端界面与 Cordis / DSH 宿主插件（含 `workspace/`、`agent-hub/`、`agent-plugins/`、`paper-index/`、`mail-hub/`、`launch.py` 等）。
- **不覆盖范围**：`services/library-api/`（Python 后端）和 `apps/desktop-macos/`（原生 macOS 外壳）不在本快捷更新按钮热更新范围内；涉及它们时应按各自方式重启或重建。
- **触发边界**：仅在用户明确要求发布/推送更新、触发右上角快速更新按钮或重启工作台时执行；日常开发中的普通 `npm run build` 不会触发按钮。

## 执行前检查

1. **确认仓库根目录**：若本 Skill 通过符号链接加载，先解析真实路径定位 Siling 仓库根目录（包含 `apps/workspace/package.json`）。
2. **确认当前构建与运行状态**：
   - 查看已有构建头（可选）：
     ```bash
     head -n 1 apps/workspace/workspace/dist/client.js apps/workspace/workspace/dist/update.js
     ```
     正常头部格式为 `// siling-release <version-sha256> <host-sha256> <built|announced>`。
   - 判定运行端口：主工作区默认 `3081`（运行目录 `Data/data/runtime/dsh-siling/`），Git linked worktree 默认 `3082`（`Data/data/runtime/dsh-worktree-<port>/`）。
   - 如需判断当前运行实例是否已具备快速更新接口，**不能仅看未鉴权请求的 `401`**（DSH 会先拦截未登录请求）；应使用 `Data/data/runtime/dsh-siling/web-<port>.log` 中记录的登录 URL 换取临时 Cookie 后再访问 `GET http://127.0.0.1:<port>/api/siling.workspace-update`：
     - 返回 `200`（JSON 含 `version` / `requiresRestart`）：已支持快速更新，直接走 **方式 A**；
     - 返回 `404`：当前运行实例早于快速更新功能启动，需要首次重启（**方式 B**）；
     - 连接失败：工作台未启动，按 **方式 B** 启动。

## 执行方式

按当前运行实例状态二选一：

### 方式 A：常规发布更新信号（默认推荐）

当工作台已在运行且已支持 `/api/siling.workspace-update` 时，在仓库根目录执行：

```bash
npm --prefix apps/workspace run update:notify
```

该命令会：
1. 构建前端产物并计算宿主依赖图指纹；
2. 将带 `announced` 标记的新版本原子写入 `apps/workspace/workspace/dist/update.js`，**不提前覆盖**正在运行的 `client.js`；
3. 输出本次版本号前 12 位与更新模式：
   - **仅前端改动**：点击按钮后原子替换 `client.js` 并热重建前端模块，刷新页面，不中断后端进程、会话与终端。
   - **含服务端改动**：点击按钮后由 `launch.py --apply-update` 校验版本后自动重启工作台并等待就绪，随后自动刷新页面。

> [!IMPORTANT]
> 发送更新信号后、用户点击按钮前，**不要**再执行普通 `npm run build` 或继续修改 `apps/workspace/` 源码。对于含服务端改动的更新，`launch.py --apply-update` 会重新校验源码与已发布版本的一致性；若期间发生漂移，更新会安全中止并提示重新发送信号。

### 方式 B：首次启用或手动重启工作台

在以下情况使用重启模式（会中断当前工作台内正在运行的前端连接与终端进程，非必要不使用）：
- 工作台尚未启动；
- 运行中的工作台实例早于快速更新功能（尚无 `/api/siling.workspace-update` 接口或 `SILING_WORKSPACE_RESTART_ARGS` 环境变量）；
- 用户明确要求立即重启工作台，或点击快速更新重启失败后需要手动恢复。

> [!WARNING]
> 若当前 Agent 对话本身运行在目标端口的司灵 Agent 工作台（UAW）内，**不要**在未告知用户的情况下直接同步执行 `launch.py --restart`——`launch.py` 会向当前工作台进程组发送 `SIGTERM`，立即中断本次对话及工作台内其他运行中的会话与终端。此时应先执行 **方式 A** 完成信号构建，向用户报告检测到的 `404`（旧进程）状态，并提示用户在外部终端执行一次 `python3 apps/workspace/launch.py --restart`（或在用户明确同意中断当前连接后再触发）。

在仓库根目录执行（已打开浏览器/桌面窗口时建议加 `--no-open` 避免重复弹窗）：

```bash
python3 apps/workspace/launch.py --restart --no-open
```

- 如需同时打开工作台窗口，可省略 `--no-open`。
- 重启完成后，已有旧浏览器标签页需手动刷新一次页面以加载包含「快速更新」按钮的新前端；此后即可长期使用 **方式 A**。

## 验证与排错

1. **信号校验（方式 A）**：确认命令输出 `已发布工作台更新信号 · <version>`，且 `head -n 1 apps/workspace/workspace/dist/update.js` 以 `announced` 结尾。
2. **启动校验（方式 B）**：确认命令输出 `Siling Workspace is ready on local port <port>.`，且 `Data/data/runtime/dsh-siling/web-<port>.pid` 已更新。
3. **常见问题**：
   - **右上角 5 秒内未出现按钮**：先切回/聚焦浏览器标签页触发即时轮询；若仍未出现，确认 `update.js` 为 `announced` 且与页面当前构建不同，或该页面是在首次重启前打开的旧页面（手动刷新一次即可）。
   - **点击按钮后提示重启失败**：查看 `Data/data/runtime/dsh-siling/harness/workspace-update.log`（worktree 对应 `dsh-worktree-<port>/harness/workspace-update.log`）。
   - **日志提示「发布后代码或构建产物已变化」**：说明发信号后源码或构建产物被改动过，重新执行 `npm --prefix apps/workspace run update:notify` 即可。
   - **提示「此服务由其他方式启动」**：说明当前 DSH 不是由 `launch.py` 拉起的，需用原启动方式重启，或改用 `python3 apps/workspace/launch.py --restart`。

## 交付回执

执行后简明回报：
- 实际执行的模式（`update:notify` 信号发布 / `launch.py --restart` 重启）；
- 发布版本号前 12 位与更新类型（仅前端热更新 / 含服务端改动自动重启）；
- 用户下一步操作（在右上角点击「快速更新」，或首次重启后刷新一次页面）。
