# Morz Plugin Rules

Project-specific rules. They supplement `AGENTS.md` and the official Morz SDK docs.

## 1. Scope

- This repository ships exactly one Morz plugin: `morz-neovim`.
- It drives a **real Neovim** through `ctx.tools`. It must not implement a fake Vim engine or a
  partial Lua interpreter.
- It must not ship a Neovim binary, install script, or Vimscript runtime. The host owns tool
  download, checksum, consent, and process startup.
- Neovim is the only external runtime; all integration logic lives in `main.js`.

## 2. Tool runtime

- `manifest.json` MUST declare `"permissions": ["tools", ...]` and `"tools": ["neovim"]`.
- Feature-detect `ctx.tools`; on Web/Android/old hosts it is `undefined`.
- Do not call `ctx.tools.get()` in `activate`. Call it on first source-mode use or an explicit
  `start` / `reload` command.
- Do not specify an executable path, full environment, or shell string. `tool.spawn(args)` is
  the only process entry point.
- Handle these codes bilingually: `tool_unavailable`, `tool_denied`, `tool_download_failed`,
  `tool_revoked`, `output_limit`, `timeout`.
- Never loop-retry a denied/failed download. Offer an explicit retry command.

## 3. Neovim protocol

- Implement msgpack-RPC in `main.js`:
  - 4-byte big-endian length prefix;
  - request `[0, msgid, method, params]`;
  - response `[1, msgid, error, result]`;
  - notification `[2, method, params]`;
  - Neovim Buffer/Window/Tabpage ext types 0/1/2.
- Buffer incomplete frames across `onData` chunks; reject oversized frames.
- `write()` is serialized by the host; still preserve plugin-side request ordering.
- Always apply timeouts and reject pending requests on process exit.
- `nvim_input` is asynchronous; poll `nvim_get_mode`/cursor after input before assuming a mode
  change.

## 4. Editor takeover

- Capture `keydown` on `view.contentDOM` in the capture phase.
- Consume keys only when: plugin enabled, source mode, reading mode off, active view, not
  composing, and a Neovim session is active.
- Let host shortcuts through: check `event.defaultPrevented`, then ask
  `ctx.ui.matchesShortcut(event)`. Do not hardcode a host shortcut list.
- The `sendToNeovimKeys` and `keepInMorzKeys` settings use Neovim notation with optional
  mode prefixes (`n:`, `i:`, `v:`, `V:`, `s:`, `o:`, `R:`), one key per line.
  Normalize entries to modifier + key descriptors. Immutable defaults are
  whitelist `<C-z>`/`<C-y>` and blacklist `<A-f4>`; conflicts disable the key and report.
- Normal/visual/cmdline keys go to `nvim_input`.
- Insert mode: when `neovimOwnsInsertKeys` is on, forward keys with `nvim_input` and mirror
  buffer events; `Esc`, `Ctrl-[`, `Ctrl-c` go through the leave-insert queue. IME uses a
  provisional range and sends the final text as input. Blacklisted insert keys stay local and
  may fall through to the WebView default; unowned blacklisted non-insert keys are swallowed.
- Synchronize buffer, cursor, selection, and mode both ways. Use origin/suppression flags to
  prevent echo loops.
- Convert Neovim byte columns to UTF-16 offsets and back. Test CJK, emoji, combining marks,
  CRLF.
- Use `ctx.editor.onViewChange(cb)` when available; otherwise `focusin` capture with cleanup.
- Keep per-path buffers in memory; on tab/split switch, set the current Neovim buffer and
  restore cursor.

## 5. Source-mode isolation

- Use `.md-source` (a core class) and `ctx.ui.viewMode().reading`.
- Never consume keys or change fonts in live preview or reading mode.
- The fallback `focusin` listener must be removed in `deactivate` / `onDispose`.
- Do not attach Neovim keys while no session exists.

## 6. Fonts

- Source-mode body text resolves to `var(--monospace)`.
- Scope CSS to `.md-source` and exclude `.morz-neovim-reading` and `.is-readonly`.
- Do not change global HTML font variables.
- `forceCodeFont` disables the CSS without disabling the plugin.

## 7. `vim.g.morz`

- The host baseline runs `nvim -N --embed --cmd "let g:morz=1"` before user `init.lua`.
- The plugin appends `g:morz_plugin` and `g:morz_version` via `spawn` args.
- Do not rely on `nvim_set_var("morz", 1)` after startup; user config may already have run.
- The diagnostics panel reads `nvim_get_var("morz")` for display.

## 8. Permissions

Keep `manifest.json` permissions minimal:

- `tools` — external Neovim runtime.
- `workspace` — active document, status bar.
- `editor:insert` — text replacement.
- `editor:direct` — `EditorView`, key capture, extensions.
- `settings` — plugin settings.
- Add `vault:*` only if the plugin itself reads/writes files.

## 9. Versioning and changelog

- `manifest.json` `version` is authoritative.
- Follow `CHANGELOG-VERSIONING.md`.
- `minAppVersion` is provisional until the host announces the `ctx.tools` version. Do not
  publish to the market before then.
- User-visible changes go under `## [Unreleased]`.

## 10. Git

- Follow `GIT-WORKFLOW.md`.
- Feature work branches from `dev` as `feat/*`.
- Conventional Commits in English.
- Stage explicit paths; never `git add .`.
- Do not commit `temp/`, `node_modules/`, logs, or binaries.

## 11. Docs

- `docs/ARCHITECTURE.md` is the implementation source of truth; `README.md` holds
  user-facing behaviour and limits, and `README_zh.md` is its Chinese counterpart. Keep the
  two READMEs in lockstep (same sections, order, defaults and limits).
- Official Morz docs are linked, never copied into this repository.
- No design or plan archive: decisions go into `docs/ARCHITECTURE.md`, history into
  `CHANGELOG.md`.
- Both READMEs must state the minimum host version that ships `ctx.tools`, and whether the
  plugin is publicly listed in the market.
