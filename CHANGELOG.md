# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **lifecycle**: close RPC and start one non-blocking `kill()` on dispose instead of sending
  `qa!` and awaiting `end()`. The host still revokes the tool process, so disabling while
  Neovim runs can wait about a second.

## [0.3.2] - 2026-12-13

### Fixed

- **cursor**: blink the overlay caret only while the editor has focus; it stays solid when
  focus moves to another pane, a dialog, or another window.

## [0.3.1] - 2026-12-13

### Added

- **docs**: add `README_zh.md`, a section-for-section Chinese copy of `README.md`. Both
  files now start with a language switch, and `npm run check` fails when their heading
  structure diverges.

### Changed

- **docs**: warn that this plugin and Morz's built-in Vim mode capture the same source-mode
  keys and must not be enabled together.

## [0.3.0] - 2026-12-12

### Added

- **line numbers**: add a `relativeLineNumbers` setting (default on) that turns Morz's
  source-mode gutter into distance-from-cursor numbers; the cursor line keeps its absolute
  number. The host gutter keeps its layout and styling, and absolute numbers return when the
  setting is off or the gutter structure changes.

### Changed

- **cursor**: keep the caret color as the block fill and repaint the character under the
  block in the editor background color, so the glyph stays visible like a terminal block
  cursor instead of being covered by an opaque rectangle.

### Fixed

- **cursor**: map Neovim `guicursor` horizontal shapes to the underline styles so they are
  drawn at the bottom of the cell instead of as a centered horizontal bar, which looked like
  a strikethrough cursor in replace mode.
- **cursor**: thicken the underline cursor bands to 2/3/5 px so the thin variant used by
  `guicursor` `hor20` stays visible.

## [0.2.0] - 2026-12-12

### Added

- **input**: let Neovim own insert-mode input by default (`neovimOwnsInsertKeys`), with
  blacklist/whitelist lists written in Neovim notation, optional mode prefixes, immutable
  defaults (`<C-z>`, `<C-y>`, `<A-f4>`), conflict detection and bilingual notices.
- **sync**: queue text patches, keys, cursor writes and buffer switches in one write queue
  with a configurable timeout; track `changedtick` for local echoes and gate input until
  source-mode activation has synchronized text, cursor and scroll position.
- **IME**: provisional-range composition; the final composed text is removed locally and
  sent to Neovim as input.
- **docs**: document the required `vim.g.morz` `init.lua` block for disabling insert-mode
  completion, including plugin-loading and `<Nop>` recommendations.

### Changed

- **input**: ask `ctx.ui.matchesShortcut()` for every key and drop the built-in host
  shortcut list, so host bindings, user rebinds and other plugin hotkeys are honoured
  without a maintained copy.
- **sync**: when Morz and Neovim both changed, Neovim wins; when only Morz changed it is
  pushed, and when only Neovim changed it is pulled into source mode.
- **lifecycle**: leaving source mode sends `<Esc>` so Neovim returns to normal mode.
- **settings**: the sync queue timeout now defaults to 10000 ms; setting it to `0` disables
  the timeout.
- **settings**: start with an empty whitelist textarea and migrate legacy JSON lists to
  Neovim notation (an empty `[]` becomes empty text).
- **settings**: flash labels, the Morz cmdline palette and `:` completion are always on and
  are no longer exposed as settings.
- **input**: blacklisted insert-mode control keys fall through to Morz and then the WebView
  default again; only non-insert blacklisted keys are swallowed when the host does not own
  them.

### Fixed

- **settings**: persist the default 10000 ms sync-queue timeout so the settings form shows
  `10000` instead of `0` on a fresh install.
- **visual**: draw the caret for a selected line break in the blank cell left of the next
  line's first character, so the block never covers that character, and keep a line-end
  caret one cell wide instead of measuring across visual rows.

## [0.1.2] - 2026-12-12

### Added

- **market icon**: ship a 128×128 `icon.svg` at the repository root and reference it from
  `manifest.json` (`"icon": "icon.svg"`), so the market card shows the plugin's own artwork.

## [0.1.1] - 2026-12-10

### Changed

- **manifest**: require Morz `0.3.16`, the first host version that ships the published
  `ctx.tools` runtime.

## [0.1.0] - 2026-12-10

### Added

- **layout check**: `tests/layout.test.js` enforces the public repository layout in
  `AGENTS.md`: root allowlist, `docs/` contents, documentation index (no orphan docs),
  test naming, and the absence of personal paths.
- **docs index**: `docs/README.md` is now the single entry point for repository documentation.
- **cmdline palette**: `:` is sent to Neovim normally; when Neovim enters cmdline, the
  plugin opens `ctx.ui.quickPick` from `cmdline_show` (`firstc === ":"`, empty prompt).
  This also handles `nnoremap ; :`. Neovim's cmdline stays open; debounced
  `items(query, { rawQuery })` text is flushed with `<C-u>` + raw text, and the current
  query is flushed again on Enter. Completion uses `getcompletion(rawQuery, "cmdline")`
  and reopens with `initialQuery`. `getRawValue()` and `onPick(..., { rawQuery })` keep
  leading/trailing spaces.
