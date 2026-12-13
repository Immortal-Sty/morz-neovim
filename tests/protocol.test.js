"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const plugin = require(path.resolve(__dirname, "..", "main.js"));
const {
  encodeMsgpack,
  decodeMsgpack,
  disposeRpcAndProcess,
  splitLines,
  lineStartOffset,
  offsetToLineByte,
  lineByteToOffset,
  linesLength,
  linesOffsetToLineByte,
  applyChangesToLines,
  changesToNvimPatches,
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
  cursorStyleFromModeInfo,
  readModeInfoBatch,
  flashItemsFromExtmarks,
  minimalContiguousChange,
  visualSelectionOffsets,
  visualCaretDisplayOffset,
  marginCaretBox,
  firstGrapheme,
  caretShouldBlink,
  relativeLineLabel,
  diffLines,
  lineEventChange,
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
  formatShortcut,
} = plugin.__test;

test("msgpack round-trips Neovim RPC values", () => {
  const values = [
    null,
    true,
    false,
    0,
    1,
    -1,
    127,
    128,
    -32,
    -128,
    -32768,
    1.5,
    -2.25,
    1e300,
    "hello",
    "你好",
    "🙂",
    [1, "a", true, null],
    { a: 1, b: "x", c: [true, null] },
    { __nvimType: "Buffer", id: 7 },
    { __nvimType: "Window", id: 3 },
  ];
  for (const value of values) {
    const encoded = encodeMsgpack(value);
    const decoded = decodeMsgpack(encoded);
    assert.ok(decoded, `decode failed for ${String(value)}`);
    assert.deepEqual(decoded.value, value);
    assert.equal(decoded.offset, encoded.length);
  }
});

test("msgpack decoder reports incomplete frames", () => {
  const encoded = encodeMsgpack({ hello: "world", list: [1, 2, 3] });
  assert.equal(decodeMsgpack(encoded.slice(0, encoded.length - 1)), null);
});

test("RPC messages are bare msgpack values in the nvim --embed stream", () => {
  const first = encodeMsgpack([0, 1, "nvim_get_mode", []]);
  const second = encodeMsgpack([1, 1, null, { mode: "n" }]);
  const combined = new Uint8Array(first.length + second.length);
  combined.set(first, 0);
  combined.set(second, first.length);
  const decodedFirst = decodeMsgpack(combined);
  assert.deepEqual(decodedFirst.value, [0, 1, "nvim_get_mode", []]);
  const decodedSecond = decodeMsgpack(combined.slice(decodedFirst.offset));
  assert.deepEqual(decodedSecond.value, [1, 1, null, { mode: "n" }]);
});

test("line and UTF-16/byte position helpers round-trip CJK and emoji", () => {
  const text = "abc\n你好🙂\nlast";
  const lines = splitLines(text);
  assert.deepEqual(lines, ["abc", "你好🙂", "last"]);
  assert.equal(lineStartOffset(lines, 0), 0);
  assert.equal(lineStartOffset(lines, 1), 4);
  for (const offset of [0, 2, 4, 6, 8, 9, 13, text.length]) {
    const [line, byteColumn] = offsetToLineByte(text, offset);
    assert.equal(lineByteToOffset(lines, line, byteColumn), offset, `offset ${offset}`);
  }
});

test("line diff finds a minimal replacement", () => {
  assert.equal(diffLines(["a", "b"], ["a", "b"]), null);
  assert.deepEqual(diffLines(["a", "b", "c"], ["a", "x", "c"]), {
    start: 1,
    deleteCount: 1,
    lines: ["x"],
  });
  assert.deepEqual(diffLines(["a"], ["a", "b"]), { start: 1, deleteCount: 0, lines: ["b"] });
});

