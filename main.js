"use strict";

/**
 * Morz Neovim — a native Morz plugin that drives a real Neovim through the
 * host-provided `ctx.tools` runtime.
 *
 * The host owns the tool directory, download, checksum, consent, process and
 * stdio. This plugin owns msgpack-RPC, key forwarding, buffer/cursor sync and
 * source-mode isolation. See docs/PLUGIN-TOOLS-CONTRACT.md.
 */

const PLUGIN_ID = "morz-neovim";
const TOOL_ID = "neovim";
const STYLE_ID = "morz-neovim-style";
const PANEL_ID = "diagnostics";

const DEFAULTS = {
  enabled: true,
  sendToNeovimKeys: "",
  keepInMorzKeys: "",
  neovimOwnsInsertKeys: true,
  rpcQueueTimeout: 10000,
  extraArgs: "",
  forceCodeFont: true,
  showStatus: true,
  followGuicursor: true,
  relativeLineNumbers: true,
  flashLabels: true,
  cmdlinePalette: true,
  cmdlineCompletion: true,
  showNeovimMessages: true,
  cursorNormal: "block",
  cursorInsert: "bar",
  cursorVisual: "block",
  cursorVisualLine: "block",
  cursorReplace: "underline",
  cursorCmdline: "bar",
};

const FORCED_SETTINGS = ["flashLabels", "cmdlinePalette", "cmdlineCompletion"];

const CURSOR_SETTINGS = {
  normal: "cursorNormal",
  insert: "cursorInsert",
  visual: "cursorVisual",
  "visual-line": "cursorVisualLine",
  replace: "cursorReplace",
  cmdline: "cursorCmdline",
};

const CURSOR_STYLES = [
  "block",
  "block-outline",
  "bar",
  "bar-thin",
  "bar-thick",
  "underline",
  "underline-thin",
  "underline-thick",
  "horizontal",
  "horizontal-thin",
  "horizontal-thick",
  "half-block",
];

const CURSOR_LABELS = {
  block: ["Block", "方块"],
  "block-outline": ["Block outline", "空心方块"],
  bar: ["Bar", "竖线"],
  "bar-thin": ["Thin bar", "细竖线"],
  "bar-thick": ["Thick bar", "粗竖线"],
  underline: ["Underline", "下划线"],
  "underline-thin": ["Thin underline", "细下划线"],
  "underline-thick": ["Thick underline", "粗下划线"],
  horizontal: ["Horizontal bar", "横线"],
  "horizontal-thin": ["Thin horizontal bar", "细横线"],
  "horizontal-thick": ["Thick horizontal bar", "粗横线"],
  "half-block": ["Half block", "下半方块"],
};

const NVIM_EXT = { Buffer: 0, Window: 1, Tabpage: 2 };
const EXT_NVIM = { 0: "Buffer", 1: "Window", 2: "Tabpage" };
const INSERT_ENTER_KEYS = new Set(["i", "a", "I", "A", "o", "O"]);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let activeState = null;
const relativeLineGutterState = new WeakMap();

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function tr(ctx, key, en, zh) {
  return ctx.i18n.t(key, { en, zh });
}

function errorText(error) {
  if (!error) return "";
  return String(error.message || error);
}

function codedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function toolErrorCode(error) {
  return error && typeof error === "object" && typeof error.code === "string"
    ? error.code
    : "";
}

function notifyError(ctx, key, en, zh, error) {
  const suffix = error ? `: ${errorText(error)}` : "";
  ctx.ui.notice(tr(ctx, key, en, zh) + suffix, { kind: "error", timeout: 12000 });
}

function splitArgs(value) {
  const input = String(value || "").trim();
  if (!input) return [];
  const args = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) args.push(current);
  return args;
}

function normalizeMode(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.mode || value.name || "unknown";
  return "unknown";
}

function mapNvimMode(value) {
  const mode = normalizeMode(value);
  if (!mode || mode === "unknown") return "normal";
  const first = mode.charAt(0);
  if (first === "n") return "normal"; // n, no, nov, noV, niI, niR, niV
  if (first === "i") return "insert"; // i, ic, ix
  if (first === "R") return "replace"; // R, Rc, Rx, Rv, Rvc, Rvx
  if (mode === "V") return "visual-line";
  if (first === "v" || mode === "\x16") return "visual"; // v, vs, ^V
  if (first === "s" || first === "S") return "visual"; // select modes
  if (first === "c" || mode === "!") return "cmdline"; // c, cv, ce, shell
  return "normal"; // r*, t, anything unknown
}

// Neovim 0.12 packs the redraw params: ["mode_info_set", [enabled, modeInfo]]
// and ["mode_change", [mode, index]]; older UIs send them flat.
function readModeInfoBatch(batch) {
  if (!Array.isArray(batch)) return null;
  if (batch[0] === "mode_info_set") {
    const payload = batch[1];
    if (Array.isArray(payload)) {
      return { kind: "info", enabled: !!payload[0], modeInfo: payload[1] || null };
    }
    return { kind: "info", enabled: !!payload, modeInfo: batch[2] || null };
  }
  if (batch[0] === "mode_change") {
    const payload = batch[1];
    const index = Array.isArray(payload) ? payload[1] : batch[2];
    return { kind: "mode", index: typeof index === "number" ? index : null };
  }
  return null;
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

// Return the first visible grapheme at a document offset. Line breaks and tabs
// have no glyph, so the block caret stays solid over them.
function firstGrapheme(text) {
  if (!text) return "";
  const head = text[0];
  if (head === "\n" || head === "\r" || head === "\t") return "";
  if (GRAPHEME_SEGMENTER) {
    const first = GRAPHEME_SEGMENTER.segment(text)[Symbol.iterator]().next();
    if (!first.done) return first.value.segment;
  }
  const codePoint = text.codePointAt(0);
  return codePoint === undefined ? "" : String.fromCodePoint(codePoint);
}

function cursorStyleFromModeInfo(info) {  if (!info || typeof info !== "object") return null;
  const shape = info.cursor_shape;
  const percent = Number(info.cell_percentage);
  if (shape === "block") return "block";
  if (shape === "vertical") {
    if (!percent || percent <= 30) return "bar-thin";
    if (percent >= 70) return "bar-thick";
    return "bar";
  }
  if (shape === "horizontal") {
    // Neovim draws guicursor's horizontal shape at the bottom of the cell, so
    // map it to the underline styles instead of the centered horizontal bars.
    if (!percent || percent <= 25) return "underline-thin";
    if (percent >= 70) return "underline-thick";
    return "underline";
  }
  return null;
}

// Convert flash extmarks into CM offsets: virt_text cells are labels, ranged
// extmarks are match highlights. Only the flash namespace is queried.
function flashItemsFromExtmarks(marks, lines) {
  const labels = [];
  const ranges = [];
  for (const mark of marks || []) {
    if (!Array.isArray(mark) || mark.length < 4) continue;
    const [, row, col, details] = mark;
    if (!details || typeof details !== "object") continue;
    const from = lineByteToOffset(lines, row, col);
    if (Array.isArray(details.virt_text) && details.virt_text.length) {
      const text = details.virt_text
        .map((chunk) => String((chunk && chunk[0]) || ""))
        .join("");
      if (text) {
        const hl = (details.virt_text[0] && details.virt_text[0][1]) || details.hl_group || "";
        labels.push({ from, text, hl });
      }
    }
    if (typeof details.end_row === "number") {
      const to = lineByteToOffset(
        lines,
        details.end_row,
        Math.max(0, Number(details.end_col) || 0),
      );
      if (to > from) ranges.push({ from, to, hl: details.hl_group || "" });
    }
  }
  return { labels, ranges };
}

function minimalContiguousChange(before, after) {
  const a = String(before ?? "");
  const b = String(after ?? "");
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a[start] === b[start]) start += 1;
  let oldEnd = a.length;
  let newEnd = b.length;
  while (oldEnd > start && newEnd > start && a[oldEnd - 1] === b[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return { deleted: a.slice(start, oldEnd), inserted: b.slice(start, newEnd) };
}

function detectMode(ctx) {
  try {
    if (typeof ctx.editor.mode === "function") return normalizeMode(ctx.editor.mode());
  } catch {
    // Fall through to the CodeMirror core class contract.
  }
  let view = null;
  try {
    view = ctx.editor.view();
  } catch {
    return "unknown";
  }
  if (!view || !view.dom) return "none";
  const classes = view.dom.classList;
  if (classes.contains("is-readonly")) return "reading";
  if (classes.contains("md-source")) return "source";
  if (classes.contains("md-live")) return "live";
  return "unknown";
}

function isReading(ctx) {
  try {
    return !!ctx.ui.viewMode().reading;
  } catch {
    return false;
  }
}

function isSourceActive(ctx) {
  if (!activeState || !activeState.settings.enabled) return false;
  return detectMode(ctx) === "source" && !isReading(ctx);
}

function modeLabel(ctx, mode) {
  const labels = {
    source: ["source", "源码"],
    live: ["live preview", "实时预览"],
    reading: ["reading", "阅读"],
    outline: ["outline", "大纲"],
    plugin: ["plugin view", "插件视图"],
    none: ["no document", "无文档"],
    unknown: ["unknown", "未知"],
  };
  const [en, zh] = labels[mode] || [String(mode), String(mode)];
  return tr(ctx, `mode.${mode}`, en, zh);
}

function cursorOptions(ctx) {
  return CURSOR_STYLES.map((style) => {
    const [en, zh] = CURSOR_LABELS[style] || [style, style];
    return [style, tr(ctx, `cursor.${style}`, en, zh)];
  });
}

function delay(ctx, ms = 0) {
  return new Promise((resolve) => {
    ctx.timers.setTimeout(resolve, ms);
  });
}

// ---------------------------------------------------------------------------
// Text, line and UTF-16 <-> Neovim byte position helpers
// ---------------------------------------------------------------------------

function splitLines(text) {
  return String(text ?? "").split("\n");
}

function lineStartOffset(lines, lineIndex) {
  const line = Math.max(0, Math.min(lineIndex, lines.length));
  let offset = 0;
  for (let i = 0; i < line; i++) offset += lines[i].length + 1;
  return offset;
}

function previousCodePointOffset(doc, offset) {
  const end = Math.max(0, Math.min(offset, doc.length));
  if (end <= 0) return 0;
  const last = doc.sliceString(end - 1, end).charCodeAt(0);
  if (last >= 0xdc00 && last <= 0xdfff && end >= 2) {
    const previous = doc.sliceString(end - 2, end - 1).charCodeAt(0);
    if (previous >= 0xd800 && previous <= 0xdbff) return end - 2;
  }
  return end - 1;
}

function offsetToLineByte(text, offset) {
  const lines = splitLines(text);
  const target = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let start = 0;
  while (line < lines.length - 1 && start + lines[line].length + 1 <= target) {
    start += lines[line].length + 1;
    line++;
  }
  const ch = Math.max(0, Math.min(target - start, lines[line].length));
  return [line, textEncoder.encode(lines[line].slice(0, ch)).length];
}

function lineByteToOffset(lines, lineIndex, byteColumn) {
  const line = Math.max(0, Math.min(lineIndex, lines.length - 1));
  let offset = 0;
  for (let i = 0; i < line; i++) offset += lines[i].length + 1;
  const text = lines[line] || "";
  let bytes = 0;
  let ch = 0;
  for (const char of text) {
    if (bytes >= byteColumn) break;
    const size = textEncoder.encode(char).length;
    if (bytes + size > byteColumn) break;
    bytes += size;
    ch += char.length;
  }
  return offset + ch;
}

function visualSelectionOffsets(lines, mode, headLine, headByte, visual) {
  const head = lineByteToOffset(lines, headLine, Math.max(0, headByte));
  if (!Array.isArray(visual) || visual.length < 2) {
    return { anchor: head, head };
  }
  const anchorLine = Math.max(0, (Number(visual[0]) || 1) - 1);
  const anchorByte = Math.max(0, (Number(visual[1]) || 1) - 1);
  const anchor = lineByteToOffset(lines, anchorLine, anchorByte);
  if (mode === "visual-line") {
    const startLine = Math.min(anchorLine, headLine);
    const endLine = Math.max(anchorLine, headLine);
    const from = lineStartOffset(lines, startLine);
    const to = Math.min(lineStartOffset(lines, endLine + 1), linesLength(lines));
    return anchorLine <= headLine ? { anchor: from, head: to } : { anchor: to, head: from };
  }
  // Vim's characterwise visual selection includes the cursor character, while
  // CodeMirror ranges are half-open. Keep the caret on the nvim cursor side.
  const from = Math.min(anchor, head);
  const to = Math.min(linesLength(lines), Math.max(anchor, head) + 1);
  return anchor <= head ? { anchor: from, head: to } : { anchor: to, head: from };
}

// Neovim lets the charwise visual cursor sit on the line break, but CodeMirror
// then ends the selection at the next line start. Follow that active edge when
// it is exactly the selected line break, so the drawn caret matches the range.
function visualCaretDisplayOffset(mode, cursorOffset, selectionHead, lineBreakAtCursor) {
  if (mode !== "visual" || !lineBreakAtCursor) return cursorOffset;
  if (selectionHead !== cursorOffset + 1) return cursorOffset;
  return cursorOffset + 1;
}

// Keep the overlay out of the editable text column: its right edge is the first
// character's left boundary and it fills the blank cell immediately to the left.
function marginCaretBox(left, unit) {
  const right = Math.floor(left);
  const boxLeft = Math.max(0, right - unit);
  return { left: boxLeft, width: Math.max(2, right - boxLeft) };
}

// Vim's relativenumber keeps the absolute number on the cursor line and shows
// the distance to it everywhere else.
function relativeLineLabel(line, cursorLine) {
  const distance = Math.abs(line - cursorLine);
  return String(distance === 0 ? line : distance);
}

// Morz renders its own source-mode gutter; ctx.editor.cm does not expose the
// CM6 gutter constructors, so rewrite the existing number spans in place. This
// keeps the host layout, wrapping, folding, scroll and active-line styling.
function applyRelativeLineNumbers(view, enabledOverride) {
  if (!view || !view.dom || !view.state) return;
  const sourceMode = document.documentElement.classList.contains("morz-neovim-source");
  const configured =
    !!activeState?.settings?.enabled &&
    (activeState.settings.relativeLineNumbers ?? DEFAULTS.relativeLineNumbers);
  const enabled =
    enabledOverride === undefined ? sourceMode && configured : !!enabledOverride;
  const gutter = view.dom.querySelector(".cm-gutter.cm-doc-lineNumbers");
  if (!gutter) return;
  const elements = Array.from(gutter.querySelectorAll(".cm-gutterElement")).filter(
    (el) => el.style.visibility !== "hidden",
  );
  if (!elements.length) return;
  const doc = view.state.doc;
  const head = Math.min(view.state.selection.main.head, doc.length);
  const cursorLine = doc.lineAt(head).number;
  const lines = [];
  let lastLine = 0;
  for (const block of view.viewportLineBlocks || []) {
    const line = doc.lineAt(block.from);
    if (line.number === lastLine) continue;
    lastLine = line.number;
    lines.push(line);
  }
  if (lines.length !== elements.length) {
    // The host gutter structure no longer matches the viewport. Do not guess;
    // when disabling, only undo elements that still show our relative label.
    if (!enabled) {
      for (const el of elements) {
        const remembered = relativeLineGutterState.get(el);
        const span = el.querySelector(".cm-doc-line-number");
        if (remembered && span && span.textContent === remembered.relative) {
          span.textContent = remembered.absolute;
        }
        relativeLineGutterState.delete(el);
      }
    }
    return;
  }
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const span = el.querySelector(".cm-doc-line-number");
    if (!span) continue;
    const line = lines[i];
    const absolute = String(line.number);
    const label = enabled ? relativeLineLabel(line.number, cursorLine) : absolute;
    if (span.textContent !== label) span.textContent = label;
    if (enabled) {
      relativeLineGutterState.set(el, { absolute, relative: label });
    } else {
      relativeLineGutterState.delete(el);
    }
  }
}

function diffLines(oldLines, newLines) {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (start === oldEnd && start === newEnd) return null;
  return { start, deleteCount: oldEnd - start, lines: newLines.slice(start, newEnd) };
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function linesLength(lines) {
  if (!lines || lines.length === 0) return 0;
  let total = lines.length - 1;
  for (const line of lines) total += line.length;
  return total;
}

// UTF-16 offset -> [line, byteColumn] using an existing line array, so hot paths
// (every incremental edit) do not re-split the whole document.
function linesOffsetToLineByte(lines, offset) {
  let remaining = Math.max(0, offset);
  let line = 0;
  while (line < lines.length - 1) {
    const width = (lines[line] || "").length + 1;
    if (remaining < width) break;
    remaining -= width;
    line++;
  }
  const text = lines[line] || "";
  const ch = Math.max(0, Math.min(remaining, text.length));
  return [line, textEncoder.encode(text.slice(0, ch)).length];
}

// Apply CodeMirror change descriptors (pre-change offsets, ascending) to a line
// array. Reverse order keeps earlier offsets valid.
function applyChangesToLines(lines, changes) {
  let text = lines.join("\n");
  for (let i = changes.length - 1; i >= 0; i--) {
    const change = changes[i];
    text = text.slice(0, change.from) + (change.insert || "") + text.slice(change.to);
  }
  return splitLines(text);
}

// Map CodeMirror changes to nvim_buf_set_text arguments, top-down order.
function changesToNvimPatches(lines, changes) {
  const total = linesLength(lines);
  const patches = [];
  for (const change of changes) {
    const from = Math.max(0, Math.min(change.from, total));
    const to = Math.max(from, Math.min(change.to, total));
    const [startLine, startColumn] = linesOffsetToLineByte(lines, from);
    const [endLine, endColumn] = linesOffsetToLineByte(lines, to);
    patches.push({
      startLine,
      startColumn,
      endLine,
      endColumn,
      lines: splitLines(change.insert || ""),
    });
  }
  return patches;
}

function lineEventChange(oldLines, first, last, data) {
  const textLength = oldLines.join("\n").length;
  let from = Math.min(lineStartOffset(oldLines, first), textLength);
  const to = Math.min(lineStartOffset(oldLines, last), textLength);
  const dataText = data.join("\n");
  let insert = "";
  if (data.length > 0) {
    if (first === oldLines.length && last === oldLines.length) {
      // Appending after the last line: there is no existing trailing newline.
      insert = "\n" + dataText;
    } else {
      insert = dataText + (last < oldLines.length ? "\n" : "");
    }
  } else if (first < last && last === oldLines.length && first > 0) {
    // Deleting the tail drops the newline before the removed lines too.
    from = Math.max(0, from - 1);
  }
  return { from, to, insert };
}

function nvimKey(event) {
  const raw = event && event.key;
  if (raw == null || raw === "") return "";
  if (MODIFIER_KEYS.has(raw) || IGNORED_EVENT_KEYS.has(raw)) return "";
  const isSingle = [...raw].length === 1;
  let name = EVENT_KEY_TO_NVIM[raw] || (isSingle ? raw : "");
  if (!name) return "";
  if (isSingle && /[A-Za-z]/.test(raw) && (event.ctrlKey || event.altKey || event.metaKey)) {
    name = raw.toLowerCase();
  }
  const mods = [];
  if (event.ctrlKey) mods.push("C");
  const shiftNeeded =
    !!event.shiftKey &&
    (event.ctrlKey || event.altKey || event.metaKey || !isSingle || raw === " " || raw === "Tab");
  if (shiftNeeded) mods.push("S");
  if (event.altKey) mods.push("A");
  if (event.metaKey) mods.push("D");
  if (!mods.length) {
    const needsBrackets = !isSingle || raw === " " || raw === "<" || raw === "|" || raw === "\\";
    return needsBrackets ? `<${name}>` : name;
  }
  return `<${mods.join("-")}-${name}>`;
}

function mayChangeMode(key) {
  return /^(i|a|I|A|o|O|R|v|V|:|<Esc>|<C-c>|<C-\[>|cc|C|s|S)$/.test(key);
}

// Classify a typed Neovim command line so save/quit can be handled by the host
// (Neovim buffers have no file name, so a real `:w` would fail).
function classifyCmdline(buffer) {
  const command = String(buffer || "").trim();
  if (/^(w|wa|w!)$/.test(command)) return { kind: "save", command };
  if (/^(wq|x|wq!|x!)$/.test(command)) return { kind: "save-close", command };
  if (/^(q|q!)$/.test(command)) return { kind: "close", command };
  if (/^(qa|qa!)$/.test(command)) return { kind: "quit-app", command };
  const target = parseExTarget(command);
  if (target) {
    if (/^(wq|wq!|x|x!|xit|xit!|exit|exit!)\s+/i.test(command)) {
      return { kind: "save-as-close", command, target };
    }
    if (/^(w|write|w!|write!|saveas|saveas!|update|update!)\s+/i.test(command)) {
      return { kind: "save-as", command, target };
    }
  }
  return { kind: "other", command };
}

// `:w path` / `:saveas path` target. Vim allows quotes, escaped spaces and
// `~`; the host saveAs API resolves workspace-relative paths.
function parseExTarget(input) {
  const line = String(input ?? "").trim();
  const match = /^(?:saveas!?|w(?:rite)?!?|wq!?|x!?|xit!?|exit!?|update!?)\s+([\s\S]+)$/i.exec(
    line,
  );
  if (!match) return "";
  let target = match[1].trim();
  if (!target) return "";
  if (/^![^!]/.test(target) || /^>>?\s/.test(target)) return "";
  if (
    (target.startsWith('"') && target.endsWith('"') && target.length > 1) ||
    (target.startsWith("'") && target.endsWith("'") && target.length > 1)
  ) {
    target = target.slice(1, -1);
  } else {
    target = target.replace(/\\(.)/g, "$1");
  }
  return target.trim();
}

// Commands the palette must handle through Morz instead of Neovim. The Neovim
// buffers are scratch copies, so `:w` / `:e` cannot be allowed to touch disk.
function classifyHostCommand(input) {
  const line = String(input ?? "").trim();
  if (!line) return { kind: "empty", command: line };
  if (/^(w|write|update)$/.test(line)) return { kind: "save", command: line };
  if (/^(w!|write!|update!)$/.test(line)) return { kind: "save", command: line };
  if (/^(wq|wq!|x|x!|xit|xit!|exit|exit!)$/.test(line)) {
    return { kind: "save-close", command: line };
  }
  if (/^(q|quit)$/.test(line)) return { kind: "close", command: line };
  if (/^(q!|quit!)$/.test(line)) return { kind: "force-close", command: line };
  if (/^(qa|qa!|qall|qall!)$/.test(line)) return { kind: "quit-all", command: line };
  if (/^(wa|wa!|wall|wall!)$/.test(line)) return { kind: "save-all", command: line };
  if (/^(wqa|wqa!|xa|xa!|wqall|wqall!|xall|xall!)$/.test(line)) {
    return { kind: "save-all-close", command: line };
  }
  if (/^(e|e!|edit|edit!|ene|ene!|enew|enew!)$/.test(line) || /^e(dit)?\s+/.test(line)) {
    return { kind: "reload", command: line };
  }
  const target = parseExTarget(line);
  if (target) {
    if (/^(wq|wq!|x|x!|xit|xit!|exit|exit!)\s+/i.test(line)) {
      return { kind: "save-as-close", command: line, target, rebind: true };
    }
    if (/^(saveas|saveas!)\s+/i.test(line)) {
      return { kind: "save-as", command: line, target, rebind: true };
    }
    if (/^(w|write|w!|write!|update|update!)\s+/i.test(line)) {
      return { kind: "save-as", command: line, target, rebind: true };
    }
  }
  if (/^(saveas|saveas!)(\s|$)/i.test(line)) {
    return { kind: "save-as", command: line, target: "", rebind: true };
  }
  if (/^(w|write|w!|write!)\s+(!|>>?)/.test(line)) {
    return { kind: "unsupported-shell", command: line };
  }
  if (
    /^(sp|vsp|split|vsplit|tabnew|tabedit|tabe|new|vnew|only|close|hide)$/.test(line) ||
    /^(sp|vsp|split|vsplit|tabnew|tabedit|tabe|new|vnew)\s+/.test(line)
  ) {
    return { kind: "unsupported-split", command: line };
  }
  if (/^!/.test(line) || /^(terminal|term|shell)(\s|$)/.test(line)) {
    return { kind: "unsupported-shell", command: line };
  }
  return { kind: "other", command: line };
}

// `getcompletion(q, "cmdline")` returns completions for the last token only.
// Rebuild the full command line so the palette can offer `e file.txt` etc.
function stitchCompletion(query, candidate) {
  const q = String(query ?? "");
  const c = String(candidate ?? "");
  if (!c) return q;
  if (!q) return c;
  if (/\s$/.test(q)) return q + c;
  const match = /(\s+)(\S*)$/.exec(q);
  if (!match) return c;
  return q.slice(0, q.length - match[2].length) + c;
}

const RANGE_COMMANDS = new Set([
  "s",
  "substitute",
  "g",
  "global",
  "v",
  "vglobal",
  "normal",
  "norm",
  "y",
  "yank",
  "d",
  "delete",
  ">",
  "<",
  "!",
  "sort",
  "join",
  "put",
  "move",
  "m",
  "t",
  "copy",
  "co",
]);

function promptKind(prompt) {
  const value = String(prompt ?? "");
  if (/press any key|按任意键/i.test(value)) return "key";
  if (
    /\(y\)es|\[y\]es|\(n\)o|\[n\]o|replace with|\(a\)ll|\(q\)uit|\(l\)ast/i.test(value) ||
    (/[?？]/.test(value) && /是|否|替换|确认/i.test(value))
  ) {
    return "choice";
  }
  return "input";
}

function promptChoiceItems(prompt) {
  const value = String(prompt ?? "");
  const items = [
    { label: "Yes (y)", value: "y", hint: "y" },
    { label: "No (n)", value: "n", hint: "n" },
  ];
  if (/\(a\)ll|all/i.test(value) || /replace with/i.test(value)) {
    items.push({ label: "All (a)", value: "a", hint: "a" });
  }
  if (/\(q\)uit|quit/i.test(value) || /replace with/i.test(value)) {
    items.push({ label: "Quit (q)", value: "q", hint: "q" });
  }
  if (/\(l\)ast|last/i.test(value) || /replace with/i.test(value)) {
    items.push({ label: "Last (l)", value: "l", hint: "l" });
  }
  return items;
}

function chunkText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const chunk of content) {
    if (Array.isArray(chunk)) text += String(chunk[1] ?? "");
    else if (typeof chunk === "string") text += chunk;
    else if (chunk && typeof chunk === "object") {
      if (typeof chunk.text === "string") text += chunk.text;
      else if (chunk.text != null) text += String(chunk.text);
    }
  }
  return text;
}

function mergeMessageLines(lines, text, replaceLast, append) {
  const next = Array.isArray(lines) ? lines.slice() : [];
  const value = String(text ?? "");
  if (replaceLast && next.length) next[next.length - 1] = value;
  else if (append && next.length) next[next.length - 1] += value;
  else next.push(value);
  while (next.length > 50) next.shift();
  return next;
}

function escapeNvimInputText(text) {
  return String(text ?? "").replace(/</g, "<lt>");
}

const UI_REDRAW_EVENTS = new Set([
  "cmdline_show",
  "cmdline_hide",
  "cmdline_pos",
  "cmdline_special_char",
  "cmdline_block_show",
  "cmdline_block_append",
  "cmdline_block_hide",
  "msg_show",
  "msg_clear",
  "msg_showcmd",
  "msg_showmode",
  "msg_history_show",
  "msg_history_clear",
  "msg_ruler",
]);

function readUiBatch(batch) {
  if (!Array.isArray(batch)) return null;
  const name = String(batch[0] || "");
  if (!UI_REDRAW_EVENTS.has(name)) return null;
  return { name, args: batch[1] || [] };
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

function shortcutEntryFromEvent(event) {
  return {
    code: event.code || "",
    key: event.key || "",
    ctrlKey: !!event.ctrlKey,
    shiftKey: !!event.shiftKey,
    altKey: !!event.altKey,
    metaKey: !!event.metaKey,
  };
}

function shortcutSignature(entry) {
  return [
    entry.code || "",
    entry.key || "",
    entry.ctrlKey ? 1 : 0,
    entry.shiftKey ? 1 : 0,
    entry.altKey ? 1 : 0,
    entry.metaKey ? 1 : 0,
  ].join("\u0000");
}

function eventSignature(event) {
  return shortcutSignature(shortcutEntryFromEvent(event));
}

const DEFAULT_WHITELIST_LINES = ["<C-z>", "<C-y>"];
const DEFAULT_BLACKLIST_LINES = ["<A-f4>"];
const MODE_TOKENS = new Set(["n", "i", "v", "V", "s", "o", "R"]);
const MODE_PREFIX_RE = /^([A-Za-z](?:\s*,\s*[A-Za-z])*)\s*:\s*(.*)$/;
const MODE_SAMPLES = ["n", "no", "i", "v", "V", "^V", "s", "S", "^S", "R", "c", "t"];

// Neovim key names -> the browser's KeyboardEvent.key value used for matching.
const NVIM_KEY_TO_EVENT = {
  Esc: "Escape",
  Escape: "Escape",
  CR: "Enter",
  Enter: "Enter",
  Return: "Enter",
  BS: "Backspace",
  Backspace: "Backspace",
  Del: "Delete",
  Delete: "Delete",
  Tab: "Tab",
  Space: " ",
  lt: "<",
  Bar: "|",
  Bslash: "\\",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  PgUp: "PageUp",
  PgDn: "PageDown",
  Insert: "Insert",
  Ins: "Insert",
  Menu: "ContextMenu",
  ContextMenu: "ContextMenu",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
};
for (let i = 1; i <= 24; i += 1) NVIM_KEY_TO_EVENT[`F${i}`] = `F${i}`;

const EVENT_KEY_TO_NVIM = {
  Escape: "Esc",
  Enter: "CR",
  Backspace: "BS",
  Delete: "Del",
  Tab: "Tab",
  " ": "Space",
  "<": "lt",
  "|": "Bar",
  "\\": "Bslash",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  ContextMenu: "Menu",
};
for (let i = 1; i <= 24; i += 1) EVENT_KEY_TO_NVIM[`F${i}`] = `F${i}`;

const IGNORED_EVENT_KEYS = new Set([
  "Dead",
  "Unidentified",
  "Process",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "Hyper",
  "Super",
  "Symbol",
  "SymbolLock",
  "OS",
]);

function parseSpecialKey(name) {
  if (Object.prototype.hasOwnProperty.call(NVIM_KEY_TO_EVENT, name)) {
    return NVIM_KEY_TO_EVENT[name];
  }
  const upper = String(name || "").toUpperCase();
  const fn = upper.match(/^F([1-9]|1[0-9]|2[0-4])$/);
  if (fn) return `F${fn[1]}`;
  return "";
}

function parseModifierPrefixes(value) {
  let rest = String(value || "");
  const mods = { ctrl: false, shift: false, alt: false, meta: false };
  for (;;) {
    const match = rest.match(/^(C|S|A|M|D|Cmd)-/i);
    if (!match) break;
    const token = match[1].toLowerCase();
    if (token === "c") mods.ctrl = true;
    else if (token === "s") mods.shift = true;
    else if (token === "a" || token === "m") mods.alt = true;
    else mods.meta = true;
    rest = rest.slice(match[0].length);
  }
  return { mods, rest };
}

function normalizeDescriptorKey(mods, key) {
  if ([...key].length !== 1 || !/[A-Za-z]/.test(key)) return key;
  if (mods.ctrl || mods.alt || mods.meta) return key.toLowerCase();
  if (key === key.toUpperCase() && !mods.shift) {
    mods.shift = true;
    return key.toLowerCase();
  }
  return key.toLowerCase();
}

function descriptorId(descriptor) {
  return [
    descriptor.ctrl ? 1 : 0,
    descriptor.shift ? 1 : 0,
    descriptor.alt ? 1 : 0,
    descriptor.meta ? 1 : 0,
    descriptor.key,
  ].join("\u0000");
}

function descriptorNotation(descriptor) {
  const parts = [];
  if (descriptor.ctrl) parts.push("C");
  if (descriptor.shift) parts.push("S");
  if (descriptor.alt) parts.push("A");
  if (descriptor.meta) parts.push("D");
  const key = EVENT_KEY_TO_NVIM[descriptor.key] || descriptor.key;
  if (!parts.length && [...descriptor.key].length === 1 && !["<", " ", "|", "\\"].includes(descriptor.key)) {
    return descriptor.key;
  }
  return `<${parts.length ? `${parts.join("-")}-` : ""}${key}>`;
}

function descriptorFromEvent(event) {
  if (!event) return null;
  const raw = event.key;
  if (!raw || MODIFIER_KEYS.has(raw) || IGNORED_EVENT_KEYS.has(raw)) return null;
  let key = "";
  if ([...raw].length === 1) key = raw;
  else key = parseSpecialKey(raw);
  if (!key) return null;
  const descriptor = {
    ctrl: !!event.ctrlKey,
    shift: !!event.shiftKey,
    alt: !!event.altKey,
    meta: !!event.metaKey,
    key,
  };
  descriptor.key = normalizeDescriptorKey(descriptor, key);
  return descriptor;
}

function descriptorFromEntry(entry) {
  return descriptorFromEvent({
    key: entry.key,
    ctrlKey: !!entry.ctrlKey,
    shiftKey: !!entry.shiftKey,
    altKey: !!entry.altKey,
    metaKey: !!entry.metaKey,
  });
}

function parseKeyText(value) {
  const text = String(value || "").trim();
  if (!text) return { error: "empty key" };
  let mods;
  let rest;
  if (text.startsWith("<")) {
    if (!text.endsWith(">") || text.indexOf(">") !== text.length - 1) {
      return { error: `expected one <...> key, got "${text}"` };
    }
    const inner = text.slice(1, -1);
    if (!inner) return { error: "empty <...> key" };
    const parsed = parseModifierPrefixes(inner);
    mods = parsed.mods;
    rest = parsed.rest;
  } else {
    if ([...text].length !== 1) {
      return { error: `expected one key per line, got "${text}"` };
    }
    mods = { ctrl: false, shift: false, alt: false, meta: false };
    rest = text;
  }
  let key = "";
  if ([...rest].length === 1) key = rest;
  else key = parseSpecialKey(rest);
  if (!key) return { error: `unknown key "${rest}"` };
  const descriptor = { ...mods, key: normalizeDescriptorKey(mods, key) };
  return { descriptor };
}

function parseKeyLine(value, lineNumber, source) {
  const text = String(value || "").trim();
  if (!text) return null;
  let modes = null;
  let keyText = text;
  const prefix = text.match(MODE_PREFIX_RE);
  if (prefix) {
    const tokens = prefix[1].split(",").map((token) => token.trim());
    if (!tokens.every((token) => MODE_TOKENS.has(token))) {
      return { error: `line ${lineNumber}: unknown mode in "${text}"` };
    }
    modes = tokens;
    keyText = prefix[2].trim();
    if (!keyText) return { error: `line ${lineNumber}: missing key after mode prefix` };
  }
  const parsed = parseKeyText(keyText);
  if (parsed.error) return { error: `line ${lineNumber}: ${parsed.error}` };
  return {
    entry: {
      modes,
      descriptor: parsed.descriptor,
      id: descriptorId(parsed.descriptor),
      notation: descriptorNotation(parsed.descriptor),
      line: lineNumber,
      source,
    },
  };
}

function parseShortcutConfig(value) {
  let raw = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return { list: [], error: "" };
    try {
      raw = JSON.parse(text);
    } catch {
      return { list: [], error: "Invalid JSON" };
    }
  }
  if (!Array.isArray(raw)) return { list: [], error: "Expected a JSON array" };
  const list = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = {
      code: typeof item.code === "string" ? item.code : "",
      key: typeof item.key === "string" ? item.key : "",
      ctrlKey: !!item.ctrlKey,
      shiftKey: !!item.shiftKey,
      altKey: !!item.altKey,
      metaKey: !!item.metaKey,
    };
    if (!entry.code && !entry.key) continue;
    const signature = shortcutSignature(entry);
    if (seen.has(signature)) continue;
    seen.add(signature);
    list.push(entry);
  }
  return { list, error: "" };
}

