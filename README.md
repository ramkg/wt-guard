# wt-guard

[![CI](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml)

Git worktrees isolate files, not combined TypeScript builds or shared local runtime state. When parallel coding agents (Claude Code, Codex, Gemini CLI, Cursor) work in separate worktrees, `wt-guard` checks pairwise merges in a temporary directory and flags git conflicts, new `tsc` errors, duplicate migration prefixes, colliding hardcoded dev ports, diverged lockfiles, and shared `.env` database targets before you touch `main`.

## First run

Check active worktrees in your repository:

```bash
npx wt-guard check
```

Try it without touching your repo (runs against an isolated temp repo in `os.tmpdir()`):

```bash
npx wt-guard demo
```

Real output captured from `wt-guard check` against two green worktrees with disjoint edits:

```text
wt-guard: checked 2 branches against main (1 pair)

PAIR feat/invoice-summary <-> feat/rename-billing
  git merge: clean
  tsc check: 2 new errors
    TS2305 src/invoices.ts:1:10 - Module '"./billing.js"' has no exported member 'formatInvoiceTotal'.
    TS2305 src/invoices.ts:1:35 - Module '"./billing.js"' has no exported member 'InvoiceTotal'.

WARNINGS (3)
  [migration-collision] migration prefix 20260501100000 in prisma/migrations added by multiple branches (feat/invoice-summary, feat/rename-billing) [prisma/migrations/20260501100000_billing/migration.sql, prisma/migrations/20260501100000_invoices/migration.sql]
  [port-collision] hardcoded dev port 4000 configured across multiple branches (feat/invoice-summary, feat/rename-billing) [src/dev-billing.ts, src/dev-invoices.ts]
  [env-db-collision] DATABASE_URL points to the same target (postgres://localhost:5432/app_dev) across worktrees (feat/invoice-summary, feat/rename-billing) [.env]

MERGE ORDER
  suggested: feat/invoice-summary -> feat/rename-billing
  parallel batches: batch 1: [feat/invoice-summary]; batch 2: [feat/rename-billing]
  serialize: feat/invoice-summary <-> feat/rename-billing (tsc semantic error (2 new))

RESULT: FAIL (0 git conflicts, 1 semantic error pair, 3 warnings)
```

## What it checks

- **Speculative git merge (`git merge-tree --write-tree`)**: detects textual conflicts and unrelated histories pairwise without modifying `HEAD`, `.git/index`, or any working tree.
- **Cross-file TypeScript breakages (`tsc --noEmit`)**: materializes each clean merged tree via a temporary `GIT_INDEX_FILE`, diffs diagnostics against memoized per-branch baselines, and reports only errors introduced by combining the branches.
- **Migration sequence/timestamp collisions**: detects matching numeric prefixes added across branches under `prisma/migrations`, `supabase/migrations`, `drizzle`, or `migrations`.
- **Lockfile divergence**: compares `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, and `bun.lockb` across branches (and skips `node_modules` reuse when lockfiles diverge).
- **Hardcoded dev port collisions**: scans changed code/config files (excluding tests, fixtures, `dist`, and `node_modules`) for matching `.listen(N)`, `PORT=N`, or `port: N` values.
- **Shared `.env` database targets**: checks `.env`, `.env.local`, and `.env.development` across local worktrees for matching `DATABASE_URL`, `POSTGRES_URL`, `REDIS_URL`, or `PGHOST`+`PGDATABASE`. Credentials, usernames, and query tokens are stripped or hashed before output.
- **Deterministic merge-order plan**: builds a pairwise conflict graph so clean branches can merge in parallel batches while colliding pairs are serialized.

![Clean git merge with broken TypeScript build](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/clean-merge-broken-build.jpg)

![Shared runtime and repository collisions across parallel worktrees](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/runtime-collisions.jpg)

![How wt-guard check works non-destructively](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/how-it-works.jpg)

![N-way merge-order plan for parallel coding agents](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/merge-order-plan.jpg)

## Current limitations

- Requires Git >= 2.38 (`git merge-tree --write-tree`) and Node >= 20.
- Semantic type checking supports TypeScript only (`tsconfig.json` by default, or pass `--tsconfig <path>`).
- Does not parse `docker-compose.yml`, probe live OS listening sockets, or run project test suites.
- Skips `tsc` for pairs whose lockfiles diverge rather than running `npm install` inside temp dirs.
- Port and `.env` checks use line/regex heuristics, not full AST or runtime evaluation.
- `git merge-tree --write-tree` creates unreachable tree objects in `.git/objects` that `git gc` cleans up later.

## CLI flags and exit codes

| Flag | Description |
| --- | --- |
| `--branches <a,b,c>` | Comma-separated branches/refs instead of active worktree discovery |
| `--base <ref>` | Base branch/ref (defaults to `origin/HEAD`, `main`, `master`, or `HEAD`) |
| `--tsconfig <path>` | Relative path to `tsconfig.json` (default: `tsconfig.json`) |
| `--no-tsc` | Skip the TypeScript semantic merge check |
| `--strict` | Exit `1` on runtime warnings too (default: warnings pass) |
| `--json` | Emit machine-readable JSON (`schemaVersion`, `base`, `pairs`, `runtimeWarnings`, `mergeOrder`, `summary`) |
| `--sarif` | Emit SARIF 2.1.0 for GitHub Code Scanning |
| `--keep-temp` | Keep temporary materialized/demo directories for inspection |
| `--fail-on-demo` | In `demo` mode, exit with the report status (`1`) instead of `0` |
| `-v, --version` | Print version |
| `-h, --help` | Print help |

Exit codes:

- `0`: Clean (warnings pass unless `--strict`), or `demo` completed without `--fail-on-demo`.
- `1`: Git merge conflict, new TypeScript semantic error, or runtime warning under `--strict`.
- `2`: Usage or environment error (not a git repo, Git < 2.38, invalid ref, bad flag).

## Install

Run on demand:

```bash
npx wt-guard check
```

Add as a devDependency:

```bash
npm install -D wt-guard
```

Install globally:

```bash
npm install -g wt-guard
```

## Claude Code `WorktreeCreate` and `WorktreeRemove` hooks

Claude Code's `WorktreeCreate` hook passes JSON on `stdin` and requires `stdout` to contain **only** the absolute path of the newly created worktree. Because `wt-guard` is strictly a checker (it does not create worktrees), wrap `git worktree add` and redirect all `wt-guard` output to `stderr`. Pair it with `WorktreeRemove` so merged `wt/<slug>` branches are cleaned up cleanly.

Verified examples live in [examples/claude-code/](https://github.com/ramkg/wt-guard/tree/main/examples/claude-code):

- `examples/claude-code/worktree-create.mjs` and `worktree-remove.mjs` (Node.js ESM, recommended for Windows, macOS, and Linux)
- `examples/claude-code/worktree-create.sh` and `worktree-remove.sh` (Bash wrappers for macOS, Linux, and Windows Git Bash)
- `examples/claude-code/settings.example.json`

Add to `.claude/settings.json` (use absolute paths to the wrapper scripts):

```json
{
  "hooks": {
    "WorktreeCreate": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/examples/claude-code/worktree-create.mjs"
          }
        ]
      }
    ],
    "WorktreeRemove": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/examples/claude-code/worktree-remove.mjs"
          }
        ]
      }
    ]
  }
}
```

Hook behavior and platform notes:

- `worktree-create` resolves a clean base ref (`WT_GUARD_BASE` -> `origin/<default>` -> `main` -> `master` -> `HEAD`), refuses to overwrite existing `wt/<slug>` branches, safely copies gitignored regular files listed in `.worktreeinclude` (skipping dangling source symlinks/FIFOs; rolling back the new worktree and branch on copy failure) before running `npx --yes wt-guard@${WT_GUARD_VERSION:-0.1.5} check --base <baseRef>` to `stderr`, verifies registration, and prints only the created worktree path on `stdout`.
- Copied `.env` files are checked across active non-base worktrees; collisions with the base worktree (such as `main`'s `.env`) are excluded from default active-worktree discovery. Because the `WorktreeCreate` hook builds its own `wt-guard check --base <baseRef>` arguments and does not accept `--branches`, run `npx --yes wt-guard check --branches ...` manually when you want to include the base worktree. Set `WT_GUARD_STRICT=1` to roll back both the worktree and `wt/<slug>` branch on collisions or warnings, or `WT_GUARD_NO_TSC=1` for faster creation checks.
- `worktree-remove` refuses to remove worktrees with nested descendant worktrees or uncommitted changes, prunes metadata, and deletes merged `wt/*` branches via `git branch -d` (preserving unmerged branches with a `stderr` note). Note that `git worktree remove` deletes gitignored files inside the removed worktree (including copied `.env` or local config from `.worktreeinclude`); preserve any ignored files you need before removal.
- On Windows, prefer `.mjs` over `.sh`: PowerShell/cmd do not run `.sh` scripts natively, and Git Bash path conversion (`/c/...` vs `C:/...`) can vary across hook runners.

## Agent Skill

Install the bundled Agent Skill (`skills/wt-guard/SKILL.md` + `skills/wt-guard/assets/claude-code/` hook templates) so coding agents run `wt-guard` before starting dev servers, running migrations, or merging worktrees:

```bash
npx skills add ramkg/wt-guard
```

## GitHub Actions (SARIF)

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- uses: actions/setup-node@v7
  with:
    node-version: 22
- run: npx wt-guard check --branches "feat/billing,feat/invoices" --sarif > wt-guard.sarif
```

## Author

Ramkumar Gupta (Lead Software Engineer at Chargebee, ex-7-Eleven Global Solution Centre)

Links: https://www.ramkg.dev/ | https://www.linkedin.com/in/ramkumar-gupta/ | https://github.com/ramkg

Related: https://github.com/ramkg/resolve-ai | https://github.com/ramkg/ts-agent-eval-bench
