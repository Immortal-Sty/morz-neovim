# Architecture

## 1. Current state

Morz's external-tool runtime ([`ctx.tools`](https://morz.app/docs/plugin-sdk)) provides:

- `ctx.tools.get("neovim")` — consent-gated system or host-downloaded Neovim;
- `tool.spawn(args)` — bidirectional stdio for `nvim --embed`;
- `ctx.editor.view()` / `editor:direct` — current CodeMirror view;
- `ctx.editor.onViewChange(cb)` — new in P0, with `focusin` fallback;
- `ctx.ui.viewMode().reading`, `ctx.active.onPathChange`, `ctx.active.onChange`.

The host does **not** parse msgpack or synchronize buffers. This plugin owns all of that.

## 2. Runtime flow

```text
activate()
  ├─ read settings
  ├─ inject source-mode CSS
  ├─ register commands / panel / status bar / settings
  ├─ register CM6 key capture + update listener
  └─ do not download or start Neovim

source mode becomes active
  ├─ syncMode() -> update classes, set client active
  ├─ always connect() lazily (fixed behavior)
  └─ connect()
       ├─ ctx.tools.get("neovim")       (first use: consent/download)
       ├─ tool.spawn(["--cmd", ...])    (host baseline adds g:morz=1)
       ├─ msgpack-RPC handshake          (nvim_get_api_info)
       ├─ create/attach per-path buffer
       └─ status: connected

normal/visual key
  ├─ capture keydown
  ├─ check source mode + reading + composing + active view
  └─ nvim_input(key)

Neovim -> plugin events (autocmd bridge)
  ├─ CursorMoved / CursorMovedI / ModeChanged / BufEnter / WinEnter
  ├─ vim.rpcnotify(channel, "morz_events", event, mode, row, col, win, buf)
  ├─ update mode + root CSS classes
  └─ apply cursor offset in CodeMirror (guarded, no polling)

insert mode
  ├─ CodeMirror handles typing
  ├─ debounce doc change -> nvim_buf_set_lines(diff)
  ├─ Esc / Ctrl-[ / Ctrl-c -> nvim_input
  └─ remote buffer events -> view.dispatch

leave source mode
  ├─ client.setActive(false)   (no keys consumed)
  ├─ live/reading keep native behavior
  └─ session stays warm (fixed behavior)

deactivate / quit
  ├─ rpc.dispose()
  ├─ proc.kill()                 (fire-and-forget; host revokes the process)
  ├─ remove CM6 listener, key listener, style, classes
  └─ clear buffers
```

Dispose deliberately skips `nvim_command("qa!")` and an awaited `proc.end()`: when the
plugin is disabled, the SDK context calls `revokeTools`, so a graceful quit round-trip or a
stdin close inside the plugin only duplicates the host teardown and can hold pending
promises (the RPC quit can wait for its timeout, and `end()` can hang after the child has
already exited). The host revoke remains the authoritative process cleanup.

## 3. Tool runtime

`main.js` wraps `ctx.tools` in `createToolLauncher(ctx)`:

- `available` — `ctx.tools.get` exists;
- `get("neovim")` — returns `ToolHandle`;
- `list()` — diagnostics.

Failure codes are mapped to bilingual notices. `get()` is never called in `activate`.

The plugin appends:

```text
--cmd let g:morz_plugin='morz-neovim'
--cmd let g:morz_version='<manifest version>'
```

The host baseline already adds `--cmd "let g:morz=1"` before user `init.lua`. Optional
`extraArgs` is split without a shell. Add `--clean` there to skip `init.lua`/plugins;
`vim.g.morz` is still set by the host baseline.

## 4. Msgpack-RPC

`main.js` includes a small msgpack codec and an RPC client:

- bare concatenated msgpack values on stdio (no length prefix; this is what
  `nvim --embed` actually speaks);
- a minimal `nvim_ui_attach` after initial buffer setup, required for `nvim_input` and mode
  transitions to be processed. Redraw is parsed only for `mode_info_set` / `mode_change`
  (cursor shape); grid/message events are ignored.
