# Morz Neovim

Use a **real Neovim** for source-mode editing in [Morz](https://morz.app/), similar to the
VSCode Neovim extension. Live preview and reading mode are deliberately untouched.

> **Status: `ctx.tools` runtime available in Morz 0.3.16+; listed through the community
> index (topic `morz-plugin`).**
> This plugin is built against Morz's [`ctx.tools`](https://morz.app/docs/plugin-sdk) runtime.
> On a host without it, the plugin shows a bilingual notice and only applies the source-mode
> code-font CSS. The daily community scan picks up each new tag within a day; the official
> featured index is a separate, curated listing. The repository ships a 128×128 `icon.svg`
> referenced by `manifest.json` (`"icon"`), so the market card has its artwork.

## Features

- Real Neovim in source mode through `ctx.tools.get("neovim")` + `tool.spawn`.
- Msgpack-RPC, buffer sync, cursor/selection sync, and key forwarding implemented in the
  plugin.
- `vim.g.morz` set by the host baseline `--cmd` before the user's `init.lua`.
- Source-mode body text uses the configured **code font** (`--monospace`).
- Desktop tool runtime handles system Neovim vs downloaded Neovim, checksum, consent, and
  process cleanup.
- Bilingual settings, commands, panel, status bar, and errors.
- Diagnostics for tool/session/mode/`vim.g.morz` state.

## Requirements

- Morz desktop with the [`ctx.tools`](https://morz.app/docs/plugin-sdk) runtime
  (Morz 0.3.16+).
- Neovim 0.10+ (system install or host-downloaded).
- No plugin build step and no runtime dependencies.

## Install

1. Put `manifest.json` and `main.js` in a folder, for example `morz-neovim/`.
2. In Morz: **Settings → Plugins → Install from local folder** and select the folder.
3. Enable the plugin.
4. Enter source mode (`Ctrl+/`). On first use, Morz asks for Neovim consent/download.
5. Click the Neovim status bar item to open diagnostics if something fails.

## Configuration

Example `init.lua`:

```lua
if vim.g.morz then
  vim.g.mapleader = " "

  vim.keymap.set("n", "<leader>w", ":w<CR>", { desc = "Write" })
  vim.keymap.set("n", "<leader>q", ":q<CR>", { desc = "Quit" })
  vim.keymap.set("n", "<leader>f", function()
    vim.cmd("echo 'hello from Morz'")
  end)
else
  -- ordinary Neovim
end
```

`vim.g.morz` is `1` in Morz. `vim.g.morz_plugin` is `"morz-neovim"`;
`vim.g.morz_version` is the plugin version. The host must set `vim.g.morz` before sourcing the
user config.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Enable Neovim integration | on | Turn the plugin off without uninstalling |
| Keys sent to Neovim | `[]` | Structured `KeyboardEvent` records; overrides Morz shortcuts in source mode |
| Extra Neovim arguments | empty | Whitespace-split, quotes supported. Add `--clean` to skip `init.lua`/plugins |
| Use code font for source mode | on | Scoped `--monospace` override |
| Follow Neovim `guicursor` | on | Use the shape from `mode_info_set`; per-mode settings are the fallback |
| Show flash.nvim labels | on | Render `flash` namespace labels/match highlights as editor overlays |
| Show the Morz palette for Neovim cmdline | on | `:` still goes to Neovim; when Neovim enters `:` cmdline, show the palette and mirror its debounced text |
| Complete `:` commands | on | Use Neovim `getcompletion()` for command palette candidates |
| Show Neovim messages as notices | on | Forward `msg_show` to Morz notices |
| Show status bar item | on | Mode/status indicator |
| Cursor: normal mode | block | see cursor styles below |
| Cursor: insert mode | bar | see cursor styles below |
| Cursor: visual mode | block | see cursor styles below |
| Cursor: visual-line mode | block | see cursor styles below |
| Cursor: replace mode | underline | see cursor styles below |
| Cursor: command-line mode | bar | see cursor styles below |

Available cursor styles:

- `block` — filled block
- `block-outline` — hollow block
- `bar`, `bar-thin`, `bar-thick` — vertical bar
- `underline`, `underline-thin`, `underline-thick` — underline
- `horizontal`, `horizontal-thin`, `horizontal-thick` — horizontal bar through the cell
- `half-block` — lower half of the cell

Neovim `guicursor` shapes map to these: `block`; `ver25`/`ver50`/`ver80` ->
`bar-thin`/`bar`/`bar-thick`; `hor20`/`hor50`/`hor90` ->
`horizontal-thin`/`horizontal`/`horizontal-thick`.

Morz 0.3.15+ renders a CodeMirror caret. In source-mode normal / visual / visual-line /
replace the plugin hides that caret and draws its own overlay at Neovim's cursor offset;
visual selections therefore show a single caret. When a charwise visual selection includes
the line break, the overlay is drawn in the blank cell left of the next line's first
character, so the block never covers that character. Insert mode keeps Morz's caret and uses
CSS `caret-shape`: `block` (outline/half-block render the same), `bar` (all bar widths),
and `underscore` (underlines and horizontal bars). The caret blinks while the selection is
empty; selected text keeps a static cursor/selection without blinking.

### Shortcut overrides

Open diagnostics from the Neovim status bar item, click **Record shortcut**, and press the
combination. The plugin stores the native `KeyboardEvent` fields (`code`, `key`, `ctrlKey`,
`shiftKey`, `altKey`, `metaKey`); there is no key-string syntax to learn.

- Recorded keys override Morz shortcuts in source mode.
- Keys not in the list keep Morz priority.
- Plain characters in the list also intercept insert-mode typing.
- Recording is ignored while an IME composition is active.
- The plugin asks `ctx.ui.matchesShortcut(event)` when available, so deleting a Morz
  shortcut frees the key for Neovim and rebinding a shortcut keeps the old default key
  reserved. Older hosts fall back to the built-in list.

Neovim starts automatically when source mode is activated and stays warm when you leave source
mode. These two behaviors are fixed; they are not configuration items.

Executable path, environment, download source, and checksum are controlled by the host tool
directory. The plugin cannot override them.

## Commands

- **Neovim: start** — start and connect Neovim, or attach to an existing session.
  Sets `enabled = true`.
- **Neovim: stop** — disconnect and stop Neovim. Sets `enabled = false`.
- **Neovim: reload** — restart Neovim and connect, or start it if it was not running.
  Sets `enabled = true`.

The diagnostics panel is still available by clicking the Neovim status bar item.

## Source-mode isolation

The plugin uses:

- `view.dom.classList.contains("md-source")` — source mode;
- `ctx.ui.viewMode().reading` — reading mode;
- `ctx.editor.onViewChange(cb)` when available, otherwise `focusin` capture.

Key capture is active only in source mode, never in live preview or reading mode. The code
font CSS is scoped the same way.

## Development

```bash
npm test       # unit/contract tests
npm run check  # layout + syntax + required docs/manifest checks + tests
```

Tests cover msgpack round-trips, RPC framing, UTF-16/byte position conversion, line diffing,
key notation, manifest/permissions, the repository layout, and a fake `ctx.tools` process.

Repository rules:

- [`AGENTS.md`](AGENTS.md)
- [`docs/rules-for-agent/MORZ-PLUGIN-RULES.md`](docs/rules-for-agent/MORZ-PLUGIN-RULES.md)
- [`docs/rules-for-agent/GIT-WORKFLOW.md`](docs/rules-for-agent/GIT-WORKFLOW.md)
- [`docs/rules-for-agent/CHANGELOG-VERSIONING.md`](docs/rules-for-agent/CHANGELOG-VERSIONING.md)

## Documentation

Start at [`docs/README.md`](docs/README.md) — the documentation index.

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the plugin uses the tool runtime.
- [Plugin SDK](https://morz.app/docs/plugin-sdk) — official API reference, including
  `ctx.tools`.
- [Plugin development](https://morz.app/docs/plugin-development) — official guide.
- [Publishing](https://morz.app/docs/publishing) — market listing and release flow.
- [`docs/rules-for-agent/`](docs/rules-for-agent/) — repository process rules.

## Limitations

- No fake Vim engine or Lua VM.
- Full `init.lua`, Neovim plugins, LSP, and UI plugins require the real Neovim runtime.
- `:` is **not** intercepted. It enters Neovim's command line normally; the plugin detects
  `cmdline_show` (`firstc === ":"`, empty prompt) and shows the Morz palette. This also
  covers `nnoremap ; :` and other mappings. Neovim's cmdline stays open; the palette's
  debounced `items(query, { rawQuery })` text is flushed with `<C-u>` + raw text. On Enter
  the current raw query is flushed once more and `<CR>` is sent. `:w` / `:wq` / `:x` /
  `:q` first cancel the Neovim cmdline and call Morz's save/close APIs. `:q!` / `:wa` /
  `:e` / `:sp` / `:vsp` / `:!` / `:terminal` are rejected with a notice.
- The palette supports Neovim `getcompletion()` candidates and reopens with their text.
  `quickPick.onKeydown` forwards `Ctrl-W`, `Ctrl-R`, `Ctrl-U`, `Ctrl-A`, `Ctrl-E`, `Tab`,
  history keys and `Ctrl+F` to the Vim cmdline. `items(query, { rawQuery })` and
  `onPick(..., { rawQuery })` keep leading/trailing spaces; `getRawValue()` is used on
  Enter. `q:` / `q/` open Neovim's native command-line window; `Ctrl+F` sends the real
  `<C-f>`. The native cmdwin is mirrored in `ctx.ui.floating` +
  `ctx.editor.create({ mode: "source", onKeydown })`. All keys except Enter go to
  Neovim, so normal / insert / visual editing and operators work; Enter reads the current
  Neovim line and runs host commands through Morz or ordinary commands/search through
  Neovim. Nested `:` / `/` inside the cmdwin are not supported; `Ctrl+C` closes it. IME
  composition inside the cmdwin is not forwarded separately, and `Ctrl+E` / `Ctrl+Y` scroll
  Neovim's virtual viewport only — the Morz viewport follows its own cursor visibility rules.
- Untitled documents are saved with `ctx.active.saveAs()`; `:w <path>` and `:saveas <path>`
  also call `saveAs(path)`, let the host confirm overwrite, and rebind the tab/Neovim
  buffer. Read-only documents are detected with `active.isReadOnly()` and `vault.stat()`
  before saving.
- Neovim messages are shown as short notices. Internal logs (`record()`, `:messages`, stderr,
  rename and save events) go only to the WebView console as `[morz-neovim] …`; there is no
  file log or in-panel history. Writing `*.log` next to `main.js` is not possible.
- Undo is still not one unified history: normal-mode undo is Neovim's, insert typing also has
  a CodeMirror history. Each Insert session is joined into one Neovim undo block.
- `.` uses Neovim's redo buffer, populated by replaying the last insert session in a
  temporary buffer. If your Neovim config remaps `.` it will run that mapping instead;
  flash.nvim's `modes.char.keys = { [";"] = "." }` is a common cause — use
  `{ "f", "F", "t", "T", ";", "," }` to keep `.` for dot repeat.
- Visual selections mirror Neovim for characterwise (`v`) and linewise (`V`); blockwise
  (`Ctrl-V`) is approximated as a linear range.
- Same-path panes share one Neovim buffer and keep independent cursors through
  `visibleViews()`. Morz-internal `:split` windows are not mirrored.
- flash.nvim labels are read from the `flash` namespace extmarks at ~150 ms intervals.
  flash's char mode only shows labels when `jump_labels = true`; search/treesitter modes
  usually do. Virtual text from other namespaces is not rendered yet.

## License

MIT. See [`LICENSE`](LICENSE).