function applyShortcutConfig(state) {
  state.client?.conflictNotified?.clear();
  buildShortcutConfig(state);
}

function notifyShortcutConfig(ctx, state, force = false) {
  const text = state.shortcutConfigError || "";
  if (!text) {
    state.lastShortcutConfigError = "";
    return;
  }
  if (!force && text === state.lastShortcutConfigError) return;
  state.lastShortcutConfigError = text;
  try {
    console.warn(`[morz-neovim] shortcut config: ${text}`);
  } catch {
    // Console output is best-effort.
  }
  try {
    ctx.ui.notice(
      tr(
        ctx,
        "notice.shortcutConfig",
        "Shortcut configuration has errors; those keys are disabled.",
        "快捷键配置有错误；相关按键已禁用。",
      ) + `\n${text}`,
      { kind: "error", timeout: 12000 },
    );
  } catch {
    // Notices are best-effort.
  }
}

function rawModeToken(raw) {
  if (raw === "no") return "o";
  if (raw === "n") return "n";
  if (raw === "i") return "i";
  if (raw === "v" || raw === "^V") return "v";
  if (raw === "V") return "V";
  if (raw === "s" || raw === "S" || raw === "^S") return "s";
  if (raw === "R") return "R";
  if (raw === "c") return "c";
  if (raw === "t") return "t";
  return raw;
}

function modeIntersection(a, b) {
  if (!a && !b) return null;
  const tokens = [];
  for (const raw of MODE_SAMPLES) {
    if (modeMatches(a, raw, "normal") && modeMatches(b, raw, "normal")) {
      tokens.push(rawModeToken(raw));
    }
  }
  return [...new Set(tokens)];
}

function modesOverlap(a, b) {
  const overlap = modeIntersection(a, b);
  return overlap === null || overlap.length > 0;
}

function modeMatches(modes, rawMode, coarseMode) {
  if (!modes) return true;
  const raw = String(rawMode || "");
  const coarse = String(coarseMode || "normal");
  for (const token of modes) {
    if (token === "n" && ((raw && raw.startsWith("n") && !raw.startsWith("no")) || (!raw && coarse === "normal"))) return true;
    if (token === "o" && raw.startsWith("no")) return true;
    if (token === "i" && (raw.startsWith("i") || (!raw && coarse === "insert"))) return true;
    if (
      token === "v" &&
      (raw.startsWith("v") ||
        raw === "^V" ||
        raw.startsWith("s") ||
        raw.startsWith("S") ||
        raw === "^S" ||
        raw === "V" ||
        (!raw && (coarse === "visual" || coarse === "visual-line")))
    ) {
      return true;
    }
    if (token === "V" && (raw === "V" || (!raw && coarse === "visual-line"))) return true;
    if (token === "s" && (raw.startsWith("s") || raw.startsWith("S") || raw === "^S")) return true;
    if (token === "R" && (raw.startsWith("R") || (!raw && coarse === "replace"))) return true;
    if (token === "c" && (raw.startsWith("c") || raw === "!" || (!raw && coarse === "cmdline"))) return true;
    if (token === "t" && raw === "t") return true;
  }
  return false;
}

function parseKeyList(value, defaults, source) {
  const entries = [];
  const errors = [];
  const addLegacy = (item) => {
    const descriptor = descriptorFromEntry(item || {});
    if (!descriptor) {
      errors.push(`invalid legacy shortcut entry: ${JSON.stringify(item)}`);
      return;
    }
    entries.push({
      modes: null,
      descriptor,
      id: descriptorId(descriptor),
      notation: descriptorNotation(descriptor),
      line: 0,
      source,
    });
  };
  if (Array.isArray(value)) {
    for (const item of value) addLegacy(item);
  } else {
    const text = String(value || "").trim();
    if (text.startsWith("[")) {
      const parsed = parseShortcutConfig(text);
      if (parsed.error) errors.push(`legacy shortcut JSON: ${parsed.error}`);
      else for (const item of parsed.list) addLegacy(item);
    } else if (text) {
      text.split(/\r?\n/).forEach((line, index) => {
        const parsed = parseKeyLine(line, index + 1, source);
        if (!parsed) return;
        if (parsed.error) errors.push(parsed.error);
        else entries.push(parsed.entry);
      });
    }
  }
  for (const line of defaults || []) {
    const parsed = parseKeyLine(line, "default", "default");
    if (!parsed) continue;
    if (parsed.error) errors.push(parsed.error);
    else entries.push(parsed.entry);
  }
  const seen = new Set();
  const unique = [];
  for (const entry of entries) {
    const key = `${entry.id}\u0000${entry.modes ? entry.modes.join(",") : "*"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return { entries: unique, errors };
}

function buildShortcutConfig(state) {
  const white = parseKeyList(state.settings.sendToNeovimKeys, DEFAULT_WHITELIST_LINES, "whitelist");
  const black = parseKeyList(state.settings.keepInMorzKeys, DEFAULT_BLACKLIST_LINES, "blacklist");
  const errors = [...white.errors, ...black.errors];
  const whitelistById = new Map();
  const blacklistById = new Map();
  for (const entry of white.entries) {
    const list = whitelistById.get(entry.id) || [];
    list.push(entry);
    whitelistById.set(entry.id, list);
  }
  for (const entry of black.entries) {
    const list = blacklistById.get(entry.id) || [];
    list.push(entry);
    blacklistById.set(entry.id, list);
  }
  const conflicts = [];
  const conflictModes = new Map();
  for (const entry of white.entries) {
    const candidates = blacklistById.get(entry.id) || [];
    for (const other of candidates) {
      if (!modesOverlap(entry.modes, other.modes)) continue;
      conflicts.push({ id: entry.id, notation: entry.notation, white: entry, black: other });
      const overlap = modeIntersection(entry.modes, other.modes);
      const existing = conflictModes.has(entry.id) ? conflictModes.get(entry.id) : [];
      conflictModes.set(
        entry.id,
        existing === null || overlap === null ? null : [...new Set([...existing, ...overlap])],
      );
      errors.push(
        `conflict: ${entry.notation} (whitelist ${entry.source === "default" ? "default" : `line ${entry.line}`}, blacklist ${other.source === "default" ? "default" : `line ${other.line}`})`,
      );
    }
  }
  state.shortcutConfig = {
    whitelist: white.entries,
    blacklist: black.entries,
    whitelistById,
    blacklistById,
    conflicts,
    conflictModes,
    errors,
  };
  state.neovimShortcuts = white.entries.filter((entry) => entry.source !== "default");
  state.shortcutConfigError = errors.join("\n");
  return state.shortcutConfig;
}

function normalizeShortcutText(value) {
  if (Array.isArray(value)) {
    const parsed = parseShortcutConfig(value);
    return parsed.list
      .map((entry) => {
        const descriptor = descriptorFromEntry(entry);
        return descriptor ? descriptorNotation(descriptor) : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text || !text.startsWith("[")) return value;
  const parsed = parseShortcutConfig(text);
  if (parsed.error) return value;
  return parsed.list
    .map((entry) => {
      const descriptor = descriptorFromEntry(entry);
      return descriptor ? descriptorNotation(descriptor) : "";
    })
    .filter(Boolean)
    .join("\n");
}

function normalizeSettingsValues(settings) {
  const patch = {};
  for (const key of FORCED_SETTINGS) {
    if (settings[key] !== true) {
      settings[key] = true;
      patch[key] = true;
    }
  }
  for (const key of ["sendToNeovimKeys", "keepInMorzKeys"]) {
    const next = normalizeShortcutText(settings[key]);
    if (next !== settings[key]) {
      settings[key] = next;
      patch[key] = next;
    }
  }
  return patch;
}

function shortcutEntriesForEvent(map, event) {
  if (!map) return null;
  const descriptor = descriptorFromEvent(event);
  if (!descriptor) return null;
  return map.get(descriptorId(descriptor)) || [];
}

function isWhitelistedShortcut(state, event, rawMode, coarseMode) {
  const entries = shortcutEntriesForEvent(state?.shortcutConfig?.whitelistById, event);
  return !!entries && entries.some((entry) => modeMatches(entry.modes, rawMode, coarseMode));
}

function isBlacklistedShortcut(state, event, rawMode, coarseMode) {
  const entries = shortcutEntriesForEvent(state?.shortcutConfig?.blacklistById, event);
  return !!entries && entries.some((entry) => modeMatches(entry.modes, rawMode, coarseMode));
}

function isConflictingShortcut(state, event, rawMode, coarseMode) {
  const config = state?.shortcutConfig;
  if (!config) return false;
  const descriptor = descriptorFromEvent(event);
  if (!descriptor) return false;
  const modes = config.conflictModes.get(descriptorId(descriptor));
  if (modes === undefined) return false;
  if (modes === null) return true;
  return modeMatches(modes, rawMode, coarseMode);
}

function formatKeyEntry(entry) {
  const prefix = entry.modes && entry.modes.length ? `${entry.modes.join(",")}:` : "";
  return `${prefix}${entry.notation || descriptorNotation(entry.descriptor || entry)}`;
}

function formatShortcut(entry) {
  if (entry && entry.notation) {
    const prefix = entry.modes && entry.modes.length ? `${entry.modes.join(",")}:` : "";
    return `${prefix}${entry.notation}`;
  }
  const parts = [];
  if (entry.ctrlKey) parts.push("Ctrl");
  if (entry.shiftKey) parts.push("Shift");
  if (entry.altKey) parts.push("Alt");
  if (entry.metaKey) parts.push("Meta");
  const names = {
    " ": "Space",
    Escape: "Esc",
    Enter: "Enter",
    Backspace: "Backspace",
    Delete: "Del",
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
  };
  const key = entry.key || entry.code || "?";
  parts.push(names[key] || key);
  return parts.join("+");
}

function editorHasFocus(view) {
  if (!view) return false;
  if (view.hasFocus === true) return true;
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (!active) return false;
  return !!(
    (view.contentDOM && view.contentDOM.contains(active)) ||
    (view.dom && view.dom.contains(active))
  );
}

// Tracks the OS window. WebView2 can keep document.hasFocus() true while the
// app window is inactive, so window focus/blur is the authoritative signal.
let windowFocused =
  typeof document === "undefined" || typeof document.hasFocus !== "function"
    ? true
    : document.hasFocus();

// The overlay caret only blinks while its editor owns focus. It stays solid when
// the user moves to another pane, a settings dialog, or another window, which is
// how native editors behave.
function caretShouldBlink(view) {
  if (!view || !view.state || !view.state.selection?.main) return false;
  if (!view.state.selection.main.empty) return false;
  if (!windowFocused) return false;
  if (
    typeof document !== "undefined" &&
    typeof document.hasFocus === "function" &&
    !document.hasFocus()
  ) {
    return false;
  }
  return editorHasFocus(view);
}

// ---------------------------------------------------------------------------
// Msgpack codec
// ---------------------------------------------------------------------------

class ByteWriter {
  constructor() {
    this.bytes = [];
  }
  u8(value) {
    this.bytes.push(value & 0xff);
  }
  u16(value) {
    this.u8(value >>> 8);
    this.u8(value);
  }
  u32(value) {
    this.u8(value >>> 24);
    this.u8(value >>> 16);
    this.u8(value >>> 8);
    this.u8(value);
  }
  u64(value) {
    let big = typeof value === "bigint" ? value : BigInt(value);
    for (let shift = 56n; shift >= 0n; shift -= 8n) this.u8(Number((big >> shift) & 0xffn));
  }
  i64(value) {
    let big = typeof value === "bigint" ? value : BigInt(value);
    if (big < 0n) big += 1n << 64n;
    this.u64(big);
  }
  raw(values) {
    for (const value of values) this.bytes.push(value & 0xff);
  }
  result() {
    return Uint8Array.from(this.bytes);
  }
}

function writeString(writer, value) {
  const bytes = textEncoder.encode(String(value));
  if (bytes.length <= 31) writer.u8(0xa0 | bytes.length);
  else if (bytes.length <= 0xff) {
    writer.u8(0xd9);
    writer.u8(bytes.length);
  } else if (bytes.length <= 0xffff) {
    writer.u8(0xda);
    writer.u16(bytes.length);
  } else {
    writer.u8(0xdb);
    writer.u32(bytes.length);
  }
  writer.raw(bytes);
}

function writeExt(writer, type, payload) {
  const length = payload.length;
  if (length === 1) writer.u8(0xd4);
  else if (length === 2) writer.u8(0xd5);
  else if (length === 4) writer.u8(0xd6);
  else if (length === 8) writer.u8(0xd7);
  else if (length === 16) writer.u8(0xd8);
  else if (length <= 0xff) {
    writer.u8(0xc7);
    writer.u8(length);
  } else if (length <= 0xffff) {
    writer.u8(0xc8);
    writer.u16(length);
  } else {
    writer.u8(0xc9);
    writer.u32(length);
  }
  writer.u8(type & 0xff);
  writer.raw(payload);
}

function encodeMsgpack(value) {
  const writer = new ByteWriter();
  encodeValue(writer, value);
  return writer.result();
}

function encodeValue(writer, value) {
  if (value === null || value === undefined) {
    writer.u8(0xc0);
    return;
  }
  if (value === false) {
    writer.u8(0xc2);
    return;
  }
  if (value === true) {
    writer.u8(0xc3);
    return;
  }
  if (typeof value === "bigint") {
    if (value >= 0n) {
      writer.u8(0xcf);
      writer.u64(value);
    } else {
      writer.u8(0xd3);
      writer.i64(value);
    }
    return;
  }
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) {
      if (value >= 0) {
        if (value <= 0x7f) writer.u8(value);
        else if (value <= 0xff) {
          writer.u8(0xcc);
          writer.u8(value);
        } else if (value <= 0xffff) {
          writer.u8(0xcd);
          writer.u16(value);
        } else if (value <= 0xffffffff) {
          writer.u8(0xce);
          writer.u32(value);
        } else {
          writer.u8(0xcf);
          writer.u64(value);
        }
      } else if (value >= -32) {
        writer.u8(0xe0 | (value + 32));
      } else if (value >= -128) {
        writer.u8(0xd0);
        writer.u8(value);
      } else if (value >= -32768) {
        writer.u8(0xd1);
        writer.u16(value & 0xffff);
      } else if (value >= -2147483648) {
        writer.u8(0xd2);
        writer.u32(value >>> 0);
      } else {
        writer.u8(0xd3);
        writer.i64(value);
      }
      return;
    }
    writer.u8(0xcb);
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, value, false);
    writer.raw(new Uint8Array(buffer));
    return;
  }
  if (typeof value === "string") {
    writeString(writer, value);
    return;
  }
  if (value instanceof Uint8Array) {
    const length = value.length;
    if (length <= 0xff) {
      writer.u8(0xc4);
      writer.u8(length);
    } else if (length <= 0xffff) {
      writer.u8(0xc5);
      writer.u16(length);
    } else {
      writer.u8(0xc6);
      writer.u32(length);
    }
    writer.raw(value);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length <= 15) writer.u8(0x90 | value.length);
    else if (value.length <= 0xffff) {
      writer.u8(0xdc);
      writer.u16(value.length);
    } else {
      writer.u8(0xdd);
      writer.u32(value.length);
    }
    for (const item of value) encodeValue(writer, item);
    return;
  }
  if (typeof value === "object") {
    if (value.__nvimType && NVIM_EXT[value.__nvimType] !== undefined) {
      const id = Number(value.id);
      const payload = encodeMsgpack(Number.isFinite(id) ? id : 0);
      writeExt(writer, NVIM_EXT[value.__nvimType], payload);
      return;
    }
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length <= 15) writer.u8(0x80 | entries.length);
    else if (entries.length <= 0xffff) {
      writer.u8(0xde);
      writer.u16(entries.length);
    } else {
      writer.u8(0xdf);
      writer.u32(entries.length);
    }
    for (const [key, item] of entries) {
      writeString(writer, key);
      encodeValue(writer, item);
    }
    return;
  }
  writeString(writer, String(value));
}

function makeDecoder(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeMsgpack(bytes, offset = 0) {
  return decodeAt(makeDecoder(bytes), bytes, offset);
}

function decodeAt(view, bytes, offset) {
  if (offset >= bytes.length) return null;
  const start = offset;
  const prefix = bytes[offset++];
  const need = (length) => (offset + length <= bytes.length ? true : null);

  if (prefix <= 0x7f) return { value: prefix, offset };
  if (prefix >= 0xe0) return { value: prefix - 0x100, offset };
  if ((prefix & 0xf0) === 0x80) {
    const size = prefix & 0x0f;
    return decodeMap(view, bytes, offset, size);
  }
  if ((prefix & 0xf0) === 0x90) {
    const size = prefix & 0x0f;
    return decodeArray(view, bytes, offset, size);
  }
  if ((prefix & 0xe0) === 0xa0) {
    const size = prefix & 0x1f;
    if (!need(size)) return null;
    return { value: textDecoder.decode(bytes.subarray(offset, offset + size)), offset: offset + size };
  }
  switch (prefix) {
    case 0xc0:
      return { value: null, offset };
    case 0xc2:
      return { value: false, offset };
    case 0xc3:
      return { value: true, offset };
    case 0xc4: {
      if (!need(1)) return null;
      const size = bytes[offset];
      if (!need(1 + size)) return null;
      return { value: bytes.slice(offset + 1, offset + 1 + size), offset: offset + 1 + size };
    }
    case 0xc5: {
      if (!need(2)) return null;
      const size = (bytes[offset] << 8) | bytes[offset + 1];
      if (!need(2 + size)) return null;
      return { value: bytes.slice(offset + 2, offset + 2 + size), offset: offset + 2 + size };
    }
    case 0xc6: {
      if (!need(4)) return null;
      const size = view.getUint32(offset);
      if (!need(4 + size)) return null;
      return { value: bytes.slice(offset + 4, offset + 4 + size), offset: offset + 4 + size };
    }
    case 0xca: {
      if (!need(4)) return null;
      return { value: view.getFloat32(offset), offset: offset + 4 };
    }
    case 0xcb: {
      if (!need(8)) return null;
      return { value: view.getFloat64(offset), offset: offset + 8 };
    }
    case 0xcc:
      if (!need(1)) return null;
      return { value: bytes[offset], offset: offset + 1 };
    case 0xcd:
      if (!need(2)) return null;
      return { value: view.getUint16(offset), offset: offset + 2 };
    case 0xce:
      if (!need(4)) return null;
      return { value: view.getUint32(offset), offset: offset + 4 };
    case 0xcf:
      if (!need(8)) return null;
      return { value: safeBigInt(view.getBigUint64(offset)), offset: offset + 8 };
    case 0xd0:
      if (!need(1)) return null;
      return { value: view.getInt8(offset), offset: offset + 1 };
    case 0xd1:
      if (!need(2)) return null;
      return { value: view.getInt16(offset), offset: offset + 2 };
    case 0xd2:
      if (!need(4)) return null;
      return { value: view.getInt32(offset), offset: offset + 4 };
    case 0xd3:
      if (!need(8)) return null;
      return { value: safeBigInt(view.getBigInt64(offset)), offset: offset + 8 };
    case 0xd4:
    case 0xd5:
    case 0xd6:
    case 0xd7:
    case 0xd8: {
      const sizes = { 0xd4: 1, 0xd5: 2, 0xd6: 4, 0xd7: 8, 0xd8: 16 };
      const size = sizes[prefix];
      if (!need(1 + size)) return null;
      return decodeExt(bytes[offset], bytes.slice(offset + 1, offset + 1 + size), offset + 1 + size);
    }
    case 0xd9:
      if (!need(1)) return null;
      return decodeString(bytes, offset + 1, bytes[offset], offset + 1);
    case 0xda:
      if (!need(2)) return null;
      return decodeString(bytes, offset + 2, (bytes[offset] << 8) | bytes[offset + 1], offset + 2);
    case 0xdb:
      if (!need(4)) return null;
      return decodeString(bytes, offset + 4, view.getUint32(offset), offset + 4);
    case 0xdc:
      if (!need(2)) return null;
      return decodeArray(view, bytes, offset + 2, view.getUint16(offset));
    case 0xdd:
      if (!need(4)) return null;
      return decodeArray(view, bytes, offset + 4, view.getUint32(offset));
    case 0xde:
      if (!need(2)) return null;
      return decodeMap(view, bytes, offset + 2, view.getUint16(offset));
    case 0xdf:
      if (!need(4)) return null;
      return decodeMap(view, bytes, offset + 4, view.getUint32(offset));
    case 0xc7: {
      if (!need(1)) return null;
      const size = bytes[offset];
      if (!need(1 + 1 + size)) return null;
      return decodeExt(bytes[offset + 1], bytes.slice(offset + 2, offset + 2 + size), offset + 2 + size);
    }
    case 0xc8: {
      if (!need(2)) return null;
      const size = (bytes[offset] << 8) | bytes[offset + 1];
      if (!need(2 + 1 + size)) return null;
      return decodeExt(bytes[offset + 2], bytes.slice(offset + 3, offset + 3 + size), offset + 3 + size);
    }
    case 0xc9: {
      if (!need(4)) return null;
      const size = view.getUint32(offset);
      if (!need(4 + 1 + size)) return null;
      return decodeExt(bytes[offset + 4], bytes.slice(offset + 5, offset + 5 + size), offset + 5 + size);
    }
    default:
      return null;
  }
}

function safeBigInt(value) {
  if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
    return Number(value);
  }
  return value;
}

function decodeString(bytes, start, size) {
  if (start + size > bytes.length) return null;
  return { value: textDecoder.decode(bytes.subarray(start, start + size)), offset: start + size };
}

function decodeArray(view, bytes, offset, size) {
  const array = [];
  let cursor = offset;
  for (let i = 0; i < size; i++) {
    const item = decodeAt(view, bytes, cursor);
    if (!item) return null;
    array.push(item.value);
    cursor = item.offset;
  }
  return { value: array, offset: cursor };
}

function decodeMap(view, bytes, offset, size) {
  const map = {};
  let cursor = offset;
  for (let i = 0; i < size; i++) {
    const key = decodeAt(view, bytes, cursor);
    if (!key) return null;
    const value = decodeAt(view, bytes, key.offset);
    if (!value) return null;
    map[String(key.value)] = value.value;
    cursor = value.offset;
  }
  return { value: map, offset: cursor };
}

function decodeExt(type, payload, offset) {
  const name = EXT_NVIM[type];
  if (name) {
    const decoded = decodeMsgpack(payload);
    if (decoded && typeof decoded.value === "number") {
      return { value: { __nvimType: name, id: decoded.value }, offset };
    }
  }
  return { value: { __extType: type, data: payload }, offset };
}

// ---------------------------------------------------------------------------
// msgpack-RPC client
// ---------------------------------------------------------------------------

class RpcClient {
  constructor(proc, onNotification, onError, timers) {
    this.proc = proc;
    this.onNotification = onNotification;
    this.onError = onError;
    this.timers = timers;
    // Growable ring-ish byte buffer: append + a read offset, so feeding many
    // small chunks (redraw floods) stays O(n) instead of reallocating each time.
    this.buffer = new Uint8Array(0);
    this.start = 0;
    this.end = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.writeQueue = Promise.resolve();
    this.disposers = [];
    this.onStderr = null;
    this.lastSequence = -1;
    this.sequenceGaps = 0;
    this.lastExit = null;
    this.lastDecodeError = null;
    this.disposers.push(proc.onData((chunk, meta) => this.feed(chunk, meta)));
    if (typeof proc.onStderr === "function") {
      this.disposers.push(proc.onStderr((chunk) => this.onStderr?.(chunk)));
    }
    this.disposers.push(
      proc.onExit((code, signal, info) => {
        const reason = info && info.reason ? info.reason : "exit";
        this.lastExit = { code: code ?? null, signal: signal ?? null, reason };
        if (!this.closed) {
          const suffix = reason === "exit" ? "" : `, ${reason}`;
          this.fail(
            codedError(
              reason === "output_limit" ? "output_limit" : reason === "timeout" ? "timeout" : "process_exit",
              `Neovim exited (${code ?? "null"}, ${signal ?? "null"}${suffix})`,
            ),
          );
        }
      }),
    );
  }

  feed(chunk, meta) {
    if (this.closed || !chunk || chunk.length === 0) return;
    if (meta && typeof meta.sequence === "number") {
      if (this.lastSequence >= 0 && meta.sequence !== this.lastSequence + 1) {
        this.sequenceGaps++;
      }
      this.lastSequence = meta.sequence;
    }
    this.append(chunk);
    try {
      while (this.end > this.start) {
        const decoded = decodeMsgpack(this.buffer.subarray(this.start, this.end));
        if (!decoded) break;
        this.start += decoded.offset;
        this.handleMessage(decoded.value);
      }
    } catch (error) {
      this.lastDecodeError = errorText(error);
      this.fail(codedError("rpc_decode", this.lastDecodeError));
      return;
    }
    if (this.start === this.end) {
      this.start = 0;
      this.end = 0;
    } else if (this.start > 65536 && this.start * 2 > this.buffer.length) {
      this.buffer.copyWithin(0, this.start, this.end);
      this.end -= this.start;
      this.start = 0;
    }
  }

  append(chunk) {
    if (this.buffer.length - this.end < chunk.length) {
      const used = this.end - this.start;
      let capacity = Math.max(4096, this.buffer.length || 4096);
      while (capacity < used + chunk.length) capacity *= 2;
      const next = new Uint8Array(capacity);
      next.set(this.buffer.subarray(this.start, this.end), 0);
      this.buffer = next;
      this.start = 0;
      this.end = used;
    }
    this.buffer.set(chunk, this.end);
    this.end += chunk.length;
  }

  streamInfo() {
    let stats = null;
    try {
      if (typeof this.proc.stats === "function") stats = this.proc.stats();
    } catch {
      stats = null;
    }
    return {
      sequence: this.lastSequence,
      gaps: this.sequenceGaps,
      queuedBytes: stats ? stats.queuedBytes : null,
      droppedChunks: stats ? stats.droppedChunks : null,
      bytesOut: stats ? stats.bytesOut : null,
      exit: this.lastExit,
      decodeError: this.lastDecodeError,
    };
  }

  send(message) {
    if (this.closed) return Promise.reject(codedError("rpc_closed", "RPC is closed"));
    // nvim --embed stdio is a bare msgpack stream, not length-prefixed framing.
    const body = encodeMsgpack(message);
    this.writeQueue = this.writeQueue
      .then(() => this.proc.write(body))
      .catch((error) => {
        this.fail(error);
        throw error;
      });
    return this.writeQueue;
  }

  request(method, params = [], timeoutMs = 10000) {
    if (this.closed) return Promise.reject(codedError("rpc_closed", "RPC is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(codedError("timeout", `RPC ${method} timed out`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve, reject, timer, method });
      this.send([0, id, method, params]).catch((error) => {
        this.pending.delete(id);
        this.timers.clear(timer);
        reject(error);
      });
    });
  }

  notify(method, params = []) {
    return this.send([2, method, params]);
  }

  handleMessage(message) {
    if (!Array.isArray(message) || message.length < 2) return;
    const type = message[0];
    if (type === 1) {
      const id = message[1];
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      this.timers.clear(pending.timer);
      if (message[2]) {
        const error = codedError("rpc_error", String(message[2][1] || pending.method));
        error.data = message[2];
        pending.reject(error);
      } else {
        pending.resolve(message[3]);
      }
      return;
    }
    if (type === 2 || type === 0) {
      const method = message[1];
      const params = message[2] || [];
      try {
        this.onNotification?.(method, params);
      } catch (error) {
        this.onError?.(error);
      }
    }
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) {
      this.timers.clear(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onError?.(error);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) {
      this.timers.clear(pending.timer);
      pending.reject(codedError("rpc_closed", "RPC is closed"));
    }
    this.pending.clear();
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    this.disposers.length = 0;
  }
}

// Close the RPC channel and initiate process teardown without waiting. The host
// revokes every tool process owned by the plugin during context disposal, so a
// graceful `qa!` round-trip or an awaited `end()` only adds latency and can hang
// when the child has already exited.
function disposeRpcAndProcess(rpc, proc) {
  try {
    rpc?.dispose();
  } catch {
    // RPC may already be closed.
  }
  try {
    const killing = proc?.kill?.();
    if (killing && typeof killing.catch === "function") killing.catch(() => {});
  } catch {
    // The process may already be gone; the host revokes it as well.
  }
}

// ---------------------------------------------------------------------------
// Tool launcher
// ---------------------------------------------------------------------------

function createToolLauncher(ctx) {
  const tools = ctx.tools;
  return {
    available: !!(tools && typeof tools.get === "function"),
    list() {
      try {
        return typeof tools?.list === "function" ? tools.list() : [];
      } catch {
        return [];
      }
    },
    async get(id) {
      if (!tools || typeof tools.get !== "function") {
        throw codedError("tool_unavailable", "ctx.tools is not available on this platform");
      }
      return tools.get(id);
    },
  };
}

// ---------------------------------------------------------------------------
// Neovim client
// ---------------------------------------------------------------------------

// Neovim-side event bridge: autocmds push cursor/mode over rpcnotify instead of
// the plugin polling nvim_get_mode / nvim_win_get_cursor on every key. This is
// plugin-owned Neovim runtime (like VSCode Neovim's runtime/lua), not a helper
// script: it is shipped inside main.js and installed once per session.
function buildEventBridgeLua(channel) {
  return `
local channel = ${Number(channel)}
local group = vim.api.nvim_create_augroup("MorzNeovim", { clear = true })
local function emit(name)
  local ok, mode = pcall(vim.api.nvim_get_mode)
  if not ok then return end
  local win = vim.api.nvim_get_current_win()
  local buf = vim.api.nvim_get_current_buf()
  local hasCursor, cursor = pcall(vim.api.nvim_win_get_cursor, win)
  if not hasCursor then return end
  local visual = nil
  local ctrlV = string.char(22)
  if mode.mode:find("^[vVsS]") or mode.mode == ctrlV then
    local hasVisual, v = pcall(vim.fn.getpos, "v")
    if hasVisual and v and v[2] and v[2] > 0 then
      visual = { v[2], v[3] }
    end
  end
  local cmdwin = ""
  local hasCmdwin, cw = pcall(vim.fn.getcmdwintype)
  if hasCmdwin and cw then cmdwin = cw end
  vim.rpcnotify(channel, "morz_events", name, mode.mode, cursor[1], cursor[2], win, buf, visual, cmdwin)
end
vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "ModeChanged" }, {
  group = group,
  callback = function(event) emit(event.event) end,
})
vim.api.nvim_create_autocmd({ "BufEnter", "WinEnter" }, {
  group = group,
  callback = function(event) emit(event.event) end,
})
return true
`;
}

// Apply several nvim_buf_set_text patches in one call. `undojoin` must happen in
// the same Lua invocation as the edit; calling it over a separate RPC does not
// join the next change.
const NEOVIM_SAFE_DEFAULT_LUA = `
for _, mode in ipairs({ "n", "i", "v", "o", "c" }) do
  pcall(vim.keymap.set, mode, "<C-z>", "<Nop>", { silent = true })
  pcall(vim.keymap.set, mode, "<C-y>", "<Nop>", { silent = true })