- **cmdline keys**: `quickPick.onKeydown` forwards `Ctrl-W`, `Ctrl-R`, `Ctrl-U`, `Ctrl-A`,
  `Ctrl-E`, `Ctrl-B`, `Ctrl-H`, `Ctrl-K`, `Ctrl-L`, `Ctrl-N`, `Ctrl-P`, `Ctrl-T`, `Ctrl-D`,
  `Ctrl-Y`, `Tab` / `Shift+Tab` to Neovim. `cmdline_show` mirrors Neovim-side text back into
  the palette with `setValue()`.
- **command window**: `q:` / `q/` open Neovim's native command-line window; `Ctrl+F` in
  the palette forwards a real `<C-f>`. The plugin mirrors the native cmdwin buffer in a
  floating `ctx.editor.create({ mode: "source", onKeydown })` window and forwards every
  key except Enter to Neovim, so normal / insert / visual editing, operators, registers
  and undo use real Neovim. Enter reads the current Neovim line: host commands (`:w`,
  `:q`, `:q!`, `:saveas`, …) go to `handleHostCommand`; ordinary commands and `q/`
  searches are executed by Neovim with `nvim_feedkeys("<CR>", "n")`. `:q!` no longer kills
  the embedded process.
- **host commands**: `:w` / `:w!` call `ctx.active.save()`; untitled documents use
  `saveAs()`; `:w <path>` / `:saveas <path>` call `saveAs(path)`, let the host confirm
  overwrite, and rebind the tab/Neovim buffer. `:wq` / `:x` save then close; `:q` closes;
  `:q!` / `:wa` / `:e` / `:sp` / `:vsp` / `:tabnew` / `:!` / `:terminal` show a bilingual
  notice. Saving and closing stops if the save failed.
- **read-only**: check `active.isReadOnly()` before save and `vault.stat()` before
  `:w <path>`; read-only documents/targets get a precise notice and are not written.
- **prompts**: `input()`, `confirm()`, `:s///c` and `Press any key` open a second palette
  driven by `ext_cmdline`; the answer is sent to Neovim. `cmdline_hide` closes it.
- **messages**: `ext_messages` forwards short `msg_show` text to notices, `msg_showcmd` to
  the status bar, and `:messages` to the WebView console. `chunkText` accepts chunk arrays,
  strings and `{ text }` objects.
- **shortcuts**: use `ctx.ui.matchesShortcut(event)` when available and fall back to the
  built-in host-shortcut table. Deleted host bindings become free; rebound defaults stay
  reserved.
- **rename**: re-key the existing Neovim buffer on `ctx.tabs.onChange` /
  `ctx.vault.on("rename")` instead of creating a new one; update `viewStates`,
  `currentPath`, `b:morz_path`, and a short-lived path alias.
- **visual ranges**: `:` keeps the range Neovim already inserted (usually `'<,'>`); the
  plugin no longer adds a second CodeMirror line range.
- **settings**: add `cmdlinePalette`, `cmdlineCompletion`, and `showNeovimMessages`.
- **cursor**: follow Neovim `guicursor` via `mode_info_set` (`followGuicursor`, default on);
  the per-mode cursor settings remain the fallback.
- **cursor visibility**: Morz 0.3.15+ renders its own `.cm-cursor`; hide it in source-mode
  normal / visual / visual-line / replace and draw the plugin's overlay caret instead.
  Insert mode keeps Morz's caret and removes the overlay, so visual selections show one
  caret and insert mode shows the native one.
- **cursor blink**: the overlay caret blinks when the selection is empty. When text is
  selected (visual / visual-line / select, or any non-empty selection), the overlay and
  CodeMirror's cursor layer stop blinking and the selection remains visible.
- **source activation caret**: entering source mode immediately draws the overlay caret
  (and redraws it after the connection finishes), so there is no temporary blank caret
  while `.cm-cursor` is hidden and Neovim is still starting. `onViewsChange` mode changes
  now route through `setActive()`, so repeated live → source switches redraw the caret
  immediately.
- **flash**: render flash.nvim labels and match highlights from the `flash` namespace
  extmarks (`flashLabels`, default on); labels follow CodeMirror wrapping and scroll.
- **motion**: delegate `gj` / `gk` to CodeMirror visual lines through Neovim mappings
  (counts supported); user mappings are left untouched.
