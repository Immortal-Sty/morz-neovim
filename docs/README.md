# Documentation Index / 文档索引

This file is the **only** entry point for repository documentation. Every Markdown file under
`docs/` (except `docs/rules-for-agent/`) must be listed here. `npm run check` fails when a
document is missing from this index.

本文件是仓库文档的唯一入口。`docs/` 下除 `docs/rules-for-agent/` 外的每个 Markdown 文件
都必须出现在本页；未登记会直接导致 `npm run check` 失败。

## Current / 现行文档

| Document | Purpose |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How `main.js` implements the tool runtime: RPC, buffer sync, cmdwin, caret, UI, failure handling. |

## Process rules / 流程规则

| Document | Purpose |
| --- | --- |
| [rules-for-agent/GIT-WORKFLOW.md](rules-for-agent/GIT-WORKFLOW.md) | Branch, merge, and commit rules. |
| [rules-for-agent/CHANGELOG-VERSIONING.md](rules-for-agent/CHANGELOG-VERSIONING.md) | Version and changelog rules. |
| [rules-for-agent/MORZ-PLUGIN-RULES.md](rules-for-agent/MORZ-PLUGIN-RULES.md) | Project-specific implementation rules. |

## Official Morz documentation / 官方文档

Official docs are linked, never vendored into this repository:

- [AI quick reference](https://morz.app/docs/llm)
- [Plugin development](https://morz.app/docs/plugin-development)
- [Plugin SDK](https://morz.app/docs/plugin-sdk)
- [Theme development](https://morz.app/docs/theme-development)
- [Publishing](https://morz.app/docs/publishing)

## Related / 相关入口

- [../README.md](../README.md) — user-facing overview, install, settings, limitations.
- [../README_zh.md](../README_zh.md) — 中文用户说明，与 `README.md` 章节一一对应。
- [../CHANGELOG.md](../CHANGELOG.md) — released and unreleased changes.
- [../AGENTS.md](../AGENTS.md) — agent/contributor rules and the enforced repository layout.
