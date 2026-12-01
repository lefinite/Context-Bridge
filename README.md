<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="ContextBridge — 点选网页元素，直达 AI 上下文">
</p>

> 在网页上点选任意元素，自动采集选择器、HTML 片段与去噪后的关键计算样式，附上你的修改需求，一键复制成结构化 Markdown——让 **Claude Code、Cursor** 等 AI 精准定位「到底要改哪个控件」。

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="ContextBridge 三步流程：点选元素、写明需求、复制给 AI">
</p>

## 核心特性

- **一键开关侧栏与标注** —— 点击扩展图标或按快捷键（macOS `Control + Shift + B` / Windows & Linux `Alt + Shift + B`）同步展开或收起侧栏与标注模式；侧栏底部支持直达自定义快捷键
- **语义拾取 + 精确模式** —— 自动识别按钮、输入框、分段控件等复合语义元素，不误选最内层文本；按住 `Shift` 悬停/点击可拾取原始底层节点
- **层级微调不丢草稿** —— 选偏时按方向键（或输入时按 `Alt + 方向键`）秒切父子 / 同级元素，已写的描述自动保留
- **SPA 与 `iframe` 支持** —— 动态跟随 SPA 路由按页面（`origin + pathname`）分组存储；支持在 `iframe` 内拾取与跨 frame 定位，多 frame 弹窗自动互斥
- **侧栏完整管理** —— 支持卡片内联编辑、单条 / 全部复制、两步防误触清空；点击卡片平滑滚动并脉冲高亮目标元素（非标注模式下同样可用）
- **去噪导出 & Shadow DOM 隔离** —— 自动过滤 `position: static` 等默认样式噪声；所有高亮框与浮层渲染在 Shadow DOM 内，零样式污染

## 快速开始

### 1. 安装（开发者模式）

1. 打开 Chrome / Edge，访问 `chrome://extensions`
2. 开启右上角 **「开发者模式」**
3. 点击 **「加载已解压的扩展程序」**，选择本项目根目录
4. 建议将图标固定到浏览器工具栏

> 首次安装后，已打开的标签页刷新一次即可生效（新开页面自动注入）。

### 2. 配合 AI 工具使用

1. 打开正在开发或调试的网页
2. 点击扩展图标或按 **`Control + Shift + B`**（Windows / Linux：`Alt + Shift + B`）展开侧栏并进入标注模式
3. 依次点击需要修改的元素，输入需求后按 `Enter` 保存
4. 点击侧栏底部 **「复制全部」**（或卡片上的单条复制），粘贴到 Claude Code / Cursor 即可

## 快捷键速查

| 快捷键 | 作用 |
| :--- | :--- |
| `Control + Shift + B`（macOS）<br>`Alt + Shift + B`（Win / Linux） | 一键开启 / 关闭侧栏与标注模式（可在侧栏底部自定义） |
| `Shift` + 悬停 / 点击 | 绕过语义合并，精确拾取原始 DOM 节点 |
| `↑` / `↓` · `←` / `→` | 切换父 / 子元素、同级元素（输入文字时用 `Alt + 方向键`） |
| `Enter` / `Cmd(Ctrl) + Enter` | 保存当前标注 / 确认内联编辑 |
| `Shift + Enter` | 标注框内换行 |
| `Esc` | 取消当前弹窗 / 退出标注模式 |

## 导出文本示例

点击 **「复制全部」** 后，剪贴板将得到如下精炼上下文：

````markdown
# ContextBridge · 后台管理
页面：https://app.example.com/admin
标注数：1
生成时间：2026/12/01 17:00:00

## 标注 1 · <button>
描述：把按钮文字改成「保存」并加 loading 状态

- 选择器：#submit-btn
- 标签：BUTTON
- id：submit-btn
- class：btn btn-primary
- 文本：提交
- 尺寸：96×36 @ (520, 410)

HTML：
```html
<button id="submit-btn" class="btn btn-primary" type="submit">提交</button>
```

关键计算样式：
```css
display: inline-flex;
background-color: rgb(99, 102, 241);
border-radius: 8px;
```
````

## 目录结构

```text
├── manifest.json          # Manifest V3 配置与默认快捷键
├── background.js          # Service Worker：侧栏与标注同步开关、多 frame 协调
├── content/
│   └── content.js         # 拾取引擎、Shadow DOM 浮层、样式去噪采集与定位追踪
├── sidepanel/
│   ├── sidepanel.html     # 侧栏结构
│   ├── sidepanel.css      # 侧栏样式
│   └── sidepanel.js       # 标注列表、内联编辑、复制导出与快捷键同步
├── icons/                 # 16 / 32 / 48 / 128 扩展图标
├── tools/
│   └── make-icons.py      # 解析 SDF 图标生成器（纯标准库，可重新生成）
└── assets/readme/         # README 视觉素材
```

## 限制与说明

- 仅支持 Manifest V3 的 Chromium 内核浏览器（Chrome / Edge 等）。
- 无法在浏览器内置页面（如 `chrome://`、扩展商店）上注入脚本。
- 标注数据仅保存在本地 `chrome.storage.local`，按 `origin + pathname` 分组，不上传任何服务器。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

---

<p align="center">
  <a href="https://github.com/oil-oil/beautify-github-readme"><img src="./assets/readme/made-with.svg" width="300" alt="README made with beautify-github-readme"></a>
</p>
