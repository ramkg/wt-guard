import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnvironmentError, type TargetRef, type WorktreeInfo } from './types.js';

export interface GitExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function runGit(
  args: string[],
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): GitExecResult {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
    maxBuffer: 20 * 1024 * 1024,
  });

  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new EnvironmentError(
        'git executable not found on PATH.',
        'git_not_found',
        "Install Git >= 2.38 and ensure 'git' is on PATH.",
      );
    }
    throw new EnvironmentError(
      `failed to execute git: ${res.error.message}`,
      'git_error',
      "Verify your git installation and retry 'npx --yes wt-guard check'.",
    );
  }

  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function runGitOrThrow(
  args: string[],
  cwd: string,
  errorPrefix?: string,
  envOverrides?: NodeJS.ProcessEnv,
): string {
  const res = runGit(args, cwd, envOverrides);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new EnvironmentError(
      errorPrefix ? `${errorPrefix}: ${detail}` : `git ${args[0] ?? ''} failed: ${detail}`,
    );
  }
  return res.stdout;
}

export function parseGitVersion(raw: string): { major: number; minor: number } | null {
  const match = raw.match(/git version (\d+)\.(\d+)/i);
  if (!match || !match[1] || !match[2]) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
  };
}

export function assertGitVersion(cwd: string = process.cwd()): { major: number; minor: number } {
  let out: string;
  try {
    out = execFileSync('git', ['--version'], { cwd, encoding: 'utf8' });
  } catch {
    throw new EnvironmentError(
      'git executable not found on PATH.',
      'git_not_found',
      "Install Git >= 2.38 and ensure 'git' is on PATH.",
    );
  }

  const parsed = parseGitVersion(out);
  if (!parsed) {
    throw new EnvironmentError(
      `unable to parse git version from: ${out.trim()}`,
      'git_version_unsupported',
      'Upgrade Git to >= 2.38 and verify `git --version` output.',
    );
  }
  if (parsed.major < 2 || (parsed.major === 2 && parsed.minor < 38)) {
    throw new EnvironmentError(
      `git >= 2.38 is required for merge-tree --write-tree (found ${parsed.major}.${parsed.minor}).`,
      'git_version_unsupported',
      'Upgrade Git to >= 2.38 (required for git merge-tree --write-tree).',
    );
  }
  return parsed;
}

export function getRepoRoot(cwd: string): string {
  const res = runGit(['rev-parse', '--show-toplevel'], cwd);
  if (res.status !== 0) {
    throw new EnvironmentError(
      `not inside a git repository: ${cwd}`,
      'not_a_git_repo',
      "Run wt-guard inside a git repository or try 'npx --yes wt-guard demo'.",
    );
  }
  return path.resolve(res.stdout.trim());
}

export function listWorktrees(repoRoot: string): WorktreeInfo[] {
  const raw = runGitOrThrow(['worktree', 'list', '--porcelain'], repoRoot, 'failed to list worktrees');
  const blocks = raw
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  const worktrees: WorktreeInfo[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    let wtPath = '';
    let head = '';
    let branch: string | undefined;
    let bare = false;
    let detached = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = path.resolve(line.slice('worktree '.length).trim());
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const fullRef = line.slice('branch '.length).trim();
        branch = fullRef.startsWith('refs/heads/')
          ? fullRef.slice('refs/heads/'.length)
          : fullRef;
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      }
    }

    if (wtPath) {
      worktrees.push({ path: wtPath, head, branch, bare, detached });
    }
  }
  return worktrees;
}

export function refExists(repoRoot: string, ref: string): boolean {
  const res = runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot);
  return res.status === 0;
}

export function resolveCommit(repoRoot: string, ref: string): string {
  const res = runGit(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new EnvironmentError(
      `invalid git ref "${ref}": ${detail}`,
      'invalid_ref',
      "Verify branch/ref names with 'git branch -a' or pass --base <ref>.",
    );
  }
  return res.stdout.trim();
}

export function resolveTreeOid(repoRoot: string, ref: string): string {
  return runGitOrThrow(
    ['rev-parse', '--verify', `${ref}^{tree}`],
    repoRoot,
    `unable to resolve tree for "${ref}"`,
  ).trim();
}

