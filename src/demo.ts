import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertGitVersion, runGitOrThrow } from './git.js';
import { runCheck } from './merge.js';
import type { CheckReport } from './types.js';

export interface DemoOptions {
  noTsc: boolean;
  strict: boolean;
  keepTemp: boolean;
}

export interface DemoResult {
  report: CheckReport;
  keptTempDir?: string;
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function commitAll(cwd: string, message: string): void {
  runGitOrThrow(['add', '-A'], cwd, 'demo git add failed');
  runGitOrThrow(
    ['-c', 'user.name=Demo User', '-c', 'user.email=demo@example.com', 'commit', '-m', message],
    cwd,
    'demo git commit failed',
  );
}

export function runDemo(options: DemoOptions): DemoResult {
  assertGitVersion();

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-demo-'));
  const repoDir = path.join(sandboxDir, 'repo');
  const wtRenameDir = path.join(sandboxDir, 'wt-rename-billing');
  const wtInvoiceDir = path.join(sandboxDir, 'wt-invoice-summary');

  try {
    fs.mkdirSync(repoDir, { recursive: true });
    runGitOrThrow(['init', '-b', 'main'], repoDir, 'demo git init failed');

    writeFileEnsureDir(
      path.join(repoDir, '.gitignore'),
      'node_modules/\ndist/\n.env\n',
    );

    writeFileEnsureDir(
      path.join(repoDir, 'package.json'),
      JSON.stringify(
        {
          name: 'wt-guard-demo-app',
          version: '0.1.0',
          private: true,
          type: 'module',
        },
        null,
        2,
      ) + '\n',
    );

    writeFileEnsureDir(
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

    writeFileEnsureDir(
      path.join(repoDir, 'src', 'billing.ts'),
      [
        'export interface InvoiceTotal {',
        '  amountCents: number;',
        '  currency: string;',
        '}',
        '',
        'export function formatInvoiceTotal(total: InvoiceTotal): string {',
        '  return `${total.currency} ${(total.amountCents / 100).toFixed(2)}`;',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(repoDir, 'src', 'index.ts'),
      [
        "import { formatInvoiceTotal, type InvoiceTotal } from './billing.js';",
        '',
        'export function renderBanner(total: InvoiceTotal): string {',
        '  return formatInvoiceTotal(total);',
        '}',
        '',
      ].join('\n'),
    );

    commitAll(repoDir, 'initial billing module');

    // Worktree A: renames exported type and helper in src/billing.ts and updates src/index.ts.
    // Compiles cleanly on its own.
    runGitOrThrow(
      ['worktree', 'add', '-b', 'agent/rename-billing', wtRenameDir, 'main'],
      repoDir,
      'demo worktree A failed',
    );

    writeFileEnsureDir(
      path.join(wtRenameDir, 'src', 'billing.ts'),
      [
        'export interface BillingTotal {',
        '  amountCents: number;',
        '  currency: string;',
        '}',
        '',
        'export function formatBillingTotal(total: BillingTotal): string {',
        '  return `${total.currency} ${(total.amountCents / 100).toFixed(2)}`;',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(wtRenameDir, 'src', 'index.ts'),
      [
        "import { formatBillingTotal, type BillingTotal } from './billing.js';",
        '',
        'export function renderBanner(total: BillingTotal): string {',
        '  return formatBillingTotal(total);',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(wtRenameDir, 'src', 'billing-dev.ts'),
      [
        'export function startBillingDevServer(server: { listen: (port: number) => void }): void {',
        '  server.listen(4000);',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(
        wtRenameDir,
        'prisma',
        'migrations',
        '20260501100000_rename_billing',
        'migration.sql',
      ),
      'ALTER TABLE billing_totals ADD COLUMN currency TEXT NOT NULL DEFAULT \'USD\';\n',
    );

    commitAll(wtRenameDir, 'rename InvoiceTotal to BillingTotal');

    // Untracked local .env shared across both worktrees.
    writeFileEnsureDir(
      path.join(wtRenameDir, '.env'),
      'DATABASE_URL=postgres://dev:demo_secret_pass@localhost:5432/app_dev\n',
    );

    // Worktree B: adds a brand-new src/invoices.ts importing the old symbol name.
    // Zero file overlap with worktree A, and compiles cleanly on its own.
    runGitOrThrow(
      ['worktree', 'add', '-b', 'agent/invoice-summary', wtInvoiceDir, 'main'],
      repoDir,
      'demo worktree B failed',
    );

    writeFileEnsureDir(
      path.join(wtInvoiceDir, 'src', 'invoices.ts'),
      [
        "import { formatInvoiceTotal, type InvoiceTotal } from './billing.js';",
        '',
        'export function buildInvoiceSummary(items: InvoiceTotal[]): string {',
        '  return items.map((item) => formatInvoiceTotal(item)).join(\', \');',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(wtInvoiceDir, 'src', 'invoices-dev.ts'),
      [
        'export function startInvoicesDevServer(server: { listen: (port: number) => void }): void {',
        '  server.listen(4000);',
        '}',
        '',
      ].join('\n'),
    );

    writeFileEnsureDir(
      path.join(
        wtInvoiceDir,
        'prisma',
        'migrations',
        '20260501100000_invoice_summary',
        'migration.sql',
      ),
      'CREATE TABLE invoice_summaries (id TEXT PRIMARY KEY, label TEXT NOT NULL);\n',
    );

    commitAll(wtInvoiceDir, 'add invoice summary helper');

    writeFileEnsureDir(
      path.join(wtInvoiceDir, '.env'),
      'DATABASE_URL=postgres://dev:demo_secret_pass@localhost:5432/app_dev\n',
    );

    const report = runCheck({
      cwd: repoDir,
      base: 'main',
      noTsc: options.noTsc,
      strict: options.strict,
      keepTemp: options.keepTemp,
    });

    // Omit ephemeral sandbox worktree paths from demo JSON output unless --keep-temp was requested.
    if (!options.keepTemp) {
      report.targets = report.targets.map((t) => ({ name: t.name }));
    }

    report.notes.push(
      'demo exits 0 by default unless --fail-on-demo is passed; summary.exitCode reflects the simulated check result',
    );

    return {
      report,
      keptTempDir: options.keepTemp ? sandboxDir : undefined,
    };
  } finally {
    if (!options.keepTemp) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  }
}