test("Neovim line events map to correct text ranges", () => {
  const apply = (lines, first, last, data) => {
    const oldText = lines.join("\n");
    const change = lineEventChange(lines, first, last, data);
    return oldText.slice(0, change.from) + change.insert + oldText.slice(change.to);
  };
  assert.equal(apply(["a", "b"], 1, 2, ["x"]), "a\nx");
  assert.equal(apply(["a", "b"], 1, 1, ["x"]), "a\nx\nb");
  assert.equal(apply(["a", "b"], 2, 2, ["x"]), "a\nb\nx");
  assert.equal(apply(["a", "b"], 0, 1, []), "b");
  assert.equal(apply(["a", "b", ""], 2, 2, ["x"]), "a\nb\nx\n");
  assert.equal(apply([""], 0, 1, ["hello"]), "hello");
  assert.equal(apply(["a", "b"], 1, 2, []), "a");
  assert.equal(apply(["a", "b"], 0, 1, []), "b");
  assert.equal(apply(["a", "b"], 0, 2, []), "");
  assert.equal(apply(["a", "b", ""], 2, 3, []), "a\nb");
});

test("structured shortcut config matches KeyboardEvent fields without string parsing", () => {
  const entries = [
    { code: "KeyR", key: "r", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false },
    { code: "KeyF", key: "F", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false },
    { code: "F1", key: "F1", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false },
  ];
  const parsed = parseShortcutConfig(JSON.stringify(entries));
  assert.equal(parsed.error, "");
  assert.equal(parsed.list.length, 3);
  const set = new Set(parsed.list.map(shortcutSignature));
  assert.equal(
    set.has(eventSignature({ code: "KeyR", key: "r", ctrlKey: true })),
    true,
  );
  assert.equal(
    set.has(eventSignature({ code: "KeyF", key: "F", ctrlKey: true, shiftKey: true })),
    true,
  );
  assert.equal(set.has(eventSignature({ code: "KeyR", key: "r", ctrlKey: false })), false);
  assert.equal(formatShortcut(entries[1]), "Ctrl+Shift+F");
  assert.equal(formatShortcut(entries[2]), "F1");
  assert.equal(parseShortcutConfig("{bad json").error, "Invalid JSON");
  assert.deepEqual(parseShortcutConfig("").list, []);
});

test("Neovim notation parses modes, defaults and conflicts", () => {
  const r = descriptorFromEvent({ key: "r", ctrlKey: true });
  assert.equal(descriptorNotation(r), "<C-r>");
  assert.equal(descriptorId(r), descriptorId({ ctrl: true, shift: false, alt: false, meta: false, key: "r" }));
  assert.equal(modeMatches(["i"], "i", "insert"), true);
  assert.equal(modeMatches(["i"], "n", "normal"), false);
  assert.equal(modeMatches(["v"], "V", "visual-line"), true);
  assert.equal(modeMatches(["o"], "no", "normal"), true);
  assert.equal(modeMatches(["n"], "no", "normal"), false);

  const parsed = parseKeyList("i:<C-r>\ni,v:<C-n>\n<A-j>\n", ["<C-z>"], "whitelist");
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.entries.length, 4);
  assert.deepEqual(parsed.entries[0].modes, ["i"]);
  assert.equal(parsed.entries[0].notation, "<C-r>");
  assert.deepEqual(parsed.entries[1].modes, ["i", "v"]);
  assert.deepEqual(parsed.entries[2].modes, null);
  assert.equal(parsed.entries[3].source, "default");

  const invalid = parseKeyList("<C-a><C-b>\nq:<C-a>\n<Foo>", [], "whitelist");
  assert.equal(invalid.errors.length, 3);
  assert.equal(invalid.entries.length, 0);

  const legacy = parseKeyList('[{"key":"r","ctrlKey":true}]', [], "whitelist");
  assert.equal(legacy.errors.length, 0);
  assert.equal(legacy.entries[0].notation, "<C-r>");

  const state = {
    settings: { sendToNeovimKeys: "<C-s>", keepInMorzKeys: "<C-s>" },
  };
  buildShortcutConfig(state);
  assert.match(state.shortcutConfigError, /conflict: <C-s>/);
  assert.equal(state.neovimShortcuts.length, 1);
  assert.equal(isWhitelistedShortcut(state, { key: "s", ctrlKey: true }, "i", "insert"), true);
  assert.equal(isBlacklistedShortcut(state, { key: "s", ctrlKey: true }, "i", "insert"), true);
  assert.equal(isConflictingShortcut(state, { key: "s", ctrlKey: true }, "i", "insert"), true);

  const disjoint = {
    settings: { sendToNeovimKeys: "i:<C-s>", keepInMorzKeys: "n:<C-s>" },
  };
  buildShortcutConfig(disjoint);
  assert.equal(disjoint.shortcutConfigError, "");
  assert.equal(isConflictingShortcut(disjoint, { key: "s", ctrlKey: true }, "i", "insert"), false);
  assert.equal(isConflictingShortcut(disjoint, { key: "s", ctrlKey: true }, "n", "normal"), false);

  const partial = {
    settings: { sendToNeovimKeys: "<C-s>", keepInMorzKeys: "i:<C-s>" },
  };
  buildShortcutConfig(partial);
  assert.equal(isConflictingShortcut(partial, { key: "s", ctrlKey: true }, "i", "insert"), true);
  assert.equal(isConflictingShortcut(partial, { key: "s", ctrlKey: true }, "n", "normal"), false);
  assert.equal(isWhitelistedShortcut(partial, { key: "s", ctrlKey: true }, "n", "normal"), true);

  const withDefaults = { settings: { sendToNeovimKeys: "", keepInMorzKeys: "" } };
  buildShortcutConfig(withDefaults);
  assert.equal(isWhitelistedShortcut(withDefaults, { key: "z", ctrlKey: true }, "n", "normal"), true);
  assert.equal(isWhitelistedShortcut(withDefaults, { key: "y", ctrlKey: true }, "i", "insert"), true);
  assert.equal(isBlacklistedShortcut(withDefaults, { key: "F4", altKey: true }, "i", "insert"), true);
});