- first source-mode activation attaches the UI **before** `nvim_win_set_cursor`: the
  initial `nvim_ui_attach` can reset Neovim's cursor to `(1,0)`. `syncTarget()` captures
  the Morz caret before switching buffers and pushes it afterwards; entering source mode
  never pulls Neovim's initial cursor into the editor.
- `setActive(true)` also captures the viewport's top document position (`posAtCoords`)
  before buffer/UI setup and restores it with `EditorView.scrollIntoView(pos, {y:"start"})`
  afterwards. A short `scrollRestore` guard suppresses cursor-driven scrolling during
  activation, so the source view opens at the same document location as live mode.
- a plugin-installed autocmd bridge (`nvim_exec_lua`) that pushes
  `{ event, mode, row, col, win, buf }` over `vim.rpcnotify`; this replaces per-key
  `nvim_get_mode` / `nvim_win_get_cursor` polling;
- request `[0, id, method, params]`;
- response `[1, id, error, result]`;
- notification `[2, method, params]`;
- Buffer/Window/Tabpage ext types 0/1/2;
- growable read buffer for frame reassembly (append + read offset, no per-chunk copy);
- ordered `onData` chunks with `sequence` gap counting and `stats()` passthrough;
- pending request timeout and process-exit rejection that keeps the exit `reason`;
- serialized writes.

No npm dependency is required; the codec is in the single `main.js` file.

## 5. Buffer and cursor synchronization

- Each document path gets one Neovim buffer (`nvim_create_buf`).
- Initial text uses `nvim_buf_set_lines`; the setup is removed from Neovim's undo history
  (`undolevels=-1` + empty set) so `u` does not erase the document; then `nvim_buf_attach`.
- CM6 -> Neovim:
  - v1.17 hosts: the `ctx.active.onChange` change list is mapped to
    `nvim_buf_set_text` patches, applied in one `nvim_exec_lua` call per transaction;
  - older hosts: line-level diff, debounced 50 ms, `nvim_buf_set_lines`.
- Neovim -> CM6: `nvim_buf_lines_event` -> `ctx.active.applyChanges(changes,
  { source: "remote" })`; direct `view.dispatch` is used for non-focused panes or when
  the host lacks `applyChanges`. All visible views showing the path are updated.
- Echo suppression matches our own incremental writes by their exact text
  (`pendingEchoes`) and full syncs by the `expected` queue; the time window only applies
  to full-sync echoes, so Neovim-originated changes (replace, undo) are never dropped.
  The initial attach event is treated as priming.
- Cursor writes are skipped in replace mode: `nvim_win_set_cursor` calls Neovim's
  `u_sync()` and would split the replace session into multiple undo blocks.
- Cursor write: `nvim_win_set_cursor`; cursor read: the autocmd bridge
  (`CursorMoved` / `CursorMovedI`), with post-input polling only as a fallback when the
  bridge cannot be installed.
- Cursor events are skipped while a local text sync is in flight and when the known
  Neovim text length differs from the editor, so a stale row/column cannot move the caret.
- Positions: Neovim byte columns <-> UTF-16 offsets, including CJK/emoji/CRLF.
- Per-path buffers preserve content when switching tabs. With `visibleViews` (v1.16)
  each pane is tracked by its view id and the buffer is reused by path; without it, the
  plugin falls back to `onViewChange` + `focusin`.

### 5.1 Undo

When `neovimOwnsInsertKeys` is on, normal and insert editing are Neovim-authoritative:
insert keys are sent with `nvim_input`, Neovim records its own undo blocks, and buffer events
are mirrored into CodeMirror. The CodeMirror history is a mirror and is not the undo source.
Local text patches that still originate in the editor (IME composition, blacklisted keys)
use `undojoin` in the same Lua call, so they merge into the active Neovim insert session.
`<C-z>` and `<C-y>` are immutable whitelist entries: they never reach Morz undo/redo. The
plugin also installs global `<Nop>` mappings for them after the RPC handshake, so they cannot
suspend or scroll the embedded Neovim.

