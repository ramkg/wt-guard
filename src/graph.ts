import type { ConflictingPairSummary, MergeOrderResult, PairMergeResult } from './types.js';

export function buildMergeOrder(
  targetNames: string[],
  pairs: PairMergeResult[],
): MergeOrderResult {
  const sortedNames = [...new Set(targetNames)].sort((a, b) => a.localeCompare(b));
  const adjacency = new Map<string, Set<string>>();
  for (const name of sortedNames) {
    adjacency.set(name, new Set());
  }

  const conflictingPairs: ConflictingPairSummary[] = [];
  for (const pair of pairs) {
    if (pair.status === 'clean') continue;
    adjacency.get(pair.left)?.add(pair.right);
    adjacency.get(pair.right)?.add(pair.left);

    const reason = pair.unrelatedHistories
      ? 'unrelated histories'
      : pair.gitConflict
        ? `git conflict (${pair.conflictingFiles.length} file${pair.conflictingFiles.length === 1 ? '' : 's'})`
        : `tsc semantic error (${pair.newDiagnostics.length} new)`;

    const remediation = pair.unrelatedHistories
      ? 'Verify both branches share a common git history or pass an explicit --base ref.'
      : pair.gitConflict
        ? pair.conflictingFiles.length > 0
          ? `Merge ${pair.left} first, then rebase ${pair.right} and resolve conflicts in ${pair.conflictingFiles.join(', ')}.`
          : `Merge ${pair.left} first, then rebase ${pair.right} and resolve merge conflicts.`
        : `Merge one branch first, rebase the other onto the updated base, and fix the ${pair.newDiagnostics.length} new TypeScript error${pair.newDiagnostics.length === 1 ? '' : 's'}.`;

    conflictingPairs.push({ left: pair.left, right: pair.right, reason, remediation });
  }

  conflictingPairs.sort((a, b) => {
    const byLeft = a.left.localeCompare(b.left);
    return byLeft !== 0 ? byLeft : a.right.localeCompare(b.right);
  });

  // Order by ascending conflict degree, breaking ties alphabetically so clean
  // branches merge first and low-blast-radius branches precede heavily tangled ones.
  const suggestedOrder = [...sortedNames].sort((a, b) => {
    const degA = adjacency.get(a)?.size ?? 0;
    const degB = adjacency.get(b)?.size ?? 0;
    if (degA !== degB) return degA - degB;
    return a.localeCompare(b);
  });

  // Greedy deterministic graph coloring into mutually conflict-free groups.
  const parallelGroups: string[][] = [];
  for (const name of suggestedOrder) {
    const conflicts = adjacency.get(name) ?? new Set<string>();
    let placed = false;
    for (const group of parallelGroups) {
      const collidesWithGroup = group.some((member) => conflicts.has(member));
      if (!collidesWithGroup) {
        group.push(name);
        placed = true;
        break;
      }
    }
    if (!placed) {
      parallelGroups.push([name]);
    }
  }

  for (const group of parallelGroups) {
    group.sort((a, b) => a.localeCompare(b));
  }

  const orderingRationale =
    sortedNames.length < 2
      ? 'Fewer than 2 branches were checked; no merge ordering is required.'
      : conflictingPairs.length === 0
        ? 'All checked branches are pairwise conflict-free and can merge in parallel.'
        : 'Ordered by ascending conflict count with alphabetical tie-breaking; clean branches precede colliding pairs, and symmetric conflict order is deterministic rather than a hard dependency.';

  return {
    parallelGroups,
    conflictingPairs,
    suggestedOrder,
    orderingRationale,
  };
}
