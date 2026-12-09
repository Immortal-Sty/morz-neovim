# Changelog and Versioning Specification

This file defines how version numbers and `CHANGELOG.md` are managed in the repository that uses
it. It applies to **this repository only** (no global configuration is involved). Agents
(OpenCode, Claude Code, Codex, ...) and human contributors must read it before changing a
version number, editing `CHANGELOG.md`, or preparing a release.

These rules cover versioning and changelog content only. Branching, merging and tagging are
defined in `GIT-WORKFLOW.md`; languages, build commands and other conventions are defined in
`AGENTS.md`.

Every rule is a **written convention**: the repository installs no changelog generator and no
release automation. Consistency comes from review and from this file.

## Version numbers

Versions follow [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

- Format is always `MAJOR.MINOR.PATCH`, for example `0.1.0`.
- The `v` prefix is used only in Git tags (`vX.Y.Z`), never in the manifest or in
  `CHANGELOG.md` headings.
- Pre-release and build-metadata suffixes (`-rc.1`, `+build`) are not used. A release candidate
  is tested as a normal release and re-cut if it fails.
- A new project starts at `0.1.0`. A project already at `1.0.0` or later continues from its
  current version.

### Increment rules

| Change | Increment |
| --- | --- |
| Incompatible public behaviour or API change | `MAJOR` |
| New, backwards-compatible functionality | `MINOR` |
| Backwards-compatible fix | `PATCH` |

While the project is in the `0.y.z` phase, an incompatible change bumps `MINOR` (for example
`0.1.0 → 0.2.0`) and must be stated under `### Changed`. From `1.0.0` onwards the table applies
strictly.

### Single source of truth

The version declared by the project manifest is authoritative. In this repository that is the
`version` field of the top-level `manifest.json` (the Morz plugin manifest). Other manifests, if
added later, must not declare a different version.

A version is only valid when it is identical in all four places:

1. the project manifest;
2. the `CHANGELOG.md` version heading;
3. the annotated Git tag `vX.Y.Z`;
4. the release merge commit subject `chore(release): release x.y.z`.

Published version numbers are never reused, moved, decreased or deleted. A defective release is
fixed by a new `fix/x.y.z` release that bumps `PATCH`.

## CHANGELOG.md

`CHANGELOG.md` lives in the repository root and follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).

### Structure

The file starts with a short header and an always-present `## [Unreleased]` section:

```markdown
# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
```

- `## [Unreleased]` is always the top section, even when it is empty.
- Released versions are ordered newest first.
- Category headings are fixed and appear in this order:
  `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security`.
- Omit a category when it has no entries; do not leave empty headings.
- Released headings use the ISO date: `## [x.y.z] - YYYY-MM-DD`.

### Entries

- Each entry starts with an imperative verb and describes the observable behaviour, not the
  internal implementation.
- Prefix the affected module in bold when it helps scanning, for example
  `- **build**: enable warnings for the main target`.
- Reference issues or pull requests when useful, for example `([#12](...))` or `Refs: #12`.
- Record user-visible changes only. Pure refactors, formatting, CI and dependency bumps without
  observable impact are omitted.
- Commit types map to categories as follows:

| Commit type / change | Category |
| --- | --- |
| `feat` | `Added` |
| `fix` | `Fixed` |
| `perf` or another behaviour change | `Changed` |
| Deprecated functionality | `Deprecated` |
| Removed functionality | `Removed` |
| Security fix | `Security` |
| `revert` | The category matching its effect |

### Cutting a release

At release time, on the release branch:

1. Rename `## [Unreleased]` to `## [x.y.z] - YYYY-MM-DD`, using the actual release date.
2. Add a new empty `## [Unreleased]` section at the top.
3. Do not modify, reorder or delete any older released section.

Once a release is published, its section is immutable. Corrections are recorded in the next
release under the appropriate category.

### Comparison links

Comparison links are added only after a remote exists. Use the repository's real URL:

```markdown
[Unreleased]: https://example.com/owner/repo/compare/vX.Y.Z...HEAD
[x.y.z]: https://example.com/owner/repo/compare/vPREV...vX.Y.Z
```

- The oldest released version links to its tag instead of a comparison.
- Never write placeholder domains, local paths or broken links.

## Release coordination

Branch and tag mechanics are defined in `GIT-WORKFLOW.md`. This document only defines what must
change in the working tree.

On the `release/x.y.z` branch, make exactly one preparation commit:

```text
chore(release): prepare x.y.z
```

It contains only:

- the version bump in the project manifest;
- the `CHANGELOG.md` cut described above.

Then merge according to `GIT-WORKFLOW.md`; the merge commit keeps the subject
`chore(release): release x.y.z`, and the annotated tag `vX.Y.Z` is created on that merge commit.

The preparation commit is deliberately separate from the merge commit so that the content
change is reviewable and revertable, the release branch contains the exact tree that is
released, and the merge commit stays purely structural.

A `fix/x.y.z` release follows the same steps, starts from `master`, and adds a new `PATCH`
section. Documentation-only, build-only or CI-only changes do not require a version bump; their
entries wait under `[Unreleased]` for a later release.

## Checklist

Before releasing:

1. The manifest, `CHANGELOG.md` heading, tag and release merge subject all carry `x.y.z`.
2. `## [Unreleased]` is empty again and sits at the top.
3. The new released section uses an ISO date and correct category headings.
4. Older released sections are unchanged.
5. Comparison links are valid, or absent when the repository has no remote.
6. The preparation commit contains only the manifest version and `CHANGELOG.md`.

After releasing:

7. The annotated tag `vX.Y.Z` points at the release merge commit on `master`.
8. The release has been merged back into `dev` as required by `GIT-WORKFLOW.md`.

## Prohibitions

- Editing, reordering or deleting an already released changelog section.
- Reusing, moving, decreasing or deleting a published version number or tag.
- Releasing a version that is missing from `CHANGELOG.md`.
- Leaving released content under `## [Unreleased]`.
- Using placeholder, local or broken comparison links.
- Mixing unrelated code changes into the release preparation commit.