test("shortcut settings migrate JSON to notation and force always-on options", () => {
  assert.equal(normalizeShortcutText("[]"), "");
  assert.equal(normalizeShortcutText('[{"key":"r","ctrlKey":true}]'), "<C-r>");
  assert.equal(
    normalizeShortcutText('[{"key":"F","ctrlKey":true,"shiftKey":true}]'),
    "<C-S-f>",
  );
  assert.equal(normalizeShortcutText("<C-r>"), "<C-r>");
  assert.equal(normalizeShortcutText("{bad"), "{bad");

  const settings = {
    sendToNeovimKeys: "[]",
    keepInMorzKeys: "",
    flashLabels: false,
    cmdlinePalette: false,
    cmdlineCompletion: false,
  };
  const patch = normalizeSettingsValues(settings);
  assert.equal(settings.sendToNeovimKeys, "");
  assert.equal(settings.flashLabels, true);
  assert.equal(settings.cmdlinePalette, true);
  assert.equal(settings.cmdlineCompletion, true);
  assert.equal(patch.sendToNeovimKeys, "");
  assert.equal(patch.flashLabels, true);
});

test("KeyboardEvent to Neovim key notation", () => {
  assert.equal(nvimKey({ key: "Escape" }), "<Esc>");
  assert.equal(nvimKey({ key: "Enter" }), "<CR>");
  assert.equal(nvimKey({ key: " ", ctrlKey: false }), "<Space>");
  assert.equal(nvimKey({ key: "r", ctrlKey: true }), "<C-r>");
  assert.equal(nvimKey({ key: "Tab", shiftKey: true }), "<S-Tab>");
  assert.equal(nvimKey({ key: "Shift", shiftKey: true }), "");
  assert.equal(nvimKey({ key: "Control", ctrlKey: true }), "");
  assert.equal(nvimKey({ key: "Alt", altKey: true }), "");
  assert.equal(nvimKey({ key: "Meta", metaKey: true }), "");
  assert.equal(nvimKey({ key: "CapsLock" }), "");
  assert.equal(nvimKey({ key: "AltGraph" }), "");
  assert.equal(nvimKey({ key: "F2" }), "<F2>");
  assert.equal(nvimKey({ key: "F13" }), "<F13>");
  assert.equal(nvimKey({ key: "PrintScreen" }), "");
  assert.equal(nvimKey({ key: "ContextMenu" }), "<Menu>");
  assert.equal(nvimKey({ key: "R", ctrlKey: true, shiftKey: true }), "<C-S-r>");
  assert.equal(nvimKey({ key: "s", metaKey: true }), "<D-s>");
  assert.equal(nvimKey({ key: "F4", altKey: true }), "<A-F4>");
  assert.equal(nvimKey({ key: "Tab", ctrlKey: true, shiftKey: true }), "<C-S-Tab>");
  assert.equal(nvimKey({ key: " ", shiftKey: true }), "<S-Space>");
  assert.equal(mapNvimMode("i"), "insert");
  assert.equal(mapNvimMode("V"), "visual-line");
  assert.equal(mapNvimMode("n"), "normal");
  assert.equal(mapNvimMode("Rc"), "replace");
  assert.equal(mapNvimMode("s"), "visual");
  assert.equal(mapNvimMode("\x16"), "visual");
  assert.equal(mapNvimMode("c"), "cmdline");
  assert.equal(mapNvimMode("rm"), "normal");
  assert.equal(mayChangeMode("i"), true);
  assert.equal(mayChangeMode("h"), false);
});