end
return true
`;

const NEOVIM_SET_TEXT_LUA = `
local buf, patches, join = ...
if join then pcall(vim.cmd, 'undojoin') end
for _, p in ipairs(patches) do
  vim.api.nvim_buf_set_text(buf, p[1], p[2], p[3], p[4], p[5])
end
return true
`;

// gj/gk must follow the editor's visual wrapping, which Neovim's 120-column UI
// does not match. Delegate the motion to CodeMirror, like VSCode Neovim does
// with `cursorMove ... wrappedLine`. User mappings are left untouched.
function buildMotionMappingsLua(channel) {
  return `
local channel = ${Number(channel)}
local function morz_motion(direction, count)
  vim.rpcnotify(channel, "morz_motion", direction, count)
end
if vim.fn.maparg("gj", "n") == "" then
  vim.keymap.set("n", "gj", function() morz_motion("down", vim.v.count1) end, { silent = true })
end
if vim.fn.maparg("gk", "n") == "" then
  vim.keymap.set("n", "gk", function() morz_motion("up", vim.v.count1) end, { silent = true })
end
return true
`;
}

const NEOVIM_DOTREPEAT_SYNC_LUA = `
local edits, deletes = ...
local api = vim.api
local ei = vim.opt.ei:get()
vim.opt.ei = "all"
local orig = api.nvim_get_current_buf()
local tmp = api.nvim_create_buf(false, true)
local ok, win = pcall(api.nvim_open_win, tmp, true, {
  relative = "editor", row = 1, col = 1, width = 40, height = 3, style = "minimal",
})
if not ok then
  vim.opt.ei = ei
  pcall(api.nvim_buf_delete, tmp, { force = true })
  return false
end
_G._morz_dot = { buf = orig, tmp = tmp, win = win, ei = ei }
if deletes > 0 then
  api.nvim_buf_set_lines(tmp, 0, -1, false, { ("x"):rep(deletes) })
  api.nvim_win_set_cursor(win, { 1, deletes })
  api.nvim_feedkeys(api.nvim_replace_termcodes(("<BS>"):rep(deletes), true, true, true), "n", false)
