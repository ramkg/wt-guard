# wt-guard

[![CI](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml)

When you run parallel AI coding agents (Claude Code, Codex, Gemini CLI, Cursor) in separate git worktrees, branches often pass `tsc` alone and merge cleanly in Git while breaking the combined build or colliding on migrations, ports, and `.env` databases. `wt-guard` checks the merge in a temp directory before you touch `main` — no LLM API keys, no background daemon.

## Quick start

```bash
npx wt-guard demo
npx wt-guard check
```

`demo` creates a temporary git repo in `os.tmpdir()` with two conflicting agent worktrees and prints a real report without touching your directory. `check` auto-discovers active git worktrees (or pass `--branches feat/a,feat/b,feat/c`).

## Why git merge is not enough

Two agents edit disjoint files. Both branches pass `tsc` independently and `git merge` reports zero conflicts, yet the combined tree fails to compile.

![Clean git merge with broken TypeScript build](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/clean-merge-broken-build.jpg)

Parallel worktrees also collide outside the compiler: duplicate migration prefixes, identical hardcoded dev ports, diverged lockfiles, and `.env` files pointing at the same local database.

![Shared runtime and repository collisions across parallel worktrees](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/runtime-collisions.jpg)

## Real demo output

Captured from `node dist/cli.js demo`:

```text
wt-guard: checked 2 branches against main (1 pair)

PAIR agent/invoice-summary <-> agent/rename-billing
  git merge: clean
  tsc check: 2 new errors
    TS2305 src/invoices.ts:1:10 - Module '"./billing.js"' has no exported member 'formatInvoiceTotal'.
    TS2305 src/invoices.ts:1:35 - Module '"./billing.js"' has no exported member 'InvoiceTotal'.

WARNINGS (3)
  [migration-collision] migration prefix 20260501100000 in prisma/migrations added by multiple branches (agent/invoice-summary, agent/rename-billing) [prisma/migrations/20260501100000_invoice_summary/migration.sql, prisma/migrations/20260501100000_rename_billing/migration.sql]
  [port-collision] hardcoded dev port 4000 configured across multiple branches (agent/invoice-summary, agent/rename-billing) [src/billing-dev.ts, src/invoices-dev.ts]
  [env-db-collision] DATABASE_URL points to the same target (postgres://localhost:5432/app_dev) across worktrees (agent/invoice-summary, agent/rename-billing) [.env]

MERGE ORDER
  suggested: agent/invoice-summary -> agent/rename-billing
  parallel batches: batch 1: [agent/invoice-summary]; batch 2: [agent/rename-billing]
  serialize: agent/invoice-summary <-> agent/rename-billing (tsc semantic error (2 new))

RESULT: FAIL (0 git conflicts, 1 semantic error pair, 3 warnings)
```

## How it works

`wt-guard` uses `git merge-tree --write-tree` and a disposable `GIT_INDEX_FILE` so `HEAD`, `.git/index`, and active worktrees are never modified. Matching `node_modules` directories are linked safely (NTFS junction on Windows, symlink on Linux/macOS) and unlinked before cleanup. `.env` credentials, usernames, and query tokens are stripped or hashed before output.

![How wt-guard check works non-destructively](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/how-it-works.jpg)

## Merge order plan

For N branches, `wt-guard` builds a pairwise conflict graph so you can merge clean branches in parallel first and serialize only the pairs that collide.

![N-way merge-order plan for parallel coding agents](https://raw.githubusercontent.com/ramkg/wt-guard/main/docs/images/merge-order-plan.jpg)

## Flags and exit codes

| Flag | Description |
| --- | --- |
| `--branches <a,b,c>` | Check explicit branches/refs instead of active worktrees |
| `--base <ref>` | Base branch or ref (defaults to `origin/HEAD`, `main`, `master`, or `HEAD`) |
| `--tsconfig <path>` | Relative path to `tsconfig.json` (default: `tsconfig.json`) |
| `--no-tsc` | Skip the TypeScript semantic merge check |
| `--strict` | Exit `1` on runtime warnings as well as conflicts and TS errors |
| `--json` | Emit stable JSON (`schemaVersion`, `base`, `pairs`, `runtimeWarnings`, `mergeOrder`, `summary`) |
| `--sarif` | Emit SARIF 2.1.0 for GitHub Code Scanning |
| `--keep-temp` | Keep temporary materialized/demo directories for inspection |
| `--fail-on-demo` | In `demo` mode, exit `1` on expected demo conflicts instead of `0` |

Exit codes: `0` clean (warnings pass unless `--strict`), `1` conflict / new TS error / strict warning, `2` usage or environment error (not a git repo, Git < 2.38, invalid ref).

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

## Limits

- Requires Git >= 2.38 (`git merge-tree --write-tree`) and Node >= 20.
- Semantic checking supports TypeScript only in v0.1 (`tsconfig.json`, or pass `--tsconfig`).
- `git merge-tree --write-tree` leaves unreachable tree objects in `.git/objects` until `git gc` cleans them up.
- Skips `tsc` when lockfiles diverge rather than installing packages or emitting false missing-module errors.
- Port and `.env` checks use line/regex heuristics, not runtime execution.

## Author

Ramkumar Gupta (Lead Software Engineer at Chargebee, ex-7-Eleven Global Solution Centre)

Links: https://www.ramkg.dev/ | https://www.linkedin.com/in/ramkumar-gupta/ | https://github.com/ramkg

Related: https://github.com/ramkg/resolve-ai | https://github.com/ramkg/ts-agent-eval-bench
