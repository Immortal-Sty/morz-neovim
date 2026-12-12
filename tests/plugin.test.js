"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("manifest is a valid native Morz plugin manifest", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.sdk, 1);
  assert.match(manifest.id, /^[a-z0-9-]+$/);
  assert.equal(typeof manifest.name, "string");
  assert.equal(typeof manifest.nameI18n?.zh, "string");
  assert.equal(typeof manifest.description, "string");
  assert.equal(typeof manifest.descriptionI18n?.zh, "string");
  assert.equal(
    ["editing", "navigation", "data", "files", "visualization", "ai", "appearance", "integration", "fun", "other"].includes(
      manifest.category,
    ),
    true,
  );
  const allowed = new Set([
    "vault:read",
    "vault:write",
    "workspace",
    "editor:insert",
    "editor:highlight",
    "editor:direct",
    "views",
    "settings",
    "http",
    "tools",
  ]);
  for (const permission of manifest.permissions) {
    assert.equal(allowed.has(permission), true, `unknown permission ${permission}`);
  }
});

test("manifest icon is a repository-relative 128x128 SVG", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.icon, "icon.svg");
  assert.equal(manifest.icon.startsWith("/"), false, "icon path must be repository-relative");
  assert.equal(manifest.icon.split("/").includes(".."), false, "icon path must not contain ..");
  const icon = fs.readFileSync(path.join(root, manifest.icon), "utf8");
  assert.match(icon, /<svg[^>]*viewBox="0 0 128 128"/);
  assert.match(icon, /<rect[^>]*width="128"[^>]*height="128"/);
});

test("main.js follows the native SDK contract", () => {
  const source = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.match(source, /module\.exports\s*=\s*\{[\s\S]*activate[\s\S]*deactivate/);
  assert.match(source, /ctx\.i18n\.t\(/);
  assert.match(source, /ctx\.tools/);
  assert.match(source, /tool\.spawn/);
  assert.match(source, /msgpack/i);
  assert.match(source, /ctx\.editor\.view/);
  assert.match(source, /md-source/);
  assert.match(source, /morz-neovim-reading/);
  assert.match(source, /--monospace/);
  assert.match(source, /vim\.g\.morz/);
  assert.equal(/\bimport\s+/.test(source), false, "main.js must not use ES module imports");
  assert.equal(source.includes("require("), false, "main.js must not use require()");

  for (const forbidden of [
    "window.app",
    "child_process",
    "node:child_process",
    "Deno.run",
    "Bun.spawn",
    "require(\"fs\")",
    "require('fs')",
    "require(\"path\")",
    "require('path')",
    "javascript:",
  ]) {
    assert.equal(source.includes(forbidden), false, `forbidden API: ${forbidden}`);
  }
});

test("activate registers settings, commands, panel, status bar, and scoped CSS", async () => {
  const originalDocument = global.document;
  const originalMutationObserver = global.MutationObserver;
  const style = {
    id: "",
    dataset: {},
    textContent: "",
    remove() {},
  };
  const rootElement = {
    classList: {
      toggles: [],
      toggle(name, value) {
        this.toggles.push([name, value]);
      },
      remove() {},
    },
  };
  global.document = {
    documentElement: rootElement,
    head: { append() {} },
    createElement() {
      return {
        ...style,
        append() {},
        style: {},
        textContent: "",
        className: "",
      };
    },
  };
  global.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  const commands = [];
  const notices = [];
  let schema = null;
  let disposed = 0;
  const view = {
    dom: { classList: { contains: (name) => name === "md-live" } },
    focus() {},
    dispatch() {},
  };
  const ctx = {
    i18n: { t: (_key, values) => values.en },
    manifest: { version: "0.1.0" },
    active: {
      path: () => "notes/a.md",
      text: () => "",
      setText() {},
      cursor: () => ({ line: 0, ch: 0, pos: 0 }),
      selection: () => ({ from: 0, to: 0, text: "", empty: true }),
      replaceRange() {},
      onPathChange: () => () => {},
    },
    editor: {
      view: () => view,
      cm: {
        ViewPlugin: { fromClass: (cls) => ({ cls }) },
        EditorView: { updateListener: { of: (fn) => ({ fn }) } },
      },
      registerExtension: () => () => {},
    },
    ui: {
      command: (command) => {
        commands.push(command);
        return () => {};
      },
      panel: () => () => {},
      statusBar: () => ({ refresh() {} }),
      notice: (message) => notices.push(message),
      openPanel() {},
      viewMode: () => ({ reading: false, focus: false }),
      onViewModeChange: () => () => {},
    },
    settings: {
      get: async () => ({}),
      defineSchema: (value) => {
        schema = value;
      },
      onChange: () => () => {},
    },
    timers: {
      debounce: (fn) => fn,
    },
    onDispose: (fn) => {
      disposed++;
      fn();
    },
  };

  const plugin = require(path.join(root, "main.js"));
  await plugin.activate(ctx);
  assert.equal(commands.length, 3);
  assert.deepEqual(commands.map((command) => command.id), ["start", "stop", "reload"]);
  assert.ok(Array.isArray(schema));
  assert.ok(schema.length >= 6);
  assert.ok(schema.some((field) => field.key === "forceCodeFont"));
  assert.equal(schema.some((field) => field.key === "autoStart"), false);
  assert.equal(schema.some((field) => field.key === "stopOnLeave"), false);
  assert.equal(schema.some((field) => field.key === "cleanMode"), false);
  assert.ok(schema.some((field) => field.key === "extraArgs"));
  assert.ok(schema.some((field) => field.key === "sendToNeovimKeys" && field.type === "textarea"));
  const cursorNormal = schema.find((field) => field.key === "cursorNormal");
  assert.ok(cursorNormal && cursorNormal.type === "select");
  assert.equal(cursorNormal.options.length, 12);
  assert.equal(disposed, 1);
  assert.equal(rootElement.classList.toggles.some(([name, value]) => name === "morz-neovim-cursor-block" && value === true), false);
  plugin.deactivate();
  assert.equal(notices.length, 0);
  assert.ok(rootElement.classList.toggles.some(([name, value]) => name === "morz-neovim-reading" && value === false));

  global.document = originalDocument;
  global.MutationObserver = originalMutationObserver;
});