test("line helpers compute text length without joining", () => {
  assert.equal(linesLength([""]), 0);
  assert.equal(linesLength(["a"]), 1);
  assert.equal(linesLength(["a", "b"]), 3);
  assert.equal(linesLength(["", ""]), 1);
});

test("line offsets convert to byte columns without re-splitting", () => {
  assert.deepEqual(linesOffsetToLineByte(["abc", "你好"], 0), [0, 0]);
  assert.deepEqual(linesOffsetToLineByte(["abc", "你好"], 2), [0, 2]);
  assert.deepEqual(linesOffsetToLineByte(["abc", "你好"], 4), [1, 0]);
  assert.deepEqual(linesOffsetToLineByte(["abc", "你好"], 5), [1, 3]);
});

test("incremental changes map to nvim_buf_set_text patches", () => {
  assert.deepEqual(changesToNvimPatches(["abc"], [{ from: 1, to: 1, insert: "X" }]), [
    { startLine: 0, startColumn: 1, endLine: 0, endColumn: 1, lines: ["X"] },
  ]);
  assert.deepEqual(changesToNvimPatches(["你好"], [{ from: 1, to: 1, insert: "🙂" }]), [
    { startLine: 0, startColumn: 3, endLine: 0, endColumn: 3, lines: ["🙂"] },
  ]);
  assert.deepEqual(
    changesToNvimPatches(["ab", "cd"], [{ from: 1, to: 4, insert: "X\nY" }]),
    [{ startLine: 0, startColumn: 1, endLine: 1, endColumn: 1, lines: ["X", "Y"] }],
  );
  assert.deepEqual(changesToNvimPatches(["abc"], [{ from: 1, to: 2, insert: "" }]), [
    { startLine: 0, startColumn: 1, endLine: 0, endColumn: 2, lines: [""] },
  ]);
});

test("applyChangesToLines applies ascending changes to the right text", () => {
  assert.deepEqual(applyChangesToLines(["abc"], [{ from: 1, to: 1, insert: "X" }]), ["aXbc"]);
  assert.deepEqual(applyChangesToLines(["ab", "cd"], [{ from: 1, to: 4, insert: "X\nY" }]), [
    "aX",
    "Yd",
  ]);
  assert.deepEqual(
    applyChangesToLines(["abc"], [
      { from: 0, to: 1, insert: "A" },
      { from: 2, to: 3, insert: "C" },
    ]),
    ["AbC"],
  );
});

test("typed command lines classify save and quit commands", () => {
  assert.deepEqual(classifyCmdline("w"), { kind: "save", command: "w" });
  assert.deepEqual(classifyCmdline(" w "), { kind: "save", command: "w" });
  assert.equal(classifyCmdline("wq").kind, "save-close");
  assert.equal(classifyCmdline("x!").kind, "save-close");
  assert.equal(classifyCmdline("q!").kind, "close");
  assert.equal(classifyCmdline("qa!").kind, "quit-app");
  assert.equal(classifyCmdline("e notes/a.md").kind, "other");
  assert.equal(classifyCmdline("").kind, "other");
});

