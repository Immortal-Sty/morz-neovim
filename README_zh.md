# Morz Neovim

[English](README.md) | [中文](README_zh.md)

在 [Morz](https://morz.app/) 的源码模式中使用**真实的 Neovim** 编辑，类似 VSCode 的
Neovim 扩展。实时预览与阅读模式刻意保持不受影响。

> **状态：`ctx.tools` 运行时需要 Morz 0.3.16+；当前通过社区索引收录（topic
> `morz-plugin`）。**
> 本插件基于 Morz 的 [`ctx.tools`](https://morz.app/docs/plugin-sdk) 运行时构建。宿主没有
> 该运行时时，插件会显示双语提示，并且只应用源码模式的代码字体 CSS。每日社区扫描会在
> 一天内收录每个新 tag；官方精选索引是另一份人工维护的列表。仓库根目录提供 128×128 的
> `icon.svg`，由 `manifest.json`（`"icon"`）引用，因此市场卡片使用插件自己的图标。

## 功能

- 通过 `ctx.tools.get("neovim")` + `tool.spawn` 在源码模式中运行真实的 Neovim。
- 插件内实现 Msgpack-RPC、缓冲区同步、光标/选区同步与按键转发。
- 宿主基线 `--cmd` 会在用户的 `init.lua` 之前设置 `vim.g.morz`。
- 源码模式正文使用已配置的**代码字体**（`--monospace`）。
- 桌面工具运行时负责系统 Neovim 与下载版 Neovim 的选择、校验和、授权与进程清理。
- 设置、命令、面板、状态栏与错误提示均为双语。
- 诊断覆盖工具/会话/模式/`vim.g.morz` 状态。

## 环境要求

- 带 [`ctx.tools`](https://morz.app/docs/plugin-sdk) 运行时的 Morz 桌面版
  （Morz 0.3.16+）。
- Neovim 0.10+（系统安装或由宿主下载）。
- 插件无构建步骤，无运行时依赖。

> **启用本插件时不要同时开启 Morz 内置的 Vim 模式。** 两者都会捕获源码模式的按键与
> 光标/选区状态，因此会冲突。请在**设置 → 编辑器 → 高级 → Vim 键位（仅源码模式）**中
> 关闭它，本插件与 Morz 的 Vim 模式二选一，不要同时使用。

## 安装

1. 把 `manifest.json` 和 `main.js` 放进一个文件夹，例如 `morz-neovim/`。
2. 在 Morz 中：**设置 → 插件 → 从本地文件夹安装**，选择该文件夹。
3. 启用插件，并保持 Morz 内置的 Vim 模式关闭。
4. 进入源码模式（`Ctrl+/`）。首次使用时会请求 Neovim 授权/下载。
5. 如果出现问题，点击状态栏的 Neovim 状态项打开诊断。

## 配置

`init.lua` 示例：

```lua
if vim.g.morz then
  vim.g.mapleader = " "

  vim.keymap.set("n", "<leader>w", ":w<CR>", { desc = "Write" })
  vim.keymap.set("n", "<leader>q", ":q<CR>", { desc = "Quit" })
  vim.keymap.set("n", "<leader>f", function()
    vim.cmd("echo 'hello from Morz'")
  end)
else
  -- 普通 Neovim
end
```

在 Morz 中 `vim.g.morz` 为 `1`。`vim.g.morz_plugin` 为 `"morz-neovim"`；
`vim.g.morz_version` 是插件版本。宿主必须在加载用户配置之前设置 `vim.g.morz`。

### 为 Morz 配置 Neovim

Morz 负责插入模式补全。在加载插件之前，把下面这段加入 `init.lua`：

```lua
if vim.g.morz then
  -- Morz 使用自己的补全。禁用 Neovim 的插入模式补全。
  vim.o.completeopt = "noinsert,noselect"
  vim.o.complete = ""
  vim.o.completefunc = ""
  vim.o.omnifunc = ""
  vim.o.tagfunc = ""

  -- <C-x> 是所有插入补全子模式的公共前缀。
  -- 这些映射故意设为全局：插件的缓冲区是之后才创建的。
  vim.keymap.set("i", "<C-x>", "<Nop>", { nowait = true })
  vim.keymap.set("i", "<C-n>", "<Nop>", { nowait = true })
  vim.keymap.set("i", "<C-p>", "<Nop>", { nowait = true })

  -- 插件把 <C-z> 和 <C-y> 加入白名单，Morz 永远不会收到它们。
  -- 插件启动时也会把它们映射为 <Nop>；这两行是可选的。
  vim.keymap.set({ "n", "i", "v" }, "<C-z>", "<Nop>", { nowait = true })
  vim.keymap.set({ "n", "i", "v" }, "<C-y>", "<Nop>", { nowait = true })

  -- 在 Morz 中跳过补全/LSP 补全/代码片段插件。
  -- 如果你的配置是平铺的，在这里 return；使用 lazy.nvim 时给这些插件加
  -- cond = function() return not vim.g.morz end。
  return
end
```

- 这段配置只禁用**插入模式**补全。命令行补全（`wildmenu`）不受影响。
- `<C-x>` / `<C-n>` / `<C-p>` 映射不能在 `init.lua` 里使用 `{ buffer = true }`：
  此时插件的临时缓冲区还不存在，缓冲区局部映射只会作用于最初的空白缓冲区。
- 仅靠这些选项无法禁用 nvim-cmp、coc.nvim 或 blink.cmp 之类的补全插件。请用上面的
  `return` 或 `cond = function() return not vim.g.morz end` 在 `vim.g.morz` 下跳过加载。
- 如果无法跳过插件，可在**额外 Neovim 参数**中加入 `--clean`。这样会以不加载用户插件
  的方式启动 Neovim，是唯一绝对可靠的保证。
- 插件在启动后已经为 `<C-z>` / `<C-y>` 安装了全局 `<Nop>` 映射。上面两行是可选的，
  只是把同样的行为写出来；如果你希望映射在插件连接之前就存在，可以保留。

## 设置

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| 启用 Neovim 集成 | 开 | 在不卸载的情况下关闭插件 |
| 发送给 Neovim 的按键（白名单） | 空 | 每行一个 Neovim 记法按键；可选 `n:`/`i:`/`v:`/`V:`/`s:`/`o:`/`R:` 前缀。覆盖 Morz 快捷键；插入模式下始终发送给 Neovim |
| 保留在 Morz 的按键（黑名单） | 空 | 格式相同；这些按键永远不会到达 Neovim。插入模式交给 Morz 处理；其他模式直接吞掉 |
| 让 Neovim 处理插入模式按键 | 开 | 除宿主快捷键与黑名单按键外，每个插入模式按键都发送给 Neovim |
| 同步队列超时（毫秒） | 10000 | 队列中的 Neovim 写入阻塞多久后暂停输入并报错。设为 `0` 关闭超时 |
| 额外 Neovim 参数 | 空 | 按空白拆分，支持引号。加 `--clean` 可跳过 `init.lua`/插件 |
| 源码模式使用代码字体 | 开 | 作用域内的 `--monospace` 覆盖 |
| 跟随 Neovim `guicursor` | 开 | 使用 `mode_info_set` 的形状；逐模式设置作为回退 |
| 相对行号 | 开 | 源码模式行号显示与光标行的距离；光标行保留绝对行号 |
| 将 Neovim 消息显示为提示 | 开 | 把 `msg_show` 转发为 Morz 提示 |
| 显示状态栏项 | 开 | 模式/状态指示器 |
| 光标：普通模式 | block | 见下方光标样式 |
| 光标：插入模式 | bar | 见下方光标样式 |
| 光标：可视模式 | block | 见下方光标样式 |
| 光标：可视行模式 | block | 见下方光标样式 |
| 光标：替换模式 | underline | 见下方光标样式 |
| 光标：命令行模式 | bar | 见下方光标样式 |

可用的光标样式：

- `block` — 实心块
- `block-outline` — 空心块
- `bar`、`bar-thin`、`bar-thick` — 竖条
- `underline`、`underline-thin`、`underline-thick` — 下划线
- `horizontal`、`horizontal-thin`、`horizontal-thick` — 穿过单元格的横条
- `half-block` — 单元格下半部分

Neovim `guicursor` 形状的映射关系：`block`；`ver25`/`ver50`/`ver80` ->
`bar-thin`/`bar`/`bar-thick`；`hor20`/`hor50`/`hor90` ->
`underline-thin`/`underline`/`underline-thick`，因为 Neovim 把水平光标画在单元格底部。

Morz 0.3.15+ 渲染 CodeMirror 光标。在源码模式的普通/可视/可视行/替换模式下，插件会隐藏
该光标，并在 Neovim 光标偏移处绘制自己的覆盖层；因此可视选区只显示一个光标。当字符级
可视选区包含换行符时，覆盖层绘制在下一行首字符左侧的空白单元格中，所以块状光标不会遮住
该字符。插入模式保留 Morz 的光标并使用 CSS `caret-shape`：`block`（outline/half-block
渲染相同）、`bar`（所有竖条宽度）与 `underscore`（下划线与横条）。块状样式把光标颜色
作为块的填充色，并用编辑器背景色重绘块下的字符，使字形保持可见。选区为空且编辑器获得焦点
时光标闪烁；有选中文本或编辑器失去焦点时保持静态光标，不闪烁。

开启**相对行号**后，源码模式行号显示与光标行的距离；光标行本身保留绝对行号。关闭该设置
即可恢复 Morz 的绝对行号。

### 快捷键列表

白名单与黑名单使用 Neovim 记法，每行一个按键：

```text
<C-r>
i:<C-n>
i,v:<A-j>
n:<C-s>
```

- 不写前缀表示所有模式。
- 支持的前缀：`n:` 普通、`i:` 插入、`v:` 可视/可视行/选择、`V:` 仅可视行、
  `s:` 仅选择、`o:` 操作符待决、`R:` 替换。
- 用逗号组合前缀，例如 `i,v:<C-n>`。
- 每行只允许一个按键组合。多键序列、`<Leader>`、`<Plug>`、`<SID>` 与 `<expr>` 会被拒绝。
- 用 `<lt>` 表示 `<`，`<Space>` 表示空格，`<Bar>` 表示 `|`，`<Bslash>` 表示 `\`。
- 内置白名单默认值，始终生效且不能在此编辑：`<C-z>`、`<C-y>`。它们会发送给 Neovim，
  因此 Morz 的撤销/重做永远收不到。插件还会在 Neovim 中把它们映射为 `<Nop>`
  （普通、插入、可视、命令行模式），使它们无法挂起或滚动。
- 内置黑名单默认值，始终生效且不能在此编辑：`<A-f4>`。
- 如果某个按键在重叠模式下同时出现在两个列表中，该按键会被禁用并显示提示。用户条目
  与内置默认值冲突时同样适用。
- 诊断面板可以录制按键；它会把同样的 Neovim 记法写入白名单。
- 已有的 JSON 列表在加载设置时读取一次，并改写为 Neovim 记法。空的 JSON 列表（`[]`）
  会变成空文本框。

黑名单按键的行为随模式不同：插入模式下交给 Morz/CodeMirror（如果 Morz 不消费，则交给
WebView 默认行为）；普通、可视、替换与命令行模式下，如果宿主不拥有该键就直接吞掉，因此
它们无法向文档插入文本。

`ctx.ui.matchesShortcut(event)` 判断按键是否属于 Morz。白名单按键先检查，因此白名单
按键会覆盖 Morz 快捷键。被删除的 Morz 快捷键变为空闲；被重新绑定的默认键仍然保留。

开启**让 Neovim 处理插入模式按键**后，普通的插入模式输入会通过 `nvim_input` 发送给
Neovim。IME 组合停留在 CodeMirror 中；组合结束后移除临时文本，并把最终文本作为输入发送
给 Neovim。当两侧都发生变化时，以 Neovim 作为文档文本的事实来源。

激活源码模式时 Neovim 自动启动，离开源码模式后保持热启动。这两个行为固定，不是配置项。

离开源码模式会向 Neovim 发送 `<Esc>`，使其回到普通模式。进入源码模式时，插件会把当前
文档与最后一次同步的文本比较：如果只有 Morz 变了，就把 Morz 推送给 Neovim；如果 Neovim
变了，就把 Neovim 拉取到 Morz；如果两边都变了，以 Neovim 为准并显示提示。同步期间按下的
按键会排队，只有文本、光标与滚动位置同步完成后才发送。

可执行文件路径、环境变量、下载来源与校验和都由宿主工具目录控制，插件无法覆盖。

## 命令

- **Neovim: start** — 启动并连接 Neovim，或附加到已有会话。设置 `enabled = true`。
- **Neovim: stop** — 断开并停止 Neovim。设置 `enabled = false`。
- **Neovim: reload** — 重启 Neovim 并连接；如果之前未运行则直接启动。设置
  `enabled = true`。

仍可点击状态栏的 Neovim 状态项打开诊断面板。

## 源码模式隔离

插件使用：

- `view.dom.classList.contains("md-source")` — 源码模式；
- `ctx.ui.viewMode().reading` — 阅读模式；
- 可用时使用 `ctx.editor.onViewChange(cb)`，否则使用 `focusin` 捕获。

仅在源码模式下捕获按键，实时预览与阅读模式从不捕获。代码字体 CSS 采用同样的作用域。

## 开发

```bash
npm test       # 单元/契约测试
npm run check  # 布局 + 语法 + 必需文档/manifest 检查 + 测试
```

测试覆盖 msgpack 往返、RPC 分帧、UTF-16/字节位置转换、行差异、按键记法、manifest/权限、
仓库布局，以及一个假的 `ctx.tools` 进程。

仓库规则：

- [`AGENTS.md`](AGENTS.md)
- [`docs/rules-for-agent/MORZ-PLUGIN-RULES.md`](docs/rules-for-agent/MORZ-PLUGIN-RULES.md)
- [`docs/rules-for-agent/GIT-WORKFLOW.md`](docs/rules-for-agent/GIT-WORKFLOW.md)
- [`docs/rules-for-agent/CHANGELOG-VERSIONING.md`](docs/rules-for-agent/CHANGELOG-VERSIONING.md)

## 文档

从 [`docs/README.md`](docs/README.md) 开始——它是文档索引。

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 插件如何使用工具运行时。
- [Plugin SDK](https://morz.app/docs/plugin-sdk) — 官方 API 参考，包括 `ctx.tools`。
- [Plugin development](https://morz.app/docs/plugin-development) — 官方开发指南。
- [Publishing](https://morz.app/docs/publishing) — 市场收录与发布流程。
- [`docs/rules-for-agent/`](docs/rules-for-agent/) — 仓库流程规则。

## 限制

- 不包含假的 Vim 引擎或 Lua VM。
- 完整的 `init.lua`、Neovim 插件、LSP 与 UI 插件需要真实的 Neovim 运行时。
- `:` **不会**被拦截。它会正常进入 Neovim 命令行；插件检测 `cmdline_show`
  （`firstc === ":"`、空提示符）并显示 Morz 调色板。这也覆盖 `nnoremap ; :` 等映射。
  Neovim 的 cmdline 保持打开；调色板防抖后的 `items(query, { rawQuery })` 文本会用
  `<C-u>` + 原文刷新进去。按 Enter 时会再刷新一次当前原文并发送 `<CR>`。`:w` / `:wq` /
  `:x` / `:q` 会先取消 Neovim cmdline，再调用 Morz 的保存/关闭 API。`:q!` / `:wa` /
  `:e` / `:sp` / `:vsp` / `:!` / `:terminal` 会被拒绝并提示。
- 调色板支持 Neovim `getcompletion()` 候选，并用它们的文本重新打开。
  `quickPick.onKeydown` 把 `Ctrl-W`、`Ctrl-R`、`Ctrl-U`、`Ctrl-A`、`Ctrl-E`、`Tab`、
  历史键和 `Ctrl+F` 转发给 Vim cmdline。`items(query, { rawQuery })` 与
  `onPick(..., { rawQuery })` 保留首尾空格；按 Enter 时使用 `getRawValue()`。
  `q:` / `q/` 打开 Neovim 原生命令行窗口；`Ctrl+F` 发送真实的 `<C-f>`。原生 cmdwin 通过
  `ctx.ui.floating` + `ctx.editor.create({ mode: "source", onKeydown })` 镜像。除 Enter
  外的所有键都发给 Neovim，因此普通/插入/可视编辑与操作符都能工作；Enter 读取当前 Neovim
  行，并通过 Morz 执行宿主命令，或通过 Neovim 执行普通命令/搜索。cmdwin 内嵌套的
  `:` / `/` 不支持；`Ctrl+C` 关闭它。cmdwin 内的 IME 组合不会单独转发，`Ctrl+E` /
  `Ctrl+Y` 只滚动 Neovim 虚拟视口——Morz 视口按自己的光标可见性规则滚动。
- 未命名文档用 `ctx.active.saveAs()` 保存；`:w <path>` 与 `:saveas <path>` 也调用
  `saveAs(path)`，由宿主确认覆盖，并重新绑定标签/Neovim 缓冲区。只读文档在保存前通过
  `active.isReadOnly()` 与 `vault.stat()` 检测。
- Neovim 消息以短提示显示。内部日志（`record()`、`:messages`、stderr、重命名与保存事件）
  只以 `[morz-neovim] …` 形式写入 WebView 控制台；没有文件日志，也没有面板内历史。
  无法在 `main.js` 旁写 `*.log`。
- 撤销仍未统一为单一历史：普通模式撤销属于 Neovim，插入输入也有 CodeMirror 历史。
  每个 Insert 会话合并为一个 Neovim 撤销块。
- `.` 使用 Neovim 的重做缓冲区，通过在一个临时缓冲区中回放上一次插入会话来填充。如果你
  的 Neovim 配置重映射了 `.`，它会执行那个映射；flash.nvim 的
  `modes.char.keys = { [";"] = "." }` 是常见原因——改用
  `{ "f", "F", "t", "T", ";", "," }` 把 `.` 留给点重复。
- 可视选区对字符级（`v`）与行级（`V`）镜像 Neovim；块级（`Ctrl-V`）按线性范围近似。
- 同路径的分屏共享一个 Neovim 缓冲区，并通过 `visibleViews()` 保持彼此独立的光标。
  Morz 内部的 `:split` 窗口不做镜像。
- flash.nvim 标签以约 150 ms 的间隔从 `flash` 命名空间的 extmark 读取。flash 的字符
  模式只有在 `jump_labels = true` 时才显示标签；搜索/treesitter 模式通常会显示。其他
  命名空间的虚拟文本尚未渲染。
- 在 Neovim 运行期间禁用插件时，宿主回收工具进程会让插件行等待约一秒；编辑器本身仍保持
  可响应。

## 许可证

MIT。见 [`LICENSE`](LICENSE)。
