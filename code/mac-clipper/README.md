# LibraryQuickClip（macOS 原生桌面悬浮助手：会议双轨录音 + 随手剪藏）

轻量原生 Swift 菜单栏与桌面悬浮栏助手（无 Electron），随 `code/dsh-workspace/launch.py` 自动启停并绑定对应 `dsh` 进程与端口，集成两大高频能力：

1. **可拖动、可收起/展开的桌面悬浮栏（非抢焦 `NSPanel`）**：
   - **会议双轨录音**：一键开始/暂停/停止录音，支持切换 `双轨（系统+麦克风）` / `仅麦` / `仅系统`；实时显示计时器与双轨声学电平，并支持点击 **「⚑ 标记」** 在悬浮栏下方展开轻量输入条随手记录带时间戳的会议要点（回车提交后自动归还焦点给当前会议软件）。
   - **片段划取（随手剪藏）**：直接集成在悬浮栏右侧，点击 **「✂ 划词」**（不抢焦点静默收集当前最前窗口的选中片段）或 **「📋 剪贴板」**（零权限直接收集当前剪贴板），以及一键跳回 Web 工作台的「会议语音」或「随手剪藏」页。
   - **短按触发功能、长按/拖动优先拖拽**：点击最左侧 `‹` / `›`（或收起后的整个迷你胶囊）短按即可在完整悬浮栏与迷你胶囊之间切换；在悬浮栏任意位置（包括按钮上）长按（约 `0.24s`）或按住拖动超过 `5pt` 即优先进入拖拽模式（边框高亮 + 触感反馈），不会误触按钮，松手后自动停靠并记住坐标。
2. **原有剪藏全局快捷键（可选保留，不新增录音快捷键）**：
   - 沿用既有 **`⌥C`**（静默收集划词）、**`⌥X`**（唤出工作台）、**`⌥V`**（收集剪贴板），可在菜单栏随时关闭快捷键仅通过悬浮栏点击操作。

## 进程生命周期管理

- **默认跟随 DeepSeek Harness 生命周期**：由 `code/dsh-workspace/launch.py` 自动在后台拉起并绑定对应的 `dsh` PID 与端口；**关闭 DeepSeek Harness 后自动退出**（若正在会议录音中则保护不中断，停录后再跟随退出）。
- 传 `python3 launch.py --no-clipper` 可跳过拉起。
- 菜单栏可随时勾选「显示桌面悬浮栏」隐藏或恢复悬浮栏，也可取消勾选「跟随 DeepSeek Harness 退出」改为独立常驻。

## 构建与测试

```bash
cd code/mac-clipper
./test_core.sh
./build_app.sh
```

`./build_app.sh` 会自动将应用安装到固定可见路径 **`~/Applications/LibraryQuickClip.app`**（并在 LaunchServices 中清理各 worktree 下的 `build/LibraryQuickClip.app` 重复注册），`launch.py` 也会优先启动该唯一路径，避免多 worktree 或隐藏 `.worktrees/` 目录引发的辅助功能权限错位。

## 权限说明

1. **麦克风（Microphone）**：录制你在会议讨论中的本地发言音轨（`mic.wav`）。
2. **系统音频录制（Screen & System Audio Recording / 仅系统音频，macOS 14.2+）**：通过 Apple 原生 Core Audio Process Tap 免虚拟声卡（无需 BlackHole）抓取线上会议对方声音（`system.wav`）。
3. **辅助功能（Accessibility，可选）**：用于一键「划词」静默抓取当前窗口选区；不授权时仍可使用零权限的「剪贴板」按钮（`⌥V`）与会议录音全部功能。
   - **为什么重新编译后明明勾着却依然弹窗？** 若本机没有代码签名证书，macOS 会使用临时签名（ad-hoc `CDHash`）；每次重新编译都会改变 `CDHash`，而系统设置里直接开关已有条目**不会刷新旧签名缓存**。
   - **修复方式**：
     - `./build_app.sh` 在检测到 ad-hoc `CDHash` 变化时会自动执行 `tccutil reset Accessibility com.library.quickclip` 清理失效记录；
     - 应用菜单栏中也内置了 **「修复辅助功能失效（清除旧签名缓存并重授权）」** 一键入口；
     - 如希望今后每次重新编译都自动保留权限而无需重新勾选，可在「钥匙串访问 → 证书助理 → 创建证书」中创建一个名为 `LibraryQuickClip Local` 的自签名「代码签名」证书，`./build_app.sh` 会自动识别并使用它（也可通过环境变量 `LIBRARY_CODESIGN_IDENTITY` 指定）。
4. **自动化（可选）**：允许后可自动复用 Chrome / Arc / Safari / Edge 中已打开的工作台标签页，拒绝时降级为直接打开默认浏览器。