test("command palette host commands are separated from Ex commands", () => {
  assert.equal(classifyHostCommand("w").kind, "save");
  assert.equal(classifyHostCommand("write!").kind, "save");
  assert.equal(classifyHostCommand("wq").kind, "save-close");
  assert.equal(classifyHostCommand("x!").kind, "save-close");
  assert.equal(classifyHostCommand("q").kind, "close");
  assert.equal(classifyHostCommand("q!").kind, "force-close");
  assert.equal(classifyHostCommand("qa").kind, "quit-all");
  assert.equal(classifyHostCommand("wa").kind, "save-all");
  assert.equal(classifyHostCommand("e notes/a.md").kind, "reload");
  assert.equal(classifyHostCommand("w notes/a.md").kind, "save-as");
  assert.equal(classifyHostCommand("w notes/a.md").target, "notes/a.md");
  assert.equal(classifyHostCommand('w "notes/a b.md"').target, "notes/a b.md");
  assert.equal(classifyHostCommand("saveas notes/a.md").target, "notes/a.md");
  assert.equal(classifyHostCommand("wq notes/a.md").kind, "save-as-close");
  assert.equal(classifyHostCommand("wq notes/a.md").target, "notes/a.md");
  assert.equal(classifyHostCommand("saveas").kind, "save-as");
  assert.equal(classifyHostCommand("saveas").target, "");
  assert.equal(classifyHostCommand("w !echo hi").kind, "unsupported-shell");
  assert.equal(parseExTarget("w notes/a\\ b.md"), "notes/a b.md");
  assert.equal(parseExTarget("w \"notes/a b.md\""), "notes/a b.md");
  assert.equal(parseExTarget("sp notes/a.md"), "");
  assert.equal(classifyHostCommand("sp notes/a.md").kind, "unsupported-split");
  assert.equal(classifyHostCommand("!echo hi").kind, "unsupported-shell");
  assert.equal(classifyHostCommand("s/a/b/g").kind, "other");
});

test("command completion stitches the last token back into the full line", () => {
  assert.equal(stitchCompletion("e cap", "capture.js"), "e capture.js");
  assert.equal(stitchCompletion("e ", "capture.js"), "e capture.js");
  assert.equal(stitchCompletion("set nu", "number"), "set number");
  assert.equal(stitchCompletion("w", "wq"), "wq");
  assert.equal(stitchCompletion("", "write"), "write");
  assert.equal(stitchCompletion("s/a", ""), "s/a");
});

test("prompt kinds distinguish input, choices and key prompts", () => {
  assert.equal(promptKind("Name: "), "input");
  assert.equal(promptKind("[Y]es, (N)o: "), "choice");
  assert.equal(promptKind("replace with XYZ? (y)es/(n)o/(a)ll/(q)uit/(l)ast"), "choice");
  assert.equal(promptKind("Press any key to continue"), "key");
  assert.deepEqual(
    promptChoiceItems("[Y]es, (N)o: ").map((item) => item.value),
    ["y", "n"],
  );
  assert.ok(promptChoiceItems("replace with XYZ? (y)es/(n)o/(a)ll/(q)uit/(l)ast").length >= 5);
});

test("message chunks accept chunk arrays, strings and plain text objects", () => {
  assert.equal(chunkText([[0, "hello", 0]]), "hello");
  assert.equal(chunkText("plain"), "plain");
  assert.equal(chunkText([{ text: "object" }, "!"],), "object!");
  assert.equal(chunkText(null), "");
});

test("message lines merge replace_last and append events", () => {
  let lines = [];
  lines = mergeMessageLines(lines, "one", false, false);
  lines = mergeMessageLines(lines, "two", false, false);
  lines = mergeMessageLines(lines, "three", true, false);
  lines = mergeMessageLines(lines, "!", false, true);
  assert.deepEqual(lines, ["one", "three!"]);
});

test("prompt text escapes Neovim key notation and UI batches are recognized", () => {
  assert.equal(escapeNvimInputText("a<b"), "a<lt>b");
  assert.equal(readUiBatch(["cmdline_show", []]).name, "cmdline_show");
  assert.equal(readUiBatch(["msg_show", []]).name, "msg_show");
  assert.equal(readUiBatch(["grid_line", []]), null);
});