end
api.nvim_feedkeys(edits, "n", true)
return true
`;

const NEOVIM_DOTREPEAT_RESTORE_LUA = `
local api = vim.api
local st = _G._morz_dot
if not st then return false end
local ei = st.ei or vim.opt.ei:get()
vim.opt.ei = "all"
if st.win then pcall(api.nvim_win_close, st.win, true) end
pcall(api.nvim_set_current_buf, st.buf)
pcall(api.nvim_buf_delete, st.tmp, { force = true })
vim.opt.ei = ei
_G._morz_dot = nil
return true
`;

class NeovimClient {
  constructor(ctx, tool, proc, settings, onState) {
    this.ctx = ctx;
    this.tool = tool;
    this.proc = proc;
    this.settings = settings;
    this.onState = onState;
    this.rpc = null;
    this.active = false;
    this.disposed = false;
    this.mode = "normal";
    this.rawMode = "n";
    this.buffers = new Map();
    this.byId = new Map();
    this.currentPath = "";
    this.suppressEvents = false;
    this.suppressUntil = 0;
    this.applyingEditorChange = false;
    this.applyingSelection = false;
    this.pendingLines = new Map();
    this.writeQueue = Promise.resolve();
    this.inputQueue = this.writeQueue;
    this.changeQueue = this.writeQueue;
    this.syncReady = true;
    this.syncCount = 0;
    this.pendingKeys = [];
    this.conflictNotified = new Set();
    this.suspended = false;
    this.targetQueue = Promise.resolve();
    this.lastStderr = "";
    this.nvimVersion = null;
    this.channelId = null;
    this.uiAttached = false;
    this.ready = false;
    this.syncTextDebounced = null;
    this.syncCursorDebounced = null;
    this.eventBridgeInstalled = false;
    this.lastEvent = "";
    this.lastEventAt = 0;
    this.pendingTextSync = false;
    this.composing = false;
    this.ime = null;
    this.insertSession = false;
    this.insertCanJoin = false;
    this.insertEnterKey = "";
    this.dotOrigin = null;
    this.cmdlineArmed = false;
    this.cmdlineBuffer = "";
    this.hasQuickPick = typeof this.ctx.ui?.quickPick === "function";
    this.palette = null;
    this.paletteView = null;
    this.pendingRange = null;
    this.cmdlineOwned = false;
    this.lastSyncedText = "";
    this.paletteItemsStarted = false;
    this.promptPalette = null;
    this.promptLevel = null;
    this.cmdlineHistory = [];
    this.searchHistory = [];
    this.pendingRegisterKey = false;
    this.cmdwin = null;
    this.cmdwinOpening = false;
    this.hasEmbeddedEditor = typeof this.ctx.editor?.create === "function";
    this.hasFloating = typeof this.ctx.ui?.floating === "function";
    this.cmEditorView = this.ctx.editor?.cm?.EditorView || null;
    this.scrollCursorTimer = null;
    this.scrollRestore = null;
    this.messageLines = [];
    this.showcmd = "";
    this.lastNoticeText = "";
    this.lastNoticeAt = 0;
    this.tabPaths = new Map();
    this.pathAlias = new Map();
    this.rekeyQueue = Promise.resolve();
    this.recentErrors = [];
    this.modeInfo = null;
    this.modeIndex = 0;
    this.cursorStyleEnabled = false;
    this.guicursorStyle = null;
    this.flashNs = null;
    this.flashNamespaceName = "";
    this.flashItems = null;
    this.flashSignature = "";
    this.flashTimer = null;
    this.flashLayer = null;
    this.flashView = null;
    this.flashTick = 0;
    this.flashRepositionQueued = false;
    this.visualCaret = null;
    this.redrawCount = 0;
    this.modeInfoSets = 0;
    this.multiView =
      typeof this.ctx.editor.visibleViews === "function" &&
      typeof this.ctx.editor.onViewsChange === "function";
    this.viewStates = new Map();
    this.viewIds = new WeakMap();
    this.activeViewId = null;
  }

  static async start(ctx, tool, settings, onState) {
    const args = [
      "--cmd",
      `let g:morz_plugin='${PLUGIN_ID.replace(/'/g, "''")}'`,
      "--cmd",
      `let g:morz_version='${String(ctx.manifest?.version || "0.1.0").replace(/'/g, "''")}'`,
    ];
    args.push(...splitArgs(settings.extraArgs));
    const proc = tool.spawn(args);
    const client = new NeovimClient(ctx, tool, proc, settings, onState);
    const rpc = new RpcClient(
      proc,
      (method, params) => client.onNotification(method, params),
      (error) => client.onRpcError(error),
      ctx.timers,
    );
    rpc.onStderr = (chunk) => {
      client.lastStderr = textDecoder.decode(chunk).slice(-800);
      client.record("stderr", client.lastStderr);
      client.emitState();
    };
    client.rpc = rpc;
    try {
      await client.handshake();
      return client;
    } catch (error) {
      await client.dispose().catch(() => {});
      throw error;
    }
  }

  async handshake() {
    const info = await this.rpc.request("nvim_get_api_info", [], 15000);
    if (Array.isArray(info)) {
      this.channelId = info[0];
      const metadata = info[1] || {};
      this.nvimVersion = metadata.version || null;
    }
    try {
      await this.rpc.request("nvim_set_client_info", [
        PLUGIN_ID,
        { major: 0, minor: 1, patch: 0 },
        "remote",
        {},
        {},
      ]);
    } catch {
      // Optional diagnostic.
    }
    if (this.channelId != null) {
      try {
        await this.rpc.request("nvim_set_var", ["morz_channel", this.channelId]);
      } catch {
        // Optional.
      }
      try {
        await this.rpc.request("nvim_exec_lua", [NEOVIM_SAFE_DEFAULT_LUA, []], 3000);
      } catch {
        // Safety mappings are best-effort.
      }
      try {
        await this.rpc.request("nvim_exec_lua", [buildEventBridgeLua(this.channelId), []], 5000);
        this.eventBridgeInstalled = true;
      } catch {
        // Older/compatible hosts: fall back to post-input polling.
        this.eventBridgeInstalled = false;
      }
      try {
        await this.rpc.request("nvim_exec_lua", [buildMotionMappingsLua(this.channelId), []], 5000);
      } catch {
        // Motion delegation is optional; gj/gk keep Neovim's behaviour.
      }
    }
    this.ready = true;
    this.emitState();
  }

  emitState() {
    this.onState?.({
      mode: this.mode,
      nvimVersion: this.nvimVersion,
      stderr: this.lastStderr,
      stream: this.rpc ? this.rpc.streamInfo() : null,
      eventBridge: this.eventBridgeInstalled,
      lastEvent: this.lastEvent,
      multiView: this.multiView,
      viewCount: this.multiView ? this.viewStates.size : 1,
      bufferCount: this.buffers.size,
      guicursorStyle: this.guicursorStyle,
      cursorStyleEnabled: this.cursorStyleEnabled,
      showcmd: this.showcmd,
      quickPick: this.hasQuickPick,
    });
  }

  onRpcError(error) {
    if (this.disposed) return;
    const code = toolErrorCode(error) || "error";
    this.record("rpc", `${code}: ${errorText(error)}`);
    if (code === "timeout" || code === "rpc_error") {
      const now = Date.now();
      this.recentErrors = this.recentErrors.filter((at) => now - at < 10000);
      this.recentErrors.push(now);
      // A few recoverable errors must not tear down a working session.
      if (this.recentErrors.length < 5) return;
    }
    if (this.ready) activeState?.onSessionError?.(error);
  }

  async clearUndo(buf) {
    try {
      const previous = await this.rpc.request("nvim_buf_get_option", [buf, "undolevels"], 3000);
      await this.rpc.request("nvim_buf_set_option", [buf, "undolevels", -1], 3000);
      await this.rpc.request("nvim_buf_set_lines", [buf, 0, 0, false, []], 3000);
      await this.rpc.request("nvim_buf_set_option", [buf, "undolevels", previous], 3000);
    } catch {
      // Undo history is best-effort; never fail the session for it.
    }
  }

  async ensureUi() {
    if (this.uiAttached) return;
    // nvim --embed only processes typeahead after a UI is attached. Use a
    // realistic size instead of 1x1: a 1x1 screen turns short messages (undo,
    // command errors) into hit-enter prompts and blocks the RPC loop.
    await this.rpc.request(
      "nvim_ui_attach",
      [120, 40, { rgb: true, ext_cmdline: true, ext_messages: true }],
      5000,
    );
    this.uiAttached = true;
  }

  syncCaretFromView() {
    const state = this.activeViewState();
    const view = this.ctx.editor.view() || (state ? state.view : null);
    if (!view) {
      this.clearVisualCaret();
      return;
    }
    if (state) state.cursor = this.cursorOffsetForNvim(view);
    this.renderVisualCaret();
  }

  async setActive(active) {
    this.active = active;
    if (active) {
      this.beginSync();
      try {
        this.syncCaretFromView();
        const initialView = this.ctx.editor.view();
        const scrollAnchor = this.captureScrollAnchor(initialView);
        if (initialView && scrollAnchor) {
          // Keep the Morz viewport stable across buffer/UI setup. Cursor events
          // during activation must not scroll to Neovim's default cursor.
          this.scrollRestore = { view: initialView, until: Date.now() + 600 };
        }
        this.syncViews();
        this.syncTabPaths();
        await this.ensureViewBuffers();
        await this.syncTarget();
        await this.refreshMode();
        this.restoreScrollAnchor(this.ctx.editor.view(), scrollAnchor);
        // Neovim emits no cursor event when entering source mode with an
        // unchanged cursor. Draw the plugin caret immediately instead of
        // waiting for CursorMoved; otherwise normal/visual mode has no caret
        // because .cm-cursor is hidden by CSS.
        this.syncCaretFromView();
        this.ctx.timers.setTimeout(() => {
          if (this.active) this.syncCaretFromView();
        }, 30);
        this.startFlashPolling();
        return;
      } finally {
        this.endSync();
      }
    }
    this.stopFlashPolling();
    this.clearFlash();
    this.clearVisualCaret();
    document.documentElement.classList.remove("morz-neovim-selection");
    this.leaveSourceMode();
  }

  beginSync() {
    this.syncCount += 1;
    this.syncReady = false;
  }

  endSync() {
    this.syncCount = Math.max(0, this.syncCount - 1);
    if (this.syncCount > 0) return;
    this.syncReady = true;
    if (this.disposed) {
      this.pendingKeys = [];
      return;
    }
    if (this.suspended) {
      this.pendingKeys = [];
      return;
    }
    const keys = this.pendingKeys;
    this.pendingKeys = [];
    for (const key of keys) this.enqueueInput(key);
  }

  leaveSourceMode() {
    if (this.disposed || !this.rpc || !this.ready) return;
    this.enqueueLeaveInsert();
  }

  startFlashPolling() {
    if (!this.settings.flashLabels || this.flashTimer != null || this.disposed) return;
    if (typeof this.ctx.timers?.setInterval !== "function") return;
    this.flashTimer = this.ctx.timers.setInterval(() => {
      this.pollFlash().catch((error) => this.onRpcError(error));
    }, 150);
  }

  stopFlashPolling() {
    if (this.flashTimer == null) return;
    try {
      this.ctx.timers.clear(this.flashTimer);
    } catch {
      // Timers may already be cleared on dispose.
    }
    this.flashTimer = null;
  }

  async discoverFlashNamespace() {
    try {
      const namespaces = await this.rpc.request("nvim_get_namespaces", [], 3000);
      let fallback = null;
      for (const [name, id] of Object.entries(namespaces || {})) {
        if (name === "flash") {
          this.flashNs = id;
          this.flashNamespaceName = name;
          return;
        }
        if (/flash/i.test(name) && !/prompt/i.test(name) && !fallback) {
          fallback = { name, id };
        }
      }
      if (fallback) {
        this.flashNs = fallback.id;
        this.flashNamespaceName = fallback.name;
      }
    } catch {
      // Optional capability; keep waiting.
    }
  }

  async pollFlash() {
    if (this.disposed || !this.active || !this.settings.flashLabels) return;
    if (!isSourceActive(this.ctx)) {
      this.clearFlash();
      return;
    }
    this.flashTick += 1;
    if (this.flashNs == null) {
      // Discover lazily: flash creates its namespace when the plugin loads.
      if (this.flashTick % 10 !== 0) return;
      await this.discoverFlashNamespace();
      if (this.flashNs == null) return;
    }
    const { view, entry } = this.activeViewEntry();
    if (!view || !entry) return;
    if (this.flashView && this.flashView !== view) this.clearFlash();
    let marks = [];
    try {
      marks = await this.rpc.request(
        "nvim_buf_get_extmarks",
        [entry.buf, this.flashNs, 0, -1, { details: true }],
        3000,
      );
    } catch (error) {
      if (toolErrorCode(error) === "timeout") return;
      throw error;
    }
    const items = flashItemsFromExtmarks(marks || [], entry.lines);
    const signature = JSON.stringify(items);
    if (signature === this.flashSignature) {
      if (items.labels.length || items.ranges.length) this.repositionFlash();
      return;
    }
    this.flashSignature = signature;
    this.flashItems = items;
    this.renderFlash(view, items);
  }

  renderFlash(view, items) {
    if (!items || (!items.labels.length && !items.ranges.length)) {
      this.clearFlash();
      return;
    }
    if (!this.flashLayer || !this.flashLayer.isConnected) {
      const layer = document.createElement("div");
      layer.className = "morz-neovim-flash-layer";
      layer.dataset.plugin = PLUGIN_ID;
      document.body.append(layer);
      this.flashLayer = layer;
    }
    this.flashView = view;
    const layer = this.flashLayer;
    layer.replaceChildren();
    const scroller = view.scrollDOM.getBoundingClientRect();
    for (const range of items.ranges) {
      const start = view.coordsAtPos(range.from);
      const end = view.coordsAtPos(Math.max(range.from, range.to - 1));
      if (!start || !end || Math.abs(start.top - end.top) > 2) continue;
      if (start.bottom < scroller.top || start.top > scroller.bottom) continue;
      const el = document.createElement("div");
      el.className = "morz-neovim-flash-range";
      el.style.cssText =
        `position:fixed;left:${start.left}px;top:${start.top}px;` +
        `width:${Math.max(2, end.right - start.left)}px;` +
        `height:${Math.max(2, start.bottom - start.top)}px;`;
      layer.append(el);
    }
    for (const label of items.labels) {
      const coords = view.coordsAtPos(label.from);
      if (!coords) continue;
      if (coords.bottom < scroller.top || coords.top > scroller.bottom) continue;
      const el = document.createElement("span");
      el.className = "morz-neovim-flash-label";
      el.textContent = label.text;
      el.style.left = `${Math.min(Math.max(2, coords.left), Math.max(2, window.innerWidth - 28))}px`;
      layer.append(el);
      // Bottom of the label sits ~3px above the character's bottom edge.
      const labelHeight = el.offsetHeight || 15;
      el.style.top = `${Math.max(2, coords.bottom - 3 - labelHeight)}px`;
    }
  }

  repositionFlash() {
    this.renderVisualCaret();
    if (!this.flashItems || !this.flashView || !this.flashLayer) return;
    if (this.flashRepositionQueued) return;
    this.flashRepositionQueued = true;
    this.ctx.timers.setTimeout(() => {
      this.flashRepositionQueued = false;
      if (this.flashItems && this.flashView && this.flashLayer) {
        this.renderFlash(this.flashView, this.flashItems);
      }
    }, 16);
  }

  clearFlash() {
    this.flashItems = null;
    this.flashSignature = "";
    if (this.flashLayer) {
      this.flashLayer.remove();
      this.flashLayer = null;
    }
    this.flashView = null;
  }

  cursorStyleForVisual() {
    const settings = this.settings || {};
    const configured = settings[CURSOR_SETTINGS[this.mode]] || "block";
    const guicursor = settings.followGuicursor ? this.guicursorStyle : null;
    if (CURSOR_STYLES.includes(guicursor)) return guicursor;
    return CURSOR_STYLES.includes(configured) ? configured : "block";
  }

  renderVisualCaret() {
    const sourceView = this.ctx.editor.view();
    const hasSelection = !!(
      sourceView &&
      sourceView.state &&
      !sourceView.state.selection.main.empty
    );
    document.documentElement.classList.toggle("morz-neovim-selection", hasSelection);
    if (this.disposed || !this.active || !isSourceActive(this.ctx)) {
      this.clearVisualCaret();
      return;
    }
    // Morz now renders its own .cm-cursor. The plugin draws this overlay for
    // normal / visual / visual-line / replace mode and hides Morz's cursor in
    // those modes (CSS), so only one caret is visible. Insert mode keeps the
    // native/CodeMirror caret and no overlay is drawn.
    if (
      this.mode !== "normal" &&
      this.mode !== "visual" &&
      this.mode !== "visual-line" &&
      this.mode !== "replace"
    ) {
      this.clearVisualCaret();
      return;
    }
    const state = this.activeViewState();
    const view = state ? state.view : this.ctx.editor.view();
    if (!view || !view.state || typeof view.coordsAtPos !== "function" || !view.scrollDOM) {
      this.clearVisualCaret();
      return;
    }
    const doc = view.state.doc || null;
    const docLength = doc ? doc.length : 0;
    const requestedOffset =
      state && typeof state.cursor === "number"
        ? state.cursor
        : view.state.selection?.main?.head ?? 0;
    // Closing the last tab can leave a stale cursor offset from the previous
    // document. coordsAtPos throws on out-of-range positions; clamp first.
    const offset = Math.max(0, Math.min(docLength, Number(requestedOffset) || 0));
    // Neovim allows the charwise visual cursor to sit on the line break, but
    // CodeMirror ends the selection at the next line start. Draw the caret on
    // that active edge instead of on the line-end cell.
    const lineBreakAtCursor =
      !!doc && offset < docLength && doc.sliceString(offset, offset + 1) === "\n";
    const selectionMain = view.state.selection?.main;
    const displayOffset = visualCaretDisplayOffset(
      this.mode,
      offset,
      selectionMain ? selectionMain.head : offset,
      lineBreakAtCursor,
    );
    const inLeftMargin = displayOffset !== offset;
    let coords = null;
    try {
      coords = view.coordsAtPos(displayOffset);
    } catch {
      coords = null;
    }
    if (!coords) {
      this.clearVisualCaret();
      return;
    }
    let scroller;
    try {
      scroller = view.scrollDOM.getBoundingClientRect();
    } catch {
      this.clearVisualCaret();
      return;
    }
    if (coords.bottom < scroller.top || coords.top > scroller.bottom) {
      this.clearVisualCaret();
      return;
    }
    let el = this.visualCaret;
    if (!el || !el.isConnected) {
      el = document.createElement("div");
      el.className = "morz-neovim-visual-caret";
      el.dataset.plugin = PLUGIN_ID;
      document.body.append(el);
      this.visualCaret = el;
    }
    el.classList.toggle("morz-neovim-caret-blink", caretShouldBlink(view));
    const caret = "var(--caret-color, var(--text-color))";
    const unitWidth = Math.max(4, view.defaultCharacterWidth || 8);
    let cellWidth = unitWidth;
    if (!inLeftMargin) {
      let measuredWidth = coords.right - coords.left;
      if (measuredWidth <= 2 && doc) {
        const neighbor = offset < doc.length ? offset + 1 : offset > 0 ? offset - 1 : offset;
        if (neighbor !== offset) {
          try {
            const other = view.coordsAtPos(neighbor);
            // coordsAtPos() returns a zero-width rect at a line end. A neighbor
            // on another visual row would turn the measurement into the
            // horizontal distance between two rows; only compare inside a row.
            if (other && Math.abs(other.top - coords.top) < 1) {
              measuredWidth = Math.max(measuredWidth, Math.abs(other.left - coords.left));
            }
          } catch {
            // Keep the fallback width.
          }
        }
      }
      cellWidth = Math.max(4, measuredWidth > 2 ? measuredWidth : unitWidth);
    }
    const cellHeight = Math.max(2, coords.bottom - coords.top);
    // A caret on a selected line break fills the blank cell left of the next
    // line's first character, with its right edge on that character's boundary.
    const cell = inLeftMargin
      ? marginCaretBox(coords.left, unitWidth)
      : { left: coords.left, width: cellWidth };
    el.textContent = "";
    el.style.background = "transparent";
    el.style.border = "none";
    el.style.mixBlendMode = "normal";
    el.style.opacity = "0.9";
    el.style.color = "";
    el.style.fontFamily = "";
    el.style.fontSize = "";
    el.style.fontWeight = "";
    el.style.fontStyle = "";
    el.style.letterSpacing = "";
    el.style.lineHeight = "";
    el.style.textAlign = "";
    el.style.whiteSpace = "";
    el.style.left = `${cell.left}px`;
    el.style.top = `${coords.top}px`;
    el.style.width = `${cell.width}px`;
    el.style.height = `${cellHeight}px`;
    const style = this.cursorStyleForVisual();
    if (style === "block-outline") {
      el.style.border = `2px solid ${caret}`;
    } else if (style === "half-block") {
      el.style.top = `${coords.top + cellHeight / 2}px`;
      el.style.height = `${cellHeight / 2}px`;
      el.style.background = caret;
    } else if (style === "block") {
      // Keep the caret color as the block fill and repaint the character in the
      // editor background color, so the glyph stays readable like a terminal
      // block cursor instead of being covered by an opaque rectangle.
      el.style.background = caret;
      el.style.opacity = "1";
      const glyph = firstGrapheme(
        doc.sliceString(offset, Math.min(doc.length, offset + 32)),
      );
      if (glyph && !inLeftMargin) {
        try {
          const at = view.domAtPos(offset);
          const parent = at.node.nodeType === 3 ? at.node.parentElement : at.node;
          if (parent && parent.nodeType === 1) {
            const computed = getComputedStyle(parent);
            const background = computed.backgroundColor;
            el.style.fontFamily = computed.fontFamily;
            el.style.fontSize = computed.fontSize;
            el.style.fontWeight = computed.fontWeight;
            el.style.fontStyle = computed.fontStyle;
            el.style.letterSpacing = computed.letterSpacing;
            el.style.lineHeight = `${cellHeight}px`;
            el.style.textAlign = "left";
            el.style.whiteSpace = "pre";
            el.style.color =
              background && background !== "rgba(0, 0, 0, 0)"
                ? background
                : "var(--bg-color, #fff)";
            el.textContent = glyph;
          }
        } catch {
          // Keep the solid block when the DOM position cannot be resolved.
        }
      }
    } else if (style.startsWith("underline")) {
      const thickness = style === "underline-thin" ? 2 : style === "underline-thick" ? 5 : 3;
      el.style.top = `${coords.bottom - thickness}px`;
      el.style.height = `${thickness}px`;
      el.style.background = caret;
    } else if (style.startsWith("horizontal")) {
      const thickness = style === "horizontal-thin" ? 2 : style === "horizontal-thick" ? 4 : 3;
      el.style.top = `${coords.top + (cellHeight - thickness) / 2}px`;
      el.style.height = `${thickness}px`;
      el.style.background = caret;
    } else {
      const thickness = style === "bar-thin" ? 1 : style === "bar-thick" ? 4 : 2;
      const barWidth = Math.min(thickness, cell.width);
      el.style.width = `${barWidth}px`;
      if (inLeftMargin) el.style.left = `${cell.left + cell.width - barWidth}px`;
      el.style.background = caret;
    }
  }

  clearVisualCaret() {
    if (!this.visualCaret) return;
    this.visualCaret.remove();
    this.visualCaret = null;
  }

  refreshCaretBlink() {
    if (!this.visualCaret) return;
    const state = this.activeViewState();
    const view = state ? state.view : this.ctx.editor.view();
    this.visualCaret.classList.toggle(
      "morz-neovim-caret-blink",
      caretShouldBlink(view),
    );
  }

  async ensureViewBuffers() {
    if (!this.multiView) return;
    for (const state of this.viewStates.values()) {
      if (state.mode !== "source") continue;
      try {
        await this.ensureBuffer(
          state.path,
          state.view.state.doc.toString(),
          this.buffers.has(state.path),
        );
      } catch (error) {
        this.onRpcError(error);
        return;
      }
    }
  }

  syncViews() {
    if (!this.multiView || this.disposed) return [];
    let list = [];
    try {
      list = this.ctx.editor.visibleViews() || [];
    } catch {
      return [];
    }
    const seen = new Set();
    for (const item of list) {
      if (!item || !item.view || !item.id) continue;
      const id = String(item.id);
      seen.add(id);
      let state = this.viewStates.get(id);
      if (!state) {
        state = { id, cursor: item.view.state.selection.main.head || 0 };
        this.viewStates.set(id, state);
        this.viewIds.set(item.view, id);
      }
      state.view = item.view;
      state.path = this.resolvePath(typeof item.path === "string" ? item.path : "");
      state.mode = item.mode || "unknown";
      state.focused = !!item.focused;
      state.paneId = item.paneId || "";
      const head = item.view.state.selection.main.head;
      if (typeof head === "number") state.cursor = head;
      if (item.focused) {
        this.activeViewId = id;
        this.currentPath = this.resolvePath(state.path);
      }
    }
    for (const id of [...this.viewStates.keys()]) {
      if (!seen.has(id)) this.viewStates.delete(id);
    }
    if (this.activeViewId && !this.viewStates.has(this.activeViewId)) this.activeViewId = null;
    return list;
  }

  viewsForPath(path) {
    const result = [];
    for (const state of this.viewStates.values()) {
      if (this.resolvePath(state.path) === path && state.view) result.push(state);
    }
    return result;
  }

  activeViewState() {
    if (this.multiView) {
      if (this.activeViewId) {
        const state = this.viewStates.get(this.activeViewId);
        if (state) return state;
      }
      for (const state of this.viewStates.values()) {
        if (state.focused) return state;
      }
    }
    return null;
  }

  activeViewEntry() {
    const state = this.activeViewState();
    if (state) {
      const path = this.resolvePath(state.path);
      return { view: state.view, entry: this.buffers.get(path), path };
    }
    const view = this.ctx.editor.view();
    const path = this.resolvePath(this.ctx.active.path() || "");
    return { view, entry: this.buffers.get(path), path };
  }

  handleViewsChange(change) {
    if (!this.multiView || this.disposed || !change) return;
    switch (change.type) {
      case "added":
        this.addView(change.view);
        break;
      case "removed": {
        const id = String(change.viewId || "");
        this.viewStates.delete(id);
        if (this.activeViewId === id) this.activeViewId = null;
        break;
      }
      case "focused":
        this.focusViewById(String(change.viewId || ""));
        break;
      case "mode": {
        const state = this.viewStates.get(String(change.viewId || ""));
        if (state) this.setViewModeById(state, change.mode);
        break;
      }
      default:
        return;
    }
    this.emitState();
  }

  addView(item) {
    if (!item || !item.view || !item.id) return;
    const id = String(item.id);
    const state = {
      id,
      view: item.view,
      path: this.resolvePath(typeof item.path === "string" ? item.path : ""),
      mode: item.mode || "unknown",
      focused: !!item.focused,
      paneId: item.paneId || "",
      cursor: item.view.state.selection.main.head || 0,
    };
    this.viewStates.set(id, state);
    this.viewIds.set(item.view, id);
    if (state.focused) this.focusViewById(id);
    if (this.active) {
      this.ensureBuffer(state.path, state.view.state.doc.toString(), true).catch((error) =>
        this.onRpcError(error),
      );
    }
  }

  focusViewById(id) {
    const state = this.viewStates.get(id);
    if (!state) return;
    this.activeViewId = id;
    this.currentPath = this.resolvePath(state.path);
    state.focused = true;
    for (const other of this.viewStates.values()) other.focused = other.id === id;
    const shouldBeActive = state.mode === "source" && !isReading(this.ctx);
    if (shouldBeActive !== this.active) {
      this.setActive(shouldBeActive).catch((error) => this.onRpcError(error));
    } else if (shouldBeActive) {
      this.syncTarget().catch((error) => this.onRpcError(error));
    }
  }

  setViewModeById(state, mode) {
    state.mode = mode || "unknown";
    if (state.id !== this.activeViewId) return;
    const shouldBeActive = state.mode === "source" && !isReading(this.ctx);
    if (shouldBeActive === this.active) return;
    this.setActive(shouldBeActive).catch((error) => this.onRpcError(error));
  }

  async pruneBuffers() {
    if (this.disposed || !this.rpc || this.rpc.closed) return;
    let tabs = [];
    try {
      tabs = this.ctx.tabs.list() || [];
    } catch {
      return;
    }
    const open = new Set();
    for (const tab of tabs) {
      if (!tab.path) continue;
      open.add(tab.path);
      const alias = this.resolvePath(tab.path);
      if (alias) open.add(alias);
    }
    for (const [path, entry] of this.buffers) {
      if (!path || open.has(path)) continue;
      if (path === this.currentPath || path === this.resolvePath(this.currentPath)) continue;
      const stillVisible = [...this.viewStates.values()].some(
        (state) => this.resolvePath(state.path) === path,
      );
      if (stillVisible) continue;
      this.buffers.delete(path);
      this.byId.delete(entry.id);
      try {
        await this.rpc.request("nvim_buf_delete", [entry.buf, { force: true }], 2000);
      } catch {
        // Best-effort cleanup; Neovim may already be gone.
      }
    }
  }

  syncTarget() {
    this.beginSync();
    const run = () => this.syncTargetOnce();
    this.writeQueue = this.writeQueue.then(run, run).then(
      (value) => {
        this.endSync();
        return value;
      },
      (error) => {
        this.endSync();
        throw error;
      },
    );
    this.inputQueue = this.writeQueue;
    this.changeQueue = this.writeQueue;
    this.targetQueue = this.writeQueue;
    return this.targetQueue;
  }

  async syncTargetOnce() {
    if (!this.active || this.disposed) return;
    if (this.multiView) this.syncViews();
    this.syncTabPaths();
    const state = this.activeViewState();
    const view = state ? state.view : this.ctx.editor.view();
    if (!view) return;
    const path = state ? state.path : this.ctx.active.path() || "";
    const text = view.state.doc.toString();
    // Capture the Morz caret before switching Neovim's current buffer. The
    // BufEnter/CursorMoved events from the switch would otherwise move the
    // CodeMirror selection to Neovim's default cursor before we can push it.
    const cursorHead = this.cursorOffsetForNvim(view);
    const entry = await this.ensureBuffer(path, text);
    let pulled = false;
    const nvimText = entry.lines.join("\n");
    if (view.state.doc.toString() !== nvimText) {
      this.applyTextToViews(path, nvimText);
      entry.syncedText = nvimText;
      pulled = true;
    }
    await this.rpc.request("nvim_set_current_buf", [entry.buf]);
    // Attach the UI before positioning the cursor. On first activation
    // nvim_ui_attach() performs an initial screen setup that can move the
    // cursor back to 1,0 after a prior nvim_win_set_cursor().
    await this.ensureUi();
    if (pulled) await this.syncCursorFromNvim();
    else await this.setCursorToNvim(view, entry, cursorHead);
    if (this.currentPath && this.currentPath !== path) {
      this.clearFlash();
      this.clearVisualCaret();
    }
    this.currentPath = path;
    await this.refreshMode();
    this.emitState();
  }

  applyTextToViews(path, text) {
    const targets = this.multiView ? this.viewsForPath(path) : [];
    if (!targets.length) {
      const view = this.ctx.editor.view();
      if (view && (this.ctx.active.path() || "") === path) targets.push({ view });
    }
    this.applyingEditorChange = true;
    try {
      for (const target of targets) {
        const view = target.view;
        if (!view) continue;
        const doc = view.state.doc;
        if (doc.toString() === text) continue;
        const head = Math.min(view.state.selection.main.head, text.length);
        view.dispatch({
          changes: { from: 0, to: doc.length, insert: text },
          selection: { anchor: head },
        });
      }
    } finally {
      this.applyingEditorChange = false;
    }
  }

  async ensureBuffer(path, text, createOnly = false) {
    path = this.resolvePath(path);
    const lines = splitLines(text);
    let entry = this.buffers.get(path);
    if (!entry) {
      const buf = await this.rpc.request("nvim_create_buf", [true, false]);
      entry = { buf, id: buf.id, path, lines, textLength: text.length, syncedText: text, primed: false, expected: [], pendingEchoes: [], lastTick: 0, localTick: 0 };
      this.buffers.set(path, entry);
      this.byId.set(buf.id, entry);
      await this.rpc.request("nvim_buf_set_lines", [buf, 0, -1, false, lines]);
      await this.clearUndo(buf);
      await this.rpc.request("nvim_buf_attach", [buf, true, {}]);
    } else if (!createOnly && entry.lines.join("\n") !== text) {
      const nvimText = entry.lines.join("\n");
      const base = typeof entry.syncedText === "string" ? entry.syncedText : nvimText;
      const nvimChanged = nvimText !== base;
      const morzChanged = text !== base;
      if (morzChanged && !nvimChanged) {
        entry.expected.push({ first: 0, last: entry.lines.length, data: lines, lines });
        await this.rpc.request("nvim_buf_set_lines", [entry.buf, 0, -1, false, lines]);
        entry.lines = lines;
        entry.textLength = text.length;
        entry.syncedText = text;
      } else if (nvimChanged && morzChanged && !entry.morzConflictNotified) {
        entry.morzConflictNotified = true;
        this.notifyText(
          tr(
            this.ctx,
            "notice.textConflict",
            "Both Morz and Neovim changed; Neovim wins for this document.",
            "Morz 与 Neovim 都发生了改动；本文档以 Neovim 为准。",
          ),
          "warning",
        );
      }
    }
    return entry;
  }

  cursorOffsetForNvim(view) {
    const selection = view.state.selection.main;
    let head = selection.head;
    if (this.mode === "visual" && head > selection.anchor) {
      // visualSelectionOffsets() maps Vim's inclusive charwise selection to a
      // half-open CodeMirror range. When the caret is on the right side, the CM
      // head is one character past the Vim cursor; step back one code point
      // before writing it back, otherwise focus sync moves Neovim right by one.
      head = previousCodePointOffset(view.state.doc, head);
    } else if (this.mode === "visual-line" && head > selection.anchor) {
      // Linewise CM head is the start of the line after the selection; Vim's
      // cursor belongs to the last selected line.
      const doc = view.state.doc;
      head = doc.lineAt(Math.max(0, head - 1)).from;
    }
    return head;
  }

  async setCursorToNvim(view, entry, offset = null) {
    if (!entry) return;
    const head = offset == null ? this.cursorOffsetForNvim(view) : offset;
    const [line, byteColumn] = offsetToLineByte(view.state.doc.toString(), head);
    try {
      await this.rpc.request("nvim_win_set_cursor", [0, [line + 1, byteColumn]]);
    } catch (error) {
      if (toolErrorCode(error) === "timeout") return;
      throw error;
    }
  }

  handleKeydown(view, event) {
    if (!this.active || this.disposed) return false;
    if (activeState?.recording) return false;
    if (view !== this.ctx.editor.view()) return false;
    if (!isSourceActive(this.ctx)) return false;
    if (!editorHasFocus(view)) return false;
    if (this.composing || view.composing || event.isComposing || event.defaultPrevented) return false;
    if (MODIFIER_KEYS.has(event.key)) return false;
    if (this.suspended) return !this.hostOwnsShortcut(event);

    if (isConflictingShortcut(activeState, event, this.rawMode, this.mode)) {
      this.notifyShortcutConflict(event);
      return true;
    }

    if (isWhitelistedShortcut(activeState, event, this.rawMode, this.mode)) {
      const key = nvimKey(event);
      if (!key) return false;
      if (this.cmdlineArmed) this.cmdlineBuffer = null;
      this.sendKey(key);
      return true;
    }

    if (this.hostOwnsShortcut(event)) return false;

    if (isBlacklistedShortcut(activeState, event, this.rawMode, this.mode)) {
      // Insert mode lets Morz/CodeMirror/WebView handle the key; elsewhere a
      // blacklisted key must be swallowed to keep normal/visual input from
      // entering the document.
      return this.mode !== "insert";
    }

    if (!this.useCmdlinePalette() && this.cmdlineArmed) {
      if (event.key === "Enter") {
        event.preventDefault();
        this.finishCmdline();
        return true;
      }
      if (
        event.key === "Escape" ||
        (event.ctrlKey && (event.key === "[" || event.key.toLowerCase() === "c"))
      ) {
        this.cmdlineArmed = false;
        this.cmdlineBuffer = "";
        // Fall through and send the cancel key to Neovim.
      } else if (event.key === "Backspace") {
        if (typeof this.cmdlineBuffer === "string") {
          this.cmdlineBuffer = this.cmdlineBuffer.slice(0, -1);
        }
      } else if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        if (typeof this.cmdlineBuffer === "string") {
          this.cmdlineBuffer += event.key;
          if (this.cmdlineBuffer.length > 200) this.cmdlineBuffer = null;
        }
      } else {
        // Arrows, paste, completion, etc. make the tracked text unreliable.
        this.cmdlineBuffer = null;
      }
    }

    if (this.mode === "insert") {
      if (
        event.key === "Escape" ||
        (event.ctrlKey && (event.key === "[" || event.key.toLowerCase() === "c"))
      ) {
        // Flush text, sync the redo buffer, then leave insert.
        this.enqueueLeaveInsert();
        return true;
      }
      if (this.settings.neovimOwnsInsertKeys) {
        const key = nvimKey(event);
        if (!key) return false;
        this.sendKey(key);
        return true;
      }
      return false;
    }

    const key = nvimKey(event);
    if (!key) return false;
    if (
      !this.useCmdlinePalette() &&
      this.mode === "normal" &&
      key === ":" &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      this.cmdlineArmed = true;
      this.cmdlineBuffer = "";
    }
    if (
      INSERT_ENTER_KEYS.has(key) ||
      key === "c" ||
      key === "C" ||
      key === "s" ||
      key === "S"
    ) {
      this.beginInsertTracking();
    }
    if (INSERT_ENTER_KEYS.has(key)) this.insertEnterKey = key;
    this.sendKey(key);
    return true;
  }

  sendKey(key) {
    if (!key || this.suspended) return;
    if (!this.syncReady) {
      this.pendingKeys.push(key);
      return;
    }
    this.enqueueInput(key);
  }

  notifyShortcutConflict(event) {
    const descriptor = descriptorFromEvent(event);
    if (!descriptor) return;
    const id = descriptorId(descriptor);
    if (this.conflictNotified.has(id)) return;
    this.conflictNotified.add(id);
    const notation = descriptorNotation(descriptor);
    this.record("shortcut", `conflict: ${notation} is both whitelisted and blacklisted`);
    this.notifyText(
      tr(
        this.ctx,
        "notice.shortcutConflict",
        `Shortcut conflict: ${notation} is in both lists; the key is disabled.`,
        `快捷键冲突：${notation} 同时出现在黑白名单中，该键已禁用。`,
      ),
      "warning",
    );
  }

  finishCmdline() {
    const result = classifyCmdline(this.cmdlineBuffer);
    this.cmdlineArmed = false;
    this.cmdlineBuffer = "";
    if (result.kind === "save" || result.kind === "save-close") {
      this.enqueueInput("<Esc>");
      this.saveDocument(result.kind === "save-close").catch((error) => this.onRpcError(error));
      return;
    }
    if (result.kind === "save-as" || result.kind === "save-as-close") {
      this.enqueueInput("<Esc>");
      if (!result.target) {
        this.notify(
          "notice.saveAsPath",
          "Save As needs a path: :saveas notes/file.md",
          "另存为需要路径：:saveas notes/file.md",
        );
        return;
      }
      this.saveDocumentAs(result.target, result.kind === "save-as-close").catch((error) =>
        this.onRpcError(error),
      );
      return;
    }
    if (result.kind === "close" || result.kind === "quit-app") {
      this.enqueueInput("<Esc>");
      this.closeDocument(result.kind === "close").catch((error) => this.onRpcError(error));
      return;
    }
    this.enqueueInput("<CR>");
  }

  hostOwnsShortcut(event) {
    if (event && event.defaultPrevented) return true;
    // The host is the only source of truth for its own bindings (v1.19+).
    return this.ctx.ui.matchesShortcut(event) === true;
  }

  useCmdlinePalette() {
    return this.hasQuickPick && this.settings.cmdlinePalette !== false;
  }

  openCmdlinePalette(initialQuery = "", keepRange = false, neovimText = initialQuery) {
    if (!this.useCmdlinePalette() || this.disposed) return;
    if (!keepRange) this.pendingRange = null;
    if (this.palette) {
      try {
        this.palette.close();
      } catch {
        // The host may already have closed it.
      }
      this.palette = null;
    }
    this.cmdlineOwned = true;
    this.lastSyncedText = String(neovimText ?? initialQuery ?? "");
    this.paletteItemsStarted = false;
    this.pendingRegisterKey = false;
    this.paletteView = this.ctx.editor.view();
    try {
      this.palette = this.ctx.ui.quickPick({
        placeholder: ":",
        initialQuery: String(initialQuery || ""),
        emptyText: tr(
          this.ctx,
          "cmdline.empty",
          "Type a command and press Enter",
          "输入命令后回车执行",
        ),
        items: (query, context) => this.cmdlineItems(query, context),
        onPick: (item, query, context) => {
          const handle = this.palette;
          let raw = context && typeof context.rawQuery === "string" ? context.rawQuery : null;
          if (raw == null && handle && typeof handle.getRawValue === "function") {
            try {
              raw = handle.getRawValue();
            } catch {
              // Fall back to the callback query.
            }
          }
          this.palette = null;
          this.handlePalettePick(item, raw == null ? query : raw).catch((error) =>
            this.onRpcError(error),
          );
        },
        onKeydown: (event) => this.handlePaletteKeydown(event),
        onCancel: () => {
          this.palette = null;
          this.pendingRange = null;
          this.pendingRegisterKey = false;
          if (this.cmdlineOwned) {
            this.cmdlineOwned = false;
            this.lastSyncedText = "";
            this.enqueueInput("<Esc>");
          }
          this.refocusEditor();
        },
      });
    } catch (error) {
      this.palette = null;
      this.cmdlineOwned = false;
      this.lastSyncedText = "";
      this.record("palette", errorText(error));
      this.notifyText(errorText(error), "error");
    }
  }

  handlePaletteKeydown(event) {
    if (!event || event.isComposing || this.disposed) return false;
    if (this.pendingRegisterKey) {
      this.pendingRegisterKey = false;
      if (event.key === "Escape") return true;
      const key = nvimKey(event);
      if (key) this.enqueueInput(`<C-r>${key}`);
      return true;
    }
    if (!event.ctrlKey || event.altKey || event.metaKey) {
      if (event.key === "Tab") {
        this.enqueueInput(event.shiftKey ? "<S-Tab>" : "<Tab>");
        return true;
      }
      return false;
    }
    const key = String(event.key || "").toLowerCase();
    if (key === "f") {
      // Ctrl+F is handled by Neovim itself: it opens the native command-line
      // window. Close the Morz palette without cancelling the Neovim cmdline,
      // then forward the real <C-f>.
      this.cmdlineOwned = false;
      this.lastSyncedText = "";
      this.paletteItemsStarted = false;
      if (this.palette) {
        const handle = this.palette;
        this.palette = null;
        try {
          handle.close();
        } catch {
          // ignore
        }
      }
      this.enqueueInput("<C-f>");
      return true;
    }
    if (key === "c") {
      this.cmdlineOwned = false;
      this.lastSyncedText = "";
      this.paletteItemsStarted = false;
      if (this.palette) {
        const handle = this.palette;
        this.palette = null;
        try {
          handle.close();
        } catch {
          // ignore
        }
      }
      this.enqueueInput("<C-c>");
      this.refocusEditor();
      return true;
    }
    if (key === "r") {
      this.pendingRegisterKey = true;
      return true;
    }
    if (["w", "u", "a", "e", "b", "h", "k", "l", "n", "p", "t", "d", "y"].includes(key)) {
      const nvim = nvimKey(event);
      if (nvim) this.enqueueInput(nvim);
      return true;
    }
    return false;
  }

  useNativeCmdwin() {
    return this.hasEmbeddedEditor && this.hasFloating;
  }

  async openCmdwinMirror(kind, buf) {
    if (this.disposed || !this.useNativeCmdwin() || !this.rpc || this.rpc.closed) return;
    if (this.cmdwin) {
      const sameKind = this.cmdwin.kind === (kind === "/" ? "/" : ":");
      if (this.cmdwin.buf === buf && sameKind) return;
      this.closeCmdwinMirror({ refocus: false, cancelNative: false });
    }
    if (this.cmdwinOpening) return;
    this.cmdwinOpening = true;
    const state = {
      kind: kind === "/" ? "/" : ":",
      buf,
      lines: [],
      mode: "normal",
      cursor: null,
      primed: false,
      pending: null,
      editor: null,
      floating: null,
      host: null,
      busy: false,
    };
    this.cmdwin = state;
    const host = document.createElement("div");
    host.className = "morz-neovim-cmdwin";
    state.host = host;
    try {
      let lines = [];
      try {
        const result = await this.rpc.request("nvim_buf_get_lines", [buf, 0, -1, false], 3000);
        if (Array.isArray(result)) lines = result.map((line) => String(line));
      } catch (error) {
        this.record("cmdwin", `read: ${errorText(error)}`);
      }
      if (this.cmdwin !== state || this.disposed) return;
      state.lines = lines;
      const doc = lines.join("\n");
      const ensureEditor = () => {
        if (state.editor) return state.editor;
        state.editor = this.ctx.editor.create({
          parent: host,
          doc,
          editable: true,
          variant: "inline",
          mode: "source",
          onKeydown: (event) => this.handleCmdwinKeydown(event),
        });
        return state.editor;
      };
      state.floating = this.ctx.ui.floating({
        id: "morz-neovim-cmdwin",
        title:
          state.kind === "/"
            ? tr(this.ctx, "cmdwin.search", "Search history", "搜索历史")
            : tr(this.ctx, "cmdwin.command", "Command history", "命令历史"),
        scope: "editor",
        render: () => {
          ensureEditor();
          return host;
        },
        onToggle: (visible) => {
          if (!visible) this.closeCmdwinMirror({ cancelNative: true, refocus: true });
        },
      });
      state.floating.show();
      try {
        await this.rpc.request("nvim_buf_attach", [buf, true, {}], 3000);
      } catch (error) {
        this.record("cmdwin", `attach: ${errorText(error)}`);
      }
      if (this.cmdwin !== state || this.disposed) return;
      try {
        const cursor = await this.rpc.request("nvim_win_get_cursor", [0], 2000);
        if (Array.isArray(cursor)) {
          state.cursor = { row: cursor[0], column: cursor[1], visual: null };
        }
      } catch {
        // Best effort; CursorMoved will update it.
      }
      try {
        const mode = await this.rpc.request("nvim_get_mode", [], 2000);
        if (mode && typeof mode.mode === "string") state.mode = mapNvimMode(mode.mode);
      } catch {
        // Best effort.
      }
      this.applyCmdwinCursor(state);
      this.ctx.timers.setTimeout(() => {
        if (this.cmdwin !== state) return;
        try {
          state.editor?.focus?.();
        } catch {
          // Focus is best-effort.
        }
      }, 30);
    } catch (error) {
      if (this.cmdwin === state) this.cmdwin = null;
      try {
        state.editor?.destroy?.();
      } catch {
        // ignore
      }
      try {
        state.floating?.destroy?.();
      } catch {
        // ignore
      }
      this.record("cmdwin", errorText(error));
      this.notifyText(errorText(error), "error");
    } finally {
      this.cmdwinOpening = false;
    }
  }

  updateCmdwinDoc(state) {
    if (!state || this.cmdwin !== state || !state.editor) return;
    const text = state.lines.join("\n");
    try {
      if (state.editor.getValue() !== text) state.editor.setValue(text);
    } catch {
      // The embedded editor may be closing.
    }
    this.applyCmdwinCursor(state);
  }

  applyCmdwinCursor(state) {
    if (!state || this.cmdwin !== state || !state.editor || !state.cursor) return;
    const lines = state.lines;
    if (!lines.length) return;
    const row = Math.max(1, Number(state.cursor.row) || 1);
    const lineIndex = Math.min(row - 1, Math.max(0, lines.length - 1));
    const column = Math.max(0, Number(state.cursor.column) || 0);
    const head = lineByteToOffset(lines, lineIndex, column);
    let from = head;
    let to = head;
    if (
      state.cursor.visual &&
      (state.mode === "visual" || state.mode === "visual-line")
    ) {
      const selection = visualSelectionOffsets(
        lines,
        state.mode,
        lineIndex,
        column,
        state.cursor.visual,
      );
      from = Math.min(selection.anchor, selection.head);
      to = Math.max(selection.anchor, selection.head);
    }
    try {
      state.editor.setSelection(from, to);
    } catch {
      // Selection is best-effort while the editor is being replaced.
    }
  }

  handleCmdwinLinesEvent(params) {
    const state = this.cmdwin;
    if (!state) return;
    const [, , firstline, lastline, linedata, more] = params || [];
    let pending = state.pending;
    if (!pending) {
      pending = { first: firstline, last: lastline, data: [] };
      state.pending = pending;
    }
    if (Array.isArray(linedata)) pending.data.push(...linedata);
    if (lastline >= 0) pending.last = lastline;
    if (more) return;
    state.pending = null;
    const oldLines = state.lines;
    const first = Math.max(0, pending.first);
    const last = pending.last < 0 ? oldLines.length : Math.max(first, pending.last);
    const nextLines = oldLines.slice(0, first).concat(pending.data, oldLines.slice(last));
    if (!state.primed) {
      state.primed = true;
      state.lines = pending.data.slice();
    } else {
      state.lines = nextLines;
    }
    this.updateCmdwinDoc(state);
  }

  handleCmdwinKeydown(event) {
    const state = this.cmdwin;
    if (!event || !state || this.disposed) return false;
    if (event.altKey && (event.key === "F4" || event.code === "F4")) return false;
    if (event.isComposing) return false;
    if (state.busy) {
      event.preventDefault();
      return true;
    }
    const key = String(event.key || "");
    if (
      key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      this.commitCmdwinMirror().catch((error) => this.onRpcError(error));
      return true;
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "c") {
      event.preventDefault();
      this.feedCmdwinKeys("<C-c><C-c>").catch((error) => this.onRpcError(error));
      return true;
    }
    if (
      state.mode === "normal" &&
      (key === ":" || key === "/") &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      this.notify(
        "notice.cmdwinNested",
        "Opening another command line inside the command window is not supported; press Ctrl+C to close.",
        "命令窗口内暂不支持再打开命令行；按 Ctrl+C 关闭。",
      );
      return true;
    }
    const nvim = nvimKey(event);
    if (!nvim) return false;
    event.preventDefault();
    this.enqueueInput(nvim);
    return true;
  }

  async feedCmdwinKeys(keys, mode = "n") {
    const lua = `
local keys, feedmode = ...
vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(keys, true, false, true), feedmode, false)
return true
`;
    await this.rpc.request("nvim_exec_lua", [lua, [String(keys), String(mode)]], 2000);
  }

  async commitCmdwinMirror() {
    const state = this.cmdwin;
    if (!state || state.busy || this.disposed) return;
    state.busy = true;
    try {
      // Make sure every key before Enter has reached Neovim before reading the
      // current cmdwin line. Otherwise the line could be one keystroke stale.
      await this.inputQueue;
      if (this.cmdwin !== state) return;
      if (state.kind === "/") {
        // A search history line is not a host command; let Neovim execute it.
        await this.feedCmdwinKeys("<CR>");
        return;
      }
      let line = "";
      try {
        const cursor = await this.rpc.request("nvim_win_get_cursor", [0], 2000);
        if (Array.isArray(cursor)) {
          const lines = await this.rpc.request(
            "nvim_buf_get_lines",
            [state.buf, cursor[0] - 1, cursor[0], false],
            2000,
          );
          if (Array.isArray(lines)) line = String(lines[0] ?? "");
        }
      } catch (error) {
        this.record("cmdwin", `line: ${errorText(error)}`);
      }
      const host = classifyHostCommand(line);
      if (host.kind !== "other") {
        this.rpc
          .request("nvim_call_function", ["histadd", [":", line]], 1000)
          .catch(() => {});
        await this.feedCmdwinKeys("<C-c><C-c>");
        this.closeCmdwinMirror({ refocus: true, cancelNative: false });
        await this.handleHostCommand(host);
        return;
      }
      // Ordinary Ex command: Neovim executes the cmdwin line and closes the
      // native command-line window itself.
      await this.feedCmdwinKeys("<CR>");
    } finally {
      if (state) state.busy = false;
    }
  }

  closeCmdwinMirror(options = {}) {
    const state = this.cmdwin;
    if (!state) return;
    this.cmdwin = null;
    this.cmdwinOpening = false;
    if (options.cancelNative) {
      this.feedCmdwinKeys("<C-c><C-c>").catch(() => {});
    }
    if (this.rpc && !this.rpc.closed && state.buf != null) {
      this.rpc.request("nvim_buf_detach", [state.buf], 1000).catch(() => {});
    }
    try {
      state.editor?.destroy?.();
    } catch {
      // ignore
    }
    try {
      state.floating?.destroy?.();
    } catch {
      // ignore
    }
    if (options.refocus !== false && !this.disposed) {
      this.ctx.timers.setTimeout(() => {
        if (this.disposed) return;
        this.inputQueue
          .then(() => {
            if (this.disposed) return;
            return this.refreshMode();
          })
          .then(() => {
            if (this.disposed) return;
            return this.syncTarget();
          })
          .then(() => this.refocusEditor())
          .catch((error) => this.onRpcError(error));
      }, 20);
    }
  }

  syncCmdlineText(text) {
    if (!this.cmdlineOwned) return;
    const value = String(text ?? "");
    if (value === this.lastSyncedText) return;
    this.lastSyncedText = value;
    this.enqueueInput(`<C-u>${escapeNvimInputText(value)}`);
  }

  cancelCmdline() {
    if (!this.cmdlineOwned) return;
    this.cmdlineOwned = false;
    this.lastSyncedText = "";
    this.enqueueInput("<C-c>");
  }

  submitCmdline(text) {
    const value = String(text ?? "");
    this.lastSyncedText = value;
    this.enqueueInput(`<C-u>${escapeNvimInputText(value)}`);
    this.enqueueInput("<CR>");
  }

  async cmdlineItems(rawQuery, context) {
    const q =
      context && typeof context.rawQuery === "string"
        ? context.rawQuery
        : String(rawQuery ?? "");
    if (this.cmdlineOwned) {
      if (!this.paletteItemsStarted) {
        this.paletteItemsStarted = true;
        this.lastSyncedText = q;
      } else if (q !== this.lastSyncedText) {
        this.syncCmdlineText(q);
      }
    }
    const items = [
      {
        label: q || ":",
        detail: tr(this.ctx, "cmdline.run", "run", "执行"),
        value: { run: true, raw: q },
      },
    ];
    if (this.settings.cmdlineCompletion !== false) {
      let names = [];
      try {
        names = await this.getCompletion(q);
      } catch (error) {
        this.record("complete", errorText(error));
      }
      const seen = new Set([q]);
      for (const name of names) {
        if (typeof name !== "string" || !name) continue;
        const full = stitchCompletion(q, name);
        if (!full || full === q || seen.has(full)) continue;
        seen.add(full);
        items.push({
          label: full,
          detail: tr(this.ctx, "cmdline.completion", "completion", "补全"),
          value: { complete: true },
        });
        if (items.length >= 200) break;
      }
    }
    return items;
  }

  async getCompletion(query) {
    if (!this.rpc || this.rpc.closed) return [];
    const result = await this.rpc.request(
      "nvim_call_function",
      ["getcompletion", [String(query ?? ""), "cmdline"]],
      5000,
    );
    return Array.isArray(result) ? result : [];
  }

  async handlePalettePick(item, query) {
    const value = item && item.value ? item.value : {};
    if (value.complete) {
      const next = String(item.label || "");
      this.syncCmdlineText(next);
      this.openCmdlinePalette(next, true, next);
      return;
    }
    const line = String(value.raw ?? query ?? "");
    try {
      await this.runCommand(line);
    } finally {
      this.pendingRange = null;
      this.refocusEditor();
    }
  }

  refocusEditor() {
    const view = this.paletteView || this.ctx.editor.view();
    this.paletteView = null;
    if (!view || typeof view.focus !== "function") return;
    try {
      view.focus();
    } catch {
      // Best effort; the host owns focus.
    }
  }

  applyVisualRange(line) {
    const range = this.pendingRange;
    if (!range) return line;
    const value = String(line ?? "");
    const trimmed = value.trimStart();
    if (!trimmed || /^[%$'.0-9,;+\-]/.test(trimmed)) return line;
    const command = trimmed.split(/\s+/)[0];
    if (!RANGE_COMMANDS.has(command)) return line;
    return `${range.from},${range.to}${value}`;
  }

  captureVisualRange() {
    if (this.mode !== "visual" && this.mode !== "visual-line") return null;
    const view = this.ctx.editor.view();
    if (!view) return null;
    const selection = view.state.selection.main;
    if (selection.empty) return null;
    const from = view.state.doc.lineAt(selection.from).number;
    const to = view.state.doc.lineAt(selection.to).number;
    return { from: Math.min(from, to), to: Math.max(from, to) };
  }

  async runCommand(line) {
    const raw = String(line ?? "").trim();
    if (!raw) {
      this.submitCmdline("");
      return;
    }
    const host = classifyHostCommand(raw);
    if (host.kind !== "other") {
      this.cancelCmdline();
      await this.handleHostCommand(host);
      return;
    }
    const command = this.applyVisualRange(raw);
    this.record("ex", command);
    this.cmdlineHistory.push(raw);
    if (this.cmdlineHistory.length > 50) this.cmdlineHistory.shift();
    // Keep Neovim's cmdline as the execution engine; flush the final text (the
    // items() callback is debounced) and submit it in the same input queue.
    this.submitCmdline(command);
  }

  async handleHostCommand(result) {
    switch (result.kind) {
      case "save":
        await this.saveDocument(false);
        break;
      case "save-close":
        if (await this.saveDocument(false)) await this.closeDocument(true);
        break;
      case "close":
        await this.closeDocument(true);
        break;
      case "force-close":
        this.notify(
          "notice.forceClose",
          "Force close is not supported; use :q so Morz can confirm unsaved changes.",
          "不支持强制关闭；请用 :q 让 Morz 处理未保存内容。",
        );
        break;
      case "quit-all":
        this.notify(
          "notice.quitAll",
          "Closing every tab from Neovim is not supported.",
          "不支持从 Neovim 一次关闭全部标签。",
        );
        break;
      case "save-all":
        this.notify(
          "notice.saveAll",
          "Saving every tab from Neovim is not supported.",
          "不支持从 Neovim 一次保存全部标签。",
        );
        break;
      case "save-all-close":
        this.notify(
          "notice.saveAllClose",
          "Saving and closing every tab from Neovim is not supported.",
          "不支持从 Neovim 一次保存并关闭全部标签。",
        );
        break;
      case "reload":
        this.notify(
          "notice.reload",
          "Reloading a document from Neovim is not supported; use the file tree.",
          "不支持从 Neovim 重新加载文档；请使用文件树。",
        );
        break;
      case "save-as":
        if (!result.target) {
          this.notify(
            "notice.saveAsPath",
            "Save As needs a path: :saveas notes/file.md",
            "另存为需要路径：:saveas notes/file.md",
          );
          break;
        }
        await this.saveDocumentAs(result.target, false);
        break;
      case "save-as-close":
        if (!result.target) {
          this.notify(
            "notice.saveAsPath",
            "Save As needs a path: :saveas notes/file.md",
            "另存为需要路径：:saveas notes/file.md",
          );
          break;
        }
        if (await this.saveDocumentAs(result.target, false)) await this.closeDocument(true);
        break;
      case "unsupported-split":
        this.notify(
          "notice.split",
          "Splits and new tabs are not supported by this host yet.",
          "当前宿主尚不支持分屏和新建标签。",
        );
        break;
      case "unsupported-shell":
        this.notify(
          "notice.shell",
          "Shell and terminal commands are not supported in the command palette.",
          "命令面板中不支持 shell 和终端命令。",
        );
        break;
      default:
        break;
    }
  }

  notifyText(text, kind = "info") {
    const message = String(text ?? "").trim();
    if (!message) return;
    const now = Date.now();
    if (message === this.lastNoticeText && now - this.lastNoticeAt < 1000) return;
    this.lastNoticeText = message;
    this.lastNoticeAt = now;
    const clipped = message.length > 500 ? `${message.slice(0, 500)}…` : message;
    try {
      this.ctx.ui.notice(clipped, {
        kind: kind === "error" ? "error" : "info",
        timeout: kind === "error" ? 9000 : 5000,
      });
    } catch {
      // Notices are best-effort.
    }
  }

  handleUiEvent(name, args) {
    // While the native command-line window is mirrored, its keys belong to
    // Neovim. Do not let a nested cmdline event open the Morz palette.
    if (this.cmdwin && (name === "cmdline_show" || name === "cmdline_hide")) return;
    if (name === "cmdline_show") {
      // redraw payload: [content, pos, firstc, prompt, indent, level, ...]
      const row = Array.isArray(args) ? args : [];
      const [content, , firstc, prompt, , level] = row;
      const text = chunkText(content);
      const promptText = String(prompt ?? "").trim();
      if (promptText) {
        this.handlePromptShow(text, prompt, level);
        return;
      }
      if (
        firstc === ":" &&
        this.useCmdlinePalette() &&
        !this.palette &&
        !this.promptPalette &&
        !this.cmdlineOwned
      ) {
        this.openCmdlinePalette(text, false, text);
      } else if (
        firstc === ":" &&
        this.cmdlineOwned &&
        this.palette &&
        text !== this.lastSyncedText
      ) {
        // Neovim changed its own cmdline (Ctrl-W, Ctrl-R, abbreviation, etc.):
        // mirror it back into the palette without rebroadcasting the change.
        this.lastSyncedText = text;
        try {
          this.palette.setValue?.(text);
        } catch {
          // Older hosts have no setValue; the next palette edit resyncs.
        }
      }
      return;
    }
    if (name === "cmdline_hide") {
      const level = Array.isArray(args) ? args[0] : null;
      if (this.palette) {
        const handle = this.palette;
        this.palette = null;
        try {
          handle.close();
        } catch {
          // ignore
        }
        this.refocusEditor();
      }
      this.cmdlineOwned = false;
      this.lastSyncedText = "";
      this.paletteItemsStarted = false;
      this.pendingRegisterKey = false;
      if (
        this.promptPalette &&
        (level == null || this.promptLevel == null || level === this.promptLevel)
      ) {
        this.closePromptPalette(false);
      }
      return;
    }
    if (name === "msg_show") {
      const rows = Array.isArray(args) && Array.isArray(args[0]) ? args : [args];
      for (const row of rows) this.handleMsgShow(row);
      return;
    }
    if (name === "msg_clear") {
      this.messageLines = [];
      this.showcmd = "";
      refreshStatus();
      return;
    }
    if (name === "msg_showcmd") {
      const content = (args && args[0]) || [];
      this.showcmd = chunkText(content);
      refreshStatus();
      return;
    }
    if (name === "msg_showmode") return;
    if (name === "msg_history_show") {
      // Payload is either [[command, content], ...] or [[[...entries]]].
      const entries =
        Array.isArray(args) && Array.isArray(args[0]) && Array.isArray(args[0][0])
          ? args[0]
          : Array.isArray(args)
            ? args
            : [];
      for (const row of entries) {
        if (!Array.isArray(row)) continue;
        const [commandName, content] = row;
        const text = chunkText(content);
        if (!text) continue;
        console.info(
          `[morz-neovim] history: ${commandName ? `${commandName}: ${text}` : text}`,
        );
      }
      return;
    }
    if (name === "msg_history_clear") return;
  }

  handleMsgShow(row) {
    const [kind, content, replaceLast, , append] = row || [];
    if (kind === "empty") return;
    if (kind === "return_prompt") {
      if (this.settings.showNeovimMessages !== false) {
        this.notifyText(
          tr(this.ctx, "notice.returnPrompt", "Press any key to continue.", "按任意键继续。"),
          "info",
        );
      }
      return;
    }
    const text = chunkText(content);
    if (!text) return;
    this.messageLines = mergeMessageLines(this.messageLines, text, !!replaceLast, !!append);
    const display = this.messageLines.join("\n");
    const errorKind =
      kind === "emsg" || kind === "echoerr" || kind === "lua_error" || kind === "rpc_error";
    if (this.settings.showNeovimMessages !== false) {
      this.notifyText(display, errorKind ? "error" : "info");
    }
  }

  handlePromptShow(content, prompt, level) {
    if (!this.hasQuickPick || this.disposed || this.settings.cmdlinePalette === false) return;
    const text = String(prompt ?? "");
    if (!text.trim()) return;
    this.cmdlineOwned = false;
    this.lastSyncedText = "";
    this.paletteItemsStarted = false;
    this.pendingRegisterKey = false;
    if (this.palette) {
      try {
        this.palette.close();
      } catch {
        // ignore
      }
      this.palette = null;
    }
    if (this.promptPalette) {
      try {
        this.promptPalette.close();
      } catch {
        // ignore
      }
      this.promptPalette = null;
    }
    this.promptLevel = level == null ? null : level;
    this.openPromptPalette(text, promptKind(text));
  }

  openPromptPalette(prompt, kind) {
    try {
      if (kind === "choice") {
        this.promptPalette = this.ctx.ui.quickPick({
          placeholder: prompt,
          items: promptChoiceItems(prompt),
          onPick: (item) => this.sendPromptKey(String(item?.value || "n")),
          onCancel: () => this.closePromptPalette(true),
        });
        return;
      }
      if (kind === "key") {
        this.promptPalette = this.ctx.ui.quickPick({
          placeholder: prompt,
          items: [
            {
              label: tr(this.ctx, "prompt.continue", "Continue", "继续"),
              value: { key: "<CR>" },
            },
          ],
          onPick: () => this.sendPromptKey("<CR>"),
          onCancel: () => this.closePromptPalette(true),
        });
        return;
      }
      this.promptPalette = this.ctx.ui.quickPick({
        placeholder: prompt,
        initialQuery: "",
        items: (query, context) => [
          {
            label: tr(this.ctx, "prompt.submit", "Submit", "提交"),
            detail:
              context && typeof context.rawQuery === "string"
                ? context.rawQuery
                : String(query ?? ""),
            value: { submit: true },
          },
        ],
        onPick: (item, query, context) => {
          let raw = context && typeof context.rawQuery === "string" ? context.rawQuery : null;
          if (raw == null && this.promptPalette && typeof this.promptPalette.getRawValue === "function") {
            try {
              raw = this.promptPalette.getRawValue();
            } catch {
              // Fall back to the callback query.
            }
          }
          this.sendPromptText(raw == null ? query : raw);
        },
        onKeydown: (event) => {
          if (event && event.ctrlKey && String(event.key || "").toLowerCase() === "c") {
            this.closePromptPalette(true);
            return true;
          }
          return false;
        },
        onCancel: () => this.closePromptPalette(true),
      });
    } catch (error) {
      this.promptPalette = null;
      this.promptLevel = null;
      this.record("prompt", errorText(error));
    }
  }

  closePromptPalette(sendCancel) {
    const handle = this.promptPalette;
    this.promptPalette = null;
    this.promptLevel = null;
    if (handle) {
      try {
        handle.close();
      } catch {
        // ignore
      }
    }
    if (sendCancel) this.enqueueInput("<C-c>");
    this.refocusEditor();
  }

  sendPromptText(text) {
    this.promptPalette = null;
    this.promptLevel = null;
    this.enqueueInput(escapeNvimInputText(text) + "<CR>");
    this.refocusEditor();
  }

  sendPromptKey(key) {
    this.promptPalette = null;
    this.promptLevel = null;
    this.enqueueInput(String(key || "<CR>"));
    this.refocusEditor();
  }

  resolvePath(path) {
    return this.pathAlias.get(path) || path;
  }

  syncTabPaths() {
    if (this.disposed) return;
    let tabs = [];
    try {
      tabs = this.ctx.tabs.list() || [];
    } catch {
      return;
    }
    const next = new Map();
    const moves = [];
    for (const tab of tabs) {
      if (!tab || !tab.id || typeof tab.path !== "string") continue;
      next.set(tab.id, tab.path);
      const previous = this.tabPaths.get(tab.id);
      if (previous !== undefined && tab.path && previous !== tab.path) {
        moves.push([previous, tab.path]);
      }
    }
    this.tabPaths = next;
    if (moves.length) this.queueRekey(moves);
  }

  queueRekey(moves) {
    const valid = (moves || []).filter(
      ([from, to]) => from !== undefined && from !== null && to && from !== to,
    );
    if (!valid.length) return;
    this.rekeyQueue = this.rekeyQueue
      .then(() => this.applyRekey(valid))
      .catch((error) => this.onRpcError(error));
  }

  async applyRekey(moves) {
    if (this.disposed) return;
    try {
      await this.changeQueue;
      await this.inputQueue;
      await this.targetQueue;
    } catch {
      // Continue; the queues already report their own errors.
    }
    const moved = new Map();
    for (const [from, to] of moves) {
      const entry = this.buffers.get(from);
      if (!entry) continue;
      this.buffers.delete(from);
      entry.path = to;
      moved.set(from, entry);
    }
    for (const [from, to] of moves) {
      const entry = moved.get(from);
      if (!entry) continue;
      const occupied = this.buffers.get(to);
      if (occupied && occupied !== entry) {
        this.record("rename", `collision ${from} -> ${to}`);
        this.buffers.set(from, entry);
        entry.path = from;
        continue;
      }
      this.buffers.set(to, entry);
      if (from) this.pathAlias.set(from, to);
      if (this.currentPath === from) this.currentPath = to;
      this.rpc
        .request("nvim_buf_set_var", [entry.buf, "morz_path", to], 1500)
        .catch(() => {});
      if (from) {
        this.ctx.timers.setTimeout(() => {
          if (this.pathAlias.get(from) === to) this.pathAlias.delete(from);
        }, 2000);
      }
    }
    for (const state of this.viewStates.values()) {
      const resolved = this.resolvePath(state.path);
      if (resolved !== state.path) state.path = resolved;
    }
    if (this.currentPath) this.currentPath = this.resolvePath(this.currentPath);
    this.emitState();
  }

  async saveDocument(closeAfter) {
    const active = this.ctx.active;
    if (!active || typeof active.save !== "function") {
      this.notify("notice.saveUnavailable", "Saving is not available on this host.", "当前宿主不支持保存。");
      return false;
    }
    if (typeof active.isReadOnly === "function") {
      try {
        if (active.isReadOnly()) {
          this.notify(
            "notice.readOnly",
            "This document is read-only; saving is disabled.",
            "当前文档为只读，无法保存。",
          );
          return false;
        }
      } catch {
        // Fall through to save(); the host may still report a useful error.
      }
    }
    const currentPath =
      typeof active.path === "function" ? active.path() : null;
    if (!currentPath) {
      // Untitled documents cannot be saved by save(); saveAs() opens the host's
      // Save As dialog (or writes the supplied path).
      return this.saveDocumentAs(undefined, closeAfter);
    }
    let result;
    try {
      result = await active.save();
    } catch (error) {
      this.record("save", errorText(error));
      this.notify("notice.saveFailed", "Failed to save the document.", "保存文档失败。");
      return false;
    }
    if (!result || !result.ok) {
      const detail = result && result.error ? errorText(result.error) : "not saved";
      this.record("save", `failed: ${detail}`);
      this.notify(
        "notice.saveFailed",
        "Failed to save. The document may be read-only or locked.",
        "保存失败：文档可能是只读或被锁定。",
      );
      return false;
    }
    this.record("save", `saved ${result.path} v${result.version}`);
    if (closeAfter) await this.closeDocument(true);
    return true;
  }

  async saveDocumentAs(target, closeAfter) {
    const active = this.ctx.active;
    if (!active || typeof active.saveAs !== "function") {
      this.notify(
        "notice.saveAsUnavailable",
        "Save As requires a newer Morz host.",
        "另存为需要更新版本的 Morz。",
      );
      return false;
    }
    if (typeof active.isReadOnly === "function") {
      try {
        if (active.isReadOnly()) {
          this.notify(
            "notice.readOnly",
            "This document is read-only; saving is disabled.",
            "当前文档为只读，无法保存。",
          );
          return false;
        }
      } catch {
        // The host saveAs() result remains the source of truth.
      }
    }
    const path = typeof active.path === "function" ? active.path() : null;
    const value = typeof target === "string" ? target.trim() : "";
    if (value && path && this.resolvePath(path) === value) {
      return this.saveDocument(closeAfter);
    }
    if (value && this.ctx.vault && typeof this.ctx.vault.stat === "function") {
      try {
        const stat = await this.ctx.vault.stat(value);
        if (stat && (stat.readonly || stat.locked)) {
          this.notify(
            "notice.readOnlyTarget",
            "The target file is read-only; choose another path.",
            "目标文件为只读，请选择其他路径。",
          );
          return false;
        }
      } catch {
        // stat() is advisory; saveAs() still performs overwrite confirmation.
      }
    }
    let result;
    try {
      result = await active.saveAs(value || undefined);
    } catch (error) {
      this.record("save-as", errorText(error));
      this.notify(
        "notice.saveAsFailed",
        "Failed to save to the new path.",
        "另存为失败。",
      );
      return false;
    }
    if (!result || !result.ok) {
      if (result && result.error) {
        this.record("save-as", `failed: ${errorText(result.error)}`);
        this.notify(
          "notice.saveAsFailed",
          "Failed to save to the new path.",
          "另存为失败。",
        );
      } else {
        this.notifyText(
          tr(this.ctx, "notice.saveAsCancelled", "Save As was cancelled.", "已取消另存为。"),
          "info",
        );
      }
      return false;
    }
    this.record("save-as", `saved ${result.path} v${result.version}`);
    const nextPath = result.path || value;
    if (nextPath) {
      // Untitled tabs often have no previous path; queueRekey accepts "".
      this.queueRekey([[path || "", nextPath]]);
      try {
        this.ctx.vault?.invalidateSnapshot?.();
      } catch {
        // Best-effort cache invalidation.
      }
    }
    this.syncTabPaths();
    if (closeAfter) await this.closeDocument(true);
    return true;
  }

  async closeDocument(requested) {
    if (!requested) return false;
    const tabs = this.ctx.tabs;
    if (!tabs || typeof tabs.close !== "function" || typeof tabs.active !== "function") {
      this.notify("notice.closeUnavailable", "Close this tab from Morz instead.", "请在 Morz 中关闭此标签。");
      return false;
    }
    const tab = tabs.active();
    if (!tab || !tab.id) return false;
    try {
      await tabs.close(tab.id);
      return true;
    } catch (error) {
      this.record("close", errorText(error));
      return false;
    }
  }

  notify(key, en, zh) {
    try {
      this.ctx.ui.notice(tr(this.ctx, key, en, zh), { kind: "warning", timeout: 6000 });
    } catch {
      // Notices are best-effort.
    }
  }

  record(kind, message) {
    // The WebView console is the only log sink. Keep the line bounded so a
    // runaway RPC payload cannot flood the console or the host bridge.
    const text = String(message ?? "").slice(0, 2000);
    const line = `[morz-neovim ${new Date().toISOString()}] ${String(kind || "event")}: ${text}`;
    try {
      const level =
        kind === "stderr" || kind === "rpc" || /failed|error|collision/i.test(text)
          ? "warn"
          : "debug";
      (console[level] || console.log)(line);
    } catch {
      // Console output is best-effort.
    }
  }

  withTimeout(promise, label) {
    const ms = Number(this.settings.rpcQueueTimeout);
    if (!(ms > 0)) return Promise.resolve(promise);
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = this.ctx.timers.setTimeout(() => {
        if (done) return;
        done = true;
        reject(codedError("timeout", `${label || "operation"} timed out after ${ms} ms`));
      }, ms);
      Promise.resolve(promise).then(
        (value) => {
          if (done) return;
          done = true;
          this.ctx.timers.clear(timer);
          resolve(value);
        },
        (error) => {
          if (done) return;
          done = true;
          this.ctx.timers.clear(timer);
          reject(error);
        },
      );
    });
  }

  enqueueWrite(fn, label) {
    const run = () => {
      if (this.disposed) return Promise.resolve();
      return this.withTimeout(Promise.resolve().then(fn), label);
    };
    this.writeQueue = this.writeQueue
      .then(run, run)
      .catch((error) => {
        if (toolErrorCode(error) === "timeout") this.suspend(`${label || "operation"}: ${errorText(error)}`);
        this.onRpcError(error);
      });
    this.inputQueue = this.writeQueue;
    this.changeQueue = this.writeQueue;
    return this.writeQueue;
  }

  suspend(reason) {
    if (this.suspended) return;
    this.suspended = true;
    this.pendingKeys = [];
    this.record("queue", `input paused: ${reason}`);
    this.notifyText(
      tr(
        this.ctx,
        "notice.inputPaused",
        "Neovim input is paused because a sync operation timed out. Run the Neovim: reload command to restart.",
        "同步操作超时，Neovim 输入已暂停。请运行“Neovim：重启”命令重新启动。",
      ),
      "error",
    );
  }

  enqueueInput(key) {
    if (this.disposed || this.suspended) return Promise.resolve();
    return this.enqueueWrite(async () => {
      if (this.disposed) return;
      if (this.eventBridgeInstalled) {
        // Cursor/mode updates arrive as "morz_events" notifications.
        await this.rpc.request("nvim_input", [key]);
        return;
      }
      const previous = this.mode;
      await this.rpc.request("nvim_input", [key]);
      const changesMode =
        mayChangeMode(key) ||
        (previous === "cmdline" && (key === "<CR>" || key === "<Esc>" || key === "<C-c>"));
      await this.refreshMode(previous, changesMode ? 60 : 0);
      await this.syncCursorFromNvim();
    }, `nvim_input ${key}`);
  }

  onDocChanged(view) {
    if (!this.active || this.disposed || this.applyingEditorChange || this.composing) return;
    if (!isSourceActive(this.ctx)) return;
    if (view !== this.ctx.editor.view()) return;
    if (!this.syncTextDebounced) {
      this.syncTextDebounced = this.ctx.timers.debounce(() => {
        this.enqueueWrite(() => this.syncTextToNvim(), "sync text");
      }, 50);
    }
    this.syncTextDebounced();
  }

  onActiveChange(text, change) {
    if (!this.active || this.disposed || this.applyingEditorChange || this.composing) return;
    if (!isSourceActive(this.ctx)) return;
    if (!change || !Array.isArray(change.changes) || change.changes.length === 0) return;
    if (change.source === "remote") return;
    const changes = change.changes;
    const path =
      typeof change.path === "string" ? change.path : this.ctx.active.path() || "";
    this.enqueueWrite(
      () => this.syncIncrementalChange(changes, path, text.length),
      "sync text",
    );
  }

  async syncIncrementalChange(changes, path, newLength) {
    if (!this.active || this.disposed || !isSourceActive(this.ctx)) return false;
    const entry = this.buffers.get(path);
    if (!entry) return false;
    const view = this.ctx.editor.view();
    const isCurrent = !!view && path === (this.ctx.active.path() || "");
    const oldLines = entry.lines;
    const delta = changes.reduce(
      (sum, change) => sum + String(change.insert || "").length - (change.to - change.from),
      0,
    );
    if (linesLength(oldLines) !== newLength - delta) {
      // The cached Neovim lines drifted from the editor; fall back to a diff sync.
      if (isCurrent) await this.syncTextToNvim();
      return false;
    }
    const patches = changesToNvimPatches(oldLines, changes);
    if (patches.length === 0) return false;
    const nextLines = applyChangesToLines(oldLines, changes);
    this.suppressEvents = true;
    this.pendingTextSync = true;
    this.suppressUntil = Date.now() + 300;
    entry.expected.length = 0;
    if (!Array.isArray(entry.pendingEchoes)) entry.pendingEchoes = [];
    entry.pendingEchoes.push(nextLines.join("\n"));
    if (entry.pendingEchoes.length > 20) entry.pendingEchoes.shift();
    try {
      const payload = patches
        .slice()
        .reverse()
        .map((patch) => [
          patch.startLine,
          patch.startColumn,
          patch.endLine,
          patch.endColumn,
          patch.lines,
        ]);
      const beforeTick = await this.rpc
        .request("nvim_buf_get_changedtick", [entry.buf], 3000)
        .catch(() => null);
      if (typeof beforeTick === "number") entry.localTick = beforeTick + patches.length;
      const join = this.insertSession && this.insertCanJoin;
      await this.rpc.request(
        "nvim_exec_lua",
        [NEOVIM_SET_TEXT_LUA, [entry.buf, payload, join]],
        5000,
      );
      entry.lines = nextLines;
      entry.textLength = linesLength(nextLines);
      entry.syncedText = nextLines.join("\n");
      this.insertCanJoin = true;
      if (isCurrent && view) await this.setCursorToNvim(view, entry);
    } catch (error) {
      entry.pendingEchoes.length = 0;
      if (toolErrorCode(error) === "rpc_error") {
        // The cached mapping drifted (brackets/folds/plugins). Recover with a diff sync.
        this.suppressEvents = false;
        this.pendingTextSync = false;
        if (isCurrent) await this.syncTextToNvim();
        return false;
      }
      throw error;
    } finally {
      this.suppressEvents = false;
      this.pendingTextSync = false;
    }
    return true;
  }

  onSelectionChanged(view) {
    if (!this.active || this.disposed || this.composing || this.applyingSelection || this.applyingEditorChange) return;
    if (!isSourceActive(this.ctx)) return;
    if (this.mode === "replace") return;
    const state = this.activeViewState();
    const activeView = state ? state.view : this.ctx.editor.view();
    if (view !== activeView) {
      const id = this.viewIds.get(view);
      const other = id ? this.viewStates.get(id) : null;
      if (other) other.cursor = view.state.selection.main.head;
      return;
    }
    if (state) state.cursor = view.state.selection.main.head;
    this.renderVisualCaret();
    if (!this.syncCursorDebounced) {
      this.syncCursorDebounced = this.ctx.timers.debounce(() => {
        this.enqueueWrite(() => this.syncCursorToNvim(), "sync cursor");
      }, 50);
    }
    this.syncCursorDebounced();
  }

  captureScrollAnchor(view) {
    if (!view || !view.scrollDOM) return null;
    const scroller = view.scrollDOM;
    let pos = null;
    try {
      const rect = scroller.getBoundingClientRect();
      const contentRect = view.contentDOM?.getBoundingClientRect?.() || rect;
      const x = Math.max(contentRect.left + 12, Math.min(contentRect.right - 4, rect.left + 40));
      pos = view.posAtCoords({ x, y: rect.top + 2 });
    } catch {
      pos = null;
    }
    const doc = view.state.doc;
    if (pos == null || !doc) pos = doc ? doc.lineAt(Math.min(view.state.selection.main.head, doc.length)).from : 0;
    const lineStart =
      doc && doc.length
        ? doc.lineAt(Math.min(Math.max(0, pos), doc.length)).from
        : Math.max(0, pos || 0);
    return { pos: lineStart, scrollTop: scroller.scrollTop };
  }

  restoreScrollAnchor(view, anchor) {
    if (!view || !anchor || !view.scrollDOM) return;
    this.scrollRestore = { view, until: Date.now() + 250 };
    let effect = null;
    try {
      if (this.cmEditorView) effect = this.cmEditorView.scrollIntoView(anchor.pos, { y: "start" });
    } catch {
      effect = null;
    }
    try {
      if (effect) view.dispatch({ effects: effect });
      else view.scrollDOM.scrollTop = anchor.scrollTop;
    } catch {
      try {
        view.scrollDOM.scrollTop = anchor.scrollTop;
      } catch {
        // ignore
      }
    }
    this.ctx.timers.setTimeout(() => {
      if (this.scrollRestore?.view === view) this.scrollRestore = null;
    }, 260);
  }

  scheduleCursorVisibleCheck(view) {
    if (this.disposed || !this.active || !isSourceActive(this.ctx)) return;
    if (!view || view !== this.ctx.editor.view()) return;
    if (this.scrollRestore?.view === view && Date.now() < this.scrollRestore.until) return;
    if (this.scrollCursorTimer != null) {
      this.ctx.timers.clear(this.scrollCursorTimer);
    }
    this.scrollCursorTimer = this.ctx.timers.setTimeout(() => {
      this.scrollCursorTimer = null;
      this.ensureCursorVisible(view);
    }, 40);
  }

  ensureCursorVisible(view) {
    if (this.disposed || !this.active || !isSourceActive(this.ctx)) return;
    if (!view || view !== this.ctx.editor.view()) return;
    if (this.scrollRestore?.view === view && Date.now() < this.scrollRestore.until) return;
    const scroller = view.scrollDOM;
    if (!scroller) return;
    let rect;
    try {
      rect = scroller.getBoundingClientRect();
    } catch {
      return;
    }
    if (!rect || rect.height <= 0) return;
    const head = view.state.selection.main.head;
    let headCoords = null;
    try {
      headCoords = view.coordsAtPos(head);
    } catch {
      headCoords = null;
    }
    if (
      headCoords &&
      headCoords.bottom >= rect.top - 2 &&
      headCoords.top <= rect.bottom + 2
    ) {
      return;
    }
    const doc = view.state.doc;
    if (!doc || !doc.length) return;
    const contentRect = view.contentDOM?.getBoundingClientRect?.() || rect;
    const x = Math.max(contentRect.left + 12, Math.min(contentRect.right - 4, rect.left + 40));
    const lineHeight = view.defaultLineHeight || 20;
    const above = headCoords ? headCoords.bottom < rect.top : false;
    let target = null;
    try {
      const point = above
        ? { x, y: Math.min(rect.bottom, rect.top + lineHeight + 2) }
        : { x, y: Math.max(rect.top, rect.bottom - lineHeight - 2) };
      const pos = view.posAtCoords(point);
      if (pos != null) target = Math.min(Math.max(0, pos), doc.length);
    } catch {
      target = null;
    }
    if (target == null) {
      // Fallback for hosts where posAtCoords is unavailable.
      const ranges = view.visibleRanges;
      if (!ranges || !ranges.length) return;
      let visibleFrom = Infinity;
      let visibleTo = -Infinity;
      for (const range of ranges) {
        if (range.from < visibleFrom) visibleFrom = range.from;
        if (range.to > visibleTo) visibleTo = range.to;
      }
      if (head >= visibleFrom && head <= visibleTo) return;
      target = head < visibleFrom ? visibleFrom : visibleTo;
    }
    const current = view.state.selection.main;
    const keepAnchor = this.mode === "visual" || this.mode === "visual-line";
    const selection = keepAnchor
      ? { anchor: current.anchor, head: target }
      : { anchor: target, head: target };
    this.applyingSelection = true;
    try {
      view.dispatch({ selection, scrollIntoView: false });
    } finally {
      this.applyingSelection = false;
    }
    const state = this.activeViewState();
    if (state) state.cursor = target;
    this.renderVisualCaret();
    this.syncCursorToNvim().catch((error) => this.onRpcError(error));
  }

  async syncTextToNvim() {
    if (!this.active || this.disposed || !isSourceActive(this.ctx)) return;
    const { view, entry } = this.activeViewEntry();
    if (!view || !entry) return;
    const text = view.state.doc.toString();
    const nextLines = splitLines(text);
    const diff = diffLines(entry.lines, nextLines);
    if (!diff) return;
    this.suppressEvents = true;
    this.pendingTextSync = true;
    this.suppressUntil = Date.now() + 200;
    entry.expected.push({
      first: diff.start,
      last: diff.start + diff.deleteCount,
      data: diff.lines,
      lines: nextLines,
    });
    try {
      const beforeTick = await this.rpc
        .request("nvim_buf_get_changedtick", [entry.buf], 3000)
        .catch(() => null);
      if (typeof beforeTick === "number") entry.localTick = beforeTick + 1;
      await this.rpc.request("nvim_buf_set_lines", [
        entry.buf,
        diff.start,
        diff.start + diff.deleteCount,
        false,
        diff.lines,
      ]);
      entry.lines = nextLines;
      entry.textLength = text.length;
      entry.syncedText = text;
      await this.setCursorToNvim(view, entry);
    } finally {
      this.suppressEvents = false;
      this.pendingTextSync = false;
    }
  }

  async syncCursorToNvim() {
    if (!this.active || this.disposed || this.applyingSelection || this.applyingEditorChange) return;
    // Cursor writes during replace mode call u_sync() in Neovim and split the
    // replace session into multiple undo blocks.
    if (this.mode === "replace") return;
    const { view, entry } = this.activeViewEntry();
    if (!view || !entry) return;
    await this.setCursorToNvim(view, entry);
  }

  async syncCursorFromNvim() {
    if (!this.active || this.disposed || this.mode === "cmdline") return;
    const { view, entry } = this.activeViewEntry();
    if (!view || !entry) return;
    let cursor;
    try {
      cursor = await this.rpc.request("nvim_win_get_cursor", [0]);
    } catch (error) {
      if (toolErrorCode(error) === "timeout") return;
      throw error;
    }
    if (!Array.isArray(cursor)) return;
    const offset = lineByteToOffset(entry.lines, cursor[0] - 1, cursor[1]);
    if (Math.abs(view.state.selection.main.head - offset) < 1) {
      this.renderVisualCaret();
      return;
    }
    this.applyingSelection = true;
    try {
      view.dispatch({ selection: { anchor: offset }, scrollIntoView: false });
    } finally {
      this.applyingSelection = false;
    }
    this.renderVisualCaret();
  }

  async refreshMode(previous = null, timeoutMs = 0) {
    if (this.disposed) return this.mode;
    const started = Date.now();
    let next = this.mode;
    for (;;) {
      let result;
      try {
        result = await this.rpc.request("nvim_get_mode", []);
      } catch (error) {
        if (toolErrorCode(error) === "timeout") return this.mode;
        throw error;
      }
      const raw = result && typeof result.mode === "string" ? result.mode : "n";
      next = mapNvimMode(raw);
      this.rawMode = raw;
      if (next !== this.mode) {
        this.mode = next;
        this.emitState();
      }
      if (!timeoutMs || next !== previous || Date.now() - started >= timeoutMs) break;
      await delay(this.ctx, 2);
      if (Date.now() - started >= timeoutMs) break;
    }
    return next;
  }

  handleRedraw(batches) {
    if (this.disposed) return;
    this.redrawCount++;
    let changed = false;
    for (const batch of batches || []) {
      const ui = readUiBatch(batch);
      if (ui) {
        this.handleUiEvent(ui.name, ui.args);
        continue;
      }
      const parsed = readModeInfoBatch(batch);
      if (!parsed) continue;
      if (parsed.kind === "info") {
        this.modeInfoSets++;
        this.cursorStyleEnabled = parsed.enabled;
        this.modeInfo = parsed.modeInfo;
        changed = true;
      } else if (parsed.kind === "mode" && parsed.index != null) {
        this.modeIndex = parsed.index;
        changed = true;
      }
    }
    if (!changed) return;
    const style = this.computeGuicursorStyle();
    if (style !== this.guicursorStyle) {
      this.guicursorStyle = style;
      this.emitState();
      this.renderVisualCaret();
    }
  }

  computeGuicursorStyle() {
    if (!this.cursorStyleEnabled || !Array.isArray(this.modeInfo)) return null;
    return cursorStyleFromModeInfo(this.modeInfo[this.modeIndex]);
  }

  handleMotion(params) {
    if (!this.active || this.disposed || !isSourceActive(this.ctx)) return;
    const [direction, rawCount] = params || [];
    const count = Math.max(1, Math.min(Number(rawCount) || 1, 200));
    const { view } = this.activeViewEntry();
    if (!view) return;
    const forward = direction !== "up";
    let range = view.state.selection.main;
    for (let i = 0; i < count; i++) {
      const next = view.moveVertically(range, forward);
      if (!next || next.head === range.head) break;
      range = next;
    }
    if (range.head === view.state.selection.main.head) return;
    this.lastEvent = "morz_motion";
    view.dispatch({ selection: { anchor: range.head }, scrollIntoView: true });
    // Subsequent keys must see the new Neovim cursor, so sync inside the queue.
    this.enqueueWrite(() => this.syncCursorToNvim(), "sync cursor");
  }

  handleMorzEvent(params) {
    const [event, rawMode, row, column, , buf, visual, cmdwinType] = params || [];
    this.lastEvent = String(event || "");
    this.lastEventAt = Date.now();
    const nextMode = mapNvimMode(rawMode);
    this.rawMode = typeof rawMode === "string" && rawMode ? rawMode : "n";
    const cmdwinKind = typeof cmdwinType === "string" ? cmdwinType : "";
    const bufferId = typeof buf === "number" ? buf : buf && buf.id;
    let state = this.cmdwin;
    if (state && cmdwinKind && bufferId != null && bufferId !== state.buf) {
      this.closeCmdwinMirror({ refocus: false });
      state = null;
    }
    if (state && cmdwinKind && bufferId === state.buf) {
      state.mode = nextMode;
      state.cursor = { row, column, visual };
      this.applyCmdwinCursor(state);
      return;
    }
    if (state) {
      // The native command window closed and Neovim returned to a main buffer.
      this.closeCmdwinMirror({ refocus: true });
      state = null;
    }
    if (!state && cmdwinKind && bufferId != null) {
      this.openCmdwinMirror(cmdwinKind, bufferId).catch((error) => this.onRpcError(error));
      return;
    }
    const modeChanged = nextMode !== this.mode;
    if (modeChanged) this.setMode(nextMode);
    this.applyCursorEvent(row, column, buf, visual);
    if (modeChanged) {
      this.emitState();
      this.renderVisualCaret();
    }
  }

  setMode(nextMode) {
    const previous = this.mode;
    if (previous === nextMode) return;
    this.mode = nextMode;
    if (previous === "cmdline" && nextMode !== "cmdline") {
      this.cmdlineArmed = false;
      this.cmdlineBuffer = "";
      this.cmdlineOwned = false;
      this.lastSyncedText = "";
      this.paletteItemsStarted = false;
      this.pendingRegisterKey = false;
      if (this.palette) {
        const handle = this.palette;
        this.palette = null;
        try {
          handle.close();
        } catch {
          // ignore
        }
        this.refocusEditor();
      }
    }
    if (
      (previous === "visual" || previous === "visual-line") &&
      nextMode !== "visual" &&
      nextMode !== "visual-line"
    ) {
      this.clearVisualCaret();
    }
    if (nextMode === "cmdline") {
      this.clearVisualCaret();
    }
    if (nextMode === "insert") {
      this.clearVisualCaret();
      this.insertSession = true;
      this.insertCanJoin = this.insertEnterKey === "o" || this.insertEnterKey === "O";
      if (!this.dotOrigin) this.beginInsertTracking();
      return;
    }
    if (previous === "insert") {
      this.insertSession = false;
      this.insertEnterKey = "";
      this.dotOrigin = null;
    }
  }

  beginInsertTracking() {
    this.dotOrigin = null;
    if (this.disposed) return;
    const { view } = this.activeViewEntry();
    if (!view) return;
    const selection = view.state.selection;
    if (selection.ranges.length > 1 || !selection.main.empty) return;
    const anchor = selection.main.head;
    const doc = view.state.doc;
    const from = Math.max(0, anchor - 2000);
    const to = Math.min(doc.length, anchor + 2000);
    this.dotOrigin = {
      from,
      totalLength: doc.length,
      text: doc.sliceString(from, to),
    };
  }

  takeDotRepeatChange() {
    const origin = this.dotOrigin;
    this.dotOrigin = null;
    if (!origin) return null;
    const { view } = this.activeViewEntry();
    if (!view) return null;
    const doc = view.state.doc;
    const delta = doc.length - origin.totalLength;
    const afterLength = origin.text.length + delta;
    if (afterLength < 0) return null;
    const after = doc.sliceString(
      origin.from,
      Math.min(doc.length, origin.from + afterLength),
    );
    const change = minimalContiguousChange(origin.text, after);
    if (!change.inserted && !change.deleted) return null;
    return change;
  }

  async syncDotRepeatForInsert() {
    const change = this.takeDotRepeatChange();
    if (!change) return;
    let inserted = String(change.inserted || "");
    // `o`/`O` already opened the new line in the real buffer; the redo command
    // is preserved, so feed only the typed text. Otherwise the newline is
    // replayed twice and dot-repeat produces extra lines.
    if (this.insertEnterKey === "o" && inserted.startsWith("\n")) {
      inserted = inserted.slice(1);
    } else if (this.insertEnterKey === "O" && inserted.endsWith("\n")) {
      inserted = inserted.slice(0, -1);
    }
    const edits = inserted.replace(/\r\n/g, "\n");
    const deletes = Math.min(500, [...String(change.deleted || "")].length);
    if (!edits && !deletes) return;
    let failure = null;
    try {
      await this.rpc.request(
        "nvim_exec_lua",
        [NEOVIM_DOTREPEAT_SYNC_LUA, [edits, deletes]],
        5000,
      );
    } catch (error) {
      failure = error;
      this.record("dotrepeat", `failed: ${errorText(error)}`);
    }
    if (!failure) {
      // Let Neovim process the queued typeahead in the temp buffer before
      // restoring the window; otherwise the keys land in the real buffer.
      await delay(this.ctx, 30);
    }
    try {
      await this.rpc.request("nvim_exec_lua", [NEOVIM_DOTREPEAT_RESTORE_LUA, []], 5000);
    } catch {
      // Restoring the temporary buffer is best-effort.
    }
    if (failure) throw failure;
  }

  beginIme(view) {
    const selection = view.state.selection.main;
    this.ime = { from: selection.from, to: selection.to, view };
  }

  endIme(view) {
    const ime = this.ime;
    this.ime = null;
    if (!ime) return;
    // Let CodeMirror apply the final composition text before measuring it.
    this.ctx.timers.setTimeout(() => this.finishIme(ime), 0);
  }

  finishIme(ime) {
    if (this.disposed) return;
    const view = this.ctx.editor.view() || ime.view;
    if (!view || !view.state) return;
    const head = Math.min(view.state.selection.main.head, view.state.doc.length);
    const from = Math.min(ime.from, head);
    const to = Math.max(from, head);
    const inserted = view.state.doc.sliceString(from, to);
    this.applyingEditorChange = true;
    try {
      if (to > from) {
        view.dispatch({ changes: { from, to, insert: "" }, selection: { anchor: from } });
      }
    } finally {
      this.applyingEditorChange = false;
    }
    if (!inserted) return;
    this.sendKey(escapeNvimInputText(inserted));
  }

  enqueueLeaveInsert() {
    if (this.disposed || this.suspended) return;
    this.enqueueWrite(async () => {
      if (this.disposed) return;
      await this.syncDotRepeatForInsert();
      if (this.disposed) return;
      if (this.eventBridgeInstalled) {
        await this.rpc.request("nvim_input", ["<Esc>"]);
        return;
      }
      const previous = this.mode;
      await this.rpc.request("nvim_input", ["<Esc>"]);
      await this.refreshMode(previous, 60);
      await this.syncCursorFromNvim();
    }, "leave insert");
  }

  applyCursorEvent(row, column, buf, visual) {
    if (this.disposed || this.composing || this.mode === "cmdline") return;
    const state = this.activeViewState();
    const view = state ? state.view : this.ctx.editor.view();
    if (!view) return;
    const entry = state
      ? this.buffers.get(state.path)
      : this.buffers.get(this.ctx.active.path() || "");
    if (!entry) return;
    if (buf != null && entry.id != null && buf !== entry.id) return;
    if (this.pendingTextSync) return;
    if (entry.textLength != null && entry.textLength !== view.state.doc.length) return;
    const headLine = Math.max(0, (row || 1) - 1);
    const headByte = Math.max(0, column || 0);
    const headOffset = lineByteToOffset(entry.lines, headLine, headByte);
    const isVisual = this.mode === "visual" || this.mode === "visual-line";
    const selection = isVisual
      ? visualSelectionOffsets(entry.lines, this.mode, headLine, headByte, visual)
      : { anchor: headOffset, head: headOffset };
    if (state) state.cursor = headOffset;
    const current = view.state.selection.main;
    if (current.anchor !== selection.anchor || current.head !== selection.head) {
      this.applyingSelection = true;
      try {
        const restoring =
          this.scrollRestore?.view === view && Date.now() < this.scrollRestore.until;
        const effects =
          !restoring && this.cmEditorView
            ? this.cmEditorView.scrollIntoView(selection.head, { y: "nearest" })
            : null;
        view.dispatch({
          selection: { anchor: selection.anchor, head: selection.head },
          scrollIntoView: false,
          effects,
        });
      } finally {
        this.applyingSelection = false;
      }
    }
    // The inclusive visual range can stay identical while the head moves (e.g.
    // the first `h` after `$`), so the caret must update independently.
    this.renderVisualCaret();
  }

  onNotification(method, params) {
    if (this.disposed) return;
    if (method === "redraw") {
      this.handleRedraw(params);
      return;
    }
    if (method === "morz_events") {
      this.handleMorzEvent(params);
      return;
    }
    if (method === "morz_motion") {
      this.handleMotion(params);
      return;
    }
    if (method === "nvim_buf_lines_event") {
      const buf = params[0];
      if (this.cmdwin && buf && buf.id === this.cmdwin.buf) {
        this.handleCmdwinLinesEvent(params);
        return;
      }
      const entry = this.byId.get(buf && buf.id);
      if (!entry) return;
      const tick = Number(params[1]) || 0;
      const firstline = params[2];
      const lastline = params[3];
      const linedata = params[4] || [];
      const more = params[5];
      let pending = this.pendingLines.get(entry.id);
      if (!pending) {
        pending = { first: firstline, last: lastline, data: [], tick: 0 };
        this.pendingLines.set(entry.id, pending);
      }
      pending.data.push(...linedata);
      pending.tick = Math.max(pending.tick || 0, tick);
      if (lastline >= 0) pending.last = lastline;
      if (more) return;
      this.pendingLines.delete(entry.id);
      if (!entry.primed) {
        // nvim_buf_attach sends the whole buffer once. It is not an edit.
        entry.primed = true;
        entry.lines = pending.data.slice();
        entry.textLength = linesLength(entry.lines);
        entry.lastTick = pending.tick || entry.lastTick;
        return;
      }
      if (pending.tick && entry.localTick && pending.tick <= entry.localTick) {
        // Our own API write. entry.lines was already updated optimistically.
        entry.lastTick = Math.max(entry.lastTick || 0, pending.tick);
        if (entry.expected.length) entry.expected.shift();
        if (Array.isArray(entry.pendingEchoes) && entry.pendingEchoes.length) {
          entry.pendingEchoes.pop();
        }
        return;
      }
      entry.lastTick = Math.max(entry.lastTick || 0, pending.tick);
      const oldLines = entry.lines;
      const first = Math.max(0, pending.first);
      const last = pending.last < 0 ? oldLines.length : Math.max(first, pending.last);
      entry.lines = oldLines.slice(0, first).concat(pending.data, oldLines.slice(last));
      entry.textLength = linesLength(entry.lines);
      const expected = entry.expected?.[0];
      if (
        expected &&
        expected.first === first &&
        expected.last === last &&
        arraysEqual(expected.data, pending.data)
      ) {
        entry.lines = expected.lines;
        entry.textLength = linesLength(entry.lines);
        entry.expected.shift();
        return;
      }
      const newText = entry.lines.join("\n");
      if (!Array.isArray(entry.pendingEchoes)) entry.pendingEchoes = [];
      if (entry.pendingEchoes.length) {
        const echoView = this.ctx.editor.view();
        const echoDoc = echoView ? echoView.state.doc.toString() : null;
        const echoIndex = entry.pendingEchoes.indexOf(newText);
        if (echoDoc === newText || echoIndex >= 0) {
          if (echoIndex >= 0) entry.pendingEchoes.splice(0, echoIndex + 1);
          return;
        }
        // A real Neovim change interleaved with pending echoes; drop the stale queue.
        entry.pendingEchoes.length = 0;
      }
      if (entry.expected.length && (this.suppressEvents || Date.now() < this.suppressUntil)) {
        return;
      }
      if (!this.active) return;
      const oldText = oldLines.join("\n");
      let targets = [];
      if (this.multiView) {
        targets = this.viewsForPath(entry.path);
      } else {
        const view = this.ctx.editor.view();
        if (view && entry.path === (this.ctx.active.path() || "")) {
          targets = [{ id: null, view, path: entry.path }];
        }
      }
      if (targets.length === 0) return;
      for (const target of targets) {
        const view = target.view;
        if (!view) continue;
        const docText = view.state.doc.toString();
        const sameText = docText === oldText;
        const change = sameText
          ? lineEventChange(oldLines, first, last, pending.data)
          : { from: 0, to: docText.length, insert: newText };
        const isFocused =
          !this.multiView ||
          (target.id === this.activeViewId && entry.path === (this.ctx.active.path() || ""));
        let applied = false;
        if (sameText && isFocused && typeof this.ctx.active.applyChanges === "function") {
          try {
            this.ctx.active.applyChanges([change], {
              source: "remote",
              userEvent: "morz-neovim.remote",
            });
            applied = true;
          } catch {
            applied = false;
          }
        }
        if (!applied) {
          this.applyingEditorChange = true;
          try {
            view.dispatch({
              changes: change,
              userEvent: "morz-neovim.remote",
            });
          } finally {
            this.applyingEditorChange = false;
          }
        }
      }
      entry.syncedText = newText;
      this.syncCursorFromNvim().catch((error) => this.onRpcError(error));
      return;
    }
    if (method === "nvim_buf_detach_event") {
      const buf = params[0];
      const entry = this.byId.get(buf && buf.id);
      if (entry) entry.detached = true;
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    if (this.scrollCursorTimer != null) {
      this.ctx.timers.clear(this.scrollCursorTimer);
      this.scrollCursorTimer = null;
    }
    this.closeCmdwinMirror({ refocus: false, cancelNative: false });
    this.stopFlashPolling();
    this.clearFlash();
    this.clearVisualCaret();
    // Do not send `qa!` or await `end()` here: disabling the plugin revokes the
    // tool process in the host, and a pending RPC quit or stdin close can block
    // for over a second. Close RPC and start one kill; the host finishes the
    // teardown asynchronously.
    disposeRpcAndProcess(this.rpc, this.proc);
    this.buffers.clear();
    this.byId.clear();
    this.pendingLines.clear();
    this.viewStates.clear();
    this.activeViewId = null;
  }
}

