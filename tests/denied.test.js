"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("denied tool consent does not auto-retry until the user connects again", async () => {
  const originalDocument = global.document;
  const originalMutationObserver = global.MutationObserver;
  const rootElement = {
    classList: { toggle() {}, remove() {} },
  };
  global.document = {
    documentElement: rootElement,
    head: { append() {} },
    createElement() {
      return {
        id: "",
        dataset: {},
        textContent: "",
        className: "",
        style: {},
        append() {},
        remove() {},
      };
    },
  };
  global.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  let getCalls = 0;
  const notices = [];
  const commands = new Map();
  let viewModeHandler = null;
  const view = {
    dom: { classList: { contains: (name) => name === "md-source" } },
    state: { doc: { toString: () => "" }, selection: { main: { head: 0 } } },
    contentDOM: { addEventListener() {}, removeEventListener() {} },
    dispatch() {},
    focus() {},
  };
  const ctx = {
    i18n: { t: (_key, values) => values.en },
    manifest: { version: "0.1.0" },
    tools: {
      list: () => [],
      get: async () => {
        getCalls++;
        const error = new Error("denied");
        error.code = "tool_denied";
        throw error;
      },
    },
    active: {
      path: () => "notes/a.md",
      text: () => "",
      cursor: () => ({ pos: 0 }),
      selection: () => ({ from: 0, to: 0 }),
      replaceRange() {},
      onPathChange: () => () => {},
    },
    editor: {
      view: () => view,
      mode: () => "source",
      cm: {
        ViewPlugin: { fromClass: (cls) => ({ cls }) },
        EditorView: { updateListener: { of: (fn) => ({ fn }) } },
      },
      registerExtension: () => () => {},
    },
    ui: {
      command: (command) => {
        commands.set(command.id, command);
        return () => {};
      },
      panel: () => () => {},
      statusBar: () => ({ refresh() {} }),
      notice: (message, options) => notices.push({ message, options }),
      openPanel() {},
      viewMode: () => ({ reading: false, focus: false }),
      onViewModeChange: (handler) => {
        viewModeHandler = handler;
        return () => {};
      },
    },
    settings: {
      get: async () => ({}),
      defineSchema() {},
      onChange: () => () => {},
    },
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clear: (id) => clearTimeout(id),
      debounce: (fn) => fn,
    },
    onDispose() {},
  };

  const plugin = require(path.join(root, "main.js"));
  await plugin.activate(ctx);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(getCalls, 1);
  assert.equal(notices.filter((entry) => entry.options?.kind === "error").length, 1);

  viewModeHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(getCalls, 1, "automatic sync must not retry a denied tool");

  await commands.get("start").run();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(getCalls, 2, "explicit connect should retry");

  plugin.deactivate();
  global.document = originalDocument;
  global.MutationObserver = originalMutationObserver;
});
