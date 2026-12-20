# wt-guard

[![CI](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml)

When you run two or more coding agents (Claude Code, Codex, Gemini CLI) in parallel git worktrees, each branch passes its own tests and git merges them without a single file conflict. Then `main` fails `tsc` because one agent renamed an exported symbol while another added a caller, or both picked the same migration timestamp and dev port. `wt-guard` speculatively merges active worktrees in isolation and catches those collisions before you touch `main`.

## Try it

Run the self-contained demo in a temporary git repo (nothing in your current directory is touched):

```bash
npx wt-guard demo
```

Run it against your current repository's active worktrees:

```bash
npx wt-guard check
```

Check explicit branches without worktrees:

```bash
npx wt-guard check --branches feat/billing,feat/invoices,feat/webhooks
```

## Demo output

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

## What it checks

| Check | What it catches | Fails exit code |
| --- | --- | --- |
| Speculative git merge | Textual merge conflicts and unrelated histories across branch pairs | Yes (exit 1) |
| TypeScript semantic merge | New `tsc --noEmit` errors that appear only after merging two branches | Yes (exit 1) |
| Migration collisions | Same numeric/timestamp prefix added under `prisma/migrations`, `supabase/migrations`, `drizzle`, or `migrations` | Warning (exit 1 with `--strict`) |
| Lockfile divergence | Differences in `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, or `bun.lockb` | Warning (exit 1 with `--strict`) |
| Hardcoded dev ports | Same port in `.listen(...)`, `PORT=...`, or `port: ...` across changed files | Warning (exit 1 with `--strict`) |
| Shared `.env` DB targets | Multiple local worktrees pointing `DATABASE_URL`, `POSTGRES_URL`, `PGHOST`+`PGDATABASE`, or `REDIS_URL` at the same host/port/db | Warning (exit 1 with `--strict`) |

After checking all pairs, `wt-guard` builds a conflict graph and prints a deterministic merge order, grouping mutually clean branches into parallel batches and listing pairs that need to be serialized.

## How it works

1. Pairwise merges run through `git merge-tree --write-tree --merge-base=<mb> <A> <B>`, which never touches `HEAD`, `.git/index`, or any working tree.
2. Clean merged trees are checked out into an `os.tmpdir()` folder using a disposable `GIT_INDEX_FILE` (`git read-tree` + `git checkout-index --prefix=...`).
3. If lockfiles match, `node_modules` is linked read-only via a directory junction on Windows or a directory symlink on Linux/macOS, and unlinked explicitly before temp directory cleanup so real `node_modules` is never touched. If lockfiles diverge, `tsc` is skipped with a warning instead of emitting false missing-module noise.
4. `tsc --noEmit --pretty false` runs using your repo's local `typescript` first (falling back to the single bundled `typescript` dependency so `npx wt-guard demo` works out of the box). Diagnostics are normalized by error code, relative path, and message, then diffed against memoized per-branch baselines so pre-existing errors are ignored.
5. Local `.env` database URLs are parsed to host, port, and database name (or hashed if unparseable). Raw passwords, usernames, and query tokens are never written to terminal, JSON, or SARIF output.

## Flags and exit codes

| Flag | Description |
| --- | --- |
| `--branches <a,b,c>` | Check explicit branches/refs instead of auto-discovering worktrees |
| `--base <ref>` | Base branch or ref (defaults to `origin/HEAD`, `main`, `master`, or `HEAD`) |
| `--tsconfig <path>` | Relative path to `tsconfig.json` (default: `tsconfig.json`) |
| `--no-tsc` | Skip the TypeScript semantic check |
| `--strict` | Fail (exit 1) on runtime warnings as well as conflicts and TS errors |
| `--json` | Emit stable JSON (`schemaVersion`, `base`, `pairs`, `runtimeWarnings`, `mergeOrder`, `summary`) |
| `--sarif` | Emit SARIF 2.1.0 for GitHub Code Scanning |
| `--keep-temp` | Keep temporary materialized/demo directories for inspection |
| `--fail-on-demo` | In `demo` mode, exit with the report's code (`1`) instead of `0` |
| `-v, --version` | Print version |
| `-h, --help` | Print help |

Exit codes:

- `0`: clean check (warnings pass unless `--strict`), or `demo` completed without `--fail-on-demo`.
- `1`: git conflict, new TypeScript semantic error, or warning under `--strict`.
- `2`: usage or environment error (not a git repo, Git < 2.38, invalid ref, bad flag).

## GitHub Actions example

Use `--branches` and `--sarif` in CI to check active agent branches before merging:

```yaml
name: Worktree Gate
on:
  workflow_dispatch:
    inputs:
      branches:
        description: Comma-separated branches to gate
        required: true

jobs:
  wt-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npx wt-guard check --branches "${{ inputs.branches }}" --sarif > wt-guard.sarif
```

## Limits

- Requires Git >= 2.38 (`git merge-tree --write-tree`) and Node >= 20.
- Semantic checking supports TypeScript only in v0.1.
- `git merge-tree --write-tree` writes unreachable tree objects into `.git/objects`; standard `git gc` cleans them up later.
- Skips `tsc` for any pair whose lockfiles diverge rather than running a slow install or producing fake missing-module errors.
- Port and `.env` checks are regex/line heuristics, not full AST or runtime evaluation.
- Checks a single `tsconfig.json` per run unless you pass `--tsconfig <path>` explicitly.

## Author

Ramkumar Gupta (Lead Software Engineer at Chargebee, ex-7-Eleven Global Solution Centre)

Links: https://www.ramkg.dev/ | https://www.linkedin.com/in/ramkumar-gupta/ | https://github.com/ramkg

Related: https://github.com/ramkg/resolve-ai | https://github.com/ramkg/ts-agent-eval-bench
