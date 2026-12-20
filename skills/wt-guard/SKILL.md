---
name: wt-guard
description: Speculatively merge active git worktrees and check for git conflicts, cross-file TypeScript breakages, duplicate migration prefixes, colliding dev ports, diverged lockfiles, and shared .env database targets before starting dev servers, running test suites, or merging branches.
---

# wt-guard

Use `wt-guard` whenever parallel coding agents or multiple git worktrees are active in the same repository. Run it before launching dev servers, running migrations, executing integration tests, or merging branches into `main`.

## Commands

Check all active non-base worktrees in the current repository:

```bash
npx wt-guard check
```

Fail on runtime warnings too (migrations, hardcoded dev ports, lockfile divergence, shared `.env` DBs):

```bash
npx wt-guard check --strict
```

Check explicit branches or emit machine-readable JSON:

```bash
npx wt-guard check --branches feat/a,feat/b --json
```

Skip `tsc` when you only want `git merge-tree` and runtime collision checks:

```bash
npx wt-guard check --no-tsc --strict
```

## Exit codes

- `0`: Clean (no git conflicts or new TypeScript errors; warnings pass unless `--strict` is set).
- `1`: Git merge conflict, new TypeScript semantic error introduced by combining branches, or a runtime warning under `--strict`.
- `2`: Usage or environment error (not a git repo, Git < 2.38, or invalid ref).

## Workflow

1. Run `npx wt-guard check --strict` before launching services or merging worktree branches.
2. On exit `1`, follow the `MERGE ORDER` section: merge clean parallel batches first, and rebase or fix colliding pairs before touching `main`.
3. Do not inspect or echo raw `.env` files to diagnose DB collisions; `wt-guard` already reports redacted `host:port/db` endpoints or SHA-256 hashes.