- **save**: intercept `:w` / `:wa` / `:w!` / `:wq` / `:x` and route them to
  `ctx.active.save()` (plus tab close for `wq`/`x`); `:q` / `:q!` close the tab;
  `:qa` / `:qa!` are cancelled with a notice. Untitled documents use `saveAs()` and
  read-only documents are rejected before saving.
- **diagnostics**: dirty/saved state, last save event, and console logging of RPC errors,
  saves and commands. `timeout` / `rpc_error` are recoverable up to 5 in 10 s.
- **tools**: drive a real Neovim through the frozen `ctx.tools` contract:
  `get("neovim")`, `spawn(args)`, host-managed consent/download, and bilingual failure
  handling.
- **rpc**: self-contained msgpack codec and msgpack-RPC client (framing, pending requests,
  notifications, Buffer/Window/Tabpage ext types, timeouts, process exit).
- **editor**: capture-phase key forwarding, insert/insert-exit routing, per-path Neovim
  buffers, buffer/cursor/selection sync, echo suppression, and view-change retargeting.
- **config**: append `vim.g.morz_plugin` / `vim.g.morz_version`; rely on the host baseline
  `--cmd "let g:morz=1"` before user `init.lua`.
- **font**: force `--monospace` for source-mode body text only.
- **cursor**: per-mode cursor styles for normal, insert, visual, visual-line, replace, and
  command-line modes: block, block outline, thin/normal/thick bar, thin/normal/thick
  underline, thin/normal/thick horizontal bar, and half block.
- **shortcuts**: add a structured `sendToNeovimKeys` override list, recorded from real
  `KeyboardEvent` fields in the diagnostics panel. Configured keys beat Morz shortcuts in
  source mode; no key-string syntax is parsed.
- **commands**: add `start`, `stop`, and `reload`; they also persist the `enabled` setting.
- **events**: install a Neovim autocmd bridge (`CursorMoved` / `CursorMovedI` /
  `ModeChanged` / `BufEnter` / `WinEnter`) that pushes mode and cursor over
  `vim.rpcnotify`, removing per-key `nvim_get_mode` / `nvim_win_get_cursor` polling.
- **sync**: consume the v1.17 `ctx.active.onChange` change list and send
  `nvim_buf_set_text` patches; remote writes go through
  `ctx.active.applyChanges(..., { source: "remote" })`. Older hosts keep the debounced
  line-diff fallback.
- **insert**: Esc waits for pending incremental text; IME composition suppresses key
  forwarding and cursor updates; one insert session is joined into one Neovim undo block
  (`undojoin` in the same Lua call).
- **dot repeat**: before leaving insert, replay the session's net change as keys in a
  temporary floating buffer to populate Neovim's global redo buffer. `.` then runs
  natively for text, newlines, deletions, `o`/`O`, and counts/operators; an empty insert
  or a remapped `.` (e.g. flash) is left alone.
- **visual**: mirror Neovim's visual selection into CodeMirror using `getpos('v')`.
  Characterwise selections are inclusive of the cursor character; linewise selects whole
  lines; `o` swaps the ends. Blockwise is approximated as a linear range. A small overlay
  caret marks the active end because browsers hide the native caret inside a selection.
- **views**: track `visibleViews()` by view id with buffers reused by path, route remote
  changes to every visible pane, restore per-pane cursors, and prune buffers when a tab
  closes.
- **rpc**: growable frame buffer (no per-chunk reallocation), ordered chunk `sequence`
  gap counting, `stats()` passthrough, and exit `reason` on `onExit`.
- **ui**: diagnostics panel for tool/session/mode/`vim.g.morz` state.
- **docs**: frozen runtime contract, architecture, and source-mode rules.

### Removed

- **public-repo cleanup**: remove content that should not be published on GitHub:
  the vendored official docs (`docs/morz/`), the host contract snapshot
  (`docs/PLUGIN-TOOLS-CONTRACT.md`), the internal host wishlist (`docs/HOST-API-GAPS.md`),
  the cmdwin handoff (`docs/design/CMDLINE-LIMITATIONS.md`), the superseded design/plan
  records, and the internal CDP harness (`scripts/`). Official docs are now linked from
  `README.md` and `AGENTS.md`; user-facing cmdwin limits moved into `README.md`.
- **notices**: remove the “Neovim connected” success toast; connection state remains
  visible in the status bar.
- **commands**: remove `connect`, `disconnect`, `diagnostics`, `requirements`, and
  `check-morz-flag`.
- **settings**: remove `autoStart`, `stopOnLeave`, and `cleanMode`. Neovim now always starts
  lazily when source mode becomes active and stays warm when leaving source mode. Clean mode
  is now expressed through `extraArgs` (`--clean`). These behaviors are fixed and cannot be
  configured separately.

### Changed

- **repository layout**: the published tree now contains only runtime code, tests, the
  architecture note, and process rules. Vendor docs, host-contract snapshots, internal
  wishlists, design/plan archives, and one-off CDP harnesses are kept out of the repository;
  `temp/` is git-ignored. `AGENTS.md` documents and enforces this.
