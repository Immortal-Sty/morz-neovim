"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("missing tools runtime in source mode reports once and leaves the editor usable", async () => {
  const originalDocument = global.document;
  const originalMutationObserver = global.MutationObserver;
  const rootElement = {
    classList: {
      values: new Map(),
      toggle(name, value) {
        this.values.set(name, !!value);
      },
      remove() {},
    },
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

  const notices = [];
  const view = {
    dom: {
      classList: {
        contains(name) {
          return name === "md-source";
        },
      },
    },
    focus() {},
    dispatch() {},
  };
  const ctx = {
    i18n: { t: (_key, values) => values.en },
    manifest: { version: "0.1.0" },
    active: {
      path: () => "notes/a.md",
      text: () => "",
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
      command: () => () => {},
      panel: () => () => {},
      statusBar: () => ({ refresh() {} }),
      notice: (message, options) => notices.push({ message, options }),
      openPanel() {},
      viewMode: () => ({ reading: false, focus: false }),
      onViewModeChange: () => () => {},
    },
    settings: {
      get: async () => ({}),
      defineSchema() {},
      onChange: () => () => {},
    },
    timers: { debounce: (fn) => fn },
    onDispose() {},
  };

  const plugin = require(path.join(root, "main.js"));
  await plugin.activate(ctx);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.kind, "error");
  assert.match(notices[0].message, /desktop tools|工具运行时/i);
  assert.equal(rootElement.classList.values.get("morz-neovim-reading"), false);
  plugin.deactivate();

  global.document = originalDocument;
  global.MutationObserver = originalMutationObserver;
});
