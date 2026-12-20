import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getBlobOidsAtRef, materializeTree } from './git.js';
import type { TsDiagnostic, TscStatus } from './types.js';

export const LOCKFILE_NAMES = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
] as const;

export interface ResolvedTsc {
  command: string;
  prefixArgs: string[];
  source: 'repo-local' | 'bundled' | 'path';
}

export interface TreeCheckOptions {
  repoRoot: string;
  tsconfig?: string;
  candidateNodeModulesParents: string[];
  keepTemp: boolean;
}

export interface TreeCheckResult {
  status: TscStatus;
  skipReason?: string;
  diagnostics: TsDiagnostic[];
  keptTempDir?: string;
}

const require = createRequire(import.meta.url);

export function findDivergedLockfiles(
  repoRoot: string,
  refA: string,
  refB: string,
): string[] {
  const oidsA = getBlobOidsAtRef(repoRoot, refA, LOCKFILE_NAMES);
  const oidsB = getBlobOidsAtRef(repoRoot, refB, LOCKFILE_NAMES);
  const diverged: string[] = [];
  for (const name of LOCKFILE_NAMES) {
    if ((oidsA.get(name) ?? null) !== (oidsB.get(name) ?? null)) {
      diverged.push(name);
    }
  }
  return diverged;
}

