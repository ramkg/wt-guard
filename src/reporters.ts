import { createRequire } from 'node:module';
import type { CheckReport, PairMergeResult, RuntimeWarning } from './types.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };

export const PKG_VERSION = pkg.version ?? '0.0.0';

function formatPairSection(pair: PairMergeResult): string[] {
  const lines: string[] = [];
  lines.push(`PAIR ${pair.left} <-> ${pair.right}`);

  if (pair.unrelatedHistories) {
    lines.push('  git merge: conflict (unrelated histories, no common merge-base)');
  } else if (pair.gitConflict) {
    const fileList =
      pair.conflictingFiles.length > 0 ? pair.conflictingFiles.join(', ') : 'unknown files';
    lines.push(`  git merge: conflict (${pair.conflictingFiles.length} file${pair.conflictingFiles.length === 1 ? '' : 's'}: ${fileList})`);
  } else {
    lines.push('  git merge: clean');
  }

  if (pair.tscStatus === 'clean') {
    lines.push('  tsc check: clean');
  } else if (pair.tscStatus === 'skipped') {
    lines.push(`  tsc check: skipped (${pair.tscSkipReason ?? 'skipped'})`);
  } else {
    const count = pair.newDiagnostics.length;
    lines.push(`  tsc check: ${count} new error${count === 1 ? '' : 's'}`);
    for (const diag of pair.newDiagnostics) {
      const loc = diag.line > 0 ? `${diag.file}:${diag.line}:${diag.column}` : diag.file;
      lines.push(`    ${diag.code} ${loc} - ${diag.message}`);
    }
  }

  return lines;
}

function formatWarningLines(warning: RuntimeWarning): string[] {
  const fileSuffix = warning.files.length > 0 ? ` [${warning.files.join(', ')}]` : '';
  const lines = [`  [${warning.kind}] ${warning.message}${fileSuffix}`];
  if (warning.remediation) {
    lines.push(`    fix: ${warning.remediation}`);
  }
  return lines;
}

export function formatTerminal(report: CheckReport): string {
  const lines: string[] = [];
  const targetWord = report.summary.totalTargets === 1 ? 'branch' : 'branches';
  const pairWord = report.summary.totalPairs === 1 ? 'pair' : 'pairs';

  lines.push(
    `wt-guard: checked ${report.summary.totalTargets} ${targetWord} against ${report.base} (${report.summary.totalPairs} ${pairWord})`,
  );

  if (report.notes.length > 0) {
    for (const note of report.notes) {
      lines.push(`note: ${note}`);
    }
  }

  if (report.pairs.length > 0) {
    lines.push('');
    for (const pair of report.pairs) {
      lines.push(...formatPairSection(pair));
    }
  }

  if (report.runtimeWarnings.length > 0) {
    lines.push('');
    lines.push(`WARNINGS (${report.runtimeWarnings.length})`);
    for (const warning of report.runtimeWarnings) {
      lines.push(...formatWarningLines(warning));
    }
  }

  if (report.targets.length >= 2) {
    lines.push('');
    lines.push('MERGE ORDER');
    lines.push(`  suggested: ${report.mergeOrder.suggestedOrder.join(' -> ')}`);
    if (report.mergeOrder.parallelGroups.length > 0) {
      const groups = report.mergeOrder.parallelGroups
        .map((g, idx) => `batch ${idx + 1}: [${g.join(', ')}]`)
        .join('; ');
      lines.push(`  parallel batches: ${groups}`);
    }
    if (report.mergeOrder.conflictingPairs.length > 0) {
      for (const item of report.mergeOrder.conflictingPairs) {
        lines.push(`  serialize: ${item.left} <-> ${item.right} (${item.reason})`);
      }
    } else {
      lines.push('  serialize: none (all pairs clean)');
    }
  }

  lines.push('');
  const verdict = report.summary.passed ? 'PASS' : 'FAIL';
  lines.push(
    `RESULT: ${verdict} (${report.summary.gitConflicts} git conflict${report.summary.gitConflicts === 1 ? '' : 's'}, ${report.summary.semanticErrors} semantic error pair${report.summary.semanticErrors === 1 ? '' : 's'}, ${report.summary.runtimeWarnings} warning${report.summary.runtimeWarnings === 1 ? '' : 's'})`,
  );

  return lines.join('\n');
}