### 5.2 Insert lifecycle

- `Esc` / `Ctrl-[` / `Ctrl-C` go through `enqueueLeaveInsert`, which runs in the same write
  queue after pending text patches; keys pressed afterwards queue behind it.
- IME `compositionstart` / `compositionend` toggles `composing`, records a provisional range,
  and stops local text sync. On `compositionend` the provisional text is removed without
  entering the Morz/CM6 history and the final text is sent as `nvim_input`; Neovim's buffer
  event then writes the authoritative text back.
- Dot repeat is native for forwarded insert keys. `syncDotRepeatForInsert` remains only for
  local text patches (IME/blacklist); forwarded keys leave `dotOrigin` empty.
- Keys pressed while `syncReady` is false are queued in `pendingKeys` and flushed after the
  activation sync completes.

### 5.3 Visible views (v1.16)

- `visibleViews()` supplies `{ id, view, path, mode, focused, paneId }`; the plugin keeps
  `viewId -> view state` plus `path -> Neovim buffer`.
- `added` creates/attaches the buffer, `focused` switches the current buffer and restores
  the pane cursor, `mode` attaches only for `source`, `removed` detaches without deleting
  the buffer.
- `view.id` is invalidated when a tab is switched away; buffers are reused by `path`.
- Closing a tab prunes buffers that are neither open in a tab nor visible (`tabs.onChange`).
- Without `visibleViews`, the single-view `onViewChange` / `focusin` path is used.

### 5.4 Command palette, save and prompts

Neovim buffers are scratch copies with no file name, so `:w` must go through Morz. `:`
is **not intercepted**: it is sent to Neovim like any other key. When `cmdline_show`
reports `firstc === ":"` and an empty `prompt`, the plugin opens the Morz palette. This
covers literal `:`, `nnoremap ; :`, and other mappings.

The Neovim cmdline stays open while the palette is visible:

- `items(query, { rawQuery })` starts with a direct-run item, then
  `getcompletion(rawQuery, "cmdline")` candidates; `stitchCompletion` rebuilds the full
  line (`e cap` + `capture.js` -> `e capture.js`). `rawQuery` keeps trailing spaces
  (v1.21); `getRawValue()` is the fallback on Enter.
- The first `items()` call after opening does not sync, so Neovim's prefilled text
  (`s/`, `'<,'>`, fast typing) is not cleared.
- Later text changes are flushed with `<C-u>` + escaped raw text. This uses the host's
  ~80 ms debounced `items(query)`; there is no `onDidChangeValue`.
- On Enter the current `onPick(item, query, { rawQuery })` text is flushed once more, then
  the plugin either:
  - sends `<C-c>` and handles a Morz command (`:w` / `:wq` / `:x` / `:q` / notices), or
  - sends `<C-u>rawQuery<CR>` and lets Neovim execute the Ex command.
- Selecting a completion sends `<C-u>completedText`, then reopens the palette with
  `initialQuery` set to that command.
- Esc / overlay sends `<Esc>` to Neovim, closes the palette, and refocuses the editor.
- `cmdlineOwned` suppresses the plugin's own `cmdline_show` echoes. When Neovim changes
  its own cmdline (Ctrl-W, Ctrl-R, abbreviation), `cmdline_show` calls
  `quickPick.setValue(text)` so the palette mirrors it.
- `quickPick.onKeydown` (v1.20) forwards `Ctrl-W`, `Ctrl-U`, `Ctrl-A`, `Ctrl-E`, `Ctrl-B`,
  `Ctrl-H`, `Ctrl-K`, `Ctrl-L`, `Ctrl-N`, `Ctrl-P`, `Ctrl-T`, `Ctrl-D`, `Ctrl-Y`,
  `Ctrl-R` (with the next key), and `Tab` / `Shift+Tab` to Neovim. `Ctrl+F` opens the
  command window, `Ctrl+C` cancels.