// ---------------------------------------------------------------------------
// CSS, status bar and diagnostics
// ---------------------------------------------------------------------------

function installStyle(ctx) {
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.dataset.plugin = PLUGIN_ID;
  style.textContent = `
html.morz-neovim-force-code-font:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-scroller,
html.morz-neovim-force-code-font:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-force-code-font:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-line,
html.morz-neovim-force-code-font:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-line * {
  font-family: var(--monospace, ui-monospace, SFMono-Regular, Consolas, monospace) !important;
}

/* Cursor shapes are selected per Neovim mode. */
html.morz-neovim-cursor-block:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0.62em;
  border-left-color: var(--caret-color, var(--text-color));
  opacity: 0.72;
}
html.morz-neovim-cursor-block-outline:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border: 1px solid var(--caret-color, var(--text-color)) !important;
  width: 0.62em;
  box-sizing: border-box;
  opacity: 1;
}
html.morz-neovim-cursor-bar:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 2px;
  border-left-color: var(--caret-color, var(--text-color));
  opacity: 1;
}
html.morz-neovim-cursor-bar-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 1px;
  border-left-color: var(--caret-color, var(--text-color));
  opacity: 1;
}
html.morz-neovim-cursor-bar-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 4px;
  border-left-color: var(--caret-color, var(--text-color));
  opacity: 1;
}
html.morz-neovim-cursor-underline:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  border-bottom: 3px solid var(--caret-color, var(--text-color)) !important;
  width: 0.62em;
  opacity: 1;
}
html.morz-neovim-cursor-underline-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  border-bottom: 2px solid var(--caret-color, var(--text-color)) !important;
  width: 0.62em;
  opacity: 1;
}
html.morz-neovim-cursor-underline-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  border-bottom: 5px solid var(--caret-color, var(--text-color)) !important;
  width: 0.62em;
  opacity: 1;
}
html.morz-neovim-cursor-horizontal:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  width: 0.62em;
  background: linear-gradient(to bottom, transparent 45%, var(--caret-color, var(--text-color)) 45%, var(--caret-color, var(--text-color)) 55%, transparent 55%);
  opacity: 1;
}
html.morz-neovim-cursor-horizontal-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  width: 0.62em;
  background: linear-gradient(to bottom, transparent 49%, var(--caret-color, var(--text-color)) 49%, var(--caret-color, var(--text-color)) 51%, transparent 51%);
  opacity: 1;
}
html.morz-neovim-cursor-horizontal-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  width: 0.62em;
  background: linear-gradient(to bottom, transparent 40%, var(--caret-color, var(--text-color)) 40%, var(--caret-color, var(--text-color)) 60%, transparent 60%);
  opacity: 1;
}
html.morz-neovim-cursor-half-block:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  border-left-width: 0 !important;
  width: 0.62em;
  background: linear-gradient(to bottom, transparent 50%, var(--caret-color, var(--text-color)) 50%);
  opacity: 1;
}

/*
 * Morz renders the editor caret natively (there is no CodeMirror .cm-cursor
 * layer), so the rules above have nothing to style. Chromium supports
 * caret-shape; use it for the native caret. Unsupported hosts just ignore it.
 */
html.morz-neovim-cursor-block:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-block-outline:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-half-block:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content {
  caret-shape: block;
}
html.morz-neovim-cursor-bar:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-bar-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-bar-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content {
  caret-shape: bar;
}
html.morz-neovim-cursor-underline:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-underline-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-underline-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-horizontal:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-horizontal-thin:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content,
html.morz-neovim-cursor-horizontal-thick:not(.morz-neovim-reading) .cm-editor.md-source:not(.is-readonly) .cm-content {
  caret-shape: underscore;
}

/*
 * Morz 0.3.15+ renders its own CodeMirror caret (.cm-cursor). The plugin draws
 * .morz-neovim-visual-caret for normal / visual / visual-line / replace mode,
 * so hide Morz's caret in those modes to avoid two cursors. Insert mode keeps
 * the CodeMirror caret (with its configured shape); cmdline has no editor caret.
 */
html.morz-neovim-source:not(.morz-neovim-reading).morz-neovim-mode-normal .cm-editor.md-source:not(.is-readonly) .cm-cursor,
html.morz-neovim-source:not(.morz-neovim-reading).morz-neovim-mode-visual .cm-editor.md-source:not(.is-readonly) .cm-cursor,
html.morz-neovim-source:not(.morz-neovim-reading).morz-neovim-mode-visual-line .cm-editor.md-source:not(.is-readonly) .cm-cursor,
html.morz-neovim-source:not(.morz-neovim-reading).morz-neovim-mode-replace .cm-editor.md-source:not(.is-readonly) .cm-cursor,
html.morz-neovim-source:not(.morz-neovim-reading).morz-neovim-mode-cmdline .cm-editor.md-source:not(.is-readonly) .cm-cursor {
  opacity: 0 !important;
  visibility: hidden !important;
}

.morz-neovim-flash-layer {
  position: fixed;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  pointer-events: none;
  z-index: 40;
}
.morz-neovim-flash-label {
  position: fixed;
  padding: 0 3px;
  border-radius: 3px;
  background: var(--text-accent, var(--interactive-accent, #d0785f));
  color: #fff;
  font: 600 10px/1.5 var(--monospace);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  white-space: pre;
}
.morz-neovim-flash-range {
  position: fixed;
  background: var(--text-accent, var(--interactive-accent, #d0785f));
  opacity: 0.22;
  border-radius: 2px;
  pointer-events: none;
}
.morz-neovim-visual-caret {
  position: fixed;
  pointer-events: none;
  z-index: 45;
  box-sizing: border-box;
  border-radius: 1px;
}
.morz-neovim-visual-caret.morz-neovim-caret-blink {
  animation: morz-neovim-caret-blink 1.2s step-end infinite;
}
@keyframes morz-neovim-caret-blink {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0; }
}
html.morz-neovim-selection .cm-editor.md-source:not(.is-readonly) .cm-cursor,
html.morz-neovim-selection .cm-editor.md-source:not(.is-readonly) .cm-cursorLayer {
  animation: none !important;
}

.morz-neovim-cmdwin {
  min-width: 460px;
  max-width: 78vw;
  min-height: 150px;
  font-family: var(--monospace, ui-monospace, SFMono-Regular, Consolas, monospace);
}
.morz-neovim-cmdwin .cm-editor {
  min-height: 150px;
}

.morz-neovim-panel {
  padding: 10px;
  font: 13px/1.6 var(--ui-font, sans-serif);
  color: var(--text-color);
}
.morz-neovim-panel h3 { margin: 0 0 8px; font-size: 14px; }
.morz-neovim-panel h4 {
  margin: 14px 0 6px;
  font-size: 12px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  opacity: 0.65;
}
.morz-neovim-panel dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 10px;
  margin: 0;
}
.morz-neovim-panel dt { opacity: 0.65; }
.morz-neovim-panel dd { margin: 0; }
.morz-neovim-panel ul { margin: 0; padding-left: 18px; }
.morz-neovim-panel code { font-family: var(--monospace); font-size: 0.92em; }
`;
  document.head.append(style);
  ctx.onDispose(() => style.remove());
  return style;
}

