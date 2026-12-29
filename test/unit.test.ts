import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/cli.js';
import {
  extractHardcodedPorts,
  extractMigrationKey,
  parseEnvFileContent,
  redactDbUrl,
} from '../src/collisions.js';
import { buildMergeOrder } from '../src/graph.js';
import { formatSarif, PKG_VERSION } from '../src/reporters.js';
import {
  diffNewDiagnostics,
  linkNodeModules,
  normalizePathRelative,
  parseTscOutput,
  safeRemoveMaterializedDir,
} from '../src/tsc.js';
import type { CheckReport, PairMergeResult } from '../src/types.js';

describe('junction and symlink cleanup safety', () => {
  it('unlinks node_modules symlink/junction without deleting real target contents', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-junction-test-'));
    const realProject = path.join(baseDir, 'real-project');
    const realNm = path.join(realProject, 'node_modules');
    const sentinelFile = path.join(realNm, 'sentinel-pkg', 'index.js');
    const tempMaterialized = path.join(baseDir, 'materialized');

    try {
      fs.mkdirSync(path.dirname(sentinelFile), { recursive: true });
      fs.writeFileSync(sentinelFile, 'export const alive = true;\n', 'utf8');
      fs.mkdirSync(tempMaterialized, { recursive: true });
      fs.writeFileSync(path.join(tempMaterialized, 'index.ts'), 'export {};\n', 'utf8');

      const linked = linkNodeModules(realNm, tempMaterialized);
      expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(linked, 'sentinel-pkg', 'index.js'))).toBe(true);

      safeRemoveMaterializedDir(tempMaterialized);

      expect(fs.existsSync(tempMaterialized)).toBe(false);
      expect(fs.existsSync(realNm)).toBe(true);
      expect(fs.existsSync(sentinelFile)).toBe(true);
      expect(fs.readFileSync(sentinelFile, 'utf8')).toContain('alive = true');
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe('tsc diagnostic parsing and baseline diffing', () => {
  it('strips tempDir prefix and ignores pre-existing baseline errors shifted in line number', () => {
    const fakeTemp = path.join(os.tmpdir(), 'wt-guard-tree-xyz');
    const raw = [
      `${path.join(fakeTemp, 'src', 'legacy.ts')}(42,5): error TS2322: Type 'string' is not assignable to type 'number'.`,
      `${path.join(fakeTemp, 'src', 'invoices.ts')}(3,10): error TS2305: Module '"./billing.js"' has no exported member 'InvoiceTotal'.`,
    ].join('\n');

    const merged = parseTscOutput(raw, fakeTemp);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.file).toBe('src/legacy.ts');
    expect(merged[1]?.file).toBe('src/invoices.ts');

    const baselineA = parseTscOutput(
      `${path.join(fakeTemp, 'src', 'legacy.ts')}(12,5): error TS2322: Type 'string' is not assignable to type 'number'.`,
      fakeTemp,
    );
    const newDiags = diffNewDiagnostics(merged, baselineA, []);
    expect(newDiags).toHaveLength(1);
    expect(newDiags[0]?.code).toBe('TS2305');
    expect(newDiags[0]?.file).toBe('src/invoices.ts');
  });
});

describe('collision helpers and secret redaction', () => {
  it('extracts migration prefixes across common ORM layouts', () => {
    expect(extractMigrationKey('prisma/migrations/20260501100000_add_users/migration.sql')).toEqual({
      folder: 'prisma/migrations',
      prefix: '20260501100000',
    });
    expect(extractMigrationKey('drizzle/0004_create_invoices.sql')).toEqual({
      folder: 'drizzle',
      prefix: '0004',
    });
    expect(extractMigrationKey('supabase/migrations/20260501120000_init.sql')).toEqual({
      folder: 'supabase/migrations',
      prefix: '20260501120000',
    });
    expect(extractMigrationKey('src/billing.ts')).toBeNull();
  });

  it('extracts hardcoded dev ports cleanly', () => {
    const sample = `
      const PORT = 3000;
      app.listen(4001);
      export const config = { port: 8080 };
    `;
    expect(extractHardcodedPorts(sample)).toEqual([3000, 4001, 8080]);
  });

  it('redacts credentials, usernames, and query tokens from DB URLs', () => {
    const secret = 'Sup3rS3cretP@ss!';
    const token = 'tok_live_abc123';
    const res = redactDbUrl(
      'DATABASE_URL',
      `postgres://admin_user:${encodeURIComponent(secret)}@db.internal:5432/prod_db?sslmode=require&token=${token}`,
    );

    expect(res.redactedEndpoint).toBe('postgres://db.internal:5432/prod_db');
    expect(res.redactedEndpoint).not.toContain('admin_user');
    expect(res.redactedEndpoint).not.toContain(secret);
    expect(res.redactedEndpoint).not.toContain(token);
  });

  it('hashes unparseable DB values instead of leaking raw strings', () => {
    const raw = 'not-a-valid-url-secret-password-999';
    const res = redactDbUrl('DATABASE_URL', raw);
    expect(res.redactedEndpoint).toMatch(/^redacted:sha256:[0-9a-f]{12}$/);
    expect(res.redactedEndpoint).not.toContain('secret-password-999');
  });
});

describe('merge-order graph determinism and SARIF 2.1.0 output', () => {
  it('produces deterministic merge order and parallel batches regardless of input order', () => {
    const pairs: PairMergeResult[] = [
      {
        left: 'feat/a',
        right: 'feat/b',
        mergeBase: 'abc',
        unrelatedHistories: false,
        gitConflict: true,
        conflictingFiles: ['src/shared.ts'],
        mergedTreeOid: null,
        lockfileDiverged: false,
        divergedLockfiles: [],
        tscStatus: 'skipped',
        tscSkipReason: 'git merge conflict',
        newDiagnostics: [],
        status: 'conflict',
      },
      {
        left: 'feat/a',
        right: 'feat/c',
        mergeBase: 'abc',
        unrelatedHistories: false,
        gitConflict: false,
        conflictingFiles: [],
        mergedTreeOid: 'def',
        lockfileDiverged: false,
        divergedLockfiles: [],
        tscStatus: 'clean',
        newDiagnostics: [],
        status: 'clean',
      },
      {
        left: 'feat/b',
        right: 'feat/c',
        mergeBase: 'abc',
        unrelatedHistories: false,
        gitConflict: false,
        conflictingFiles: [],
        mergedTreeOid: 'ghi',
        lockfileDiverged: false,
        divergedLockfiles: [],
        tscStatus: 'clean',
        newDiagnostics: [],
        status: 'clean',
      },
    ];

    const order1 = buildMergeOrder(['feat/c', 'feat/b', 'feat/a'], pairs);
    const order2 = buildMergeOrder(['feat/a', 'feat/c', 'feat/b'], [...pairs].reverse());

    expect(order1).toEqual(order2);
    expect(order1.suggestedOrder).toEqual(['feat/c', 'feat/a', 'feat/b']);
    expect(order1.parallelGroups).toEqual([['feat/a', 'feat/c'], ['feat/b']]);
    expect(order1.orderingRationale).toMatch(/ascending conflict count/i);
    expect(order1.conflictingPairs).toHaveLength(1);
    expect(order1.conflictingPairs[0]?.left).toBe('feat/a');
    expect(order1.conflictingPairs[0]?.right).toBe('feat/b');
    expect(order1.conflictingPairs[0]?.reason).toBe('git conflict (1 file)');
    expect(order1.conflictingPairs[0]?.remediation).toContain('src/shared.ts');
  });

  it('produces valid minimal SARIF 2.1.0 JSON', () => {
    const report: CheckReport = {
      schemaVersion: '1.0.0',
      base: 'main',
      targets: [{ name: 'feat/a' }, { name: 'feat/b' }],
      notes: [],
      pairs: [
        {
          left: 'feat/a',
          right: 'feat/b',
          mergeBase: 'abc',
          unrelatedHistories: false,
          gitConflict: false,
          conflictingFiles: [],
          mergedTreeOid: 'def',
          lockfileDiverged: false,
          divergedLockfiles: [],
          tscStatus: 'errors',
          newDiagnostics: [
            {
              code: 'TS2305',
              file: 'src/invoices.ts',
              line: 1,
              column: 10,
              message: "Module './billing.js' has no exported member 'InvoiceTotal'.",
              normalizedKey: "TS2305|src/invoices.ts|Module './billing.js' has no exported member 'InvoiceTotal'.",
            },
          ],
          status: 'semantic-error',
        },
      ],
      runtimeWarnings: [],
      mergeOrder: {
        parallelGroups: [['feat/a'], ['feat/b']],
        conflictingPairs: [
          {
            left: 'feat/a',
            right: 'feat/b',
            reason: 'tsc semantic error (1 new)',
            remediation: 'Merge one branch first, rebase the other, and fix TypeScript diagnostics.',
          },
        ],
        suggestedOrder: ['feat/a', 'feat/b'],
        orderingRationale: 'Ordered by ascending conflict count with alphabetical tie-breaking.',
      },
      summary: {
        totalTargets: 2,
        totalPairs: 1,
        cleanPairs: 0,
        gitConflicts: 0,
        semanticErrors: 1,
        runtimeWarnings: 0,
        passed: false,
        exitCode: 1,
      },
    };

    const sarif = JSON.parse(formatSarif(report)) as {
      version: string;
      runs: Array<{ tool: { driver: { name: string; rules: unknown[] } }; results: Array<{ ruleId: string }> }>;
    };

    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    expect(sarif.runs[0]?.tool.driver.name).toBe('wt-guard');
    expect(sarif.runs[0]?.tool.driver.rules.length).toBeGreaterThanOrEqual(6);
    expect(sarif.runs[0]?.results[0]?.ruleId).toBe('wt-guard/ts-semantic-error');
  });

  it('rejects conflicting CLI output flags with UsageError', () => {
    expect(() => parseCliArgs(['check', '--json', '--sarif'])).toThrow(/cannot be used together/i);
    expect(() => parseCliArgs(['unknown-cmd'])).toThrow(/unknown command/i);
  });

  it('reads PKG_VERSION dynamically from package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve('package.json'), 'utf8'),
    ) as { version: string };
    expect(PKG_VERSION).toBe(pkg.version);
  });

  it('normalizes canonical realpath prefixes and handles .env inline comments', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-path-test-'));
    try {
      const realDir = path.join(baseDir, 'real dir with spaces');
      fs.mkdirSync(realDir, { recursive: true });
      const canonFile = path.join(fs.realpathSync(realDir), 'src', 'index.ts');
      expect(normalizePathRelative(canonFile, realDir)).toBe('src/index.ts');
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }

    const parsed = parseEnvFileContent([
      'DATABASE_URL=postgres://u:p@localhost:5432/app_dev # local db',
      'RAW_HASH_URL=postgres://u:pa#ss@localhost:5432/app_dev',
      'REDIS_URL="redis://localhost:6379/0" # quoted',
      "POSTGRES_URL='postgres://u:p@127.0.0.1:5432/app_dev'",
    ].join('\n'));
    expect(parsed.get('DATABASE_URL')).toBe('postgres://u:p@localhost:5432/app_dev');
    expect(parsed.get('RAW_HASH_URL')).toBe('postgres://u:pa#ss@localhost:5432/app_dev');
    expect(parsed.get('REDIS_URL')).toBe('redis://localhost:6379/0');
    expect(parsed.get('POSTGRES_URL')).toBe('postgres://u:p@127.0.0.1:5432/app_dev');
  });

  it('keeps examples/claude-code and skills/wt-guard/assets/claude-code in exact parity', () => {
    const exampleDir = path.resolve('examples', 'claude-code');
    const skillAssetDir = path.resolve('skills', 'wt-guard', 'assets', 'claude-code');
    const exampleFiles = fs.readdirSync(exampleDir).sort();
    const skillFiles = fs.readdirSync(skillAssetDir).sort();

    expect(skillFiles).toEqual(exampleFiles);
    expect(skillFiles).toEqual([
      'settings.example.json',
      'worktree-create.mjs',
      'worktree-create.sh',
      'worktree-remove.mjs',
      'worktree-remove.sh',
      'worktree-safety.mjs',
    ]);

    for (const file of exampleFiles) {
      const a = fs.readFileSync(path.join(exampleDir, file));
      const b = fs.readFileSync(path.join(skillAssetDir, file));
      expect(Buffer.compare(a, b)).toBe(0);
    }

    const settings = JSON.parse(
      fs.readFileSync(path.join(exampleDir, 'settings.example.json'), 'utf8'),
    ) as {
      hooks: {
        WorktreeCreate: Array<{ hooks: Array<{ command: string }> }>;
        WorktreeRemove: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    const createCmd = settings.hooks.WorktreeCreate[0]?.hooks[0]?.command ?? '';
    const removeCmd = settings.hooks.WorktreeRemove[0]?.hooks[0]?.command ?? '';
    expect(createCmd).toContain('worktree-create.mjs');
    expect(removeCmd).toContain('worktree-remove.mjs');
    expect(fs.existsSync(path.join(exampleDir, 'worktree-create.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(exampleDir, 'worktree-remove.mjs'))).toBe(true);
  });
});
