# AGENTS.md

This repository is a **Morz plugin** project. It integrates a real Neovim through Morz's
external-tool runtime. It is not a Neovim plugin, not an Obsidian plugin, and not a VSCode
extension. The repository is public: everything committed here is readable by users and
contributors.

## Session working agreement

- Before each operation, state the purpose of that operation. After it finishes, report what
  happened and what changed.
- If a requirement is ambiguous, underspecified, or needs a decision, ask the user directly
  instead of guessing.
- When debugging Morz, start it in the background and drive it through CDP; do not open or
  foreground the Morz window manually. See [Local debugging](#local-debugging).

## Must-read documents

Every agent working in this repository MUST read the following before changing code,
documentation, or Git state:

1. **[Morz AI quick reference](https://morz.app/docs/llm) — read this first.**
   It is the authoritative contract for plugin boundaries, `ctx` usage, bilingual output,
   and the AI/agent workflow. If this file and any other doc disagree, this one wins.
2. `docs/README.md` — the documentation index; the only entry point for repository docs.
3. `docs/ARCHITECTURE.md` — how this plugin implements the tool runtime.
4. [Plugin development](https://morz.app/docs/plugin-development) — official guide.
5. [Plugin SDK](https://morz.app/docs/plugin-sdk) — official API reference, including
   `ctx.tools`.
6. [Theme development](https://morz.app/docs/theme-development) — theme variables,
   including `--monospace`.
7. [FAQ](https://morz.app/docs/faq) — desktop launch flags (`--background`, `--minimized`,
   `--safe-mode`, `-g`).
8. [Publishing](https://morz.app/docs/publishing) — market listing and release flow.
9. `docs/rules-for-agent/GIT-WORKFLOW.md` — mandatory branch, merge, and commit rules.
10. `docs/rules-for-agent/CHANGELOG-VERSIONING.md` — mandatory version/changelog rules.
11. `docs/rules-for-agent/MORZ-PLUGIN-RULES.md` — project-specific implementation rules.

Official Morz docs win for API behaviour. Repository rules win for process. Record a
conflict instead of silently choosing one.

## Product goal

Build a Morz plugin that integrates a **real Neovim** into Morz's source mode, similar to the
VSCode Neovim extension:

- Neovim key mappings work in source mode.
- Live preview and reading mode are untouched.
- Source-mode body text uses the user's configured **code font** (`--monospace`).
- A Neovim Lua configuration sees `vim.g.morz` (the Morz analogue of `vim.g.vscode`).
- Host-managed tool download/checksum/consent is the only way to obtain Neovim.
- The plugin must not ship a fake Vim engine, a partial Lua interpreter, or a Neovim binary.

## Architecture

```text
Morz host
  └─ ctx.tools.get("neovim")  (system Neovim or host-downloaded, consent-gated)
       └─ tool.spawn(args)     (nvim -N --embed --cmd "let g:morz=1" ...)
            └─ stdio
                 │
Morz plugin (this repository)
  ├─ msgpack-RPC client (encode/decode, frame splitting, pending requests)
  ├─ Neovim session / buffer map / cursor and mode sync
  ├─ capture-phase keydown forwarding
  ├─ source-mode isolation and reading-mode exclusion
  ├─ source-mode code-font CSS
  └─ settings, commands, status bar, diagnostics
```

The host provides only the process and stdio. It does not parse msgpack, sync buffers, or
provide a Neovim adapter. `vim.g.morz` is set by the host baseline `--cmd` before user
`init.lua`; the plugin appends `vim.g.morz_plugin` and `vim.g.morz_version`.

## Repository layout (strict)

The layout below is **normative**. `tests/layout.test.js` enforces it and `npm run check`
runs that test, so a violation fails the build.

```text
morz-neovim/
├── .gitignore
├── AGENTS.md                 # agent/contributor rules (this file)
├── CHANGELOG.md              # released + [Unreleased] changes
├── LICENSE
├── README.md                 # user-facing only
├── README_zh.md              # Chinese copy of README.md (same sections and facts)
├── icon.svg                  # market card icon (128×128, original artwork)
├── main.js                   # the ONLY runtime source file
├── manifest.json
├── package.json
├── docs/
│   ├── README.md             # documentation index (required, no orphans)
│   ├── ARCHITECTURE.md       # current implementation
│   └── rules-for-agent/      # Git/changelog/implementation process rules
└── tests/
    ├── check.js              # structural checks (run first by npm run check)
    └── *.test.js             # node:test suites only
```

`temp/` is a local, git-ignored scratch folder. It is never part of the published tree.

### Layout rules (all mandatory)

1. **Root allowlist.** The repository root contains exactly the files and directories shown
   above. Do not add root files, `src/`, `lib/`, `vendor/`, `docs/` subfolders beyond
   `rules-for-agent/`, build output, logs, screenshots, or archives. Documentation goes in
   `docs/`, tests in `tests/`, and throwaway tooling in `temp/`. The only README pair is
   `README.md` (English) and `README_zh.md` (Chinese); both are required.
2. **One runtime file.** `main.js` is the entire plugin. Do not split it into modules or add a
   bundler/build step. `manifest.json` and `main.js` are the shipped artifacts; everything
   else is repository-only.
3. **No vendored upstream docs.** Official Morz documentation is linked, never copied into
   this repository. Do not add `docs/morz/` or mirrors of `morz.app`.
4. **No design/plan archive.** There is no `docs/design/` and no `docs/plans/`. Current
   behaviour lives in `docs/ARCHITECTURE.md`; history lives in `CHANGELOG.md`. Delete stale
   notes instead of keeping a second changelog.
5. **No orphan documents.** Every Markdown file under `docs/` (excluding
   `docs/rules-for-agent/`) must be linked from `docs/README.md`. Adding a doc without
   indexing it is a build failure.
6. **Naming.** Uppercase `KEBAB-CASE.md` in `docs/`; lowercase `kebab-case.js` in `tests/`.
   No dates in file names (put the date in the document body), no `HANDOFF-`, `NEW-`,
   `OLD-`, `TMP-`, `copy`, or version suffixes, and no spaces in names.
7. **One source of truth.** Implementation = `docs/ARCHITECTURE.md`; history =
   `CHANGELOG.md`; user-facing behaviour and limits = `README.md` and its Chinese
   counterpart `README_zh.md`. Do not duplicate the same explanation across files; link
   instead.
8. **`tests/` shape.** Only `check.js` plus `*.test.js` files. No fixtures dumps, JSON
   snapshots, or one-off probes; probe data and UI scripts stay in `temp/`.
9. **`temp/` is private.** It is git-ignored, never referenced by tracked files, and may hold
   downloaded tools, third-party sources, and CDP scripts. Nothing in `temp/` may be required
   by `main.js`, tests, or docs.
10. **Public-repo hygiene.** Never commit personal vault paths, absolute local paths,
    credentials, tokens, logs, binaries, or third-party source trees. Tests must not depend on
    a particular user document.
11. **Moves and renames are atomic.** A move/rename must update every reference in the same
    change: `docs/README.md`, `README.md`, `AGENTS.md`, tests, and cross-doc links. Run
    `npm run check` afterwards.
12. **Bilingual READMEs stay in lockstep.** `README.md` (English) and `README_zh.md`
    (Chinese) must describe the same thing: same sections in the same order, same defaults,
    commands, limits, and links. A change to either file must land in the other one in the
    same commit; never let the Chinese copy drift, lag behind, or become a summary. Both
    files start with the `[English](README.md) | [中文](README_zh.md)` language switch, and
    `tests/check.js` fails when their heading structure diverges or either switch is missing.

### Adding things correctly

| You want to add | Put it in | Also do |
| --- | --- | --- |
| User-facing behaviour | `main.js` | Update `README.md` and `README_zh.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md` |
| Design decision / rejected option | `docs/ARCHITECTURE.md` | Add a `CHANGELOG.md` entry if behaviour changes |
| Unit/contract test | `tests/name.test.js` | No fixture dumps |
| Local UI probe / CDP harness | `temp/` | Never reference it from tracked files |
| Third-party source or binary | `temp/` only | Never commit it |

## Hard rules

### Morz SDK

- `main.js` MUST be CommonJS/IIFE and export `{ activate(ctx), deactivate() }`.
- Use only `ctx`. Forbidden: `window.app`, Morz internal instances, private state fields,
  `.view-content` global DOM patches, Node/Electron modules, `child_process`, `Deno.run`,
  `Bun.spawn`, shell strings.
- All user-visible text MUST be bilingual through `ctx.i18n.t(key, { en, zh })`. Manifest
  `nameI18n.zh` and `descriptionI18n.zh` are mandatory.
- `manifest.json` MUST have `"sdk": 1`, a valid single `category`, explicit `permissions`
  including `"tools"`, `tools: ["neovim"]`, and `"icon": "icon.svg"`. The icon stays a
  128×128 SVG at the repository root: repository-relative path, no leading `/`, no `..`.
  It is the artwork the market card shows, so it must be the project's own image.
- All registrations must be disposable through the host or `ctx.onDispose`. No leaked
  listeners, timers, styles, or processes.
- Catch async errors and report them with `ctx.ui.notice(..., { kind: "error" })`.
- Do not perform heavy synchronous work in `activate`; stay under one frame.

### `ctx.tools`

- Feature-detect `ctx.tools`; never call `get()` in `activate`.
- `get("neovim")` is first-use only, after the user enters source mode (or runs connect).
- Do not specify an executable path, full env, or shell string. Use `tool.spawn(args)` only.
- Handle `tool_unavailable`, `tool_denied`, `tool_download_failed`, `tool_revoked`,
  `output_limit`, and `timeout` with bilingual notices; do not retry in a loop.
- `tool.version` / `tool.source` are read-only and may change. Do not pin a version.
- Keep the Neovim binary out of this repository.

### Neovim integration

- Implement msgpack-RPC in `main.js`; the host does not parse it.
- Set `vim.g.morz` before user `init.lua`: the host baseline does this with `--cmd`; the plugin
  must not rely on post-startup `nvim_set_var` for that flag.
- Buffer text, cursor, selection, and mode must be synchronized both ways with echo
  suppression.
- Convert Neovim byte columns to UTF-16 CodeMirror offsets in both directions, including CJK,
  emoji, combining marks, and CRLF.
- When `neovimOwnsInsertKeys` is on (default), insert-mode keys go to `nvim_input` and
  CodeMirror mirrors Neovim. IME composition is kept local until `compositionend`, then sent
  as input. When the setting is off, CodeMirror handles typing and sends batched changes.
  Normal/visual/cmdline keys go to `nvim_input`.
- Shortcut lists use Neovim notation with optional mode prefixes (`n:`, `i:`, `v:`, …).
  Normalize entries to modifier + key descriptors; do not add a second key-string syntax.
  Configured keys must be intercepted before Morz/CM6 keymap handling when the platform allows.
- Undo strategy must be explicit. When Neovim owns insert keys, Neovim is the undo source and
  the CodeMirror history is a mirror. Do not silently mix two unrelated histories.
- `deactivate` must dispose RPC and kill/end the process.

### Source-mode isolation

- Key capture is active only when the plugin is enabled, source mode is active, reading mode
  is off, and a Neovim session is attached.
- Use `view.dom.classList.contains("md-source")` and `ctx.ui.viewMode().reading`.
- Use `ctx.editor.onViewChange(cb)` when available; otherwise use a capture `focusin` listener
  and remove it on dispose.
- Let host shortcuts through: at minimum `Ctrl+E`, `Ctrl+/`, `Ctrl+S`, `Ctrl+P`, `Ctrl+O`,
  `Ctrl+Shift+F`, `Ctrl+,`, `F1`, `Alt+F4`, and Meta shortcuts.
- Never change fonts outside source mode.

### Fonts

- Source mode body text uses `var(--monospace)`.
- Scope CSS to `.md-source` and exclude reading mode (`.morz-neovim-reading`, `.is-readonly`).
- Use `!important` only inside the scoped selector.
- `forceCodeFont` can disable the CSS without disabling the plugin.

### Repository process

- Follow `docs/rules-for-agent/GIT-WORKFLOW.md` for all Git operations.
- Follow `docs/rules-for-agent/CHANGELOG-VERSIONING.md` for version/changelog changes.
- Do not commit `temp/`, `node_modules/`, generated logs, or binaries.
- Stage explicit paths only. Never `git add .` or `git commit -a`.
- Any structural change (move, rename, new folder) must update `docs/README.md`,
  `README.md`, this file, and `CHANGELOG.md` in the same commit.

## Commands

```bash
npm test                              # unit/contract tests
npm run check                         # layout + syntax + docs/manifest checks + tests
node tests/check.js                   # structural checks only
node --test tests/protocol.test.js    # one test file
```

No runtime dependencies and no build step. Node.js >= 20.

`tests/nvim-real.test.js` spawns `nvim -N --clean --embed`; it skips automatically when
`nvim` is not on `PATH`. Real-Neovim tests are timing-sensitive, so wait for the target
event instead of asserting immediately after an adjacent event.

## Local debugging

Start Morz in the background with WebView2 remote debugging enabled:

```powershell
Start-Process -FilePath "$env:LOCALAPPDATA\Morz\morz.exe" `
  -ArgumentList "--background" `
  -Environment @{ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222' }
```

- `--background` is Morz's official silent-start flag: the main window is not shown and
  the app stays in the tray. Without it Morz shows and foregrounds its window.
- `-WindowStyle Hidden` alone does not work; Morz shows its own window regardless.
- `--minimized` starts minimized to the taskbar without stealing focus, when a visible
  taskbar entry is wanted.
- `-g "<workspace>" "<file>:<line>:<col>"` opens a document at a position.
- Do not manually open or foreground the Morz window; drive the running page through CDP.
- Avoid `Page.bringToFront` / focus emulation unless the task specifically needs visual
  inspection. Focusing DOM nodes via `el.focus()` is fine and does not un-hide the window.
- Probe scripts belong in `temp/` and must never be required by `main.js`, tests, or docs.

## Definition of done

- [ ] `manifest.json` and `main.js` load as a native Morz plugin.
- [ ] `ctx.tools` is feature-detected; missing runtime degrades with a bilingual notice.
- [ ] Source mode starts Neovim lazily; live/reading modes consume no keys.
- [ ] Msgpack-RPC handshake, input, buffer, cursor, and mode sync work against a real Neovim.
- [ ] `vim.g.morz` is visible to user `init.lua`; check command returns `1`.
- [ ] CJK/emoji/CRLF round-trip; tabs/splits re-target the editor.
- [ ] Deactivate/quit kills the process and removes listeners/styles.
- [ ] Source mode uses `--monospace`; live/reading are unchanged.
- [ ] README states the supported host version and market status.
- [ ] `README.md` and `README_zh.md` match section-for-section and link to each other.
- [ ] `CHANGELOG.md` has an `[Unreleased]` entry.
- [ ] No vendored upstream docs, private paths, logs, or binaries are committed.
- [ ] `npm run check` passes.
