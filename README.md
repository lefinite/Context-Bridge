<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="ContextBridge — 在网页上点选元素，一键导出给 AI 的精确描述">
</p>

> 在网页上点击任意元素，自动采集它的结构 / 样式信息，附上你写的修改需求，一键导出成文本——方便你在 **Claude Code、Cursor** 等 AI 输入框里精确描述「到底要改哪个控件」。

**解决的痛点**：用 AI 改网页时，"改一下那个提交按钮" 这种描述太模糊，而在输入框里又很难说清到底是哪个元素。ContextBridge 让你直接在网页上把它**点出来**，连同选择器、HTML、样式一起交给 AI。

---

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="ContextBridge 四步工作流程">
</p>

## 核心特性

- **语义智能拾取** —— 点击时自动选中按钮 / 链接 / 输入框等控件，而非最内层文本节点；支持分段控件、单选组等**复合控件**识别
- **悬停高亮 + 浮动标注框** —— 鼠标移过即时高亮候选，所见即所标
- **层级微调** —— 选错层级时用 `↑` / `↓` 切换父子元素，`←` / `→` 切换同级元素，一秒修正
- **一键导出** —— 选择器 / 标签 / 属性 / 文本 / HTML 片段 / 关键计算样式 + 你的描述，生成 AI 友好的 Markdown
- **侧栏集中管理** —— 按页面（origin + pathname）分组存储，刷新 / 重开不丢失；点击卡片即可滚动定位并高亮对应元素
- **Shadow DOM 隔离** —— 标注浮层渲染在 Shadow DOM 内，宿主页面样式无法干扰

## 快速开始

**安装（开发者模式）**

1. 打开 Chrome / Edge，地址栏访问 `chrome://extensions`
2. 右上角开启**「开发者模式」**
3. 点击**「加载已解压的扩展程序」**，选择本目录
4. 工具栏出现图标，建议固定到工具栏方便使用

> 首次安装后，**已打开的标签页需刷新一次**，content script 才会注入。

**配合 Claude Code 使用**

1. 在浏览器里打开你正在开发的页面
2. 点击扩展图标 → 侧栏弹出 + 进入标注模式
3. 依次点击要改的元素，分别写明需求（例：*按钮文字改成「保存」并加 loading 态*）
4. 回到侧栏点 **「复制全部」**
5. 粘贴到 Claude Code 输入框，AI 即可精准定位到对应元素

## 键盘速查

| 按键 | 作用 |
| :--- | :--- |
| `Enter` | 保存当前标注 |
| `Shift + Enter` | 标注框内换行 |
| `Esc` | 取消标注 / 退出标注模式 |
| `↑`  /  `↓` | 切换到父 / 子元素 |
| `←`  /  `→` | 切换到同级元素 |
| `Cmd / Ctrl + Shift + A` | 开启 / 关闭标注模式 |

## 导出文本示例

这是 AI 最终收到的内容（以右侧被拾取的提交按钮为例）：

```markdown
## 标注 1 · <button>
描述：把按钮文字改成「保存」并加 loading 状态

- 选择器：button#submit-btn
- 标签：BUTTON
- class：btn btn-primary
- 文本：提交
- 尺寸：96×36 @ (520, 410)

HTML：
<button id="submit-btn" class="btn btn-primary" type="submit">提交</button>

关键计算样式：
display: inline-flex;
background-color: rgb(99, 102, 241);
...
```

## 设计要点

- **标注引擎移植自原型项目 readifyapp**（`portal/shell.js` 的 inspector）：智能语义拾取 `getPreferredElement`、唯一 CSS 选择器生成 `buildSelector`、复合控件评分 `getCompositeControlScore`、悬停高亮、浮动弹窗——逻辑一致，未重复造轮子；适配为浏览器扩展环境（直接监听 DOM 事件，浮层放进 Shadow DOM）。
- **完全隔离**：悬停框与标注弹窗渲染在 Shadow DOM 内，宿主页面样式不会污染；标注模式在 `capture` 阶段拦截 `click` 并 `preventDefault`，同时隔离键盘事件避免触发网页快捷键，退出后一切恢复。
- **元素上下文采集**参考 readifyapp 的 `captureElementContext`：HTML 片段（截断 2000 字符）、父元素 HTML、一组关键计算样式、属性、表单值 / placeholder 等。
- **Service Worker** 负责工具栏点击 / 快捷键 → 打开侧栏 + 切换标注，并在侧栏关闭时自动清理标注态。

## 目录结构

```
├── manifest.json          # Manifest V3 配置
├── background.js          # Service Worker：工具栏点击 / 快捷键 → 开侧栏 + 切换标注
├── content/
│   └── content.js         # 标注引擎（拾取 / 悬停 / 弹窗 / 上下文采集），Shadow DOM 隔离
├── sidepanel/
│   ├── sidepanel.html     # 侧栏结构
│   ├── sidepanel.css      # 侧栏样式
│   └── sidepanel.js       # 列表 / 复制导出 / 定位高亮 / 跨标签页同步
├── icons/                 # 16/32/48/128 扩展图标
├── tools/
│   └── make-icons.py      # 图标生成器（纯标准库，可重新生成）
└── assets/readme/         # README 视觉素材
```

## 限制与说明

- 仅支持 Manifest V3 的 Chromium 浏览器（Chrome / Edge）。
- 不能在浏览器内置页面（`chrome://`、扩展商店页）上使用，扩展会给出提示。
- 标注按页面（origin + pathname）分组，存储在 `chrome.storage.local`。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

---

<p align="center">
  <a href="https://github.com/oil-oil/beautify-github-readme"><img src="./assets/readme/made-with.svg" width="380" alt="README made with beautify-github-readme"></a>
</p>