test("flash extmarks map to labels and match ranges", () => {
  const lines = ["abcdefghij", "klmnop"];
  const marks = [
    [1, 0, 4, { virt_text: [["s", "FlashLabel"]], virt_text_pos: "overlay" }],
    [2, 1, 1, { end_row: 1, end_col: 4, hl_group: "FlashMatch" }],
    [3, 1, 0, { virt_text: [["a", "FlashLabel"], ["b", "FlashLabel"]] }],
    [4, 0, 0, { virt_text: [], end_row: 0, end_col: 1, hl_group: "FlashCurrent" }],
  ];
  const items = flashItemsFromExtmarks(marks, lines);
  assert.deepEqual(items.labels, [
    { from: 4, text: "s", hl: "FlashLabel" },
    { from: 11, text: "ab", hl: "FlashLabel" },
  ]);
  assert.deepEqual(items.ranges, [
    { from: 12, to: 15, hl: "FlashMatch" },
    { from: 0, to: 1, hl: "FlashCurrent" },
  ]);
  assert.deepEqual(flashItemsFromExtmarks([], lines), { labels: [], ranges: [] });
});

test("minimal contiguous change reports inserted text and deletions", () => {
  assert.deepEqual(minimalContiguousChange("abc", "abXc"), { deleted: "", inserted: "X" });
  assert.deepEqual(minimalContiguousChange("abc", "ac"), { deleted: "b", inserted: "" });
  assert.deepEqual(minimalContiguousChange("abc", "aXYc"), { deleted: "b", inserted: "XY" });
  assert.deepEqual(minimalContiguousChange("ab", "ab\ncd"), { deleted: "", inserted: "\ncd" });
  assert.deepEqual(minimalContiguousChange("same", "same"), { deleted: "", inserted: "" });
});

test("visual selections map anchor and head", () => {
  const lines = ["abcdef", "ghij"];
  assert.deepEqual(visualSelectionOffsets(lines, "visual", 0, 3, [1, 1]), {
    anchor: 0,
    head: 4,
  });
  assert.deepEqual(visualSelectionOffsets(lines, "visual", 0, 0, [1, 4]), {
    anchor: 4,
    head: 0,
  });
  assert.deepEqual(visualSelectionOffsets(lines, "visual-line", 0, 2, [1, 1]), {
    anchor: 0,
    head: 7,
  });
  assert.deepEqual(visualSelectionOffsets(lines, "visual-line", 1, 1, [1, 1]), {
    anchor: 0,
    head: 11,
  });
  assert.deepEqual(visualSelectionOffsets(lines, "visual-line", 0, 1, [2, 1]), {
    anchor: 11,
    head: 0,
  });
  assert.deepEqual(visualSelectionOffsets(lines, "visual", 0, 2, null), {
    anchor: 2,
    head: 2,
  });
});

test("selected line break moves the visual caret to the next line start", () => {
  const lines = ["abcdef", "ghij"];
  const text = lines.join("\n");
  const cursor = lineByteToOffset(lines, 0, 6);
  assert.equal(cursor, 6);
  const selection = visualSelectionOffsets(lines, "visual", 0, 6, [1, 1]);
  assert.deepEqual(selection, { anchor: 0, head: 7 });
  const lineBreakAtCursor = text.slice(cursor, cursor + 1) === "\n";
  assert.equal(
    visualCaretDisplayOffset("visual", cursor, selection.head, lineBreakAtCursor),
    7,
  );
  // The last character is not a line break: keep the caret on its own cell.
  const lastChar = lineByteToOffset(lines, 0, 5);
  const lastSelection = visualSelectionOffsets(lines, "visual", 0, 5, [1, 1]);
  assert.equal(
    visualCaretDisplayOffset(
      "visual",
      lastChar,
      lastSelection.head,
      text.slice(lastChar, lastChar + 1) === "\n",
    ),
    lastChar,
  );
  // Linewise and normal modes never move into the left margin.
  assert.equal(visualCaretDisplayOffset("visual-line", cursor, 7, true), cursor);
  assert.equal(visualCaretDisplayOffset("normal", cursor, 7, true), cursor);
  // A reverse selection keeps the caret on the line-end cell.
  assert.equal(visualCaretDisplayOffset("visual", cursor, cursor, true), cursor);
});