Command-line window (`q:`, `q/`, `Ctrl+F`):

- Normal-mode `q` is sent to Neovim unchanged. `q:` / `q/` open **Neovim's native
  command-line window**; `Ctrl+F` in the Morz cmdline palette forwards a real `<C-f>`.
- The event bridge reports `getcmdwintype()` in `morz_events`. The plugin mirrors the
  native cmdwin buffer in `ctx.ui.floating` +
  `ctx.editor.create({ mode: "source", onKeydown })`, attaches with
  `nvim_buf_attach`, and maps `nvim_buf_lines_event` / cursor / mode / visual events into
  the embedded editor. The native cmdwin stays open and owns normal / insert / visual
  editing, operators, registers, undo and mappings.
- Every keydown in the mirror is forwarded to Neovim with `nvim_input`, except:
  - `Enter` (without modifiers) is intercepted. After `inputQueue` is drained, the plugin
    reads the current Neovim line. Host commands (`:w`, `:q`, `:q!`, `:saveas`, …) go to
    `handleHostCommand`; ordinary Ex commands and `q/` searches are executed by Neovim via
    `nvim_feedkeys("<CR>", "n")`, which closes the native cmdwin itself.
  - `Ctrl+C` closes the native cmdwin (`<C-c><C-c>`) and returns to normal mode.
  - `:` / `/` inside the cmdwin are not forwarded (nested command line is not supported);
    a notice is shown.
- Insert mode input and IME composition are not reimplemented in the mirror; the mirror
  reflects the Neovim cmdwin buffer as it changes. `Enter` still executes in insert mode.
- Closing the native cmdwin (Enter, Ctrl+C, or a user mapping) removes the floating
  mirror, refreshes the main Neovim mode and re-syncs the main editor.

Host commands (the Neovim cmdline is cancelled first with `<C-c>`):

- `:w` / `:w!` -> `ctx.active.save()`; an untitled document falls back to `saveAs()`;
- `:wq` / `:x` / `:wq!` / `:x!` -> save, then close the current Morz tab; a failed save
  leaves the tab open;
- `:w <path>` / `:saveas <path>` -> `ctx.active.saveAs(path)`; the host confirms an
  existing target and rebinds the tab. The plugin moves the Neovim buffer entry from the
  old key (including `""` for untitled) to the new path and updates `b:morz_path`;
- `:q` -> close the current tab (the host handles the dirty prompt);
- `:q!` / `:qa` / `:wa` / `:e` / `:sp` / `:vsp` / `:tabnew` / `:!` / `:terminal` ->
  bilingual notice; not executed.

Visual `:` keeps the range Neovim already inserted (usually `'<,'>`). The plugin does not
add a second CodeMirror line range and does not send `<Esc>`.

Prompt handling uses `ext_cmdline` only as an event source. `cmdline_show` with a non-empty
`prompt` opens a second palette: text input for `input()`, Yes/No/All/Quit/Last for
`confirm()` / `:s///c`, and a continue item for `Press any key`. Prompt answers are sent to
Neovim with `nvim_input`; the answer is the one place typed text intentionally crosses the
boundary. `cmdline_hide` closes the prompt palette.

With `ext_messages` enabled, `msg_show` is merged (`replace_last` / `append`),
`msg_showcmd` feeds the status bar, and short messages become notices. `:messages` runs
through the Neovim cmdline; `msg_history_show` prints to the WebView console. `chunkText`
accepts chunk arrays, strings and `{ text }` objects because Neovim's payload shape varies.

The old `cmdlineArmed` / `cmdlineBuffer` path remains only as a fallback when the host has
no `quickPick`.

Save failures (untitled, read-only, disk errors) show a bilingual warning and are logged to
the WebView console. `active.isReadOnly()` blocks saving read-only documents before
`save()`; `vault.stat()` blocks a read-only `:w <path>` target. Untitled and save-as use
`active.saveAs()`. Writing log files next to `main.js` still requires a host filesystem API.

