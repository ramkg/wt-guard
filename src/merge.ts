import { collectRuntimeWarnings } from './collisions.js';
import {
  assertGitVersion,
  discoverTargets,
  getMergeBase,
  getRepoRoot,
  resolveDefaultBase,
  runMergeTree,
} from './git.js';
import { buildMergeOrder } from './graph.js';
import { diffNewDiagnostics, findDivergedLockfiles, TscChecker } from './tsc.js';
import type { CheckReport, PairMergeResult, TargetRef } from './types.js';

export interface RunCheckOptions {
  cwd: string;
  branches?: string[];
  base?: string;
  tsconfig?: string;
  noTsc: boolean;
  strict: boolean;
  keepTemp: boolean;
}

export function runCheck(options: RunCheckOptions): CheckReport {
  assertGitVersion(options.cwd);
  const repoRoot = getRepoRoot(options.cwd);
  const base = resolveDefaultBase(repoRoot, options.base);
  const { targets, notes } = discoverTargets(repoRoot, base, options.branches);

  if (targets.length < 2) {
    notes.push('need at least 2 branches or worktrees to run pairwise merge checks');
  }

  const pairs = checkAllPairs(targets, {
    repoRoot,
    tsconfig: options.tsconfig,
    noTsc: options.noTsc,
    keepTemp: options.keepTemp,
  });

  const runtimeWarnings =
    targets.length >= 2 ? collectRuntimeWarnings(repoRoot, base, targets) : [];

  const mergeOrder = buildMergeOrder(
    targets.map((t) => t.name),
    pairs,
  );

  const gitConflicts = pairs.filter((p) => p.status === 'conflict').length;
  const semanticErrors = pairs.filter((p) => p.status === 'semantic-error').length;
  const cleanPairs = pairs.filter((p) => p.status === 'clean').length;
  const failed =
    gitConflicts > 0 ||
    semanticErrors > 0 ||
    (options.strict && runtimeWarnings.length > 0);

  return {
    schemaVersion: '1.0.0',
    base,
    targets: targets.map((t) => ({
      name: t.name,
      ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
    })),
    notes,
    pairs,
    runtimeWarnings,
    mergeOrder,
    summary: {
      totalTargets: targets.length,
      totalPairs: pairs.length,
      cleanPairs,
      gitConflicts,
      semanticErrors,
      runtimeWarnings: runtimeWarnings.length,
      passed: !failed,
      exitCode: failed ? 1 : 0,
    },
  };
}

export interface PairwiseCheckOptions {
  repoRoot: string;
  tsconfig?: string;
  noTsc: boolean;
  keepTemp: boolean;
}

export function checkAllPairs(
  targets: TargetRef[],
  options: PairwiseCheckOptions,
): PairMergeResult[] {
  const results: PairMergeResult[] = [];
  const checker = new TscChecker();

  for (let i = 0; i < targets.length; i++) {
    const left = targets[i];
    if (!left) continue;
    for (let j = i + 1; j < targets.length; j++) {
      const right = targets[j];
      if (!right) continue;

      const pairResult = checkSinglePair(left, right, checker, options);
      results.push(pairResult);
    }
  }

  return results;
}

