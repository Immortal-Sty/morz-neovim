"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const requiredDocs = [
  "AGENTS.md",
  "README.md",
  "README_zh.md",
  "CHANGELOG.md",
  "LICENSE",
  "docs/README.md",
  "docs/ARCHITECTURE.md",
  "docs/rules-for-agent/GIT-WORKFLOW.md",
  "docs/rules-for-agent/CHANGELOG-VERSIONING.md",
  "docs/rules-for-agent/MORZ-PLUGIN-RULES.md",
];

const missing = requiredDocs.filter((file) => !fs.existsSync(path.join(root, file)));
assert.deepEqual(missing, [], `Missing required files: ${missing.join(", ")}`);

execFileSync(process.execPath, ["--check", path.join(root, "main.js")], { stdio: "pipe" });

const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
for (const file of requiredDocs.filter((file) => file.startsWith("docs/rules-for-agent/"))) {
  assert.ok(agents.includes(file), `AGENTS.md must reference ${file}`);
}
assert.ok(agents.includes("docs/README.md"), "AGENTS.md must reference the documentation index");
assert.ok(agents.includes("docs/ARCHITECTURE.md"), "AGENTS.md must reference the architecture");
assert.ok(agents.includes("https://morz.app/docs/plugin-sdk"), "AGENTS.md must link the official SDK docs");
assert.ok(agents.includes("Repository layout (strict)"), "AGENTS.md must document the strict layout");

const architecture = fs.readFileSync(path.join(root, "docs/ARCHITECTURE.md"), "utf8");
for (const needle of ["ctx.tools", "tool.spawn", "msgpack", "vim.g.morz", "onViewChange"]) {
  assert.ok(architecture.includes(needle), `ARCHITECTURE.md must document ${needle}`);
}

const docsIndex = fs.readFileSync(path.join(root, "docs/README.md"), "utf8");
for (const file of requiredDocs.filter((name) => name.startsWith("docs/") && !name.startsWith("docs/rules-for-agent/"))) {
  assert.ok(docsIndex.includes(path.basename(file)), `docs/README.md must index ${file}`);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.equal(manifest.version, pkg.version, "manifest.json and package.json versions must match");
assert.equal(manifest.nameI18n?.zh?.length > 0, true, "manifest.nameI18n.zh is required");
assert.equal(manifest.descriptionI18n?.zh?.length > 0, true, "manifest.descriptionI18n.zh is required");
assert.equal(manifest.permissions.includes("tools"), true, "manifest.permissions must include tools");
assert.deepEqual(manifest.tools, ["neovim"], "manifest.tools must declare neovim");
assert.equal(manifest.icon, "icon.svg", "manifest.icon must point at icon.svg");
assert.ok(fs.existsSync(path.join(root, manifest.icon)), "manifest.icon must exist");
assert.equal(
  manifest.icon.startsWith("/") || manifest.icon.split("/").includes(".."),
  false,
  "manifest.icon must be a repository-relative path",
);
assert.equal(typeof manifest.minAppVersion, "string", "manifest.minAppVersion must be present");

const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
const readmeZh = fs.readFileSync(path.join(root, "README_zh.md"), "utf8");
const languageSwitch = "[English](README.md) | [中文](README_zh.md)";
for (const [name, text] of [
  ["README.md", readme],
  ["README_zh.md", readmeZh],
]) {
  assert.ok(text.includes(languageSwitch), `${name} must start with the language switch`);
}

function headingShape(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => line.match(/^#+/)[0].length);
}

assert.deepEqual(
  headingShape(readmeZh),
  headingShape(readme),
  "README_zh.md must keep the same section order and depth as README.md",
);

console.log("check: ok");
