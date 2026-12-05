# LibraryQuickClip（macOS 原生随手剪藏菜单栏助手）

轻量原生 Swift 菜单栏助手（二进制约 400 KB，无 Electron），用于在 Codex、Antigravity、Claude Code、网页 ChatGPT 等任意 App 中跨端划词收集片段，保留 Markdown 样式、表格、代码块与 LaTeX 公式，并一键唤出默认浏览器中的完整 **Library Web 工作台**（「随手剪藏」页）使用 DSH Agent 整理、补充或保存笔记。

## 快捷键

| 快捷键 | 行为 | 说明 |
| --- | --- | --- |
| **`⌥C`**（Option + C） | **静默收集当前划词**（后台收进收集篮，角落 HUD 轻提示，不抢焦点） | 自动抓取 `public.html` + 纯文本并还原原剪贴板（需要辅助功能权限） |
| **`⌥X`**（Option + X） | **唤出基于 Web 的 Library 工作台并直达「随手剪藏」页** | **零权限即可使用**；若 Chrome / Arc / Safari / Edge 中已打开该端口工作台标签页，自动复用并激活原标签页，不重复开新 Tab（授权辅助功能后亦支持 `⌘X×2`） |
| **`⌥V`**（Option + V） | **零权限直接收集当前剪贴板内容** | 适合点击网页 ChatGPT「复制」按钮后直接入篮，无需辅助功能权限 |

## 进程生命周期管理

- **默认跟随 DeepSeek Harness 生命周期**：通过 `code/dsh-workspace/launch.py` 启动工作台时会自动在后台拉起 `LibraryQuickClip.app` 并绑定对应的 `dsh` PID 与端口；**当你关闭 DeepSeek Harness 后，菜单栏助手会在数秒内自动退出**，不留独立常驻进程。
- 如需启动工作台时不带剪藏助手，可传 `python3 launch.py --no-clipper`，或在工作台顶栏关闭「随手剪藏」开关。
- 如需让菜单栏助手脱离 DSH 独立常驻，可在菜单栏取消勾选「跟随 DeepSeek Harness 退出」。

## 构建与测试

```bash
cd code/mac-clipper
./test_core.sh
./build_app.sh
```

## 权限说明

1. **辅助功能（Accessibility）**：用于全局监听连按两次 `⌘C` / `⌘X`（基于 `CGEventTap`）及读取来源窗口标题。
2. **自动化（可选）**：允许后可自动在 Chrome / Arc / Safari / Edge 中复用已打开的工作台标签页并附带来源网页 URL；拒绝时将降级为直接通过默认浏览器打开工作台。