function updateRootClasses(mode, readingNow) {
  if (!activeState) return;
  const root = document.documentElement;
  root.classList.toggle("morz-neovim-reading", readingNow);
  root.classList.toggle("morz-neovim-source", mode === "source" && !readingNow);
  root.classList.toggle("morz-neovim-force-code-font", !!activeState.settings.forceCodeFont);
  const vimMode = activeState.mode || "normal";
  const sourceCursor = mode === "source" && !readingNow && !!activeState.client;
  for (const name of ["normal", "insert", "visual", "visual-line", "replace", "cmdline"]) {
    root.classList.toggle(`morz-neovim-mode-${name}`, sourceCursor && vimMode === name);
  }
  const guicursorStyle = activeState.settings.followGuicursor
    ? activeState.guicursorStyle
    : null;
  const cursorKey = CURSOR_SETTINGS[vimMode] || "cursorNormal";
  const configured = activeState.settings[cursorKey];
  const cursorStyle = CURSOR_STYLES.includes(guicursorStyle)
    ? guicursorStyle
    : CURSOR_STYLES.includes(configured)
      ? configured
      : "block";
  for (const name of CURSOR_STYLES) {
    root.classList.toggle(`morz-neovim-cursor-${name}`, sourceCursor && cursorStyle === name);
  }
}

