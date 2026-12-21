import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { runGitOrThrow } from '../src/git.js';
import { runCheck } from '../src/merge.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function commitAll(cwd: string, message: string): void {
  runGitOrThrow(['add', '-A'], cwd);
  runGitOrThrow(
    ['-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '-m', message],
    cwd,
  );
}

function initTsRepo(): string {
  const sandbox = createTempDir('wt-guard-it-');
  const repoDir = path.join(sandbox, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  runGitOrThrow(['init', '-b', 'main'], repoDir);

  writeFile(path.join(repoDir, '.gitignore'), '.env\nnode_modules/\ndist/\n');
  writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'test-app', version: '0.1.0', type: 'module' }, null, 2) + '\n',
  );
  writeFile(
    path.join(repoDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    ) + '\n',
  );
  writeFile(
    path.join(repoDir, 'src', 'billing.ts'),
    [
      'export interface InvoiceTotal {',
      '  amount: number;',
      '}',
      'export function formatTotal(v: InvoiceTotal): string {',
      '  return String(v.amount);',
      '}',
      '',
    ].join('\n'),
  );
  // Pre-existing baseline TS error that should be ignored in merge diffs.
  writeFile(
    path.join(repoDir, 'src', 'legacy.ts'),
    'export const brokenBaseline: number = "still-broken";\n',
  );

  commitAll(repoDir, 'initial commit');
  return repoDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('wt-guard integration tests', () => {
  it('catches new cross-file TypeScript semantic error while ignoring pre-existing baseline error', () => {
    const repoDir = initTsRepo();
    const sandbox = path.dirname(repoDir);
    const wtA = path.join(sandbox, 'wt-a');
    const wtB = path.join(sandbox, 'wt-b');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/rename', wtA, 'main'], repoDir);
    writeFile(
      path.join(wtA, 'src', 'billing.ts'),
      [
        'export interface BillingTotal {',
        '  amount: number;',
        '}',
        'export function formatBilling(v: BillingTotal): string {',
        '  return String(v.amount);',
        '}',
        '',
      ].join('\n'),
    );
    // Shift line numbers in legacy.ts to prove shifted baseline error is still ignored.
    writeFile(
      path.join(wtA, 'src', 'legacy.ts'),
      '\n\n\nexport const brokenBaseline: number = "still-broken";\n',
    );
    commitAll(wtA, 'rename billing symbols');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/consumer', wtB, 'main'], repoDir);
    writeFile(
      path.join(wtB, 'src', 'consumer.ts'),
      [
        "import { formatTotal, type InvoiceTotal } from './billing.js';",
        'export function run(x: InvoiceTotal): string {',
        '  return formatTotal(x);',
        '}',
        '',
      ].join('\n'),
    );
    commitAll(wtB, 'add consumer using InvoiceTotal');

    const report = runCheck({
      cwd: repoDir,
      noTsc: false,
      strict: false,
      keepTemp: false,
    });

    expect(report.summary.exitCode).toBe(1);
    expect(report.summary.gitConflicts).toBe(0);
    expect(report.summary.semanticErrors).toBe(1);
    expect(report.pairs).toHaveLength(1);
    const pair = report.pairs[0];
    expect(pair?.gitConflict).toBe(false);
    expect(pair?.tscStatus).toBe('errors');
    expect(pair?.newDiagnostics.some((d) => d.code === 'TS2305' && d.file === 'src/consumer.ts')).toBe(true);
    // Pre-existing legacy.ts TS2322 must NOT be reported as a new merge error.
    expect(pair?.newDiagnostics.some((d) => d.file === 'src/legacy.ts')).toBe(false);
  });

  it('catches textual git merge conflict without mutating HEAD, real index, or working trees', () => {
    const repoDir = initTsRepo();
    const sandbox = path.dirname(repoDir);
    const wtA = path.join(sandbox, 'wt-a');
    const wtB = path.join(sandbox, 'wt-b');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/a', wtA, 'main'], repoDir);
    writeFile(path.join(wtA, 'src', 'billing.ts'), 'export const VERSION = "A";\n');
    commitAll(wtA, 'set version A');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/b', wtB, 'main'], repoDir);
    writeFile(path.join(wtB, 'src', 'billing.ts'), 'export const VERSION = "B";\n');
    commitAll(wtB, 'set version B');

    // Add an untracked dirty file in main repo to verify working tree is untouched.
    writeFile(path.join(repoDir, 'scratch.txt'), 'keep me\n');
    const headBefore = runGitOrThrow(['rev-parse', 'HEAD'], repoDir).trim();
    const statusBefore = runGitOrThrow(['status', '--porcelain'], repoDir);

    const report = runCheck({
      cwd: repoDir,
      noTsc: false,
      strict: false,
      keepTemp: false,
    });

    const headAfter = runGitOrThrow(['rev-parse', 'HEAD'], repoDir).trim();
    const statusAfter = runGitOrThrow(['status', '--porcelain'], repoDir);

    expect(headAfter).toBe(headBefore);
    expect(statusAfter).toBe(statusBefore);
    expect(report.summary.exitCode).toBe(1);
    expect(report.summary.gitConflicts).toBe(1);
    expect(report.pairs[0]?.conflictingFiles).toContain('src/billing.ts');
    expect(report.pairs[0]?.tscStatus).toBe('skipped');
  });

  it('flags lockfile divergence warning and skips symlinked tsc cleanly', () => {
    const repoDir = initTsRepo();
    writeFile(path.join(repoDir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    commitAll(repoDir, 'add package-lock');

    const sandbox = path.dirname(repoDir);
    const wtA = path.join(sandbox, 'wt-a');
    const wtB = path.join(sandbox, 'wt-b');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/dep-a', wtA, 'main'], repoDir);
    writeFile(
      path.join(wtA, 'package-lock.json'),
      '{"lockfileVersion":3,"packages":{"dep-a":{"version":"1.0.0"}}}\n',
    );
    commitAll(wtA, 'update lockfile in A');

    runGitOrThrow(['worktree', 'add', '-b', 'feat/clean-b', wtB, 'main'], repoDir);
    writeFile(path.join(wtB, 'src', 'helper.ts'), 'export const ok = true;\n');
    commitAll(wtB, 'add helper in B');

    const normal = runCheck({
      cwd: repoDir,
      noTsc: false,
      strict: false,
      keepTemp: false,
    });

    expect(normal.summary.exitCode).toBe(0);
    expect(normal.pairs[0]?.lockfileDiverged).toBe(true);
    expect(normal.pairs[0]?.tscStatus).toBe('skipped');
    expect(normal.pairs[0]?.tscSkipReason).toMatch(/lockfiles diverge/i);
    expect(normal.runtimeWarnings.some((w) => w.kind === 'lockfile-divergence')).toBe(true);

    // With --strict, warnings alone must fail with exit code 1.
    const strictRes = runCheck({
      cwd: repoDir,
      noTsc: false,
      strict: true,
      keepTemp: false,
    });
    expect(strictRes.summary.exitCode).toBe(1);
    expect(strictRes.summary.passed).toBe(false);
  });

  it('catches migration, port, and .env DB collisions while redacting secrets across all output formats', () => {
    const repoDir = initTsRepo();
    const sandbox = path.dirname(repoDir);
    const wtA = path.join(sandbox, 'wt-a');
    const wtB = path.join(sandbox, 'wt-b');

    const secretPassword = 'UltraSecretDbPassword_98765';
    const rawDbUrl = `postgres://appuser:${secretPassword}@127.0.0.1:5432/billing_dev?sslmode=disable`;

    runGitOrThrow(['worktree', 'add', '-b', 'feat/m1', wtA, 'main'], repoDir);
    writeFile(
      path.join(wtA, 'prisma', 'migrations', '20260601150000_add_cards', 'migration.sql'),
      'CREATE TABLE cards (id INT);\n',
    );
    writeFile(path.join(wtA, 'src', 'dev-a.ts'), 'export const PORT = 3456;\n');
    commitAll(wtA, 'add migration and port A');
    writeFile(path.join(wtA, '.env'), `DATABASE_URL=${rawDbUrl}\n`);

    runGitOrThrow(['worktree', 'add', '-b', 'feat/m2', wtB, 'main'], repoDir);
    writeFile(
      path.join(wtB, 'prisma', 'migrations', '20260601150000_add_wallets', 'migration.sql'),
      'CREATE TABLE wallets (id INT);\n',
    );
    writeFile(path.join(wtB, 'src', 'dev-b.ts'), 'export const cfg = { port: 3456 };\n');
    commitAll(wtB, 'add migration and port B');
    writeFile(path.join(wtB, '.env'), `DATABASE_URL=${rawDbUrl}\n`);

    const terminalRes = runCli(['check', '--no-tsc', '--strict'], repoDir);
    const jsonRes = runCli(['check', '--no-tsc', '--json'], repoDir);
    const sarifRes = runCli(['check', '--no-tsc', '--sarif'], repoDir);

    expect(terminalRes.exitCode).toBe(1);
    expect(jsonRes.exitCode).toBe(0);
    expect(sarifRes.exitCode).toBe(0);

    for (const output of [terminalRes.stdout, jsonRes.stdout, sarifRes.stdout]) {
      expect(output).not.toContain(secretPassword);
      expect(output).not.toContain('appuser');
      expect(output).toContain('postgres://127.0.0.1:5432/billing_dev');
    }

    const parsed = JSON.parse(jsonRes.stdout) as {
      runtimeWarnings: Array<{ kind: string }>;
    };
    const kinds = parsed.runtimeWarnings.map((w) => w.kind).sort();
    expect(kinds).toEqual(['env-db-collision', 'migration-collision', 'port-collision']);
  });

  it('runs demo command end-to-end and supports --fail-on-demo and structured JSON metadata', () => {
    const defaultDemo = runCli(['demo']);
    expect(defaultDemo.exitCode).toBe(0);
    expect(defaultDemo.stdout).toContain('TS2305');
    expect(defaultDemo.stdout).toContain('migration-collision');
    expect(defaultDemo.stdout).toContain('port-collision');
    expect(defaultDemo.stdout).toContain('env-db-collision');
    expect(defaultDemo.stdout).not.toContain('demo_secret_pass');

    const jsonDemo = runCli(['demo', '--no-tsc', '--json']);
    expect(jsonDemo.exitCode).toBe(0);
    expect(jsonDemo.stderr).toBe('');
    const parsed = JSON.parse(jsonDemo.stdout) as {
      notes: string[];
      runtimeWarnings: Array<{
        kind: string;
        locations: Array<{ ref: string; file: string }>;
        remediation: string;
      }>;
      mergeOrder: { orderingRationale: string };
      summary: { exitCode: number };
    };
    expect(parsed.notes.some((n) => n.includes('--fail-on-demo') && n.includes('summary.exitCode'))).toBe(true);
    expect(parsed.mergeOrder.orderingRationale.length).toBeGreaterThan(10);

    const portWarn = parsed.runtimeWarnings.find((w) => w.kind === 'port-collision');
    expect(portWarn?.locations).toEqual([
      { ref: 'agent/invoice-summary', file: 'src/invoices-dev.ts' },
      { ref: 'agent/rename-billing', file: 'src/billing-dev.ts' },
    ]);
    expect(portWarn?.remediation.length).toBeGreaterThan(10);

    const migWarn = parsed.runtimeWarnings.find((w) => w.kind === 'migration-collision');
    expect(migWarn?.locations).toEqual([
      {
        ref: 'agent/invoice-summary',
        file: 'prisma/migrations/20260501100000_invoice_summary/migration.sql',
      },
      {
        ref: 'agent/rename-billing',
        file: 'prisma/migrations/20260501100000_rename_billing/migration.sql',
      },
    ]);
    expect(migWarn?.remediation.length).toBeGreaterThan(10);

    const envWarn = parsed.runtimeWarnings.find((w) => w.kind === 'env-db-collision');
    expect(envWarn?.locations).toEqual([
      { ref: 'agent/invoice-summary', file: '.env' },
      { ref: 'agent/rename-billing', file: '.env' },
    ]);
    expect(envWarn?.remediation.length).toBeGreaterThan(10);

    const failDemo = runCli(['demo', '--no-tsc', '--strict', '--fail-on-demo']);
    expect(failDemo.exitCode).toBe(1);
    expect(failDemo.stdout).toContain('RESULT: FAIL');
  });

  it('exits with code 2 outside a git repository, on invalid refs, and emits JSON errors when --json is set', () => {
    const nonGit = createTempDir('wt-guard-nogit-');
    const res = runCli(['check'], nonGit);
    expect(res.exitCode).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toMatch(/not inside a git repository/i);

    const nonGitJson = runCli(['check', '--json'], nonGit);
    expect(nonGitJson.exitCode).toBe(2);
    expect(nonGitJson.stderr).toBe('');
    const nonGitErr = JSON.parse(nonGitJson.stdout) as {
      schemaVersion: string;
      error: { code: string; message: string; hint: string };
    };
    expect(nonGitErr.schemaVersion).toBe('1.0.0');
    expect(nonGitErr.error.code).toBe('not_a_git_repo');
    expect(nonGitErr.error.hint).toContain('wt-guard');

    const extraArgJson = runCli(['demo', '--json', 'extra-arg']);
    expect(extraArgJson.exitCode).toBe(2);
    expect(extraArgJson.stderr).toBe('');
    const extraErr = JSON.parse(extraArgJson.stdout) as {
      schemaVersion: string;
      error: { code: string; message: string; hint: string };
    };
    expect(extraErr.schemaVersion).toBe('1.0.0');
    expect(extraErr.error.code).toBe('invalid_args');
    expect(extraErr.error.message).toContain('extra-arg');
    expect(extraErr.error.hint.length).toBeGreaterThan(5);

    const repoDir = initTsRepo();
    const badRef = runCli(['check', '--branches', 'nonexistent-a,nonexistent-b'], repoDir);
    expect(badRef.exitCode).toBe(2);
    expect(badRef.stderr).toMatch(/invalid git ref/i);

    const badRefJson = runCli(['check', '--json', '--branches', 'nonexistent-a,nonexistent-b'], repoDir);
    expect(badRefJson.exitCode).toBe(2);
    expect(badRefJson.stderr).toBe('');
    const badRefErr = JSON.parse(badRefJson.stdout) as {
      error: { code: string; message: string; hint: string };
    };
    expect(badRefErr.error.code).toBe('invalid_ref');
  });

  it('excludes local main base worktree when --base origin/main is used', () => {
    const sandbox = createTempDir('wt-guard-origin-base-');
    const upstream = path.join(sandbox, 'upstream.git');
    const localRepo = path.join(sandbox, 'local');
    const wtA = path.join(sandbox, 'wt-a');
    const wtB = path.join(sandbox, 'wt-b');

    fs.mkdirSync(upstream, { recursive: true });
    runGitOrThrow(['init', '--bare', '-b', 'main'], upstream);
    runGitOrThrow(['clone', upstream, localRepo], sandbox);
    writeFile(path.join(localRepo, 'README.md'), '# base\n');
    commitAll(localRepo, 'init main');
    runGitOrThrow(['push', '-u', 'origin', 'main'], localRepo);

    runGitOrThrow(['worktree', 'add', '-b', 'wt/a', wtA, 'origin/main'], localRepo);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/b', wtB, 'origin/main'], localRepo);

    // Local main has a shared .env; with --base origin/main, local main must be excluded.
    writeFile(path.join(localRepo, '.env'), 'DATABASE_URL=postgres://u:p@localhost:5432/base_db\n');
    writeFile(path.join(wtA, '.env'), 'DATABASE_URL=postgres://u:p@localhost:5432/base_db\n');
    writeFile(path.join(wtB, '.env'), 'DATABASE_URL=postgres://u:p@localhost:5432/other_db\n');

    const report = runCheck({
      cwd: localRepo,
      base: 'origin/main',
      noTsc: true,
      strict: true,
      keepTemp: false,
    });

    expect(report.targets.map((t) => t.name)).toEqual(['wt/a', 'wt/b']);
    expect(report.runtimeWarnings).toHaveLength(0);
    expect(report.summary.exitCode).toBe(0);
  });
});
