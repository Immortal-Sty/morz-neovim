"use strict";

// Enforces the public-repository layout documented in AGENTS.md ("Repository layout (strict)").
// Every rule here has a matching sentence in AGENTS.md. If this test fails, either fix the
// layout or change the rules in AGENTS.md in the same commit — never delete a rule silently.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

const ROOT_FILES = new Set([
  ".gitignore",
  "AGENTS.md",
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "README_zh.md",
  "icon.svg",
  "main.js",
  "manifest.json",
  "package.json",
]);
const ROOT_DIRS = new Set(["docs", "tests", "temp"]);

const DOCS_FILES = new Set(["README.md", "ARCHITECTURE.md"]);
const DOCS_DIRS = new Set(["rules-for-agent"]);

const UPPER_KEBAB = /^[A-Z0-9]+(?:-[A-Z0-9]+)*\.md$/;

function list(dir) {
  return fs.readdirSync(dir, { withFileTypes: true });
}

function walk(dir) {
  const files = [];
  for (const entry of list(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function relative(full) {
  return path.relative(root, full).split(path.sep).join("/");
}

test("root contains only allowlisted entries", () => {
  const unexpected = [];
  for (const entry of list(root)) {
    if (entry.name === ".git") continue;
    if (entry.isDirectory()) {
      if (!ROOT_DIRS.has(entry.name)) unexpected.push(`${entry.name}/`);
    } else if (!ROOT_FILES.has(entry.name)) {
      unexpected.push(entry.name);
    }
  }
  assert.deepEqual(unexpected, [], `Unexpected root entries: ${unexpected.join(", ")}`);

  const missing = [...ROOT_FILES].filter((name) => !fs.existsSync(path.join(root, name)));
  assert.deepEqual(missing, [], `Missing root files: ${missing.join(", ")}`);
});

test("src/, lib/, vendor/, scripts/ and build output are not allowed", () => {
  for (const dir of ["src", "lib", "vendor", "scripts", "dist", "build", "_site"]) {
    assert.equal(fs.existsSync(path.join(root, dir)), false, `${dir}/ is forbidden`);
  }
});

test("docs/ contains only the index, architecture and process rules", () => {
  const unexpected = [];
  for (const entry of list(path.join(root, "docs"))) {
    if (entry.isDirectory()) {
      if (!DOCS_DIRS.has(entry.name)) unexpected.push(`${entry.name}/`);
    } else if (!DOCS_FILES.has(entry.name)) {
      unexpected.push(entry.name);
    }
  }
  assert.deepEqual(unexpected, [], `Unexpected docs/ entries: ${unexpected.join(", ")}`);

  for (const dir of ["morz", "design", "plans"]) {
    assert.equal(
      fs.existsSync(path.join(root, "docs", dir)),
      false,
      `docs/${dir}/ must not be committed (no vendored docs or design/plan archive)`,
    );
  }
});

test("docs file names follow UPPER-KEBAB and carry no dates or legacy prefixes", () => {
  const files = list(path.join(root, "docs"))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(root, "docs", entry.name));
  for (const file of files) {
    const name = path.basename(file);
    assert.match(name, UPPER_KEBAB, `docs file must be UPPER-KEBAB.md: ${relative(file)}`);
    assert.doesNotMatch(name, /^(?:HANDOFF|NEW|OLD|TMP|DRAFT|COPY)-/, `legacy prefix: ${name}`);
    assert.doesNotMatch(name, /(?:^|-)(?:19|20)\d\d(?:-|\.)/, `date in file name: ${name}`);
  }
});

test("every docs/ document is indexed in docs/README.md", () => {
  const index = fs.readFileSync(path.join(root, "docs", "README.md"), "utf8");
  const targets = new Set();
  for (const match of index.matchAll(/\]\(([^)\s]+)\)/g)) {
    const link = match[1].replace(/^\.\//, "");
    if (!link.startsWith("http") && !link.startsWith("#")) targets.add(path.posix.normalize(link));
  }
  const orphans = [];
  for (const file of walk(path.join(root, "docs"))) {
    const rel = relative(file);
    if (rel === "docs/README.md") continue;
    if (rel.startsWith("docs/rules-for-agent/")) continue;
    const fromIndex = path.posix.relative("docs", rel);
    if (!targets.has(fromIndex)) orphans.push(rel);
  }
  assert.deepEqual(orphans, [], `Documents missing from docs/README.md: ${orphans.join(", ")}`);
});

test("tests/ contains only check.js and *.test.js", () => {
  for (const entry of list(path.join(root, "tests"))) {
    assert.equal(entry.isFile(), true, `tests/ subdirectories are not allowed: ${entry.name}`);
    assert.match(
      entry.name,
      /^(?:check\.js|[a-z0-9]+(?:-[a-z0-9]+)*\.test\.js)$/,
      `bad test name: ${entry.name}`,
    );
  }
});

test("no file name contains spaces", () => {
  const offenders = [...walk(path.join(root, "docs")), ...walk(path.join(root, "tests"))]
    .map(relative)
    .filter((file) => /\s/.test(file));
  assert.deepEqual(offenders, [], `spaces in file names: ${offenders.join(", ")}`);
});

test("tracked text contains no personal paths or vault references", () => {
  const vaultName = ["Morz", "Guides"].join(" ");
  const forbidden = [
    { pattern: new RegExp("[A-Za-z]:\\\\" + "Users\\\\"), label: "absolute Windows user path" },
    { pattern: /\/Users\/[^/\s]+\//, label: "absolute macOS user path" },
    { pattern: new RegExp(vaultName + "/"), label: "personal vault path" },
  ];
  const files = [
    ...list(root)
      .filter((entry) => entry.isFile() && /\.(?:md|js|json|txt|ya?ml)$/.test(entry.name))
      .map((entry) => path.join(root, entry.name)),
    ...walk(path.join(root, "docs")),
    ...walk(path.join(root, "tests")),
  ];
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const rule of forbidden) {
      if (rule.pattern.test(text)) hits.push(`${relative(file)}: ${rule.label}`);
    }
  }
  assert.deepEqual(hits, [], `Remove personal/local references: ${hits.join(", ")}`);
});