- **shortcuts**: `Alt+F4` is now in the default host shortcut allowlist, so the plugin
  does not forward it to Neovim and the OS/Morz window close action can run.
- **manifest**: add `tools` permission, `tools: ["neovim"]`, and provisional
  `minAppVersion`.
- **cursor/mode**: drive updates from the autocmd bridge; post-input polling remains only
  as a fallback when the bridge cannot be installed.
- **diagnostics**: show event bridge mode, editor-change mode, stream sequence/gaps/queued
  bytes, and the last Neovim event.
- **sync**: insert-mode typing is sent per CodeMirror transaction instead of waiting for a
  50 ms full-text diff; the diff path remains for older hosts and recovery.
- **plan**: adopt the SDK v1.15–v1.19 host capabilities (`visibleViews`, reliable
  `ToolProcess` stream, `active.onChange` changes/version, `isDirty/save/onSave`,
  `quickPick`, `matchesShortcut`). `quickPick` and `matchesShortcut` are present in the
  0.3.14 test build even though the docs list them for 0.3.15+. Still missing:
  `saveAs`, `isReadOnly`, `vault.stat`, plugin-folder logging, and a floating source-mode
  document for `q:`. See the limitations in `README.md`.
- **host handoff**: the host no longer exposes `ctx.neovim` or an adapter; the plugin uses
  `ctx.tools` directly.
- **settings**: merge clean mode into `extraArgs`; `--clean` now skips `init.lua`/plugins,
  while `vim.g.morz` is still set. Remove executable/config path overrides.

### Fixed

- Replace-mode undo no longer needs two `u` presses. Cursor writes during replace called
  Neovim's `u_sync()` (splitting the undo block), and the blanket echo-suppression window
  could drop the undo line event. Cursor sync now skips replace mode, and our own echoes
  are identified by their exact text instead of by time.
- Modifier-only presses (`Shift`, `Control`, `Alt`, `Meta`, `CapsLock`, `AltGraph`, …) were
  forwarded to Neovim as literal text, so pressing Shift alone ran `S` + `hift` in normal
  mode. They are now ignored; `F1`–`F12` and the context-menu key use proper key notation.
- Cursor shapes now reach Morz's editor: non-insert source modes hide Morz's `.cm-cursor`
  and use the plugin overlay; insert mode applies the selected shape with CSS
  `caret-shape` (`block` / `bar` / `underscore`).
- Closing all tabs no longer logs `Invalid position … in document of length 0`: the
  overlay caret clamps its position to the current document and ignores destroyed/empty
  views.
- Source-mode cursor visibility is now handled generically: when Neovim moves the cursor
  outside the Morz viewport, the editor scrolls just enough to reveal it;
  when the user scrolls Morz and the cursor leaves the viewport, the cursor moves to the
  nearest visible line and syncs back to Neovim. `Ctrl-U` / `Ctrl-D` therefore stay
  forwarded to Neovim and no longer need a special case.
- Visual mode no longer shifts one character right after focus returns from another
  window. `setCursorToNvim()` now converts CodeMirror's half-open right-side head back to
  Vim's inclusive cursor character (and linewise head to the last selected line) before
  writing the cursor to Neovim.
- Entering source mode now pushes the Morz caret into Neovim instead of pulling Neovim's
  initial cursor back. `syncTarget()` captures the caret before switching buffers and
  `nvim_ui_attach()` runs before `nvim_win_set_cursor()`, because the first UI attach can
  reset Neovim's cursor to `(1,0)`.
- Entering source mode also restores the Morz viewport: the top visible document position
  is captured before buffer/UI setup and restored afterwards. Cursor-driven scrolling is
  suppressed briefly during activation so the restored position is not overwritten.
- Attach a `120×40` UI instead of `1×1`: a 1×1 screen turns undo and other short messages
  into hit-enter prompts, which blocks the RPC loop.
- UTF-16 vs Neovim byte-column conversion for CJK, emoji, and CRLF content.
- Initial `nvim_buf_attach` event is treated as priming, not as an edit.
- Use bare concatenated msgpack on `nvim --embed` stdio; the length-prefixed framing
  caused Neovim to exit immediately.
- Attach a minimal UI so `nvim_input` and mode changes are processed.
- Decode/encode Buffer/Window/Tabpage ext values as msgpack integers, fixing
  `nvim_buf_set_lines` type errors.
- Clear the initial buffer setup from Neovim's undo history so `u` only undoes edits.
- Treat cursor/mode RPC timeouts as recoverable instead of terminating the session.

[Unreleased]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.3.2...HEAD
[0.3.2]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Immortal-Sty/morz-neovim/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Immortal-Sty/morz-neovim/releases/tag/v0.1.0
