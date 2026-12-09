# Git Workflow Specification

This file holds the Git rules for the repository that uses it and applies to **this repository
only** (no global configuration is involved). Agents (OpenCode, Claude Code, Codex, ...) must
read this file before running any `git` operation here; human contributors follow the same
rules.

These rules cover Git management only. Every other convention (code comments, build, tests,
changelog, versioning) is defined in `AGENTS.md` or in `CHANGELOG-VERSIONING.md` and must not be
inferred from this file.

Every rule is a **written convention**: the repository installs no commitlint, no `commit-msg`
hook and no CI check. Consistency comes from review and from this file.

## Languages

- This document is written in English.
- Every Git commit message is written in English.
- Language requirements for any other file are defined in `AGENTS.md`.

## Branch management

### Long-lived branches

| Branch | Role | Allowed operations |
| --- | --- | --- |
| `master` | Release branch (default branch, `HEAD` points at it) | Accepts only `--no-ff` merges from `release/*` and `fix/*`, and carries the `vX.Y.Z` tag on the merge commit. **Direct commits are forbidden** |
| `dev` | Integration branch, the baseline for daily work | Receives `--no-ff` merges from `feat/*` and `fix/*`; low-risk docs/chore commits may land here directly |

Every commit on `master` must be releasable; `dev` reflects the latest state of the next
version.

### Short-lived branches

| Branch | Cut from | Merges into | Naming |
| --- | --- | --- | --- |
| `feat/*` | `dev` | `dev` (`--no-ff`) | `feat/log-filter` |
| `release/x.y.z` | `dev` | `master` (`--no-ff`, tagged) plus back into `dev` | `release/0.2.0` |
| `fix/x.y.z` | `master` | `master` (`--no-ff`, tagged) plus back into `dev` | `fix/0.1.1` |

Where the model is relaxed: documentation, build scripts and dependency bumps may be committed
straight to `dev` without a `feat/*` branch. Large or cross-cutting changes and breaking
changes **must** go through `feat/*` so they can be reviewed and reverted.

### Naming and lifecycle

- Branch names are lowercase, words joined with `-`, with no spaces or non-ASCII characters.
- Short-lived branches are deleted (locally and remotely) as soon as they are merged, so that
  `git branch -a` only shows the long-lived branches.
- `master` and `dev` are never force-pushed once published; short-lived branches may be
  rebased freely.

### Merging

- Always merge with `git merge --no-ff` so that feature and release boundaries stay visible in
  `git log --graph`.
- Never rebase already-published commits on a long-lived branch, and never `cherry-pick` an
  already-merged commit onto one.

## Commit messages

Format: [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).

```text
<type>[(scope)][!]: <description>

[body: explain why the change is needed, not what it does]

[footers: BREAKING CHANGE: description of the incompatible change / refs]
```

### Rules

- `type` must be one of: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`,
  `ci`, `chore`, `revert`.
- `scope` is optional. When used, prefer a module or directory name from the project itself,
  for example `build`, `docs`, `test`, `release` or `changelog`; these are examples, not a
  fixed list.
- The description is imperative (`add`, not `added`), has no trailing period, and the whole
  subject line stays within 72 characters.
- Leave one blank line between subject and body and use the body to explain motivation and
  impact.
- Incompatible changes use `type(scope)!: description` plus a `BREAKING CHANGE: <details>`
  footer.
- One commit does one thing. Pure formatting changes go into their own `style:` commit instead
  of being mixed with logic.
- Release merges use `chore(release): release x.y.z`.

### Examples

```text
feat(parser): add support for nested expressions

Reuse the existing tokenizer so nested groups are parsed without a
second pass over the input.

Refs: #12
```

```text
refactor(api)!: replace callback registration with a subscription handle

BREAKING CHANGE: callers must keep the handle returned by subscribe()
and pass it to unsubscribe() instead of the callback itself.
```

## Release procedure

```bash
# 1. Cut a release branch from dev and prepare the release content as
#    described in CHANGELOG-VERSIONING.md.
git switch dev
git switch -c release/0.2.0

# 2. Merge into master and tag
git switch master
git merge --no-ff release/0.2.0 -m "chore(release): release 0.2.0"
git tag -a v0.2.0 -m "0.2.0"        # annotated, message summarises the release

# 3. Merge back into dev and drop the release branch
git switch dev
git merge --no-ff master -m "chore(release): merge the 0.2.0 release back into dev"
git branch -d release/0.2.0

# 4. Push once a remote exists
git push origin master dev --follow-tags
```

Only release-related files may change on a release branch; if a functional change turns out to
be needed, go back to `dev` and cut the release branch again. `fix/*` follows the same steps
but starts from `master` and must be merged back into `dev` as well.

### Default branch

`master` is the default branch of this repository. Once a remote exists, keep the server side
in sync with `git remote set-head origin -a` and point the hosting platform's Default branch at
`master`.

## Prohibitions

- Committing to `master` directly (including docs, formatting and dependency bumps).
- Force-pushing `master` or `dev` once published.
- Rewriting, moving or deleting a published `vX.Y.Z` tag.
- Committing build output or other generated artifacts.
- Staging blindly with `git commit -a` or `git add .`; stage explicit paths and review
  `git status`.
- Writing commit messages in any language other than English.

## Checklists

Before committing:

1. `git status --short` lists exactly the intended files, with no build output.
2. The commit message follows `type(scope): description` and the body explains the motivation.
3. The commit contains one logical change.

Before releasing:

4. `git log --oneline --graph --all --decorate` matches the branching model above.
5. The `vX.Y.Z` tag is annotated and points at the release merge commit on `master`.
6. The release has been merged back into `dev`, short-lived branches are deleted, and
   `git branch -a` shows only the long-lived branches.