test("margin caret box ends at the first character and never overlaps it", () => {
  assert.deepEqual(marginCaretBox(100, 8), { left: 92, width: 8 });
  assert.deepEqual(marginCaretBox(100.6, 8), { left: 92, width: 8 });
  assert.deepEqual(marginCaretBox(3, 8), { left: 0, width: 3 });
  assert.deepEqual(marginCaretBox(0.4, 8), { left: 0, width: 2 });
});

test("block caret resolves one visible grapheme", () => {
  assert.equal(firstGrapheme("abc"), "a");
  assert.equal(firstGrapheme("😀x"), "😀");
  assert.equal(firstGrapheme("e\u0301x"), "e\u0301");
  assert.equal(firstGrapheme("\nrest"), "");
  assert.equal(firstGrapheme("\r\nrest"), "");
  assert.equal(firstGrapheme("\trest"), "");
  assert.equal(firstGrapheme(""), "");
});

test("relative line labels keep the absolute number on the cursor line", () => {
  assert.equal(relativeLineLabel(5, 5), "5");
  assert.equal(relativeLineLabel(4, 5), "1");
  assert.equal(relativeLineLabel(6, 5), "1");
  assert.equal(relativeLineLabel(1, 5), "4");
  assert.equal(relativeLineLabel(50, 5), "45");
  assert.equal(relativeLineLabel(50, 1), "49");
});

test("overlay caret only blinks while its editor has focus", () => {
  const view = (empty, focused) => ({
    hasFocus: focused,
    state: { selection: { main: { empty } } },
  });
  assert.equal(caretShouldBlink(view(true, false)), false);
  assert.equal(caretShouldBlink(view(false, true)), false);
  assert.equal(caretShouldBlink(null), false);
  assert.equal(
    caretShouldBlink({
      hasFocus: true,
      state: { selection: { main: { empty: true } } },
    }),
    true,
  );
});

test("overlay caret stays solid while the app window is inactive", () => {
  const setWindowFocused = plugin.__test.setWindowFocused;
  const view = {
    hasFocus: true,
    state: { selection: { main: { empty: true } } },
  };
  setWindowFocused(false);
  assert.equal(caretShouldBlink(view), false);
  setWindowFocused(true);
  assert.equal(caretShouldBlink(view), true);
});

test("motion mappings delegate gj/gk to the plugin", () => {
  const lua = plugin.__test.buildMotionMappingsLua(9);
  assert.match(lua, /local channel = 9/);
  assert.match(lua, /vim\.rpcnotify\(channel, "morz_motion"/);
  assert.match(lua, /maparg\("gj", "n"\)/);
  assert.match(lua, /vim\.v\.count1/);
});

test("guicursor mode_info maps to plugin cursor styles", () => {
  assert.equal(cursorStyleFromModeInfo({ cursor_shape: "block" }), "block");  assert.equal(cursorStyleFromModeInfo({ cursor_shape: "vertical", cell_percentage: 25 }), "bar-thin");
  assert.equal(cursorStyleFromModeInfo({ cursor_shape: "vertical", cell_percentage: 50 }), "bar");
  assert.equal(cursorStyleFromModeInfo({ cursor_shape: "vertical", cell_percentage: 80 }), "bar-thick");
  assert.equal(
    cursorStyleFromModeInfo({ cursor_shape: "horizontal", cell_percentage: 20 }),
    "underline-thin",
  );
  assert.equal(
    cursorStyleFromModeInfo({ cursor_shape: "horizontal", cell_percentage: 50 }),
    "underline",
  );
  assert.equal(
    cursorStyleFromModeInfo({ cursor_shape: "horizontal", cell_percentage: 90 }),
    "underline-thick",
  );
  assert.equal(cursorStyleFromModeInfo(null), null);
});

test("mode_info redraw params support packed and flat shapes", () => {
  const modeInfo = [{ cursor_shape: "block" }, { cursor_shape: "vertical", cell_percentage: 25 }];
  assert.deepEqual(readModeInfoBatch(["mode_info_set", [true, modeInfo]]), {
    kind: "info",
    enabled: true,
    modeInfo,
  });
  assert.deepEqual(readModeInfoBatch(["mode_info_set", false, modeInfo]), {
    kind: "info",
    enabled: false,
    modeInfo,
  });
  assert.deepEqual(readModeInfoBatch(["mode_change", ["insert", 1]]), { kind: "mode", index: 1 });
  assert.deepEqual(readModeInfoBatch(["mode_change", "insert", 1]), { kind: "mode", index: 1 });
  assert.equal(readModeInfoBatch(["grid_line", 1, 2]), null);
});

function fakeProcess() {
  const listeners = { data: [], stderr: [], exit: [] };
  return {
    write: async () => {},
    onData(cb) {
      listeners.data.push(cb);
      return () => {};
    },
    onStderr(cb) {
      listeners.stderr.push(cb);
      return () => {};
    },
    onExit(cb) {
      listeners.exit.push(cb);
      return () => {};
    },
    end: async () => {},
    kill: async () => {},
    emit(chunk, sequence) {
      for (const cb of listeners.data) cb(chunk, { sequence });
    },
    exit(code, signal, reason) {
      for (const cb of listeners.exit) cb(code, signal, { code, signal, reason });
    },
  };
}

function fakeTimers() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
}