export function formatJson(report: CheckReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatJsonError(code: string, message: string, hint: string): string {
  return JSON.stringify(
    {
      schemaVersion: '1.0.0',
      error: {
        code,
        message,
        hint,
      },
    },
    null,
    2,
  );
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: 'error' | 'warning' };
}

interface SarifResult {
  ruleId: string;
  level: 'error' | 'warning';
  message: { text: string };
  locations?: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region?: { startLine: number; startColumn?: number };
    };
  }>;
}

export function formatSarif(report: CheckReport): string {
  const rules: SarifRule[] = [
    {
      id: 'wt-guard/git-conflict',
      name: 'GitMergeConflict',
      shortDescription: { text: 'Speculative git merge-tree conflict between worktrees.' },
      defaultConfiguration: { level: 'error' },
    },
    {
      id: 'wt-guard/ts-semantic-error',
      name: 'TypeScriptSemanticError',
      shortDescription: { text: 'New TypeScript compiler diagnostic introduced by merging two branches.' },
      defaultConfiguration: { level: 'error' },
    },
    {
      id: 'wt-guard/migration-collision',
      name: 'MigrationCollision',
      shortDescription: { text: 'Duplicate migration sequence or timestamp prefix across branches.' },
      defaultConfiguration: { level: 'warning' },
    },
    {
      id: 'wt-guard/lockfile-divergence',
      name: 'LockfileDivergence',
      shortDescription: { text: 'Package lockfile differs across active branches.' },
      defaultConfiguration: { level: 'warning' },
    },
    {
      id: 'wt-guard/port-collision',
      name: 'DevPortCollision',
      shortDescription: { text: 'Same hardcoded dev port configured across multiple branches.' },
      defaultConfiguration: { level: 'warning' },
    },
    {
      id: 'wt-guard/env-db-collision',
      name: 'SharedEnvDatabaseTarget',
      shortDescription: { text: 'Multiple worktrees point to the same database or Redis target.' },
      defaultConfiguration: { level: 'warning' },
    },
  ];

  const results: SarifResult[] = [];

  for (const pair of report.pairs) {
    if (pair.gitConflict) {
      if (pair.conflictingFiles.length > 0) {
        for (const file of pair.conflictingFiles) {
          results.push({
            ruleId: 'wt-guard/git-conflict',
            level: 'error',
            message: {
              text: `Git merge conflict in ${file} when merging ${pair.left} and ${pair.right}.`,
            },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: file },
                },
              },
            ],
          });
        }
      } else {
        results.push({
          ruleId: 'wt-guard/git-conflict',
          level: 'error',
          message: {
            text: pair.unrelatedHistories
              ? `Unrelated git histories between ${pair.left} and ${pair.right}.`
              : `Git merge conflict between ${pair.left} and ${pair.right}.`,
          },
        });
      }
    }

    for (const diag of pair.newDiagnostics) {
      const result: SarifResult = {
        ruleId: 'wt-guard/ts-semantic-error',
        level: 'error',
        message: {
          text: `[${pair.left} + ${pair.right}] ${diag.code}: ${diag.message}`,
        },
      };
      if (diag.file && diag.file !== '<project>') {
        result.locations = [
          {
            physicalLocation: {
              artifactLocation: { uri: diag.file },
              ...(diag.line > 0
                ? {
                    region: {
                      startLine: diag.line,
                      ...(diag.column > 0 ? { startColumn: diag.column } : {}),
                    },
                  }
                : {}),
            },
          },
        ];
      }
      results.push(result);
    }
  }

  for (const warning of report.runtimeWarnings) {
    const ruleId = `wt-guard/${warning.kind}`;
    const result: SarifResult = {
      ruleId,
      level: 'warning',
      message: { text: warning.message },
    };
    if (warning.files.length > 0 && warning.files[0]) {
      result.locations = [
        {
          physicalLocation: {
            artifactLocation: { uri: warning.files[0] },
          },
        },
      ];
    }
    results.push(result);
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'wt-guard',
            version: PKG_VERSION,
            informationUri: 'https://github.com/ramkg/wt-guard',
            rules,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