function checkSinglePair(
  left: TargetRef,
  right: TargetRef,
  checker: TscChecker,
  options: PairwiseCheckOptions,
): PairMergeResult {
  const mergeBase = getMergeBase(options.repoRoot, left.commitOid, right.commitOid);
  const divergedLockfiles = findDivergedLockfiles(options.repoRoot, left.commitOid, right.commitOid);
  const lockfileDiverged = divergedLockfiles.length > 0;

  if (!mergeBase) {
    return {
      left: left.name,
      right: right.name,
      mergeBase: null,
      unrelatedHistories: true,
      gitConflict: true,
      conflictingFiles: [],
      mergedTreeOid: null,
      lockfileDiverged,
      divergedLockfiles,
      tscStatus: 'skipped',
      tscSkipReason: 'unrelated git histories (no common merge-base)',
      newDiagnostics: [],
      status: 'conflict',
    };
  }

  const mergeOut = runMergeTree(options.repoRoot, mergeBase, left.commitOid, right.commitOid);
  if (!mergeOut.clean || !mergeOut.treeOid) {
    return {
      left: left.name,
      right: right.name,
      mergeBase,
      unrelatedHistories: false,
      gitConflict: true,
      conflictingFiles: mergeOut.conflictingFiles,
      mergedTreeOid: mergeOut.treeOid,
      lockfileDiverged,
      divergedLockfiles,
      tscStatus: 'skipped',
      tscSkipReason: 'git merge conflict',
      newDiagnostics: [],
      status: 'conflict',
    };
  }

  if (options.noTsc) {
    return {
      left: left.name,
      right: right.name,
      mergeBase,
      unrelatedHistories: false,
      gitConflict: false,
      conflictingFiles: [],
      mergedTreeOid: mergeOut.treeOid,
      lockfileDiverged,
      divergedLockfiles,
      tscStatus: 'skipped',
      tscSkipReason: 'disabled via --no-tsc',
      newDiagnostics: [],
      status: 'clean',
    };
  }

  if (lockfileDiverged) {
    return {
      left: left.name,
      right: right.name,
      mergeBase,
      unrelatedHistories: false,
      gitConflict: false,
      conflictingFiles: [],
      mergedTreeOid: mergeOut.treeOid,
      lockfileDiverged: true,
      divergedLockfiles,
      tscStatus: 'skipped',
      tscSkipReason: `lockfiles diverge (${divergedLockfiles.join(', ')}); skipping node_modules reuse`,
      newDiagnostics: [],
      status: 'clean',
    };
  }

  const candidateParents = [
    left.worktreePath,
    right.worktreePath,
    options.repoRoot,
  ].filter((p): p is string => Boolean(p));

  const mergedRes = checker.checkTree(mergeOut.treeOid, {
    repoRoot: options.repoRoot,
    tsconfig: options.tsconfig,
    candidateNodeModulesParents: candidateParents,
    keepTemp: options.keepTemp,
  });

  if (mergedRes.status === 'skipped') {
    return {
      left: left.name,
      right: right.name,
      mergeBase,
      unrelatedHistories: false,
      gitConflict: false,
      conflictingFiles: [],
      mergedTreeOid: mergeOut.treeOid,
      lockfileDiverged: false,
      divergedLockfiles: [],
      tscStatus: 'skipped',
      tscSkipReason: mergedRes.skipReason,
      newDiagnostics: [],
      status: 'clean',
    };
  }

  // Only compute branch baselines when the merged tree actually reported diagnostics,
  // avoiding unnecessary tsc runs on completely clean merges.
  let newDiagnostics = mergedRes.diagnostics;
  if (mergedRes.diagnostics.length > 0) {
    const leftBase = checker.checkTree(left.treeOid, {
      repoRoot: options.repoRoot,
      tsconfig: options.tsconfig,
      candidateNodeModulesParents: candidateParents,
      keepTemp: false,
    });
    const rightBase = checker.checkTree(right.treeOid, {
      repoRoot: options.repoRoot,
      tsconfig: options.tsconfig,
      candidateNodeModulesParents: candidateParents,
      keepTemp: false,
    });

    newDiagnostics = diffNewDiagnostics(
      mergedRes.diagnostics,
      leftBase.diagnostics,
      rightBase.diagnostics,
    );
  }

  const hasNewErrors = newDiagnostics.length > 0;
  return {
    left: left.name,
    right: right.name,
    mergeBase,
    unrelatedHistories: false,
    gitConflict: false,
    conflictingFiles: [],
    mergedTreeOid: mergeOut.treeOid,
    lockfileDiverged: false,
    divergedLockfiles: [],
    tscStatus: hasNewErrors ? 'errors' : 'clean',
    newDiagnostics,
    status: hasNewErrors ? 'semantic-error' : 'clean',
  };
}