test("RPC feed accepts chunks split anywhere and tracks sequence", () => {
  const { RpcClient } = plugin.__test;
  const proc = fakeProcess();
  const notifications = [];
  const rpc = new RpcClient(proc, (method, params) => notifications.push([method, params]), () => {}, fakeTimers());
  const frame = encodeMsgpack([2, "morz_events", ["CursorMoved", "n", 1, 0, 1, 7]]);
  for (let i = 0; i < frame.length; i++) proc.emit(frame.subarray(i, i + 1), i);
  assert.deepEqual(notifications, [["morz_events", ["CursorMoved", "n", 1, 0, 1, 7]]]);
  const info = rpc.streamInfo();
  assert.equal(info.sequence, frame.length - 1);
  assert.equal(info.gaps, 0);
  rpc.dispose();
});

test("RPC stream records sequence gaps and exit reasons", () => {
  const { RpcClient } = plugin.__test;
  const proc = fakeProcess();
  const notifications = [];
  const errors = [];
  const rpc = new RpcClient(proc, (method) => notifications.push(method), (error) => errors.push(error), fakeTimers());
  const first = encodeMsgpack([2, "a", []]);
  const second = encodeMsgpack([2, "b", []]);
  proc.emit(first, 0);
  proc.emit(second, 2);
  assert.deepEqual(notifications, ["a", "b"]);
  assert.equal(rpc.streamInfo().gaps, 1);
  proc.exit(1, null, "output_limit");
  assert.equal(errors.at(-1).code, "output_limit");
  assert.match(errors.at(-1).message, /output_limit/);
  assert.equal(rpc.streamInfo().exit.reason, "output_limit");
});

test("dispose closes RPC and starts one kill without waiting", () => {
  const calls = [];
  let releaseKill;
  const killResult = new Promise((resolve) => {
    releaseKill = resolve;
  });
  const rpc = {
    dispose: () => calls.push("rpc.dispose"),
    request: () => {
      calls.push("rpc.request");
      return Promise.resolve();
    },
  };
  const proc = {
    end: () => {
      calls.push("end");
      return Promise.resolve();
    },
    kill: () => {
      calls.push("kill");
      return killResult;
    },
  };
  assert.equal(disposeRpcAndProcess(rpc, proc), undefined);
  assert.deepEqual(calls, ["rpc.dispose", "kill"]);
  assert.doesNotThrow(() => disposeRpcAndProcess(null, null));
  releaseKill();
});

test("event bridge Lua targets the session channel and cursor/mode autocmds", () => {
  const lua = plugin.__test.buildEventBridgeLua(42);
  assert.match(lua, /local channel = 42/);
  assert.match(lua, /vim\.rpcnotify\(channel, "morz_events"/);
  assert.match(lua, /"CursorMoved"/);
  assert.match(lua, /"CursorMovedI"/);
  assert.match(lua, /"ModeChanged"/);
  assert.match(lua, /nvim_win_get_cursor/);
});