### 5.5 Error recovery and diagnostics

- `timeout` and `rpc_error` are recoverable: up to 5 within 10 s are logged without tearing
  down the session; beyond that the normal session-error path runs.
- Process exit / output limit remain fatal.
- Internal logs (`record()`, `:messages`, stderr, rename/save events) are written only to
  the WebView console as `[morz-neovim <ISO time>] kind: message`. The diagnostics panel
  shows runtime state, not a log history.

### 5.6 Cursor shape (guicursor)

- Redraw batches are parsed for `mode_info_set` (`[enabled, modeInfo]`) and `mode_change`
  (`[mode, index]`).
- `cursor_shape` / `cell_percentage` map to plugin styles:
  `block`; vertical 25/50/80 -> `bar-thin` / `bar` / `bar-thick`;
  horizontal 20/50/90 -> `underline-thin` / `underline` / `underline-thick`
  (Neovim draws horizontal cursors at the bottom of the cell).
- `followGuicursor` (default on) prefers that style; the six `cursor*` settings are the
  fallback when the host or Neovim does not provide `mode_info_set`.
- Morz 0.3.15+ draws a CodeMirror `.cm-cursor` element. The plugin hides that
  element in source-mode normal / visual / visual-line / replace (and cmdline) and draws
  its own fixed-position `.morz-neovim-visual-caret` overlay from the Neovim cursor
  offset, except when a charwise visual selection includes the line break (see 5.9).
  Insert mode keeps Morz's `.cm-cursor`; the overlay is removed. This avoids the
  double caret (Morz + overlay) in visual mode.
- The overlay uses the same style mapping as the CSS caret rules:
  `block` / `block-outline` / `half-block` -> block-like; `bar*` -> thin vertical;
  `underline*` / `horizontal*` -> thin horizontal. A filled `block` keeps the caret color
  as its fill and copies the character under the cursor into the overlay in the editor
  background color, so the glyph stays visible instead of being covered. Line breaks, tabs
  and the visual left-margin cell have no glyph and stay solid. Insert mode uses the
  configured CSS `caret-shape` (`block` / `bar` / `underscore`).
- The overlay blinks via `morz-neovim-caret-blink` only while the selection is empty and
  the editor owns focus (`caretShouldBlink()` checks the view, a tracked window-focus flag,
  and `document.hasFocus()`). `focusin` / `focusout` and window `focus` / `blur` refresh the
  class, so moving to another pane, a dialog, or another window leaves a solid caret. When
  the selection is non-empty, the plugin adds `morz-neovim-selection` to the root and stops
  the overlay/CodeMirror `.cm-cursorLayer` animation, so selected text does not blink.
- Entering source mode calls `syncCaretFromView()` before and after the Neovim handshake;
  the overlay is visible immediately instead of waiting for the first `CursorMoved`.
  `onViewsChange` mode transitions route through `setActive()`, so repeated live → source
  switches also redraw the overlay immediately.
- Overlay offsets are clamped to the current document length and `coordsAtPos` is guarded;
  closing the last tab (empty/destroyed view, stale cursor) clears the overlay instead of
  throwing `Invalid position … in document of length 0`.

### 5.6.1 Relative line numbers

- Morz renders its own source-mode gutter (`.cm-gutter.cm-doc-lineNumbers`), and
  `ctx.editor.cm` does not expose the CodeMirror `gutter` / `GutterMarker` constructors.
  The plugin therefore rewrites the `.cm-doc-line-number` text inside the existing host
  gutter instead of registering a second gutter.
- Elements are mapped to logical lines by zipping the visible gutter elements with
  `view.viewportLineBlocks` (deduplicated by line number), so wrapped lines, folds and
  scrolling keep the host layout. The cursor line (from the synced CodeMirror selection)
  shows its absolute number; every other visible line shows `Math.abs(line - cursorLine)`.
- The rewrite runs after doc/selection/geometry/viewport updates, on editor scroll, and on
  settings/mode changes. Turning `relativeLineNumbers` off (or leaving source mode) restores
  the original absolute numbers.