function sha256File(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

function lockfilesMatchDir(dirA: string, dirB: string): boolean {
  for (const name of LOCKFILE_NAMES) {
    const hashA = sha256File(path.join(dirA, name));
    const hashB = sha256File(path.join(dirB, name));
    if (hashA !== hashB) {
      return false;
    }
  }
  return true;
}

export function findReusableNodeModules(
  materializedDir: string,
  candidateParents: string[],
): string | null {
  const seen = new Set<string>();
  for (const parent of candidateParents) {
    const resolved = path.resolve(parent);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const nmPath = path.join(resolved, 'node_modules');
    try {
      if (!fs.statSync(nmPath).isDirectory()) continue;
    } catch {
      continue;
    }

    if (lockfilesMatchDir(materializedDir, resolved)) {
      return nmPath;
    }
  }
  return null;
}

export function linkNodeModules(sourceNodeModules: string, targetDir: string): string {
  const dest = path.join(targetDir, 'node_modules');
  // Avoid overwriting if a tracked node_modules somehow exists in the tree.
  try {
    fs.lstatSync(dest);
    return dest;
  } catch {
    // Expected ENOENT
  }

  // Windows requires directory junctions for unprivileged symlinks.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(sourceNodeModules, dest, linkType);
  return dest;
}

/**
 * Unlinks any symlink or Windows junction at `<tempDir>/node_modules` BEFORE
 * removing `<tempDir>` recursively, so cleanup never traverses into the real
 * repository's `node_modules` target.
 */
export function safeRemoveMaterializedDir(tempDir: string): void {
  const nmPath = path.join(tempDir, 'node_modules');
  try {
    const stat = fs.lstatSync(nmPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(nmPath);
    }
  } catch {
    // Ignore if node_modules was not linked or already gone.
  }

  fs.rmSync(tempDir, { recursive: true, force: true });
}

function isJsScriptFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(64);
      const bytes = fs.readSync(fd, buf, 0, 64, 0);
      const head = buf.subarray(0, bytes).toString('utf8');
      return head.startsWith('#!/usr/bin/env node') || head.startsWith('require(') || head.startsWith('import ');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function resolveTscBinary(candidateParents: string[]): ResolvedTsc | null {
  const seen = new Set<string>();
  for (const parent of candidateParents) {
    const resolved = path.resolve(parent);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const localScript = path.join(resolved, 'node_modules', 'typescript', 'bin', 'tsc');
    if (fs.existsSync(localScript)) {
      if (isJsScriptFile(localScript)) {
        return { command: process.execPath, prefixArgs: [localScript], source: 'repo-local' };
      }
      return { command: localScript, prefixArgs: [], source: 'repo-local' };
    }
  }

  try {
    const bundledScript = require.resolve('typescript/bin/tsc');
    if (fs.existsSync(bundledScript)) {
      if (isJsScriptFile(bundledScript)) {
        return { command: process.execPath, prefixArgs: [bundledScript], source: 'bundled' };
      }
      return { command: bundledScript, prefixArgs: [], source: 'bundled' };
    }
  } catch {
    // Fall through to PATH lookup.
  }

  const probe = spawnSync(process.platform === 'win32' ? 'tsc.cmd' : 'tsc', ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (!probe.error && probe.status === 0) {
    return {
      command: process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
      prefixArgs: [],
      source: 'path',
    };
  }

  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getTempDirCandidates(tempDir: string): string[] {
  const candidates = new Set<string>();
  const resolved = path.resolve(tempDir);
  candidates.add(resolved);

  // macOS (/var -> /private/var) and Windows 8.3 short paths can differ from what tsc prints.
  try {
    candidates.add(fs.realpathSync(resolved));
  } catch {
    // Directory may already be cleaned up in unit tests with synthetic paths.
  }

  return [...candidates].sort((a, b) => b.length - a.length);
}

export function normalizePathRelative(rawPath: string, tempDir: string): string {
  const normalizedRaw = rawPath.replace(/\\/g, '/');

  for (const candidate of getTempDirCandidates(tempDir)) {
    const normalizedTemp = candidate.replace(/\\/g, '/').replace(/\/+$/, '');
    if (process.platform === 'win32') {
      if (normalizedRaw.toLowerCase().startsWith(`${normalizedTemp.toLowerCase()}/`)) {
        return normalizedRaw.slice(normalizedTemp.length + 1);
      }
    } else if (normalizedRaw.startsWith(`${normalizedTemp}/`)) {
      return normalizedRaw.slice(normalizedTemp.length + 1);
    }
  }

  return normalizedRaw.replace(/^\.\//, '');
}

function stripTempDirFromMessage(message: string, tempDir: string): string {
  const variants = new Set<string>();
  for (const candidate of getTempDirCandidates(tempDir)) {
    variants.add(`${candidate}${path.sep}`);
    variants.add(`${candidate.replace(/\\/g, '/')}/`);
    variants.add(candidate);
    variants.add(candidate.replace(/\\/g, '/'));
  }

  let out = message;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (!variant) continue;
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    out = out.replace(new RegExp(escapeRegExp(variant), flags), '');
  }
  return out.trim();
}

export function parseTscOutput(output: string, tempDir: string): TsDiagnostic[] {
  const diagnostics: TsDiagnostic[] = [];
  const lines = output.split(/\r?\n/);

  // Matches standard `--pretty false` lines:
  // src/invoices.ts(4,10): error TS2305: Module '"./billing.js"' has no exported member 'InvoiceTotal'.
  const fileDiagRegex = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/;
  const globalDiagRegex = /^error\s+(TS\d+):\s+(.+)$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const fileMatch = trimmed.match(fileDiagRegex);
    if (fileMatch && fileMatch[1] && fileMatch[2] && fileMatch[3] && fileMatch[4] && fileMatch[5]) {
      const file = normalizePathRelative(fileMatch[1].trim(), tempDir);
      const lineNum = Number.parseInt(fileMatch[2], 10);
      const colNum = Number.parseInt(fileMatch[3], 10);
      const code = fileMatch[4];
      const message = stripTempDirFromMessage(fileMatch[5], tempDir);
      // Key omits line/column so pre-existing baseline errors shifted by unrelated edits are ignored.
      const normalizedKey = `${code}|${file}|${message}`;
      diagnostics.push({ code, file, line: lineNum, column: colNum, message, normalizedKey });
      continue;
    }

    const globalMatch = trimmed.match(globalDiagRegex);
    if (globalMatch && globalMatch[1] && globalMatch[2]) {
      const code = globalMatch[1];
      const message = stripTempDirFromMessage(globalMatch[2], tempDir);
      const normalizedKey = `${code}|<project>|${message}`;
      diagnostics.push({ code, file: '<project>', line: 0, column: 0, message, normalizedKey });
    }
  }

  return diagnostics;
}

export function diffNewDiagnostics(
  mergedDiagnostics: TsDiagnostic[],
  leftBaseline: TsDiagnostic[],
  rightBaseline: TsDiagnostic[],
): TsDiagnostic[] {
  const leftCounts = new Map<string, number>();
  for (const d of leftBaseline) {
    leftCounts.set(d.normalizedKey, (leftCounts.get(d.normalizedKey) ?? 0) + 1);
  }

  const rightCounts = new Map<string, number>();
  for (const d of rightBaseline) {
    rightCounts.set(d.normalizedKey, (rightCounts.get(d.normalizedKey) ?? 0) + 1);
  }

  const remainingBudget = new Map<string, number>();
  const allKeys = new Set([...leftCounts.keys(), ...rightCounts.keys()]);
  for (const key of allKeys) {
    remainingBudget.set(key, Math.max(leftCounts.get(key) ?? 0, rightCounts.get(key) ?? 0));
  }

  const added: TsDiagnostic[] = [];
  for (const diag of mergedDiagnostics) {
    const budget = remainingBudget.get(diag.normalizedKey) ?? 0;
    if (budget > 0) {
      remainingBudget.set(diag.normalizedKey, budget - 1);
    } else {
      added.push(diag);
    }
  }

  added.sort((a, b) => {
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) return byFile;
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return a.code.localeCompare(b.code);
  });

  return added;
}

export class TscChecker {
  private readonly cache = new Map<string, TreeCheckResult>();

  checkTree(treeOid: string, options: TreeCheckOptions): TreeCheckResult {
    const cacheKey = `${treeOid}|${options.tsconfig ?? 'tsconfig.json'}`;
    const cached = this.cache.get(cacheKey);
    if (cached && !options.keepTemp) {
      return cached;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-tree-'));
    try {
      materializeTree(options.repoRoot, treeOid, tempDir);

      const tsconfigRel = options.tsconfig ?? 'tsconfig.json';
      const tsconfigAbs = path.resolve(tempDir, tsconfigRel);
      if (!fs.existsSync(tsconfigAbs)) {
        const result: TreeCheckResult = {
          status: 'skipped',
          skipReason: `${tsconfigRel} not found`,
          diagnostics: [],
          keptTempDir: options.keepTemp ? tempDir : undefined,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      const reusableNm = findReusableNodeModules(tempDir, options.candidateNodeModulesParents);
      if (reusableNm) {
        linkNodeModules(reusableNm, tempDir);
      }

      const tscBin = resolveTscBinary(options.candidateNodeModulesParents);
      if (!tscBin) {
        const result: TreeCheckResult = {
          status: 'skipped',
          skipReason: 'tsc binary not found',
          diagnostics: [],
          keptTempDir: options.keepTemp ? tempDir : undefined,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      const args = [
        ...tscBin.prefixArgs,
        '--noEmit',
        '--pretty',
        'false',
        '-p',
        tsconfigAbs,
      ];

      const useShell = process.platform === 'win32' && tscBin.command.endsWith('.cmd');
      const spawnArgs = useShell
        ? args.map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
        : args;

      const proc = spawnSync(tscBin.command, spawnArgs, {
        cwd: tempDir,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        shell: useShell,
      });

      if (proc.error) {
        const result: TreeCheckResult = {
          status: 'skipped',
          skipReason: `failed to run tsc: ${proc.error.message}`,
          diagnostics: [],
          keptTempDir: options.keepTemp ? tempDir : undefined,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      const combinedOutput = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
      const diagnostics = parseTscOutput(combinedOutput, tempDir);
      const status: TscStatus = diagnostics.length > 0 ? 'errors' : 'clean';

      const result: TreeCheckResult = {
        status,
        diagnostics,
        keptTempDir: options.keepTemp ? tempDir : undefined,
      };
      this.cache.set(cacheKey, result);
      return result;
    } finally {
      if (!options.keepTemp) {
        safeRemoveMaterializedDir(tempDir);
      }
    }
  }
}