function statusLabel(ctx) {
  const state = activeState;
  if (!state.settings.showStatus) return "";
  if (!state.settings.enabled) return tr(ctx, "status.disabled", "Morz Neovim: off", "Morz Neovim：已关闭");
  if (!state.launcher.available) {
    return tr(ctx, "status.noTools", "Morz Neovim: desktop tools required", "Morz Neovim：需要桌面版工具运行时");
  }
  if (state.status === "starting") return tr(ctx, "status.starting", "Neovim: starting", "Neovim：启动中");
  if (state.status === "unavailable") return tr(ctx, "status.unavailable", "Neovim: unavailable", "Neovim：不可用");
  if (state.status === "error") return tr(ctx, "status.error", "Neovim: error", "Neovim：错误");
  if (state.client) {
    const mode = String(state.mode || "normal").toUpperCase();
    const showcmd = state.client.showcmd ? `  ${state.client.showcmd}` : "";
    return `${tr(ctx, "status.connected", "Neovim", "Neovim")}: ${mode}${showcmd}`;
  }
  return tr(ctx, "status.idle", "Morz Neovim: idle", "Morz Neovim：空闲");
}

function refreshStatus() {
  const state = activeState;
  if (!state?.bar) return;
  if (state.bar.element?.style) {
    state.bar.element.style.display = state.settings.showStatus ? "" : "none";
  }
  state.bar.refresh();
}

async function saveShortcutList(ctx, list) {
  const state = activeState;
  if (!state) return;
  const text = list
    .map((entry) => formatKeyEntry(entry))
    .filter(Boolean)
    .join("\n");
  state.settings.sendToNeovimKeys = text;
  applyShortcutConfig(state);
  notifyShortcutConfig(ctx, state);
  try {
    await ctx.settings.set({ sendToNeovimKeys: text });
  } catch (error) {
    notifyError(ctx, "notice.shortcutsSave", "Failed to save shortcuts", "保存快捷键失败", error);
  }
}

function startShortcutRecording(ctx, refresh) {
  const state = activeState;
  if (!state || state.recording) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  state.recording = true;
  let timer = null;
  const finish = () => {
    if (!state.recording) return;
    state.recording = false;
    window.removeEventListener("keydown", onKey, true);
    if (timer != null) ctx.timers.clear(timer);
    timer = null;
    if (state.stopRecording === finish) state.stopRecording = null;
    refresh();
  };
  const onKey = (event) => {
    if (MODIFIER_KEYS.has(event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      finish();
      return;
    }
    const descriptor = descriptorFromEvent(event);
    finish();
    if (!descriptor) return;
    const entry = {
      modes: null,
      descriptor,
      id: descriptorId(descriptor),
      notation: descriptorNotation(descriptor),
      line: 0,
      source: "user",
    };
    const list = [...state.neovimShortcuts];
    if (!list.some((item) => item.id === entry.id && !item.modes)) list.push(entry);
    saveShortcutList(ctx, list)
      .then(() => refresh())
      .catch((error) => notifyError(ctx, "notice.shortcutsSave", "Failed to save shortcuts", "保存快捷键失败", error));
  };
  window.addEventListener("keydown", onKey, true);
  timer = ctx.timers.setTimeout(finish, 10000);
  state.stopRecording = finish;
  refresh();
}

function renderShortcutEditor(ctx) {
  const state = activeState;
  const box = document.createElement("div");
  if (!state) return box;
  const render = () => {
    box.replaceChildren();
    const title = document.createElement("h4");
    title.textContent = tr(ctx, "panel.shortcuts", "Keys sent to Neovim", "交给 Neovim 的快捷键");
    box.append(title);

    if (state.recording) {
      const hint = document.createElement("p");
      hint.textContent = tr(ctx, "panel.shortcuts.recording", "Press a key combination… (Esc cancels)", "请按下组合键……（Esc 取消）");
      box.append(hint);
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = tr(ctx, "panel.shortcuts.cancel", "Cancel", "取消");
      cancel.onclick = () => state.stopRecording?.();
      box.append(cancel);
    } else {
      const record = document.createElement("button");
      record.type = "button";
      record.textContent = tr(ctx, "panel.shortcuts.record", "Record shortcut", "录制快捷键");
      record.onclick = () => startShortcutRecording(ctx, render);
      box.append(record);
    }

    if (state.shortcutConfigError) {
      const error = document.createElement("p");
      error.style.color = "var(--text-error, #d14)";
      error.textContent = state.shortcutConfigError;
      box.append(error);
    }

    const list = document.createElement("ul");
    if (state.neovimShortcuts.length === 0) {
      const item = document.createElement("li");
      item.textContent = tr(ctx, "panel.shortcuts.empty", "No overrides", "没有覆盖项");
      list.append(item);
    } else {
      for (const entry of state.neovimShortcuts) {
        const item = document.createElement("li");
        const label = document.createElement("code");
        label.textContent = formatShortcut(entry);
        item.append(label, " ");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = tr(ctx, "panel.shortcuts.remove", "Remove", "删除");
        remove.onclick = () => {
          const next = state.neovimShortcuts.filter(
            (candidate) =>
              !(candidate.id === entry.id && (!candidate.modes && !entry.modes
                ? true
                : candidate.modes && entry.modes && candidate.modes.join(",") === entry.modes.join(","))),
          );
          saveShortcutList(ctx, next).then(render).catch(() => {});
        };
        item.append(remove);
        list.append(item);
      }
    }
    box.append(list);

    const note = document.createElement("p");
    note.style.opacity = "0.7";
    note.textContent = tr(
      ctx,
      "panel.shortcuts.note",
      "Recorded keys are written as Neovim notation. Built-in defaults <C-z>, <C-y> and <A-f4> are always active and cannot be removed here.",
      "录制的键会写成 Neovim 记法。内置默认项 <C-z>、<C-y>、<A-f4> 始终生效，不能在这里删除。",
    );
    box.append(note);
  };
  render();
  return box;
}

function renderPanel(ctx) {
  const state = activeState;
  const box = document.createElement("div");
  box.className = "morz-neovim-panel";
  const title = document.createElement("h3");
  title.textContent = tr(ctx, "panel.title", "Neovim integration", "Neovim 集成");
  box.append(title);

  const list = document.createElement("dl");
  const addRow = (label, value) => {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    list.append(dt, dd);
  };
  addRow(
    tr(ctx, "panel.tools", "Tool runtime", "工具运行时"),
    state.launcher.available ? tr(ctx, "panel.available", "available", "可用") : tr(ctx, "panel.missing", "missing", "缺失"),
  );
  addRow(
    tr(ctx, "panel.tool", "Neovim tool", "Neovim 工具"),
    state.toolInfo ? `${state.toolInfo.version} (${state.toolInfo.source})` : tr(ctx, "panel.notLoaded", "not loaded", "未加载"),
  );
  addRow(
    tr(ctx, "panel.nvim", "Neovim", "Neovim"),
    state.nvimVersion
      ? `${state.nvimVersion.major}.${state.nvimVersion.minor}.${state.nvimVersion.patch}`
      : tr(ctx, "panel.notConnected", "not connected", "未连接"),
  );
  addRow(tr(ctx, "panel.session", "Session", "会话"), state.client ? tr(ctx, "panel.running", "running", "运行中") : tr(ctx, "panel.stopped", "stopped", "未运行"));
  addRow(
    tr(ctx, "panel.eventBridge", "Mode/cursor events", "模式/光标事件"),
    state.client
      ? state.client.eventBridgeInstalled
        ? tr(ctx, "panel.eventBridge.autocmd", "autocmd bridge", "autocmd 事件桥")
        : tr(ctx, "panel.eventBridge.poll", "polling fallback", "轮询回退")
      : tr(ctx, "panel.notConnected", "not connected", "未连接"),
  );
  addRow(
    tr(ctx, "panel.changes", "Editor changes", "编辑器变更"),
    state.incrementalChanges
      ? tr(ctx, "panel.changes.incremental", "incremental (changes)", "增量（changes）")
      : tr(ctx, "panel.changes.diff", "debounced diff", "防抖全文 diff"),
  );
  addRow(
    tr(ctx, "panel.quickPick", "Command palette", "命令面板"),
    state.client?.hasQuickPick
      ? tr(ctx, "panel.quickPick.on", "quickPick", "quickPick")
      : tr(ctx, "panel.quickPick.off", "legacy cmdline", "旧命令行"),
  );
  addRow(
    tr(ctx, "panel.views", "Visible views", "可见视图"),
    state.client
      ? state.client.multiView
        ? String(state.client.viewStates.size)
        : tr(ctx, "panel.views.single", "single-view fallback", "单视图回退")
      : "0",
  );
  addRow(
    tr(ctx, "panel.buffers", "Neovim buffers", "Neovim buffer"),
    state.client ? String(state.client.buffers.size) : "0",
  );
  const stream = state.client?.rpc?.streamInfo?.() || state.stream;
  if (stream) {
    const parts = [`seq ${stream.sequence}`, `gaps ${stream.gaps}`];
    if (stream.queuedBytes != null) parts.push(`queued ${stream.queuedBytes}B`);
    if (stream.droppedChunks) parts.push(`dropped ${stream.droppedChunks}`);
    if (stream.exit) parts.push(`exit ${stream.exit.reason}`);
    addRow(tr(ctx, "panel.stream", "Tool stream", "工具流"), parts.join(" · "));
  }
  if (state.client?.lastEvent) {
    addRow(
      tr(ctx, "panel.lastEvent", "Last Neovim event", "最近 Neovim 事件"),
      state.client.lastEvent,
    );
  }
  addRow(tr(ctx, "panel.mode", "Editor mode", "编辑器模式"), modeLabel(ctx, detectMode(ctx)));
  addRow(
    tr(ctx, "panel.cursor", "Cursor shape", "光标形状"),
    state.settings.followGuicursor && state.client?.guicursorStyle
      ? `${state.client.guicursorStyle} (guicursor)`
      : tr(ctx, "panel.cursor.settings", "plugin settings", "插件设置"),
  );
  if (state.client) {
    addRow(
      tr(ctx, "panel.guicursor", "guicursor data", "guicursor 数据"),
      `redraw ${state.client.redrawCount} · info ${state.client.modeInfoSets} · ${
        state.client.cursorStyleEnabled ? "on" : "off"
      }${state.client.guicursorStyle ? ` · ${state.client.guicursorStyle}` : ""}`,
    );
    addRow(
      tr(ctx, "panel.flash", "Flash labels", "Flash 标签"),
      !state.settings.flashLabels
        ? tr(ctx, "panel.off", "off", "关闭")
        : state.client.flashNs == null
          ? tr(ctx, "panel.flash.waiting", "waiting for namespace", "等待命名空间")
          : `ns ${state.client.flashNs}${
              state.client.flashNamespaceName ? ` (${state.client.flashNamespaceName})` : ""
            } · ${state.client.flashItems?.labels.length || 0} / ${
              state.client.flashItems?.ranges.length || 0
            }`,
    );
  }
  addRow(tr(ctx, "panel.source", "Source active", "源码模式激活"), isSourceActive(ctx) ? tr(ctx, "panel.yes", "yes", "是") : tr(ctx, "panel.no", "no", "否"));
  addRow(tr(ctx, "panel.morzFlag", "vim.g.morz", "vim.g.morz"), state.morzFlag == null ? tr(ctx, "panel.unknown", "not checked", "未检查") : String(state.morzFlag));
  if (state.lastError) addRow(tr(ctx, "panel.lastError", "Last error", "最近错误"), state.lastError);
  if (state.stderr) addRow(tr(ctx, "panel.stderr", "Neovim stderr", "Neovim stderr"), state.stderr);
  if (state.client) {
    let dirty = null;
    try {
      dirty = typeof ctx.active?.isDirty === "function" ? !!ctx.active.isDirty() : null;
    } catch {
      dirty = null;
    }
    addRow(
      tr(ctx, "panel.document", "Document", "文档"),
      dirty == null
        ? tr(ctx, "panel.unknown", "unknown", "未知")
        : dirty
          ? tr(ctx, "panel.unsaved", "unsaved", "未保存")
          : tr(ctx, "panel.saved", "saved", "已保存"),
    );
    if (state.lastSave) {
      addRow(
        tr(ctx, "panel.lastSave", "Last save", "最近保存"),
        `${state.lastSave.path || ""} v${state.lastSave.version} (${state.lastSave.source})`,
      );
    }
  }
  box.append(list);

  const logNote = document.createElement("p");
  logNote.textContent = tr(
    ctx,
    "panel.logs",
    "Logs are written to the WebView console ([morz-neovim] …).",
    "日志输出到 WebView 控制台（[morz-neovim] …）。",
  );
  logNote.style.marginTop = "12px";
  logNote.style.opacity = "0.7";
  box.append(logNote);
  box.append(renderShortcutEditor(ctx));

  const requirementsTitle = document.createElement("h4");
  requirementsTitle.textContent = tr(ctx, "panel.requirements", "Runtime contract", "运行时契约");
  box.append(requirementsTitle);
  const requirements = document.createElement("ul");
  for (const [en, zh] of [
    ["ctx.tools.get(\"neovim\")", "ctx.tools.get(\"neovim\")"],
    ["tool.spawn(args)", "tool.spawn(args)"],
    ["msgpack-RPC in main.js", "main.js 内实现 msgpack-RPC"],
    ["ctx.editor.onViewChange(cb)", "ctx.editor.onViewChange(cb)"],
    ["vim.g.morz set by --cmd", "宿主通过 --cmd 设置 vim.g.morz"],
  ]) {
    const li = document.createElement("li");
    li.textContent = tr(ctx, `panel.api.${en}`, en, zh);
    requirements.append(li);
  }
  box.append(requirements);

  const note = document.createElement("p");
  note.textContent = tr(
    ctx,
    "panel.contract",
    "See docs/PLUGIN-TOOLS-CONTRACT.md for the frozen tool runtime contract.",
    "冻结的工具运行时契约见 docs/PLUGIN-TOOLS-CONTRACT.md。",
  );
  note.style.marginTop = "12px";
  note.style.opacity = "0.7";
  box.append(note);
  return box;
}

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

function toolErrorNotice(ctx, error) {
  const code = toolErrorCode(error);
  const messages = {
    tool_unavailable: [
      "Neovim requires the desktop tools runtime. Update Morz or use a desktop build.",
      "Neovim 需要桌面版工具运行时。请更新 Morz 或使用桌面版。",
    ],
    tool_denied: [
      "Neovim access was denied. Run the connect command again to ask again.",
      "Neovim 授权被拒绝。再次执行连接命令可重新询问。",
    ],
    tool_download_failed: [
      "Neovim could not be downloaded. Check your network and retry.",
      "Neovim 下载失败。请检查网络后重试。",
    ],
    tool_revoked: [
      "This Neovim version was revoked. Update Morz or the plugin.",
      "该 Neovim 版本已被撤销。请更新 Morz 或插件。",
    ],
    tool_not_declared: [
      "The plugin manifest does not declare the neovim tool.",
      "插件 manifest 没有声明 neovim 工具。",
    ],
    output_limit: [
      "The Neovim process exceeded the output buffer limit.",
      "Neovim 进程输出超过缓冲区上限。",
    ],
    timeout: ["Neovim did not respond in time.", "Neovim 响应超时。"],
  };
  const [en, zh] = messages[code] || ["Failed to start Neovim", "启动 Neovim 失败"];
  notifyError(ctx, `notice.tool.${code || "start"}`, en, zh, error);
}

async function connect(ctx, reason = "manual") {
  const state = activeState;
  if (!state || !state.settings.enabled) return false;
  if (state.client) {
    await state.client.setActive(isSourceActive(ctx));
    await state.client.syncTarget();
    return true;
  }
  if (state.starting) return state.starting;
  if (reason === "command") state.autoConnectBlocked = false;
  if (!state.launcher.available) {
    state.status = "unavailable";
    refreshStatus();
    if (reason !== "silent") {
      toolErrorNotice(ctx, codedError("tool_unavailable", "ctx.tools is not available"));
    }
    return false;
  }

  state.status = "starting";
  state.lastError = "";
  refreshStatus();

  state.starting = (async () => {
    let client = null;
    try {
      const tool = await state.launcher.get(TOOL_ID);
      if (activeState !== state || !state.settings.enabled) return false;
      state.tool = tool;
      state.toolInfo = { version: tool.version, source: tool.source };
      client = await NeovimClient.start(ctx, tool, state.settings, (update) => {
        if (activeState !== state) return;
        state.mode = update.mode || "normal";
        state.nvimVersion = update.nvimVersion || state.nvimVersion;
        state.stderr = update.stderr || state.stderr;
        state.stream = update.stream || state.stream;
        state.eventBridge = !!update.eventBridge;
        state.guicursorStyle = update.guicursorStyle || null;
        state.cursorStyleEnabled = !!update.cursorStyleEnabled;
        syncRootClasses(ctx);
        refreshStatus();
      });
      if (activeState !== state || !state.settings.enabled) {
        await client.dispose();
        return false;
      }
      state.client = client;
      state.status = "connected";
      state.mode = "normal";
      syncRootClasses(ctx);
      await client.setActive(isSourceActive(ctx));
      const value = await client.rpc.request("nvim_get_var", ["morz"]).catch(() => null);
      if (activeState !== state || !state.settings.enabled) {
        state.client = null;
        await client.dispose();
        return false;
      }
      state.morzFlag = value;
      refreshStatus();
      return true;
    } catch (error) {
      state.status = "error";
      state.lastError = errorText(error);
      state.client = null;
      if (reason === "auto") state.autoConnectBlocked = true;
      if (client) {
        try {
          await client.dispose();
        } catch {
          // Keep the original error.
        }
      }
      toolErrorNotice(ctx, error);
      refreshStatus();
      return false;
    } finally {
      state.starting = null;
      refreshStatus();
    }
  })();

  return state.starting;
}

async function disconnect(ctx, reason = "manual") {
  const state = activeState;
  if (!state) return;
  const client = state.client;
  state.client = null;
  state.status = "idle";
  state.mode = "normal";
  state.autoConnectBlocked = true;
  state.nvimVersion = null;
  state.morzFlag = null;
  state.stderr = "";
  state.stream = null;
  state.eventBridge = false;
  state.lastSave = null;
  state.guicursorStyle = null;
  state.cursorStyleEnabled = false;
  if (client) {
    try {
      await client.dispose();
    } catch (error) {
      state.lastError = errorText(error);
    }
  }
  syncRootClasses(ctx);
  refreshStatus();
  if (reason === "command") {
    ctx.ui.notice(tr(ctx, "notice.disconnected", "Neovim disconnected", "Neovim 已断开"), {
      timeout: 4000,
    });
  }
}

async function saveEnabled(ctx, value) {
  try {
    await ctx.settings.set({ enabled: value });
  } catch (error) {
    notifyError(ctx, "notice.settingsSave", "Failed to save the enabled setting", "保存 enabled 设置失败", error);
  }
}

async function commandStart(ctx) {
  const state = activeState;
  if (!state) return false;
  state.commandBusy = true;
  try {
    state.settings.enabled = true;
    state.autoConnectBlocked = false;
    syncRootClasses(ctx);
    let ok = true;
    if (state.client) {
      try {
        await state.client.setActive(isSourceActive(ctx));
        await state.client.syncTarget();
      } catch (error) {
        state.lastError = errorText(error);
        ok = false;
      }
    } else if (state.starting) {
      try {
        await state.starting;
      } catch {
        ok = false;
      }
      ok = ok && !!state.client;
    } else {
      ok = await connect(ctx, "command");
    }
    await saveEnabled(ctx, true);
    refreshStatus();
    return ok;
  } finally {
    state.commandBusy = false;
  }
}

async function commandStop(ctx) {
  const state = activeState;
  if (!state) return false;
  state.commandBusy = true;
  try {
    const hadSession = !!state.client || !!state.starting;
    state.settings.enabled = false;
    state.autoConnectBlocked = true;
    if (state.starting) {
      try {
        await state.starting;
      } catch {
        // Startup already reports its own error.
      }
    }
    if (state.client) await disconnect(ctx, "silent");
    await saveEnabled(ctx, false);
    syncRootClasses(ctx);
    refreshStatus();
    if (hadSession) {
      ctx.ui.notice(tr(ctx, "notice.stopped", "Neovim stopped", "Neovim 已停止"), {
        timeout: 4000,
      });
    }
    return true;
  } finally {
    state.commandBusy = false;
  }
}

async function commandReload(ctx) {
  const state = activeState;
  if (!state) return false;
  state.commandBusy = true;
  try {
    state.settings.enabled = true;
    state.autoConnectBlocked = false;
    if (state.starting) {
      try {
        await state.starting;
      } catch {
        // A failed start is replaced by a fresh attempt below.
      }
    }
    if (state.client) await disconnect(ctx, "silent");
    const ok = await connect(ctx, "command");
    await saveEnabled(ctx, true);
    refreshStatus();
    return ok;
  } finally {
    state.commandBusy = false;
  }
}

function syncRootClasses(ctx) {
  if (!activeState) return;
  const mode = detectMode(ctx);
  const readingNow = isReading(ctx) || mode === "reading";
  updateRootClasses(mode, readingNow);
  try {
    applyRelativeLineNumbers(ctx.editor.view());
  } catch {
    // The editor may be between documents.
  }
}

function syncMode(ctx) {
  const state = activeState;
  if (!state) return;
  const mode = detectMode(ctx);
  const readingNow = isReading(ctx) || mode === "reading";
  updateRootClasses(mode, readingNow);
  try {
    applyRelativeLineNumbers(ctx.editor.view());
  } catch {
    // The editor may be between documents.
  }
  const active = isSourceActive(ctx);
  if (state.client && state.client.active !== active) {
    state.client.setActive(active).catch((error) => {
      state.lastError = errorText(error);
      refreshStatus();
    });
  }
  refreshStatus();

  if (active) {
    if (
      state.settings.enabled &&
      state.launcher.available &&
      !state.client &&
      !state.starting &&
      !state.autoConnectBlocked
    ) {
      connect(ctx, "auto").catch(() => {});
    }
    if (!state.launcher.available && !state.noticeShown) {
      state.noticeShown = true;
      toolErrorNotice(ctx, codedError("tool_unavailable", "ctx.tools is not available"));
    }
  } else {
    // A manual disconnect only lasts until source mode is left and re-entered.
    state.autoConnectBlocked = false;
  }
}

function scheduleSync(ctx) {
  const state = activeState;
  if (!state) return;
  if (!state.scheduleSyncFn) {
    state.scheduleSyncFn = ctx.timers.debounce(() => {
      syncMode(ctx);
      if (activeState?.client) {
        activeState.client.syncTarget().catch((error) => {
          if (activeState) activeState.lastError = errorText(error);
          refreshStatus();
        });
      }
      watchEditorDom(ctx);
    }, 40);
  }
  state.scheduleSyncFn();
}

function watchEditorDom(ctx) {
  const state = activeState;
  state.domObserver?.disconnect?.();
  state.domObserver = null;
  if (typeof MutationObserver === "undefined") return;
  let view = null;
  try {
    view = ctx.editor.view();
  } catch {
    return;
  }
  if (!view || !view.dom) return;
  const observer = new MutationObserver(() => scheduleSync(ctx));
  observer.observe(view.dom, { attributes: true, attributeFilter: ["class"] });
  state.domObserver = observer;
}

function watchViewChanges(ctx) {
  const state = activeState;
  if (typeof ctx.editor.onViewChange === "function") {
    state.disposers.push(ctx.editor.onViewChange(() => scheduleSync(ctx)));
  }
  if (typeof document.addEventListener === "function") {
    const onFocus = () => {
      scheduleSync(ctx);
      activeState?.client?.refreshCaretBlink();
    };
    // focusout runs before activeElement settles on the next target; defer so
    // the class reflects the final focus owner instead of the editor.
    const onFocusOut = () => {
      scheduleSync(ctx);
      ctx.timers.setTimeout(() => activeState?.client?.refreshCaretBlink(), 0);
    };
    document.addEventListener("focusin", onFocus, true);
    document.addEventListener("focusout", onFocusOut, true);
    state.disposers.push(() => {
      document.removeEventListener("focusin", onFocus, true);
      document.removeEventListener("focusout", onFocusOut, true);
    });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onWindowFocus = (event) => {
      windowFocused = event.type === "focus";
      activeState?.client?.refreshCaretBlink();
    };
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowFocus);
    state.disposers.push(() => {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowFocus);
    });
  }
  watchEditorDom(ctx);
}