- If the host gutter structure or class names change, the mapping is skipped and absolute
  numbers remain; there is no second gutter or layout patch.

### 5.7 Flash labels (extmark bridge)

- While source mode is active, poll `nvim_buf_get_extmarks(buf, flashNs, 0, -1,
  { details = true })` every 150 ms. `flashNs` is the exact `flash` namespace
  (`flash_prompt` is excluded), discovered through `nvim_get_namespaces`.
- `virt_text` marks become labels; ranged marks (`end_row` / `end_col` + `hl_group`)
  become match highlights.
- Labels/ranges are drawn in a fixed, `pointer-events: none` layer using
  `view.coordsAtPos`, so they follow CodeMirror wrapping and scroll. The layer is
  cleared on document switch, leaving source mode, or disabling the setting.
- The flash bridge is always on while source mode is active.
- flash's char mode defaults `jump_labels = false`; labels normally come from the
  search or treesitter modes.

### 5.8 gj/gk

`gj` / `gk` must follow the editor's wrapped lines. The plugin installs normal-mode
mappings (only when the user has none) that `rpcnotify` `morz_motion`; the plugin moves the
CodeMirror cursor with `view.moveVertically` (respecting counts) and syncs the Neovim
cursor inside the input queue. Operator-pending and macros keep Neovim's behaviour.

### 5.9 Visual selections

- The autocmd bridge includes `getpos('v')` while Neovim is in `v` / `V` / Ctrl-V.
- Characterwise: the CodeMirror range is `[min, max+1)` because Vim's visual selection
  includes the cursor character; the head side is preserved so `o` swaps correctly.
- Linewise: whole lines, including the trailing newline.
- Blockwise: approximated as a linear range; CodeMirror has no native block selection.
- Cursor writeback converts CodeMirror's half-open right edge back to Vim's inclusive
  cursor character (charwise: previous code point; linewise: last selected line) before
  `nvim_win_set_cursor`. Without it, focus sync (e.g. leaving and returning to the Morz
  window) would move Neovim one character to the right.
- The browser hides the native caret while a selection is non-empty, so the plugin draws a
  small overlay caret at Neovim's cursor (the active end) using the current cursor style;
  it is removed when visual mode ends. The caret is re-rendered on every event even when
  the inclusive CodeMirror range is unchanged (moving the head inside the last cell).
- Selecting the line break with a charwise selection (`v`, then `l` past the end of the
  line) leaves the Neovim cursor on the newline while the CodeMirror range ends at the next
  line start. The overlay follows that active edge and fills the blank cell immediately
  left of the next line's first character: its right edge is that character's left
  boundary and its width is one `defaultCharacterWidth`, so a block never covers the
  unselected character. Linewise selections, reverse selections and normal mode keep the
  caret on the line-end cell. A line-end caret keeps its fallback width inside the same
  visual row instead of measuring across rows.

### 5.10 Rename and buffer re-key

`buffers` is keyed by path, so a rename must not create a second Neovim buffer. The plugin
subscribes to `ctx.tabs.onChange` (diff by stable tab id) and `ctx.vault.on("rename")`, then:

1. waits for `changeQueue` / `inputQueue` / `targetQueue`;
2. removes the old keys and re-inserts the same entries under the new paths (two-phase, so
   swaps work);
3. updates `viewStates`, `currentPath`, `b:morz_path`, and a short-lived `pathAlias` used by
   `ensureBuffer` / `activeViewEntry` / `viewsForPath` while `visibleViews().path` catches up;
4. updates the Neovim buffer variable and leaves undo/marks/extmarks intact;
5. prunes after re-key, never during it.

`syncTabPaths()` also catches path changes after `saveAs`. Re-keying accepts an empty old
path (`""`), which is how an untitled tab moves to its first saved path without rebuilding
the Neovim buffer. `:w <path>` and `:saveas <path>` both call `saveAs(path)` and therefore
rebind the tab; the host confirms overwriting an existing target before `saveAs` resolves.

