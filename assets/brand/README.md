# Siling（硅绫 / 司灵）品牌 Logo 资产包 v1.0

本目录保存 **Siling** 最终定稿的纯 2D 扁平矢量标志（「S1 共享菱脊 · 黑底白框红钻」）全套设计母版与规范图。本地另在 `data/user/brand/siling-logo-v1/` 保留完整镜像备份。

## 核心色值

| 颜色名 | Hex | RGB | 用途 |
| --- | --- | --- | --- |
| **Obsidian Ink · 曜黑** | `#141417` | `20, 20, 23` | macOS 主图标底色、深色场景底色 |
| **Ling Crimson · 绯绫红** | `#E02424` | `224, 36, 36` | 乐正绫主色、右菱环与菱钻核心 |
| **Porcelain White · 瓷白** | `#F8F7F4` | `248, 247, 244` | 硅晶 `S`、`i` 竖笔与白钻外框 |

## 几何规范（1024 × 1024 基准）

- **45° 共享格式塔轴线**：`y − x = 168`（左瓷白菱形 `S` 中斜脊与右绯红菱环左下边共轴）
- **统一线宽**：`52 u` · **圆角半径**：`40 u` · **交叉负空间留白**：`20 u`（knockout 线宽 `92 u`）
- **macOS 图标容器**：`1024 × 1024` 画布内居中 `824 × 824` 连续曲率 Squircle（`|x|^5 + |y|^5 = 1`）

## 文件清单

- `siling-app-icon-dark.svg`：主应用图标矢量母版（黑底白框红钻）
- `siling-app-icon-light.svg`：浅色反标矢量母版（暖白底黑框红钻）
- `siling-mark-transparent-dark.svg` / `siling-mark-transparent-light.svg`：透明背景纯图形单标
- `siling-wordmark-dark.svg` / `siling-wordmark-light.svg`：横版标志组合（图形 + `Siling` + `硅绫 · 司灵`）
- `siling-brand-logo-sheet.png`：完整品牌 Logo 设计规范总图（`2000 × 1540`）
- `siling-logo-1024-dark.png` / `siling-logo-1024-light.png`：`1024 × 1024` 满幅高清位图
- `siling-macos-icon-1024.png`：`1024 × 1024` macOS Squircle 透明底图标成品图
- `siling-readme-hero-dark.png` / `siling-readme-hero-light.png`：`2560 × 880`（2× Retina）仓库 README 双主题响应式头图（深色曜黑与浅色暖瓷双版，内嵌精确矢量标志与 Siling 平台架构预览）
- `AppIcon.icns`：多分辨率 macOS 应用图标备份（由 `apps/desktop-macos/Sources/IconGenerator/generate_icon.swift` 矢量生成）
