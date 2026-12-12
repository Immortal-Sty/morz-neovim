"use strict";

// Real Neovim integration harness (M0).
// Skips automatically when `nvim` is not on PATH, so unit-only environments
// still pass. Uses the plugin's real msgpack codec + RpcClient against
// `nvim --embed`, including the autocmd event bridge.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const plugin = require(path.resolve(__dirname, "..", "main.js"));
const { RpcClient, buildEventBridgeLua, buildMotionMappingsLua } = plugin.__test;

function hasNvim() {
  try {
    return spawnSync("nvim", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

const maybe = hasNvim() ? test : test.skip;

function createProcessAdapter(child) {
  const data = [];
  const stderr = [];
  const exits = [];
  const stats = { bytesIn: 0, bytesOut: 0, queuedBytes: 0, deliveredChunks: 0, droppedChunks: 0 };
  child.stdout.on("data", (buffer) => {
    const chunk = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const sequence = stats.deliveredChunks++;
    stats.bytesOut += chunk.length;
    for (const cb of data) cb(chunk, { sequence });
  });
  child.stderr.on("data", (buffer) => {
    const chunk = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    for (const cb of stderr) cb(chunk);
  });
  child.on("exit", (code, signal) => {
    for (const cb of exits) cb(code, signal, { code, signal, reason: "exit" });
  });
  return {
    write(payload) {
      stats.bytesIn += payload.length;
      child.stdin.write(Buffer.from(payload));
      return Promise.resolve();
    },
    onData(cb) {
      data.push(cb);
      return () => {
        const index = data.indexOf(cb);
        if (index >= 0) data.splice(index, 1);
      };
    },
    onStderr(cb) {
      stderr.push(cb);
      return () => {};
    },
    onExit(cb) {
      exits.push(cb);
      return () => {};
    },
    stats: () => stats,
    end() {
      child.stdin.end();
      return Promise.resolve();
    },
    kill() {
      child.kill();
      return Promise.resolve();
    },
  };
}

function waitFor(predicate, timeout = 6000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value = null;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeout) {
        reject(new Error("timed out waiting for Neovim"));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

maybe("real nvim --embed: handshake, buffer sync and autocmd events", async (t) => {
  const child = spawn("nvim", ["-N", "--clean", "--embed"], { stdio: ["pipe", "pipe", "pipe"] });
  const proc = createProcessAdapter(child);
  const events = [];
  const timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
  const rpc = new RpcClient(
    proc,
    (method, params) => {
      if (method === "morz_events") events.push(params);
    },
    () => {},
    timers,
  );
  t.after(() => {
    try {
      rpc.dispose();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  const info = await rpc.request("nvim_get_api_info", []);
  assert.ok(Array.isArray(info), "nvim_get_api_info returns [channel, metadata]");
  const channel = info[0];
  assert.equal(typeof channel, "number");

  await rpc.request("nvim_ui_attach", [80, 24, { rgb: true }]);
  const buf = await rpc.request("nvim_create_buf", [true, false]);
  await rpc.request("nvim_buf_set_lines", [buf, 0, -1, false, ["hello", "world", ""]]);
  await rpc.request("nvim_set_current_buf", [buf]);
  await rpc.request("nvim_exec_lua", [buildEventBridgeLua(channel), []]);

  await rpc.request("nvim_input", ["i"]);
  await waitFor(() => events.some((event) => event[1] === "i"));
  await rpc.request("nvim_input", ["X"]);
  await rpc.request("nvim_input", ["<Esc>"]);
  await waitFor(() =>
    events.some((event) => event[0] === "ModeChanged" && event[1] === "n"),
  );
  // Trigger a deterministic CursorMoved pair instead of relying on the timing of
  // the insert-mode cursor event.
  await rpc.request("nvim_input", ["h"]);
  await rpc.request("nvim_input", ["l"]);

  const lines = await rpc.request("nvim_buf_get_lines", [buf, 0, -1, false]);
  assert.deepEqual(lines, ["Xhello", "world", ""]);

  await waitFor(() =>
    events.some(
      (event) =>
        (event[0] === "CursorMovedI" || event[0] === "CursorMoved") &&
        event[2] === 1 &&
        event[3] === 1,
    ),
  );
  const cursorEvents = events.filter(
    (event) => event[0] === "CursorMovedI" || event[0] === "CursorMoved",
  );
  assert.ok(
    cursorEvents.some((event) => event[2] === 1 && event[3] === 1),
    "cursor event carries 1-based row and 0-based byte column",
  );

  const info2 = rpc.streamInfo();
  assert.equal(info2.gaps, 0, "stdout chunks must be delivered in sequence");
  assert.ok(info2.bytesOut > 0);

  await rpc.request("nvim_command", ["qa!"]).catch(() => {});
});

maybe("real nvim: undojoin merges API edits into one undo block", async (t) => {
  const child = spawn("nvim", ["-N", "--clean", "--embed"], { stdio: ["pipe", "pipe", "pipe"] });
  const proc = createProcessAdapter(child);
  const timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
  const rpc = new RpcClient(proc, () => {}, () => {}, timers);
  t.after(() => {
    try {
      rpc.dispose();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  await rpc.request("nvim_get_api_info", []);
  await rpc.request("nvim_ui_attach", [80, 24, { rgb: true }]);
  const buf = await rpc.request("nvim_create_buf", [true, false]);
  await rpc.request("nvim_buf_set_lines", [buf, 0, -1, false, ["abc"]]);
  await rpc.request("nvim_set_current_buf", [buf]);

  // Drop the initial load from the undo history.
  const levels = await rpc.request("nvim_buf_get_option", [buf, "undolevels"]);
  await rpc.request("nvim_buf_set_option", [buf, "undolevels", -1]);
  await rpc.request("nvim_buf_set_lines", [buf, 0, 0, false, []]);
  await rpc.request("nvim_buf_set_option", [buf, "undolevels", levels]);
  await rpc.request("nvim_buf_set_option", [buf, "modified", false]);

  // Two API edits in one undo block: `undojoin` must run inside the same Lua call.
  await rpc.request("nvim_exec_lua", [
    plugin.__test.setTextLua,
    [buf, [[0, 0, 0, 0, ["X"]]], false],
  ]);
  await rpc.request("nvim_exec_lua", [
    plugin.__test.setTextLua,
    [buf, [[0, 1, 0, 1, ["Y"]]], true],
  ]);
  assert.deepEqual(await rpc.request("nvim_buf_get_lines", [buf, 0, -1, false]), ["XYabc"]);

  await rpc.request("nvim_input", ["u"]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(
    await rpc.request("nvim_buf_get_lines", [buf, 0, -1, false]),
    ["abc"],
    "u should undo the whole joined insert block",
  );

  await rpc.request("nvim_command", ["qa!"]).catch(() => {});
});

maybe("real nvim: gj/gk mappings notify the plugin with counts", async (t) => {
  const child = spawn("nvim", ["-N", "--clean", "--embed"], { stdio: ["pipe", "pipe", "pipe"] });
  const proc = createProcessAdapter(child);
  const timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
  const events = [];
  const rpc = new RpcClient(
    proc,
    (method, params) => {
      if (method === "morz_motion") events.push(params);
    },
    () => {},
    timers,
  );
  t.after(() => {
    try {
      rpc.dispose();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  const info = await rpc.request("nvim_get_api_info", []);
  await rpc.request("nvim_ui_attach", [80, 24, { rgb: true }]);
  await rpc.request("nvim_exec_lua", [buildMotionMappingsLua(info[0]), []]);

  await rpc.request("nvim_input", ["gj"]);
  await waitFor(() => events.some((event) => event[0] === "down" && event[1] === 1));

  await rpc.request("nvim_input", ["3gk"]);
  await waitFor(() => events.some((event) => event[0] === "up" && event[1] === 3));

  assert.ok(events.length >= 2);
  await rpc.request("nvim_command", ["qa!"]).catch(() => {});
});

async function runDotRepeatReplay(edits, deletes, initialLines) {
  const child = spawn("nvim", ["-N", "--clean", "--embed"], { stdio: ["pipe", "pipe", "pipe"] });
  const proc = createProcessAdapter(child);
  const timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
  const rpc = new RpcClient(proc, () => {}, () => {}, timers);
  try {
    await rpc.request("nvim_get_api_info", []);
    await rpc.request("nvim_ui_attach", [80, 24, { rgb: true }]);
    const buf = await rpc.request("nvim_create_buf", [true, false]);
    await rpc.request("nvim_buf_set_lines", [buf, 0, -1, false, initialLines]);
    await rpc.request("nvim_set_current_buf", [buf]);
    await rpc.request("nvim_input", ["i"]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await rpc.request("nvim_exec_lua", [
      plugin.__test.dotRepeatSyncLua,
      [edits, deletes],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await rpc.request("nvim_exec_lua", [plugin.__test.dotRepeatRestoreLua, []]);
    await rpc.request("nvim_input", ["<Esc>"]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await rpc.request("nvim_input", ["$"]);
    await rpc.request("nvim_input", ["."]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return await rpc.request("nvim_buf_get_lines", [buf, 0, -1, false]);
  } finally {
    try {
      rpc.dispose();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

maybe("real nvim: dot-repeat replay populates the redo buffer", async () => {
  const lines = await runDotRepeatReplay("XY", 0, ["hello world"]);
  assert.deepEqual(lines, ["hello worlXYd"]);
});

maybe("real nvim: dot-repeat replay handles newlines", async () => {
  const lines = await runDotRepeatReplay("A\nB", 0, ["hello world"]);
  assert.deepEqual(lines, ["hello worlA", "Bd"]);
});