## 6. Key capture

A single `ViewPlugin` is registered with `ctx.editor.registerExtension`:

- adds a capture `keydown` listener on `view.contentDOM`;
- removes it in `destroy`;
- handles only source mode, non-reading, focused editor, non-composing;
- keeps a coarse `mode` for rendering plus a `rawMode` string from Neovim
  (`i`, `n`, `no`, `v`, `V`, `s`, `R`, `c`, `t`) for mode-prefixed shortcut lists;
- routes every key through one order:
  1. **conflict** — the key is in both lists for an overlapping mode: consume it, log in the
     console, and show one notice per key;
  2. **whitelist** (`sendToNeovimKeys`) — consume and send with `nvim_input`;
  3. **host shortcut** — `ctx.ui.matchesShortcut(event)`; let Morz handle it;
  4. **blacklist** (`keepInMorzKeys`) — insert mode hands the key to Morz/CodeMirror (and
     then the WebView default); normal, visual, replace and command-line modes consume it when
     the host does not own it;
  5. **insert forwarding** — when `neovimOwnsInsertKeys` is on, every remaining insert-mode
     key is sent with `nvim_input`; `Esc` / `Ctrl-[` / `Ctrl-C` go through the leave-insert path;
  6. **normal/visual** — send with `nvim_input`; `:` still opens the command palette when
     available.
- the window-capture listener checks conflict and whitelist first so those keys are consumed
  before Morz/CM6 keymaps; the per-view listener repeats the same routing as a fallback.

Shortcut lists use Neovim notation, one key per line, with optional mode prefixes:

```text
<C-r>
i:<C-n>
i,v:<A-j>
n:<C-s>
```

- no prefix means all modes; supported prefixes are `n`, `i`, `v`, `V`, `s`, `o`, `R`;
- multi-key sequences, `<Leader>`, `<Plug>`, `<SID>` and `<expr>` are rejected;
- `<lt>`, `<Space>`, `<Bar>`, `<Bslash>` are the escaped literals;
- built-in immutable whitelist defaults: `<C-z>`, `<C-y>`; blacklist default: `<A-f4>`;
- a key in both lists for overlapping modes is disabled. The same applies to a user entry
  conflicting with a built-in default;
- entries are stored as normalized `Ctrl/Shift/Alt/Meta + key` descriptors, not strings.

`matchesShortcut` is queried after conflict/whitelist and before blacklist/insert forwarding.
The plugin's own recorded hotkeys are not counted by the host, so the whitelist still wins.
The plugin keeps no hardcoded host-shortcut list.

IME composition is handled with a provisional range:

- `compositionstart` records the selection, sets `composing`, and stops local text sync;
- CodeMirror renders the composition locally;
- `compositionend` waits one tick, removes the provisional text without adding it to the
  Morz/CM6 history, and sends the final text through the write queue as `nvim_input`;
- Neovim's buffer event applies the authoritative text back to CodeMirror;
- keys during composition are not forwarded.

Insert-mode completion is owned by Morz. The README documents the required `init.lua` block
(`completeopt`, `complete`, `completefunc`, `omnifunc`, `tagfunc`, and the `<C-x>` / `<C-n>` /
`<C-p>` mappings). Those mappings are global; `{ buffer = true }` at `init.lua` time would only
affect the initial empty buffer. Completion plugins must be skipped under `vim.g.morz` or the
user can pass `--clean`.

An `EditorView.updateListener` forwards doc/selection changes to the active session.

## 6.1 Write queue and synchronization gate

All Neovim writes share one `writeQueue`: text patches, `nvim_input`, cursor writes, buffer
switches, UI attach and Lua calls. Text patches are queued before subsequent keys, so a key
cannot overtake an IME/blacklist edit. Each queued item has a timeout from
`rpcQueueTimeout` (default 10000 ms; 0 disables it); on timeout the client sets `suspended`,
drops pending keys, shows an error
and recommends the `Neovim: reload` command.

