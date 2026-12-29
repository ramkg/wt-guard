---
name: wt-guard
description: Speculatively merge parallel git worktrees and catch git conflicts, cross-file TypeScript breakages, duplicate migration prefixes, diverged lockfiles, colliding dev ports, and shared .env database targets before touching main. Use when creating or merging git worktrees, running parallel Claude Code, Codex, Cursor, or Gemini CLI sessions, debugging port, DB, migration, or lockfile clashes, evaluating wt-guard, or configuring a Claude Code WorktreeCreate hook.
compatibility: Requires Git >= 2.38 and Node.js >= 20.
---

# wt-guard

Non-destructive merge and runtime-collision gate for parallel git worktrees. Always use `npx --yes wt-guard` so uncached agent shells never block on install prompts.

## Commands

Preview behavior safely in a disposable temp repo (exits `0` by default; `summary.exitCode` holds the simulated result, or add `--fail-on-demo` to exit `1`):

```bash
npx --yes wt-guard demo --json
```

Check active non-base worktrees (recommended for agents; add `--strict` to fail on runtime warnings too):

```bash
npx --yes wt-guard check --json
npx --yes wt-guard check --strict --json
```

Targeted options:

```bash
npx --yes wt-guard check --branches feat/a,feat/b --base main --json
npx --yes wt-guard check --tsconfig tsconfig.build.json --json
npx --yes wt-guard check --no-tsc --strict --json
npx --yes wt-guard check --sarif
```

## Exit codes and recovery

| Exit | Meaning | Recovery |
| --- | --- | --- |
| `0` | Clean (no git conflicts or new TS errors; warnings pass without `--strict`, and `demo` exits `0` unless `--fail-on-demo`) | Proceed or review `runtimeWarnings[]` if non-empty. |
| `1` | Git conflict, new TS semantic error, or runtime warning under `--strict` | Follow the guidance workflow below using `pairs[]`, `runtimeWarnings[]`, and `mergeOrder`. |
| `2` | Usage or environment error (not a git repo, Git < 2.38, invalid ref, bad flag) | With `--json`, parse `stdout` (`error.code`, `error.message`, `error.hint`) and retry with corrected `--base`, `--branches`, or flags. |

## How to guide the user

1. **Lead with blockers**: Report git conflicts (`pairs[].conflictingFiles`) and new TypeScript errors (`pairs[].newDiagnostics[]` with `file:line:column` and `code`) first.
2. **Attribute warnings accurately**: For every item in `runtimeWarnings[]`, read `locations[]` (`{ ref, file }`) rather than zipping `refs[]` and `files[]`, and surface `remediation`.
3. **Explain merge order honestly**: Present `mergeOrder.parallelGroups` and `mergeOrder.suggestedOrder` using `mergeOrder.orderingRationale` and each `conflictingPairs[].remediation`. Do not claim a hard dependency direction on symmetric conflicts when order comes from alphabetical tie-breaking.
4. **Never leak secrets**: Do not read or echo raw `.env` values or credentials; cite only `details.endpoint` or `details.fingerprint` from `env-db-collision`.
5. **State scope clearly**:
   - When `lockfileDiverged` is true for a pair, `wt-guard` skips `tsc` for that pair (`tscStatus: "skipped"`) and also emits a `lockfile-divergence` entry in `runtimeWarnings[]` (fails under `--strict`).
   - `wt-guard` does not parse `docker-compose.yml` port mappings, probe live OS listening sockets, or run project test suites.

## Claude Code `WorktreeCreate` and `WorktreeRemove` hook setup

Bundled hook templates live alongside this skill:

- `assets/claude-code/worktree-create.mjs` and `worktree-remove.mjs` (Node ESM, recommended on Windows, macOS, and Linux)
- `assets/claude-code/worktree-create.sh` and `worktree-remove.sh` (Bash for macOS, Linux, and Windows Git Bash)
- `assets/claude-code/settings.example.json` (wires both `WorktreeCreate` and `WorktreeRemove`)

Keep the hook directory together. Both Bash entry points call the adjacent Node scripts, which import `worktree-safety.mjs`. The hooks require Node.js 20 or newer.

Behavior and overrides:

- `WorktreeCreate` reads JSON on `stdin`, branches from `WT_GUARD_BASE` (default: `origin/<default>`, `main`, `master`, or `HEAD`), refuses to overwrite existing `wt/<slug>` branches, safely copies gitignored regular files listed in `.worktreeinclude` (skipping dangling source symlinks/FIFOs; rolling back worktree + branch on destination/copy failure) before running `npx --yes wt-guard@${WT_GUARD_VERSION:-0.1.5} check --base <baseRef>` to `stderr`, verifies registration, and prints only the absolute worktree path on `stdout`.
- Database collision checks compare matching `DATABASE_URL`, `POSTGRES_URL`, `REDIS_URL`, or `PGHOST` and `PGDATABASE` settings across active non-base worktrees. Other keys such as `MYSQL_URL` are ignored. To include the base, run `npx --yes wt-guard check --branches ...` manually.
- Set `WT_GUARD_STRICT=1` to reject a checkout on warnings or `WT_GUARD_NO_TSC=1` to skip the TypeScript check. Rollback leaves the checkout in place if ownership has changed, a nested Git checkout is found, or Git refuses a safe removal. Inspect any retained worktree before retrying.
- `WorktreeRemove` refuses dirty or nested checkouts and uses `git branch -d` for merged `wt/*` branches. When the chosen base is a branch, the creation hook configures it as the upstream for this check. Back up ignored files before removal. Git deletes them, including copies made by `.worktreeinclude`.