export function resolveDefaultBase(repoRoot: string, explicitBase?: string): string {
  if (explicitBase) {
    resolveCommit(repoRoot, explicitBase);
    return explicitBase;
  }

  const originHead = runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], repoRoot);
  if (originHead.status === 0) {
    const target = originHead.stdout.trim();
    const remoteRef = target.startsWith('refs/remotes/')
      ? target.slice('refs/remotes/'.length)
      : target;
    // Prefer the verified remote tracking ref (e.g. origin/main) over a possibly behind local branch.
    if (refExists(repoRoot, remoteRef)) return remoteRef;
    if (refExists(repoRoot, target)) return target;
  }

  for (const candidate of ['main', 'master']) {
    if (refExists(repoRoot, candidate)) {
      return candidate;
    }
  }

  const headBranch = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
  if (headBranch.status === 0 && headBranch.stdout.trim()) {
    return headBranch.stdout.trim();
  }

  return resolveCommit(repoRoot, 'HEAD');
}

function resolveExcludedBaseBranches(repoRoot: string, baseRef: string): Set<string> {
  const excluded = new Set<string>([baseRef]);

  if (baseRef === 'HEAD') {
    const headBranch = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
    if (headBranch.status === 0 && headBranch.stdout.trim()) {
      excluded.add(headBranch.stdout.trim());
    }
    return excluded;
  }

  if (baseRef.startsWith('refs/heads/')) {
    excluded.add(baseRef.slice('refs/heads/'.length));
    return excluded;
  }

  // Only exclude the local branch matching the remote base's branch name (e.g. origin/main -> main),
  // NOT feature/wt/* branches whose upstream also tracks origin/main via branch.autoSetupMerge.
  if (baseRef.startsWith('refs/remotes/')) {
    const withoutPrefix = baseRef.slice('refs/remotes/'.length);
    const slashIdx = withoutPrefix.indexOf('/');
    if (slashIdx > 0) {
      excluded.add(withoutPrefix);
      excluded.add(withoutPrefix.slice(slashIdx + 1));
    }
    return excluded;
  }

  const remotesRes = runGit(['remote'], repoRoot);
  if (remotesRes.status === 0) {
    const remotes = remotesRes.stdout
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean);
    for (const remote of remotes) {
      const prefix = `${remote}/`;
      if (baseRef.startsWith(prefix) && baseRef.length > prefix.length) {
        excluded.add(baseRef.slice(prefix.length));
      }
    }
  }

  return excluded;
}

export function discoverTargets(
  repoRoot: string,
  baseRef: string,
  explicitBranches?: string[],
): { targets: TargetRef[]; notes: string[] } {
  const notes: string[] = [];
  const worktrees = listWorktrees(repoRoot);
  const branchToWorktree = new Map<string, string>();

  for (const wt of worktrees) {
    if (wt.branch && !wt.bare && !wt.detached) {
      branchToWorktree.set(wt.branch, wt.path);
    }
  }

  if (explicitBranches && explicitBranches.length > 0) {
    const seen = new Set<string>();
    const targets: TargetRef[] = [];
    for (const rawBranch of explicitBranches) {
      const name = rawBranch.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const commitOid = resolveCommit(repoRoot, name);
      const treeOid = resolveTreeOid(repoRoot, commitOid);
      targets.push({
        name,
        ref: name,
        commitOid,
        treeOid,
        worktreePath: branchToWorktree.get(name),
      });
    }
    return { targets, notes };
  }

  const baseCommit = resolveCommit(repoRoot, baseRef);
  const excludedBaseBranches = resolveExcludedBaseBranches(repoRoot, baseRef);
  const targets: TargetRef[] = [];

  for (const wt of worktrees) {
    if (wt.bare) {
      notes.push(`skipped bare worktree (${path.basename(wt.path)})`);
      continue;
    }
    if (wt.detached || !wt.branch) {
      notes.push(`skipped detached HEAD worktree (${path.basename(wt.path)})`);
      continue;
    }
    if (excludedBaseBranches.has(wt.branch)) {
      continue;
    }
    const commitOid = resolveCommit(repoRoot, wt.branch);
    // Still include branch even if equal to base if there are other branches,
    // unless it is literally the base branch itself (filtered above).
    const treeOid = resolveTreeOid(repoRoot, commitOid);
    targets.push({
      name: wt.branch,
      ref: wt.branch,
      commitOid,
      treeOid,
      worktreePath: wt.path,
    });
  }

  // Keep target ordering deterministic regardless of git worktree list order.
  targets.sort((a, b) => a.name.localeCompare(b.name));

  // If no non-base worktrees exist, check whether base worktree itself is the only one.
  if (targets.length === 0 && baseCommit) {
    notes.push(`no non-${baseRef} branch worktrees found`);
  }

  return { targets, notes };
}