// ---------------------------------------------------------------------------
// Plugin lifecycle
// ---------------------------------------------------------------------------

async function activate(ctx) {
  if (activeState) return;

  let settings = { ...DEFAULTS };
  let rawSettings = {};
  try {
    rawSettings = (await ctx.settings.get()) || {};
    settings = { ...settings, ...rawSettings };
  } catch (error) {
    ctx.ui.notice(
      tr(ctx, "notice.settingsLoad", "Failed to read settings; using defaults.", "读取设置失败，已使用默认值。") +
        `: ${errorText(error)}`,
      { kind: "error", timeout: 12000 },
    );
  }
  const migration = normalizeSettingsValues(settings);
  const rawTimeout = rawSettings.rpcQueueTimeout;
  if (rawTimeout == null || rawTimeout === "") {
    settings.rpcQueueTimeout = DEFAULTS.rpcQueueTimeout;
    migration.rpcQueueTimeout = DEFAULTS.rpcQueueTimeout;
  } else {
    const timeoutValue = Number(rawTimeout);
    if (!Number.isFinite(timeoutValue) || timeoutValue < 0) {
      settings.rpcQueueTimeout = DEFAULTS.rpcQueueTimeout;
      migration.rpcQueueTimeout = DEFAULTS.rpcQueueTimeout;
    } else {
      settings.rpcQueueTimeout = timeoutValue;
      if (timeoutValue !== rawTimeout) migration.rpcQueueTimeout = timeoutValue;
    }
  }
  if (Object.keys(migration).length) {
    try {
      await ctx.settings.set(migration);
    } catch {
      // Keep the normalized values in memory; the form will be fixed on the next save.
    }
  }

  const state = {
    ctx,
    settings,
    launcher: createToolLauncher(ctx),
    client: null,
    tool: null,
    toolInfo: null,
    status: "idle",
    mode: "normal",
    nvimVersion: null,
    morzFlag: null,
    lastError: "",
    stderr: "",
    stream: null,
    eventBridge: false,
    lastSave: null,
    guicursorStyle: null,
    cursorStyleEnabled: false,
    starting: null,
    autoConnectBlocked: false,
    commandBusy: false,
    recording: false,
    stopRecording: null,
    neovimShortcuts: [],
    shortcutConfig: null,
    shortcutConfigError: "",
    lastShortcutConfigError: "",
    noticeShown: false,
    bar: null,
    style: null,
    domObserver: null,
    scheduleSyncFn: null,
    disposers: [],
    onSessionError: (error) => {
      state.lastError = errorText(error);
      state.status = "error";
      state.autoConnectBlocked = true;
      const failed = state.client;
      state.client = null;
      refreshStatus();
      notifyError(ctx, "notice.sessionError", "Neovim session error", "Neovim 会话错误", error);
      if (failed) failed.dispose().catch(() => {});
    },
  };
  activeState = state;
  state.incrementalChanges =
    typeof ctx.active?.onChange === "function" &&
    typeof ctx.active?.applyChanges === "function" &&
    typeof ctx.active?.version === "function";
  applyShortcutConfig(state);
  notifyShortcutConfig(ctx, state);
  state.style = installStyle(ctx);

  state.bar = ctx.ui.statusBar({
    id: "status",
    text: () => statusLabel(ctx),
    title: tr(ctx, "status.title", "Morz Neovim status", "Morz Neovim 状态"),
    onClick: () => ctx.ui.openPanel(PANEL_ID),
  });

  const disposers = state.disposers;
  disposers.push(
    ctx.ui.panel({
      id: PANEL_ID,
      name: tr(ctx, "panel.name", "Neovim diagnostics", "Neovim 诊断"),
      icon: '<path d="M4 6h16M4 12h10M4 18h7"/>',
      render: () => renderPanel(ctx),
    }),
  );
  for (const [id, en, zh, run] of [
    ["start", "Neovim: start", "Neovim：启动", () => commandStart(ctx)],
    ["stop", "Neovim: stop", "Neovim：停止", () => commandStop(ctx)],
    ["reload", "Neovim: reload", "Neovim：重启", () => commandReload(ctx)],
  ]) {
    disposers.push(ctx.ui.command({ id, name: tr(ctx, `command.${id}`, en, zh), run }));
  }

  ctx.settings.defineSchema([
    {
      key: "enabled",
      label: tr(ctx, "settings.enabled", "Enable Neovim integration", "启用 Neovim 集成"),
      type: "boolean",
      help: tr(ctx, "settings.enabled.help", "Turn the plugin off without uninstalling it.", "关闭插件，但不用卸载。"),
    },
    {
      key: "sendToNeovimKeys",
      label: tr(ctx, "settings.sendToNeovimKeys", "Keys sent to Neovim (whitelist)", "交给 Neovim 的快捷键（白名单）"),
      type: "textarea",
      rows: 6,
      help: tr(
        ctx,
        "settings.sendToNeovimKeys.help",
        "One key per line in Neovim notation, e.g. <C-r> or <A-j>. Optional mode prefix: n:, i:, v:, V:, s:, o:, R:; combine with commas, e.g. i,v:<C-n>. No prefix means all modes. Multi-key sequences, <Leader>, <Plug> and <SID> are not supported. Built-in defaults (immutable): <C-z>, <C-y>.",
        "每行一个 Neovim 记法按键，例如 <C-r> 或 <A-j>。可选模式前缀：n:、i:、v:、V:、s:、o:、R:；可用逗号组合，例如 i,v:<C-n>。无前缀表示所有模式。不支持多键序列、<Leader>、<Plug>、<SID>。内置默认项（不可编辑）：<C-z>、<C-y>。",
      ),
    },
    {
      key: "keepInMorzKeys",
      label: tr(ctx, "settings.keepInMorzKeys", "Keys kept in Morz (blacklist)", "留给 Morz 的快捷键（黑名单）"),
      type: "textarea",
      rows: 6,
      help: tr(
        ctx,
        "settings.keepInMorzKeys.help",
        "One key per line in the same format as the whitelist. These keys never reach Neovim. Built-in default (immutable): <A-f4>.",
        "每行一个按键，格式与白名单相同。这些键不会发送给 Neovim。内置默认项（不可编辑）：<A-f4>。",
      ),
    },
    {
      key: "neovimOwnsInsertKeys",
      label: tr(ctx, "settings.neovimOwnsInsertKeys", "Let Neovim handle insert-mode keys", "插入模式按键交给 Neovim"),
      type: "boolean",
      help: tr(
        ctx,
        "settings.neovimOwnsInsertKeys.help",
        "When enabled, every insert-mode key that is not a host shortcut or blacklisted key is sent to Neovim. Typing stays responsive; Neovim becomes the source of truth for insert-mode text.",
        "启用后，插入模式下除宿主快捷键和黑名单之外的按键都会发送给 Neovim。打字仍然可响应；插入模式的文本以 Neovim 为准。",
      ),
    },
    {
      key: "rpcQueueTimeout",
      label: tr(ctx, "settings.rpcQueueTimeout", "Sync queue timeout (ms)", "同步队列超时（毫秒）"),
      type: "number",
      min: 0,
      max: 60000,
      help: tr(
        ctx,
        "settings.rpcQueueTimeout.help",
        "How long a queued Neovim write may block before input pauses and an error is shown. Set 0 to disable the timeout. Increase it for very large documents or slow machines.",
        "队列中的 Neovim 写入最多阻塞多久；超时后暂停输入并报错。设为 0 可禁用超时。大文档或慢机器可以调大。",
      ),
    },
    {
      key: "extraArgs",
      label: tr(ctx, "settings.extraArgs", "Extra Neovim arguments", "额外 Neovim 参数"),
      type: "textarea",
      rows: 2,
      help: tr(
        ctx,
        "settings.extraArgs.help",
        "Whitespace-split, quotes supported. Add --clean to skip init.lua/plugins (vim.g.morz is still set). Executable and env are controlled by the host.",
        "按空白拆分，支持引号。填 --clean 可跳过 init.lua/插件（vim.g.morz 仍会设置）；可执行文件与环境由宿主控制。",
      ),
    },
    {
      key: "forceCodeFont",
      label: tr(ctx, "settings.forceCodeFont", "Use code font for source mode", "源码模式使用代码字体"),
      type: "boolean",
      help: tr(ctx, "settings.forceCodeFont.help", "Scoped to source mode only; live preview and reading mode are untouched.", "仅作用于源码模式，实时预览与阅读模式不受影响。"),
    },
    {
      key: "followGuicursor",
      label: tr(ctx, "settings.followGuicursor", "Follow Neovim guicursor", "跟随 Neovim guicursor"),
      type: "boolean",
      help: tr(
        ctx,
        "settings.followGuicursor.help",
        "Use the cursor shape from Neovim's mode_info_set. The per-mode settings below are the fallback.",
        "使用 Neovim mode_info_set 提供的光标形状；下面的各模式设置作为回退。",
      ),
    },
    {
      key: "relativeLineNumbers",
      label: tr(ctx, "settings.relativeLineNumbers", "Relative line numbers", "相对行号"),
      type: "boolean",
      help: tr(
        ctx,
        "settings.relativeLineNumbers.help",
        "In source mode, show the distance from the cursor line instead of absolute numbers. The cursor line keeps its absolute number.",
        "源码模式下显示与光标行的距离，而不是绝对行号；光标行仍显示绝对行号。",
      ),
    },
    {
      key: "showNeovimMessages",
      label: tr(ctx, "settings.showNeovimMessages", "Show Neovim messages as notices", "用通知显示 Neovim 消息"),
      type: "boolean",
      help: tr(
        ctx,
        "settings.showNeovimMessages.help",
        "Forward msg_show events to Morz notices. Long output stays in the diagnostics panel.",
        "把 msg_show 事件转发为 Morz 通知；长输出保留在诊断面板。",
      ),
    },
    {
      key: "showStatus",
      label: tr(ctx, "settings.showStatus", "Show status bar item", "显示状态栏条目"),
      type: "boolean",
    },
    {
      key: "cursorNormal",
      label: tr(ctx, "settings.cursorNormal", "Cursor: normal mode", "光标：普通模式"),
      type: "select",
      options: cursorOptions(ctx),
      help: tr(ctx, "settings.cursorNormal.help", "Shape used when Neovim is in normal mode.", "Neovim 普通模式下的光标形状。"),
    },
    {
      key: "cursorInsert",
      label: tr(ctx, "settings.cursorInsert", "Cursor: insert mode", "光标：插入模式"),
      type: "select",
      options: cursorOptions(ctx),
    },
    {
      key: "cursorVisual",
      label: tr(ctx, "settings.cursorVisual", "Cursor: visual mode", "光标：可视模式"),
      type: "select",
      options: cursorOptions(ctx),
    },
    {
      key: "cursorVisualLine",
      label: tr(ctx, "settings.cursorVisualLine", "Cursor: visual-line mode", "光标：可视行模式"),
      type: "select",
      options: cursorOptions(ctx),
    },
    {
      key: "cursorReplace",
      label: tr(ctx, "settings.cursorReplace", "Cursor: replace mode", "光标：替换模式"),
      type: "select",
      options: cursorOptions(ctx),
    },
    {
      key: "cursorCmdline",
      label: tr(ctx, "settings.cursorCmdline", "Cursor: command-line mode", "光标：命令行模式"),
      type: "select",
      options: cursorOptions(ctx),
    },
  ]);

  disposers.push(
    ctx.settings.onChange(async () => {
      try {
        state.settings = { ...DEFAULTS, ...(await ctx.settings.get()) };
        normalizeSettingsValues(state.settings);
        applyShortcutConfig(state);
        notifyShortcutConfig(ctx, state);
        if (state.client) {
          state.client.settings = state.settings;
          if (state.settings.flashLabels) {
            state.client.startFlashPolling();
          } else {
            state.client.stopFlashPolling();
            state.client.clearFlash();
          }
        }
        if (!state.commandBusy) {
          state.autoConnectBlocked = false;
          if (!state.settings.enabled && state.client) {
            await disconnect(ctx, "silent");
          } else if (state.settings.enabled && isSourceActive(ctx) && !state.client) {
            await connect(ctx, "auto");
          }
        }
        syncRootClasses(ctx);
        refreshStatus();
      } catch (error) {
        notifyError(ctx, "notice.settingsFailed", "Failed to apply settings", "应用设置失败", error);
      }
    }),
  );
  disposers.push(ctx.active.onPathChange(() => scheduleSync(ctx)));
  if (typeof ctx.active.onSave === "function") {
    disposers.push(
      ctx.active.onSave((event) => {
        const current = activeState;
        if (!current) return;
        current.lastSave = { ...event, at: Date.now() };
        refreshStatus();
      }),
    );
  }
  if (typeof ctx.ui.onViewModeChange === "function") {
    disposers.push(ctx.ui.onViewModeChange(() => scheduleSync(ctx)));
  }
  watchViewChanges(ctx);
  if (typeof ctx.editor.onViewsChange === "function") {
    disposers.push(
      ctx.editor.onViewsChange((change) => {
        const current = activeState;
        if (!current?.client) return;
        current.client.handleViewsChange(change);
      }),
    );
  }
  if (typeof ctx.tabs?.onChange === "function") {
    disposers.push(
      ctx.tabs.onChange(() => {
        const current = activeState;
        if (!current?.client) return;
        current.client.syncTabPaths();
        current.client.pruneBuffers().catch(() => {});
      }),
    );
  }
  if (typeof ctx.vault?.on === "function") {
    try {
      disposers.push(
        ctx.vault.on("rename", (path, oldPath) => {
          const current = activeState;
          if (!current?.client || !oldPath) return;
          current.client.queueRekey([[oldPath, path]]);
        }),
      );
    } catch {
      // vault events may be unavailable without vault permission; tabs.onChange covers it.
    }
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onGlobalKey = (event) => {
      const state = activeState;
      if (!state || state.recording || !state.client) return;
      if (!state.settings.enabled) return;
      if (!isSourceActive(ctx)) return;
      if (event.isComposing || event.defaultPrevented) return;
      if (state.client.composing) return;
      const view = ctx.editor.view();
      if (!view || view.composing || !editorHasFocus(view)) return;
      const raw = state.client.rawMode;
      const mode = state.client.mode;
      if (isConflictingShortcut(state, event, raw, mode)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        state.client.notifyShortcutConflict(event);
        return;
      }
      if (!isWhitelistedShortcut(state, event, raw, mode)) return;
      const key = nvimKey(event);
      if (!key) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      state.client.sendKey(key);
    };
    window.addEventListener("keydown", onGlobalKey, true);
    disposers.push(() => window.removeEventListener("keydown", onGlobalKey, true));
  }

  const cm = ctx.editor.cm || {};
  const { ViewPlugin, EditorView } = cm;
  if (ViewPlugin && EditorView && typeof ctx.editor.registerExtension === "function") {
    disposers.push(
      ctx.editor.registerExtension([
        ViewPlugin.fromClass(
          class {
            constructor(view) {
              this.view = view;
              this.onKeydown = (event) => {
                const state = activeState;
                if (!state?.client) return;
                if (state.client.handleKeydown(view, event)) {
                  event.preventDefault();
                  event.stopImmediatePropagation();
                }
              };
              this.onCompositionStart = () => {
                const state = activeState;
                if (state?.client) {
                  state.client.composing = true;
                  state.client.beginIme(view);
                }
              };
              this.onCompositionEnd = () => {
                const state = activeState;
                if (state?.client) {
                  state.client.composing = false;
                  state.client.endIme(view);
                }
              };
              view.contentDOM.addEventListener("keydown", this.onKeydown, true);
              view.contentDOM.addEventListener("compositionstart", this.onCompositionStart, true);
              view.contentDOM.addEventListener("compositionend", this.onCompositionEnd, true);
              this.onScroll = () => {
                applyRelativeLineNumbers(view);
                const state = activeState;
                if (state?.client) {
                  state.client.repositionFlash();
                  state.client.renderVisualCaret();
                  state.client.scheduleCursorVisibleCheck(view);
                }
              };
              view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
            }
            destroy() {
              this.view.contentDOM.removeEventListener("keydown", this.onKeydown, true);
              this.view.contentDOM.removeEventListener("compositionstart", this.onCompositionStart, true);
              this.view.contentDOM.removeEventListener("compositionend", this.onCompositionEnd, true);
              this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
            }
          },
        ),
        EditorView.updateListener.of((update) => {
          const state = activeState;
          if (
            update.docChanged ||
            update.selectionSet ||
            update.geometryChanged ||
            update.viewportChanged
          ) {
            applyRelativeLineNumbers(update.view);
          }
          if (!state?.client) return;
          if (update.docChanged && !state.incrementalChanges) state.client.onDocChanged(update.view);
          if (update.selectionSet) state.client.onSelectionChanged(update.view);
          if (
            update.docChanged ||
            update.selectionSet ||
            update.geometryChanged ||
            update.viewportChanged
          ) {
            state.client.repositionFlash();
            state.client.renderVisualCaret();
          }
        }),
      ]),
    );
  }
  if (state.incrementalChanges) {
    disposers.push(
      ctx.active.onChange((text, change) => {
        const current = activeState;
        if (!current?.client) return;
        current.client.onActiveChange(text, change);
      }),
    );
  }

  syncMode(ctx);
}

function deactivate() {
  const state = activeState;
  if (!state) return;
  try {
    applyRelativeLineNumbers(state.ctx?.editor?.view?.(), false);
  } catch {
    // Best effort: the host may already have disposed the view.
  }
  activeState = null;

  try {
    state.stopRecording?.();
  } catch {
    // ignore
  }
  try {
    state.domObserver?.disconnect?.();
  } catch {
    // ignore
  }
  try {
    state.style?.remove?.();
  } catch {
    // ignore
  }
  try {
    const disposing = state.client?.dispose?.();
    if (disposing && typeof disposing.catch === "function") disposing.catch(() => {});
  } catch {
    // ignore
  }
  for (const dispose of state.disposers) {
    try {
      if (typeof dispose === "function") dispose();
    } catch {
      // Host registrations may already be gone.
    }
  }
  state.disposers.length = 0;

  const root = document.documentElement;
  root.classList.remove(
    "morz-neovim-reading",
    "morz-neovim-source",
    "morz-neovim-force-code-font",
    "morz-neovim-mode-normal",
    "morz-neovim-mode-insert",
    "morz-neovim-mode-visual",
    "morz-neovim-mode-visual-line",
    "morz-neovim-mode-replace",
    "morz-neovim-mode-cmdline",
    "morz-neovim-selection",
  );
  for (const style of CURSOR_STYLES) {
    root.classList.remove(`morz-neovim-cursor-${style}`);
  }
}

module.exports = {
  activate,
  deactivate,
  __test: {
    encodeMsgpack,
    decodeMsgpack,
    RpcClient,
    disposeRpcAndProcess,
    splitLines,
    lineStartOffset,
    offsetToLineByte,
    lineByteToOffset,
    linesLength,
    linesOffsetToLineByte,
    applyChangesToLines,
    changesToNvimPatches,
    cursorStyleFromModeInfo,
    readModeInfoBatch,
    flashItemsFromExtmarks,
    minimalContiguousChange,
    visualSelectionOffsets,
    visualCaretDisplayOffset,
    marginCaretBox,
    firstGrapheme,
    relativeLineLabel,
    caretShouldBlink,
    setWindowFocused: (value) => {
      windowFocused = !!value;
    },
    dotRepeatSyncLua: NEOVIM_DOTREPEAT_SYNC_LUA,
    dotRepeatRestoreLua: NEOVIM_DOTREPEAT_RESTORE_LUA,
    setTextLua: NEOVIM_SET_TEXT_LUA,
    diffLines,
    lineEventChange,
    buildEventBridgeLua,
    buildMotionMappingsLua,
    classifyCmdline,
    classifyHostCommand,
    parseExTarget,
    stitchCompletion,
    promptKind,
    promptChoiceItems,
    chunkText,
    mergeMessageLines,
    escapeNvimInputText,
    readUiBatch,
    nvimKey,
    mayChangeMode,
    mapNvimMode,
    shortcutEntryFromEvent,
    shortcutSignature,
    eventSignature,
    parseShortcutConfig,
    parseKeyList,
    buildShortcutConfig,
    descriptorFromEvent,
    descriptorNotation,
    descriptorId,
    modeMatches,
    isWhitelistedShortcut,
    isBlacklistedShortcut,
    isConflictingShortcut,
    normalizeShortcutText,
    normalizeSettingsValues,
    parseShortcutConfig,
    formatShortcut,
  },
};

