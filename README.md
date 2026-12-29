# wt-guard

[![CI](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ramkg/wt-guard/actions/workflows/ci.yml)

**Catch changes that merge cleanly in Git but break the TypeScript build together.**

One agent renames a billing function. Another adds a new caller using the old name. Each branch passes on its own. Git sees edits to different files and merges them cleanly. `wt-guard` checks the combined code in a temporary directory and reports the two missing exports before you merge.

## First run

With Node.js 20+ and Git 2.38+, try the example in an isolated temporary repository.

```bash
npx wt-guard demo
```

![30-second wt-guard demo showing a clean Git merge, two new TypeScript errors and three collision warnings](docs/images/wt-guard-demo.svg)

**Why does the demo say FAIL?** The fixture deliberately breaks the combined build. The demo itself exits zero unless you pass `--fail-on-demo`. [See the CI run](https://github.com/ramkg/wt-guard/actions/runs/50836331606/job/156896497398) or [read the v0.1.5 release notes](https://github.com/ramkg/wt-guard/releases/tag/v0.1.5).

## Check your own branches

Run `npx wt-guard check` from your repository to discover active worktrees. For a specific pair, substitute your own local branch names and base in this example.

```bash
git worktree list
npx wt-guard check --base main --branches agent/invoice-summary,agent/rename-billing
```

For Codex, Cursor, Gemini CLI or Claude Code, give each task its own branch and worktree. Commit the changes you want compared, then run the check before merging. The merge simulation compares committed refs. Checks for shared local database targets also use worktree environment files when available.

If the combined build fails, update the stale imports and run the check again. If it reports a shared port or database, give each worktree a distinct local target. Use `--strict` to make warnings fail the check too.

<details>
<summary>Example check output from two branches</summary>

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

</details>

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

Keep the hook directory together. Both Bash entry points call the adjacent Node scripts, which import `worktree-safety.mjs`. The hooks require Node.js 20 or newer.

Hook behavior and platform notes:

- `worktree-create` resolves a clean base ref (`WT_GUARD_BASE` -> `origin/<default>` -> `main` -> `master` -> `HEAD`), refuses to overwrite existing `wt/<slug>` branches, safely copies gitignored regular files listed in `.worktreeinclude` (skipping dangling source symlinks/FIFOs; rolling back the new worktree and branch on copy failure) before running `npx --yes wt-guard@${WT_GUARD_VERSION:-0.1.5} check --base <baseRef>` to `stderr`, verifies registration, and prints only the created worktree path on `stdout`.
- Database collision checks compare matching `DATABASE_URL`, `POSTGRES_URL`, `REDIS_URL`, or `PGHOST` and `PGDATABASE` settings across active non-base worktrees. Other keys such as `MYSQL_URL` are ignored. To include the base, run `npx --yes wt-guard check --branches ...` manually.
- Set `WT_GUARD_STRICT=1` to reject a checkout on warnings or `WT_GUARD_NO_TSC=1` to skip the TypeScript check. Rollback leaves the checkout in place if ownership has changed, a nested Git checkout is found, or Git refuses a safe removal. Inspect any retained worktree before retrying.
- `WorktreeRemove` refuses dirty or nested checkouts and uses `git branch -d` for merged `wt/*` branches. When the chosen base is a branch, the creation hook configures it as the upstream for this check. Back up ignored files before removal. Git deletes them, including copies made by `.worktreeinclude`.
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

## Report a missed collision or a false alarm

[Open an issue](https://github.com/ramkg/wt-guard/issues) with your OS, Git and Node.js versions, the wt-guard version, a minimal pair of branch changes, and what you expected versus what happened. Use fictional names and sanitized output. Leave out credentials, private source code and `.env` contents.

## Author

Ramkumar Gupta (Lead Software Engineer at Chargebee, ex-7-Eleven Global Solution Centre)

Links: https://www.ramkg.dev/ | https://www.linkedin.com/in/ramkumar-gupta/ | https://github.com/ramkg

Related: https://github.com/ramkg/resolve-ai | https://github.com/ramkg/ts-agent-eval-bench