export function getMergeBase(repoRoot: string, refA: string, refB: string): string | null {
  const res = runGit(['merge-base', refA, refB], repoRoot);
  if (res.status !== 0) {
    return null;
  }
  const oid = res.stdout.trim();
  return oid || null;
}

export interface MergeTreeOutput {
  clean: boolean;
  treeOid: string | null;
  conflictingFiles: string[];
}

export function runMergeTree(
  repoRoot: string,
  mergeBase: string,
  refA: string,
  refB: string,
): MergeTreeOutput {
  // --name-only prints the resulting tree OID on line 1, followed by conflicting file paths
  // (one per line) up to the first blank line when exit status is 1.
  const res = runGit(
    ['merge-tree', '--write-tree', '--no-messages', '--name-only', `--merge-base=${mergeBase}`, refA, refB],
    repoRoot,
  );

  const lines = res.stdout.split(/\r?\n/);
  const firstLine = (lines[0] ?? '').trim();
  const treeOid = /^[0-9a-f]{40,64}$/i.test(firstLine) ? firstLine : null;

  if (res.status === 0) {
    return { clean: true, treeOid, conflictingFiles: [] };
  }

  if (res.status === 1) {
    const conflictingFiles: string[] = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]?.trim() ?? '';
      if (!line) break;
      conflictingFiles.push(line);
    }
    conflictingFiles.sort((a, b) => a.localeCompare(b));
    return { clean: false, treeOid, conflictingFiles };
  }

  const detail = (res.stderr || res.stdout).trim();
  throw new EnvironmentError(`git merge-tree failed for ${refA} and ${refB}: ${detail}`);
}

export function materializeTree(repoRoot: string, treeOid: string, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });

  // Use an isolated temporary index file outside .git/index so the user's real index
  // and working trees are never touched or locked.
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-idx-'));
  const tempIndexPath = path.join(indexDir, 'index');

  try {
    const env = { GIT_INDEX_FILE: tempIndexPath };
    runGitOrThrow(['read-tree', treeOid], repoRoot, `failed to read tree ${treeOid}`, env);

    // git checkout-index --prefix requires forward slashes and a trailing slash on Windows.
    const prefix = `${targetDir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    runGitOrThrow(
      ['checkout-index', '-a', '-f', `--prefix=${prefix}`],
      repoRoot,
      `failed to materialize tree ${treeOid}`,
      env,
    );
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}

export function listAddedFiles(repoRoot: string, baseRef: string, targetRef: string): string[] {
  const res = runGit(['diff', '--name-only', '--diff-filter=A', `${baseRef}...${targetRef}`], repoRoot);
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

export function listChangedFiles(repoRoot: string, baseRef: string, targetRef: string): string[] {
  const res = runGit(['diff', '--name-only', '--diff-filter=AM', `${baseRef}...${targetRef}`], repoRoot);
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

export function readFileAtRef(repoRoot: string, ref: string, relPath: string): string | null {
  const posixPath = relPath.replace(/\\/g, '/');
  const res = runGit(['show', `${ref}:${posixPath}`], repoRoot);
  if (res.status !== 0) return null;
  return res.stdout;
}

export function getBlobOidAtRef(repoRoot: string, ref: string, relPath: string): string | null {
  const posixPath = relPath.replace(/\\/g, '/');
  const res = runGit(['rev-parse', '--verify', '--quiet', `${ref}:${posixPath}`], repoRoot);
  if (res.status !== 0) return null;
  const oid = res.stdout.trim();
  return oid || null;
}

export function getBlobOidsAtRef(
  repoRoot: string,
  ref: string,
  relPaths: readonly string[],
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const p of relPaths) {
    result.set(p, null);
  }
  if (relPaths.length === 0) return result;

  const res = runGit(['ls-tree', ref, '--', ...relPaths], repoRoot);
  if (res.status !== 0) return result;

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Format: "<mode> <type> <oid>\t<path>"
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = line.slice(tabIdx + 1).trim();
    const oid = meta[2];
    if (oid && result.has(filePath)) {
      result.set(filePath, oid);
    }
  }

  return result;
}