`changedtick` is read before a local patch and stored as `entry.localTick`. `nvim_buf_lines_event`
carries its tick; events with `tick <= localTick` are local echoes and are not applied again
to CodeMirror. Remote events update `entry.lines` and `entry.syncedText`.

`setActive(true)` and `syncTarget()` increment `syncCount` and clear `syncReady`. Any key that
should go to Neovim while `syncReady` is false is appended to `pendingKeys`; `endSync()` flushes
them only after text, current buffer, cursor and scroll position are ready.

## 6.2 Document conflict policy

Each buffer keeps `syncedText` (the last text known to both sides). On entering source mode:

| Morz changed | Neovim changed | Result |
| --- | --- | --- |
| no | no | no text write; cursor and scroll only |
| yes | no | Morz text is pushed to Neovim |
| no | yes | Neovim text replaces the current views |
| yes | yes | Neovim wins; views are replaced and a warning is shown |

Leaving source mode sends `<Esc>` so the embedded Neovim returns to normal mode.

## 7. Fonts

```css
html.morz-neovim-force-code-font:not(.morz-neovim-reading)
  .cm-editor.md-source:not(.is-readonly) .cm-scroller,
html.morz-neovim-force-code-font:not(.morz-neovim-reading)
  .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-force-code-font:not(.morz-neovim-reading)
  .cm-editor.md-source:not(.is-readonly) .cm-line,
html.morz-neovim-force-code-font:not(.morz-neovim-reading)
  .cm-editor.md-source:not(.is-readonly) .cm-line * {
  font-family: var(--monospace, ui-monospace, SFMono-Regular, Consolas, monospace) !important;
}
```

`forceCodeFont` toggles the root class. Reading mode removes the scope.

## 7.1 Cursor styles

The plugin adds three root classes (`morz-neovim-cursor-block|bar|underline`) based on the
current Neovim mode and the six `cursor*` settings:

| Mode | Default |
| --- | --- |
| normal | block |
| insert | bar |
| visual | block |
| visual-line | block |
| replace | underline |
| command-line | bar |

Available styles: `block`, `block-outline`, `bar`, `bar-thin`, `bar-thick`, `underline`,
`underline-thin`, `underline-thick`, `horizontal`, `horizontal-thin`, `horizontal-thick`,
`half-block`.

CSS is still scoped to `.md-source`, excludes reading mode, and only changes `.cm-cursor`.
It is active only while a Neovim session exists. Settings changes take effect immediately
because the mode/root classes are recomputed.

## 8. Diagnostics

The panel shows:

- tool runtime availability;
- tool version/source (`system` / `bundled`);
- Neovim version from `nvim_get_api_info`;
- session/mode/source state;
- `vim.g.morz` value;
- last error / last stderr line;
- runtime contract checklist.

The status bar shows `Neovim: <MODE>` when connected, or idle/starting/error/tools-required.
Clicking it opens the diagnostics panel.

Commands:

- `start` — start/attach and persist `enabled = true`.
- `stop` — stop/disconnect and persist `enabled = false`.
- `reload` — stop then start a fresh session and persist `enabled = true`.

## 9. Failure handling

- `ctx.tools` missing: one bilingual notice, no key takeover.
- `tool_denied` / `tool_download_failed` / `tool_revoked`: notice, no loop retry.
- Handshake/RPC failure: dispose process, status error, editor stays usable.
- Process exit: reject pending requests, detach session, status idle.
- Settings failures: keep previous settings, report error.

## 10. Non-goals

- No fake Vim engine or Lua VM.
- No bundled Neovim binary.
- No Node/Electron process APIs or shell strings.
- No key interception in live preview or reading mode.
- Neovim's command line and messages are mirrored through host UI (`ctx.ui.quickPick`,
  `ctx.ui.floating`), not by drawing a Neovim grid. Popupmenu, wildmenu, tabline, and
  highlight grids are not implemented.
- No full Neovim screen rendering: source mode synchronizes text, cursor, and selection only.
