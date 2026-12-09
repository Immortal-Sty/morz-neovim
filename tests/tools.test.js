"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const plugin = require(path.join(root, "main.js"));
const { decodeMsgpack, encodeMsgpack } = plugin.__test;

function makeDom() {
  const rootElement = {
    classList: {
      values: new Map(),
      toggle(name, value) {
        this.values.set(name, !!value);
      },
      remove(...names) {
        for (const name of names) this.values.delete(name);
      },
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
  return rootElement;
}

test("ctx.tools bridge starts Neovim, performs handshake, and syncs a buffer", async () => {
  const rootElement = makeDom();
  const calls = [];
  const notices = [];
  const spawnArgs = [];
  let killed = false;
  let getCalls = 0;
  const dataListeners = [];
  const dispatchCalls = [];
  const commands = new Map();
  const enabledValues = [];
  let viewModeHandler = null;
  let reading = false;

  const view = {
    state: {
      doc: { toString: () => "hello\n", length: 6 },
      selection: { main: { head: 0 } },
    },
    dom: { classList: { contains: (name) => name === "md-source" } },
    contentDOM: { addEventListener() {}, removeEventListener() {} },
    composing: false,
    focus() {},
    dispatch(spec) {
      dispatchCalls.push(spec);
    },
  };

  const emitNotification = (message) => {
    const frame = encodeMsgpack(message);
    for (const listener of dataListeners) listener(frame);
  };

  const process = {
    write: async (frame) => {
      const decoded = decodeMsgpack(frame);
      assert.ok(decoded, "RPC frame must decode");
      const message = decoded.value;
      if (message[0] !== 0) return;
      const [, id, method, params] = message;
      calls.push({ method, params });
      let result = null;
      if (method === "nvim_get_api_info") {
        result = [1, { version: { major: 0, minor: 10, patch: 4 } }];
      } else if (method === "nvim_create_buf") {
        result = { __nvimType: "Buffer", id: 1 };
      } else if (method === "nvim_get_mode") {
        result = { mode: "n", blocking: false };
      } else if (method === "nvim_win_get_cursor") {
        result = [1, 0];
      } else if (method === "nvim_get_var") {
        result = 1;
      }
      queueMicrotask(() => {
        const frame = encodeMsgpack([1, id, null, result]);
        for (const listener of dataListeners) listener(frame);
        if (method === "nvim_buf_attach") {
          queueMicrotask(() =>
            emitNotification([
              2,
              "nvim_buf_lines_event",
              [params[0], 1, 0, -1, ["hello", ""], false],
            ]),
          );
        }
      });
    },
    onData(listener) {
      dataListeners.push(listener);
      return () => {};
    },
    onStderr() {
      return () => {};
    },
    onExit() {
      return () => {};
    },
    end: async () => {},
    kill: async () => {
      killed = true;
    },
  };

  const tool = {
    version: "0.10.4",
    source: "system",
    spawn(args) {
      spawnArgs.push(args);
      return process;
    },
  };

  const ctx = {
    i18n: { t: (_key, values) => values.en },
    manifest: { version: "0.1.0" },
    tools: {
      list: () => [],
      get: async (id) => {
        assert.equal(id, "neovim");
        getCalls++;
        return tool;
      },
    },
    active: {
      path: () => "notes/a.md",
      text: () => "hello\n",
      setText() {},
      cursor: () => ({ line: 0, ch: 0, pos: 0 }),
      selection: () => ({ from: 0, to: 0, text: "", empty: true }),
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
      viewMode: () => ({ reading, focus: false }),
      onViewModeChange: (handler) => {
        viewModeHandler = handler;
        return () => {};
      },
    },
    settings: {
      get: async () => ({}),
      set: async (patch) => {
        if ("enabled" in patch) enabledValues.push(patch.enabled);
      },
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

  await plugin.activate(ctx);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(getCalls, 1);
  assert.equal(spawnArgs.length, 1);
  assert.ok(spawnArgs[0].some((arg) => arg.includes("g:morz_plugin")));
  assert.ok(spawnArgs[0].some((arg) => arg.includes("g:morz_version")));
  const methods = calls.map((call) => call.method);
  for (const method of [
    "nvim_get_api_info",
    "nvim_set_client_info",
    "nvim_create_buf",
    "nvim_buf_set_lines",
    "nvim_buf_attach",
    "nvim_set_current_buf",
    "nvim_win_set_cursor",
    "nvim_get_mode",
    "nvim_get_var",
  ]) {
    assert.ok(methods.includes(method), `expected ${method} RPC`);
  }
  assert.equal(rootElement.classList.values.get("morz-neovim-force-code-font"), true);
  assert.equal(rootElement.classList.values.get("morz-neovim-cursor-block"), true);
  assert.equal(rootElement.classList.values.get("morz-neovim-reading"), false);
  assert.equal(notices.some((entry) => entry.options?.kind === "error"), false);

  emitNotification([
    2,
    "nvim_buf_lines_event",
    [{ __nvimType: "Buffer", id: 1 }, 2, 0, 1, ["hello world"], false],
  ]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(
    dispatchCalls.some((spec) => spec.changes?.insert === "hello world\n"),
    "Neovim line events should update the editor",
  );

  reading = true;
  viewModeHandler?.();
  assert.equal(rootElement.classList.values.get("morz-neovim-reading"), true);

  await commands.get("start").run();
  assert.equal(spawnArgs.length, 1, "start must not spawn when already connected");
  assert.equal(enabledValues.at(-1), true);

  await commands.get("stop").run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(killed, true);
  assert.equal(enabledValues.at(-1), false);

  killed = false;
  reading = false;
  await commands.get("reload").run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawnArgs.length, 2, "reload must spawn a new Neovim process");
  assert.equal(enabledValues.at(-1), true);

  plugin.deactivate();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(killed, true);
});

