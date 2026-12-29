import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGitOrThrow } from '../src/git.js';

const CLI_BIN = path.resolve('dist', 'cli.js');
const EXAMPLES_DIR = path.resolve('examples', 'claude-code');

function findBashBinary(): string | null {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

const BASH_BIN = findBashBinary();

type Variant = {
  label: string;
  createCmd: string;
  createArgs: string[];
  removeCmd: string;
  removeArgs: string[];
};

const VARIANTS: Variant[] = [
  {
    label: 'mjs',
    createCmd: process.execPath,
    createArgs: [path.join(EXAMPLES_DIR, 'worktree-create.mjs')],
    removeCmd: process.execPath,
    removeArgs: [path.join(EXAMPLES_DIR, 'worktree-remove.mjs')],
  },
  ...(BASH_BIN
    ? [
        {
          label: 'sh',
          createCmd: BASH_BIN,
          createArgs: [path.join(EXAMPLES_DIR, 'worktree-create.sh')],
          removeCmd: BASH_BIN,
          removeArgs: [path.join(EXAMPLES_DIR, 'worktree-remove.sh')],
        },
      ]
    : []),
];

const tempDirs: string[] = [];

function createSandbox(prefix: string): string {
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
    ['-c', 'user.name=Hook Test', '-c', 'user.email=hook-test@example.com', 'commit', '-m', message],
    cwd,
  );
}

function initRepo(): string {
  const sandbox = createSandbox('wt-guard-hook-test-');
  const repoDir = path.join(sandbox, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  runGitOrThrow(['init', '-b', 'main'], repoDir);
  writeFile(path.join(repoDir, '.gitignore'), '.env*\nsecrets/\n');
  writeFile(path.join(repoDir, 'README.md'), '# sample\n');
  commitAll(repoDir, 'initial main commit');
  return repoDir;
}

function invokeCreate(
  variant: Variant,
  repoDir: string,
  payload: Record<string, unknown>,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  return spawnSync(variant.createCmd, variant.createArgs, {
    cwd: repoDir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      WT_GUARD_BIN: CLI_BIN,
      WT_GUARD_NO_TSC: '1',
      ...extraEnv,
    },
    maxBuffer: 20 * 1024 * 1024,
  });
}

function invokeRemove(
  variant: Variant,
  repoDir: string,
  payload: Record<string, unknown>,
) {
  return spawnSync(variant.removeCmd, variant.removeArgs, {
    cwd: repoDir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function branchExists(repoDir: string, branchName: string): boolean {
  const res = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
    cwd: repoDir,
  });
  return res.status === 0;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.each(VARIANTS)('Claude Code hook wrappers ($label)', (variant) => {
  it('keeps an ignored nested checkout from a different repository', () => {
    const repoDir = initRepo();
    const other = initRepo();
    const parent = path.join(path.dirname(repoDir), 'parent');
    const child = path.join(parent, 'secrets', 'child');
    runGitOrThrow(['worktree', 'add', '-b', 'wt/parent', parent, 'main'], repoDir);
    runGitOrThrow(['worktree', 'add', '--detach', child, 'main'], other);
    const edits = path.join(child, 'README.md');
    writeFile(edits, 'unsaved changes');
    const result = invokeRemove(variant, repoDir, { worktree_path: parent });
    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(edits, 'utf8')).toBe('unsaved changes');
    expect(branchExists(repoDir, 'wt/parent')).toBe(true);
  });

  it('preserves trailing whitespace in the requested path', () => {
    if (process.platform === 'win32') return;
    const repoDir = initRepo();
    const first = path.join(path.dirname(repoDir), 'clean');
    const second = first + ' \n';
    runGitOrThrow(['worktree', 'add', '-b', 'wt/a', first, 'main'], repoDir);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/b', second, 'main'], repoDir);
    const result = invokeRemove(variant, repoDir, { worktree_path: second });
    expect(result.status).toBe(0);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(false);
  });

  it('compares a merged task with its configured local base even when HEAD differs', () => {
    const repoDir = initRepo();
    runGitOrThrow(['branch', 'release'], repoDir);
    const created = invokeCreate(variant, repoDir, { name: 'task' }, { WT_GUARD_BASE: 'release' });
    expect(created.status).toBe(0);
    const target = created.stdout.trim();
    writeFile(path.join(target, 'result'), 'done');
    commitAll(target, 'completed task');
    runGitOrThrow(['branch', '-f', 'release', 'wt/task'], repoDir);
    const removed = invokeRemove(variant, repoDir, { worktree_path: target });
    expect(removed.status).toBe(0);
    expect(branchExists(repoDir, 'wt/task')).toBe(false);
  });

  it('never deletes a branch claimed by another process after the initial check', () => {
    if (process.platform === 'win32') return;
    const repoDir = initRepo();
    const bin = path.join(path.dirname(repoDir), 'bin');
    const git = path.join(bin, 'git');
    const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    writeFile(git, [
      '#!/bin/sh',
      'if [ "$1" = show-ref ] && [ "$4" = refs/heads/wt/race ]; then',
      '  "$REAL_GIT" branch wt/race main || exit 2',
      '  exit 1',
      'fi',
      'exec "$REAL_GIT" "$@"',
    ].join('\n'));
    fs.chmodSync(git, 0o755);
    const result = invokeCreate(variant, repoDir, { name: 'race' }, {
      PATH: bin + path.delimiter + process.env.PATH, REAL_GIT: real,
    });
    expect(result.status).not.toBe(0);
    expect(branchExists(repoDir, 'wt/race')).toBe(true);
  });

  it('keeps an ignored nested checkout during strict rollback', () => {
    const repoDir = initRepo();
    const other = initRepo();
    const parent = path.join(repoDir, '.claude', 'worktrees', 'nested');
    const child = path.join(parent, 'secrets', 'child');
    const guard = path.join(path.dirname(repoDir), 'nested.mjs');
    writeFile(guard, [
      "import { execFileSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `execFileSync('git', ['-C', ${JSON.stringify(other)}, 'worktree', 'add', '--detach', ${JSON.stringify(child)}, 'main']);`,
      `writeFileSync(${JSON.stringify(path.join(child, 'README.md'))}, 'in progress');`,
      'process.exit(1);',
    ].join('\n'));
    const result = invokeCreate(variant, repoDir, { name: 'nested' }, { WT_GUARD_BIN: guard, WT_GUARD_STRICT: '1' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(fs.readFileSync(path.join(child, 'README.md'), 'utf8')).toBe('in progress');
    expect(branchExists(repoDir, 'wt/nested')).toBe(true);
  });

  it.each(['0', '1'])('does not publish or roll back a replacement checkout (strict=%s)', (strict) => {
    const repoDir = initRepo();
    const target = path.join(repoDir, '.claude', 'worktrees', 'replaced');
    const guard = path.join(path.dirname(repoDir), 'replace.mjs');
    writeFile(guard, [
      "import { execFileSync } from 'node:child_process';",
      `const dir = ${JSON.stringify(target)};`,
      "execFileSync('git', ['worktree', 'remove', dir]);",
      "execFileSync('git', ['worktree', 'add', dir, 'wt/replaced']);",
      'process.exit(1);',
    ].join('\n'));
    const result = invokeCreate(variant, repoDir, { name: 'replaced' }, { WT_GUARD_BIN: guard, WT_GUARD_STRICT: strict });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(fs.existsSync(path.join(target, '.git'))).toBe(true);
    expect(branchExists(repoDir, 'wt/replaced')).toBe(true);
  });

  it('Finding #1: branches from main instead of feature HEAD (avoiding inherited migrations) and supports WT_GUARD_BASE=HEAD', () => {
    const repoDir = initRepo();

    // Check out a feature branch with an unmerged migration.
    runGitOrThrow(['checkout', '-b', 'feat/existing-mig'], repoDir);
    const migRel = path.join('prisma', 'migrations', '20260701120000_feature_a', 'migration.sql');
    writeFile(path.join(repoDir, migRel), 'CREATE TABLE t1 (id INT);\n');
    commitAll(repoDir, 'add feature migration');

    // Default hook run must branch from `main`, not feature HEAD, so WT_GUARD_STRICT=1 passes.
    const res = invokeCreate(
      variant,
      repoDir,
      { name: 'agent-clean', cwd: repoDir },
      { WT_GUARD_STRICT: '1' },
    );

    expect(res.status).toBe(0);
    const outLines = res.stdout.trim().split(/\r?\n/);
    expect(outLines).toHaveLength(1);
    const wtPath = path.resolve(outLines[0] ?? '');
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.existsSync(path.join(wtPath, migRel))).toBe(false);
    expect(res.stderr).toContain('base ref "main"');

    // Explicit WT_GUARD_BASE=HEAD branches from the checked-out feature branch.
    const headRes = invokeCreate(
      variant,
      repoDir,
      { name: 'agent-from-head', cwd: repoDir },
      { WT_GUARD_BASE: 'HEAD' },
    );
    expect(headRes.status).toBe(0);
    const headWtPath = path.resolve(headRes.stdout.trim());
    expect(fs.existsSync(path.join(headWtPath, migRel))).toBe(true);
    expect(res.stderr).not.toContain('invalid');
  });

  it('Finding #2 + #1 rollback: copies gitignored .worktreeinclude files without leaking secrets, flags env-db-collision, and rolls back cleanly under WT_GUARD_STRICT=1', () => {
    const repoDir = initRepo();
    const secretVal = 'TopSecretHookPassword_4242';
    writeFile(
      path.join(repoDir, '.worktreeinclude'),
      '# copy local env only\n\n.env\nsecrets/*.key\n!secrets/skip.key\n',
    );
    writeFile(
      path.join(repoDir, '.env'),
      `DATABASE_URL=postgres://dev:${secretVal}@localhost:5432/shared_hook_db\n`,
    );
    writeFile(path.join(repoDir, 'secrets', 'ok.key'), 'KEY_DATA\n');
    writeFile(path.join(repoDir, 'secrets', 'skip.key'), 'SKIP_DATA\n');
    writeFile(path.join(repoDir, 'untracked-plain.txt'), 'not ignored\n');

    // First worktree gets .env and secrets/ok.key copied (no secret contents printed).
    const first = invokeCreate(variant, repoDir, { name: 'worker-one', cwd: repoDir });
    expect(first.status).toBe(0);
    expect(first.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const wtOne = path.resolve(first.stdout.trim());

    expect(fs.existsSync(path.join(wtOne, '.env'))).toBe(true);
    expect(fs.existsSync(path.join(wtOne, 'secrets', 'ok.key'))).toBe(true);
    expect(fs.existsSync(path.join(wtOne, 'secrets', 'skip.key'))).toBe(false);
    expect(fs.existsSync(path.join(wtOne, 'untracked-plain.txt'))).toBe(false);
    expect(first.stdout).not.toContain(secretVal);
    expect(first.stderr).not.toContain(secretVal);

    // Second worktree copies the same .env -> triggers env-db-collision -> rolls back cleanly under WT_GUARD_STRICT=1.
    const second = invokeCreate(
      variant,
      repoDir,
      { name: 'worker-two', cwd: repoDir },
      { WT_GUARD_STRICT: '1' },
    );
    expect(second.status).toBe(1);
    expect(second.stdout.trim()).toBe('');
    expect(second.stderr).toContain('env-db-collision');
    expect(second.stderr).not.toContain(secretVal);
    expect(fs.existsSync(path.join(repoDir, '.claude', 'worktrees', 'worker-two'))).toBe(false);
    expect(branchExists(repoDir, 'wt/worker-two')).toBe(false);
  });

  it('Finding #3: guards existing wt/<slug> branch on create and cleans up merged (while preserving unmerged or dirty) via WorktreeRemove', () => {
    const repoDir = initRepo();

    const created = invokeCreate(variant, repoDir, { name: 'reusable-slug', cwd: repoDir });
    expect(created.status).toBe(0);
    const wtPath = path.resolve(created.stdout.trim());

    // Duplicate create while active must fail cleanly without deleting branch.
    const dupActive = invokeCreate(variant, repoDir, { name: 'reusable-slug', cwd: repoDir });
    expect(dupActive.status).not.toBe(0);
    expect(dupActive.stdout.trim()).toBe('');
    expect(dupActive.stderr).toMatch(/already checked out in active worktree/i);
    expect(branchExists(repoDir, 'wt/reusable-slug')).toBe(true);

    // Dirty worktree blocks safe WorktreeRemove so uncommitted changes are never wiped.
    writeFile(path.join(wtPath, 'README.md'), '# dirty uncommitted change\n');
    const dirtyRm = invokeRemove(variant, repoDir, { worktree_path: wtPath, cwd: repoDir });
    expect(dirtyRm.status).not.toBe(0);
    expect(dirtyRm.stdout).toBe('');
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(branchExists(repoDir, 'wt/reusable-slug')).toBe(true);

    // Clean the dirty file; branch has no unmerged commits -> WorktreeRemove deletes worktree + branch.
    runGitOrThrow(['checkout', '--', 'README.md'], wtPath);
    const cleanRm = invokeRemove(variant, repoDir, { worktree_path: wtPath, cwd: repoDir });
    expect(cleanRm.status).toBe(0);
    expect(cleanRm.stdout).toBe('');
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(branchExists(repoDir, 'wt/reusable-slug')).toBe(false);

    // Slug can now be reused cleanly!
    const recreated = invokeCreate(variant, repoDir, { name: 'reusable-slug', cwd: repoDir });
    expect(recreated.status).toBe(0);
    const wtPath2 = path.resolve(recreated.stdout.trim());

    // Add an unmerged commit -> WorktreeRemove removes clean worktree but preserves unmerged branch.
    writeFile(path.join(wtPath2, 'unmerged.txt'), 'keep me\n');
    commitAll(wtPath2, 'unmerged work');

    const unmergedRm = invokeRemove(variant, repoDir, { worktree_path: wtPath2, cwd: repoDir });
    expect(unmergedRm.status).toBe(0);
    expect(unmergedRm.stdout).toBe('');
    expect(unmergedRm.stderr).toMatch(/kept unmerged branch/i);
    expect(fs.existsSync(wtPath2)).toBe(false);
    expect(branchExists(repoDir, 'wt/reusable-slug')).toBe(true);

    // Trying to reuse the slug while the stale unmerged branch exists fails cleanly with a stale-branch message.
    const staleCreate = invokeCreate(variant, repoDir, { name: 'reusable-slug', cwd: repoDir });
    expect(staleCreate.status).not.toBe(0);
    expect(staleCreate.stderr).toMatch(/stale branch "wt\/reusable-slug" already exists/i);
    expect(branchExists(repoDir, 'wt/reusable-slug')).toBe(true);
  });

  it('Finding #4: rejects unsafe WT_GUARD_VERSION values before touching git state', () => {
    const repoDir = initRepo();
    const res = invokeCreate(
      variant,
      repoDir,
      { name: 'bad-ver-slug', cwd: repoDir },
      { WT_GUARD_VERSION: '0.1.2 && echo pwned' },
    );

    expect(res.status).toBe(2);
    expect(res.stdout.trim()).toBe('');
    expect(res.stderr).toMatch(/invalid WT_GUARD_VERSION/i);
    expect(branchExists(repoDir, 'wt/bad-ver-slug')).toBe(false);
    expect(fs.existsSync(path.join(repoDir, '.claude', 'worktrees', 'bad-ver-slug'))).toBe(false);
  });

  it('v0.1.4 #1 & #2: refuses unsafe destination parent, rolls back only new worktree/branch, and never overwrites tracked files', () => {
    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);
    const outsideDir = path.join(sandbox, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });

    // Create an unrelated pre-existing worktree that rollback must never touch.
    const keepRes = invokeCreate(variant, repoDir, { name: 'keep-me', cwd: repoDir });
    expect(keepRes.status).toBe(0);
    const keepWtPath = path.resolve(keepRes.stdout.trim());

    // Branch A: tracks a regular file `.env` so copying `.env` must skip without overwriting.
    runGitOrThrow(['checkout', '-b', 'feat/tracked-env'], repoDir);
    writeFile(path.join(repoDir, '.env'), 'TRACKED_ENV=keep\n');
    runGitOrThrow(['add', '-f', '.env'], repoDir);
    runGitOrThrow(
      ['-c', 'user.name=Hook Test', '-c', 'user.email=hook-test@example.com', 'commit', '-m', 'track .env'],
      repoDir,
    );

    // Branch B: has `cfg` as a non-directory (symlink to outsideDir on POSIX, regular file on Windows).
    runGitOrThrow(['checkout', '-b', 'feat/bad-dest', 'main'], repoDir);
    if (process.platform !== 'win32') {
      fs.symlinkSync(outsideDir, path.join(repoDir, 'cfg'));
      runGitOrThrow(['add', 'cfg'], repoDir);
      runGitOrThrow(
        ['-c', 'user.name=Hook Test', '-c', 'user.email=hook-test@example.com', 'commit', '-m', 'add symlink cfg'],
        repoDir,
      );
    } else {
      writeFile(path.join(repoDir, 'cfg'), 'not-a-directory\n');
      commitAll(repoDir, 'add file blocking cfg dir');
    }

    // Return to main and create gitignored `.env` and `cfg/local.env` matching `.worktreeinclude`.
    runGitOrThrow(['checkout', 'main'], repoDir);
    writeFile(path.join(repoDir, '.gitignore'), '.env*\ncfg/\n');
    writeFile(path.join(repoDir, '.worktreeinclude'), '.env\ncfg/local.env\n');
    commitAll(repoDir, 'update gitignore and worktreeinclude');

    writeFile(path.join(repoDir, '.env'), 'LOCAL_ENV=override_attempt\n');
    writeFile(path.join(repoDir, 'cfg', 'local.env'), 'SECRET_CFG=1\n');

    // 1. Pre-existing tracked `.env` must never be overwritten.
    const trackedRes = invokeCreate(
      variant,
      repoDir,
      { name: 'no-overwrite', cwd: repoDir },
      { WT_GUARD_BASE: 'feat/tracked-env' },
    );
    expect(trackedRes.status).toBe(0);
    const trackedWt = path.resolve(trackedRes.stdout.trim());
    expect(fs.readFileSync(path.join(trackedWt, '.env'), 'utf8').trim()).toBe('TRACKED_ENV=keep');

    // 2. Destination parent symlink/non-dir causes copy failure + full rollback of ONLY the new worktree/branch.
    const badRes = invokeCreate(
      variant,
      repoDir,
      { name: 'copy-fail-wt', cwd: repoDir },
      { WT_GUARD_BASE: 'feat/bad-dest' },
    );
    expect(badRes.status).not.toBe(0);
    expect(badRes.stdout.trim()).toBe('');
    expect(badRes.stderr).toMatch(/refusing to traverse symlink or non-directory parent/i);
    expect(fs.existsSync(path.join(outsideDir, 'local.env'))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, '.claude', 'worktrees', 'copy-fail-wt'))).toBe(false);
    expect(branchExists(repoDir, 'wt/copy-fail-wt')).toBe(false);
    // Unrelated worktree and branch remain untouched.
    expect(fs.existsSync(keepWtPath)).toBe(true);
    expect(branchExists(repoDir, 'wt/keep-me')).toBe(true);
  });

  it('v0.1.4 #3: prevents Windows shell command injection via baseRef containing & metacharacters', () => {
    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);
    const markerFile = path.join(sandbox, 'pwned.marker');
    const trickyBranch = `topic&echo.pwned`;
    runGitOrThrow(['branch', trickyBranch, 'main'], repoDir);

    // Direct node invocation (shell: false) handles the branch safely with zero side effects.
    const safeRes = invokeCreate(
      variant,
      repoDir,
      { name: 'meta-safe', cwd: repoDir },
      { WT_GUARD_BASE: trickyBranch },
    );
    expect(safeRes.status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // On Windows, a .cmd wrapper triggers the metacharacter guard BEFORE touching git state.
    if (process.platform === 'win32') {
      const dummyCmd = path.join(sandbox, 'dummy-guard.cmd');
      writeFile(dummyCmd, '@echo off\r\nexit /b 0\r\n');
      const blockedRes = invokeCreate(
        variant,
        repoDir,
        { name: 'meta-blocked', cwd: repoDir },
        { WT_GUARD_BASE: trickyBranch, WT_GUARD_BIN: dummyCmd },
      );
      expect(blockedRes.status).toBe(2);
      expect(blockedRes.stdout.trim()).toBe('');
      expect(blockedRes.stderr).toMatch(/shell metacharacters/i);
      expect(branchExists(repoDir, 'wt/meta-blocked')).toBe(false);
      expect(fs.existsSync(path.join(repoDir, '.claude', 'worktrees', 'meta-blocked'))).toBe(false);
    }
  });

  it('v0.1.4 #4: falls back to local main (not feature HEAD) when origin/HEAD is a dangling symref', () => {
    const repoDir = initRepo();
    runGitOrThrow(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/does-not-exist'], repoDir);

    runGitOrThrow(['checkout', '-b', 'feat/active-work'], repoDir);
    writeFile(path.join(repoDir, 'feature-only.txt'), 'not on main\n');
    commitAll(repoDir, 'feature commit');

    const res = invokeCreate(variant, repoDir, { name: 'dangling-origin', cwd: repoDir });
    expect(res.status).toBe(0);
    const wtPath = path.resolve(res.stdout.trim());
    expect(res.stderr).toContain('base ref "main"');
    expect(fs.existsSync(path.join(wtPath, 'feature-only.txt'))).toBe(false);
  });

  it('v0.1.4 #5: removes a single worktree and deletes merged wt/* branch in a bare repository', () => {
    const sandbox = createSandbox('wt-guard-bare-');
    const seedRepo = path.join(sandbox, 'seed');
    const bareRepo = path.join(sandbox, 'repo.git');
    const soloWt = path.join(sandbox, 'wt-solo');

    fs.mkdirSync(seedRepo, { recursive: true });
    runGitOrThrow(['init', '-b', 'main'], seedRepo);
    writeFile(path.join(seedRepo, 'README.md'), '# bare test\n');
    commitAll(seedRepo, 'initial');

    runGitOrThrow(['clone', '--bare', seedRepo, bareRepo], sandbox);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/solo', soloWt, 'main'], bareRepo);

    const rmRes = invokeRemove(variant, bareRepo, { worktree_path: soloWt, cwd: bareRepo });
    expect(rmRes.status).toBe(0);
    expect(rmRes.stdout).toBe('');
    expect(fs.existsSync(soloWt)).toBe(false);
    expect(branchExists(bareRepo, 'wt/solo')).toBe(false);
  });

  it('v0.1.4 #6: refuses removing a worktree with registered descendants while allowing sibling prefixes', () => {
    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);
    const parentWt = path.join(sandbox, 'wt-parent');
    const nestedWt = path.join(parentWt, 'nested-child');
    const siblingWt = path.join(sandbox, 'wt-parent-2');

    runGitOrThrow(['worktree', 'add', '-b', 'wt/parent', parentWt, 'main'], repoDir);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/nested-child', nestedWt, 'main'], repoDir);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/parent-2', siblingWt, 'main'], repoDir);

    // Must refuse removing parentWt while nestedWt is registered inside it.
    const blocked = invokeRemove(variant, repoDir, { worktree_path: parentWt, cwd: repoDir });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stdout).toBe('');
    expect(blocked.stderr).toMatch(/registered descendant worktree/i);
    expect(fs.existsSync(parentWt)).toBe(true);
    expect(fs.existsSync(nestedWt)).toBe(true);
    expect(branchExists(repoDir, 'wt/parent')).toBe(true);

    // Removing the nested child first succeeds.
    const rmChild = invokeRemove(variant, repoDir, { worktree_path: nestedWt, cwd: repoDir });
    expect(rmChild.status).toBe(0);
    expect(fs.existsSync(nestedWt)).toBe(false);
    expect(branchExists(repoDir, 'wt/nested-child')).toBe(false);

    // Removing parentWt now succeeds even though sibling prefix `wt-parent-2` exists!
    const rmParent = invokeRemove(variant, repoDir, { worktree_path: parentWt, cwd: repoDir });
    expect(rmParent.status).toBe(0);
    expect(fs.existsSync(parentWt)).toBe(false);
    expect(branchExists(repoDir, 'wt/parent')).toBe(false);
    expect(fs.existsSync(siblingWt)).toBe(true);
    expect(branchExists(repoDir, 'wt/parent-2')).toBe(true);
  });

  it('v0.1.5 #1: logs subprocess startup errors to stderr and stays advisory when only wt-guard fails to start', () => {
    const repoDir = initRepo();

    // Missing wt-guard script in advisory mode still returns worktreePath and logs failure on stderr.
    const missingBin = path.join(path.dirname(repoDir), 'does-not-exist-cli.js');
    const advisory = invokeCreate(
      variant,
      repoDir,
      { name: 'advisory-missing-bin', cwd: repoDir },
      { WT_GUARD_BIN: missingBin },
    );
    expect(advisory.status).toBe(0);
    expect(fs.existsSync(path.resolve(advisory.stdout.trim()))).toBe(true);
    expect(advisory.stderr.length).toBeGreaterThan(0);

    // For .mjs, simulate ENOENT when git executable cannot start (empty PATH).
    if (variant.label === 'mjs') {
      const noGitCreate = spawnSync(variant.createCmd, variant.createArgs, {
        cwd: repoDir,
        input: JSON.stringify({ name: 'no-git', cwd: repoDir }),
        encoding: 'utf8',
        env: { PATH: '' },
      });
      expect(noGitCreate.status).toBe(2);
      expect(noGitCreate.stdout).toBe('');
      expect(noGitCreate.stderr).toMatch(/failed to execute git/i);

      const noGitRemove = spawnSync(variant.removeCmd, variant.removeArgs, {
        cwd: repoDir,
        input: JSON.stringify({ worktree_path: repoDir, cwd: repoDir }),
        encoding: 'utf8',
        env: { PATH: '' },
      });
      expect(noGitRemove.status).toBe(2);
      expect(noGitRemove.stdout).toBe('');
      expect(noGitRemove.stderr).toMatch(/failed to execute git/i);
    }
  });

  it('v0.1.5 #2: cleans up orphan wt/<slug> branch when git worktree add -b fails on non-empty target dir so retry succeeds', () => {
    const repoDir = initRepo();
    const blockerDir = path.join(repoDir, '.claude', 'worktrees', 'retry-slug');
    writeFile(path.join(blockerDir, 'preexisting.txt'), 'blocks worktree add\n');

    const failed = invokeCreate(variant, repoDir, { name: 'retry-slug', cwd: repoDir });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout.trim()).toBe('');
    expect(branchExists(repoDir, 'wt/retry-slug')).toBe(false);

    // Clear the non-empty directory and retry the exact same slug cleanly.
    fs.rmSync(blockerDir, { recursive: true, force: true });
    const retried = invokeCreate(variant, repoDir, { name: 'retry-slug', cwd: repoDir });
    expect(retried.status).toBe(0);
    expect(fs.existsSync(path.resolve(retried.stdout.trim()))).toBe(true);
    expect(branchExists(repoDir, 'wt/retry-slug')).toBe(true);
  });

  it('v0.1.5 #3: prefers verified remote origin/main over behind local main', () => {
    const sandbox = createSandbox('wt-guard-origin-ahead-');
    const upstreamBare = path.join(sandbox, 'upstream.git');
    const pusher = path.join(sandbox, 'pusher');
    const localClone = path.join(sandbox, 'local');

    fs.mkdirSync(upstreamBare, { recursive: true });
    runGitOrThrow(['init', '--bare', '-b', 'main'], upstreamBare);

    runGitOrThrow(['clone', upstreamBare, pusher], sandbox);
    writeFile(path.join(pusher, 'README.md'), '# v1\n');
    commitAll(pusher, 'v1');
    runGitOrThrow(['push', '-u', 'origin', 'main'], pusher);

    runGitOrThrow(['clone', upstreamBare, localClone], sandbox);

    // Advance upstream main while localClone's local main stays behind.
    writeFile(path.join(pusher, 'upstream-only.txt'), 'from origin/main\n');
    commitAll(pusher, 'v2 upstream');
    runGitOrThrow(['push', 'origin', 'main'], pusher);

    runGitOrThrow(['fetch', 'origin'], localClone);

    runGitOrThrow(['branch', 'origin/main', 'main'], localClone);
    const res = invokeCreate(variant, localClone, { name: 'from-origin', cwd: localClone });
    expect(res.status).toBe(0);
    const wtPath = path.resolve(res.stdout.trim());
    expect(res.stderr).toContain('base ref "refs/remotes/origin/main"');
    expect(fs.existsSync(path.join(wtPath, 'upstream-only.txt'))).toBe(true);
  });

  it('v0.1.5 #4 & #5: skips dangling source symlinks and POSIX FIFOs in .worktreeinclude without blocking or aborting', () => {
    if (process.platform === 'win32') return;

    const repoDir = initRepo();
    writeFile(path.join(repoDir, '.gitignore'), 'dangling.env\ngood.env\npipe.fifo\npipe-link.env\n');
    writeFile(path.join(repoDir, '.worktreeinclude'), 'dangling.env\ngood.env\npipe-link.env\n');
    commitAll(repoDir, 'add ignore and worktreeinclude');

    writeFile(path.join(repoDir, 'good.env'), 'GOOD=1\n');
    fs.symlinkSync(path.join(repoDir, 'missing-target.env'), path.join(repoDir, 'dangling.env'));

    const fifoPath = path.join(repoDir, 'pipe.fifo');
    const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    expect(mk.status).toBe(0);
    fs.symlinkSync(fifoPath, path.join(repoDir, 'pipe-link.env'));

    const res = invokeCreate(variant, repoDir, { name: 'dangling-and-fifo', cwd: repoDir });
    expect(res.status).toBe(0);
    const wtPath = path.resolve(res.stdout.trim());
    expect(fs.existsSync(path.join(wtPath, 'good.env'))).toBe(true);
    expect(fs.existsSync(path.join(wtPath, 'dangling.env'))).toBe(false);
    expect(fs.existsSync(path.join(wtPath, 'pipe-link.env'))).toBe(false);
    expect(res.stderr).toMatch(/skipped dangling source symlink/i);
    expect(res.stderr).toMatch(/skipped non-regular source file/i);
  });

  it('v0.1.5 #6: executes spaced Windows .cmd WT_GUARD_BIN cleanly and rejects unsafe .cmd paths', () => {
    if (process.platform !== 'win32') return;

    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);
    const spacedCmd = path.join(sandbox, 'spaced dir', 'my guard.cmd');
    writeFile(spacedCmd, '@echo off\r\necho SPACED_CMD_OK\r\nexit /b 0\r\n');

    const okRes = invokeCreate(
      variant,
      repoDir,
      { name: 'spaced-cmd-ok', cwd: repoDir },
      { WT_GUARD_BIN: spacedCmd },
    );
    expect(okRes.status).toBe(0);
    expect(okRes.stderr).toContain('SPACED_CMD_OK');
    expect(okRes.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(fs.existsSync(path.resolve(okRes.stdout.trim()))).toBe(true);

    const unsafeCmd = path.join(sandbox, 'bad&name.cmd');
    const badRes = invokeCreate(
      variant,
      repoDir,
      { name: 'unsafe-cmd-blocked', cwd: repoDir },
      { WT_GUARD_BIN: unsafeCmd },
    );
    expect(badRes.status).toBe(2);
    expect(badRes.stdout.trim()).toBe('');
    expect(badRes.stderr).toMatch(/unsafe cmd\.exe characters/i);
    expect(branchExists(repoDir, 'wt/unsafe-cmd-blocked')).toBe(false);
  });

  it('v0.1.5 #7 & #8b: handles POSIX trailing-backslash descendant guard and newline-containing paths', () => {
    if (process.platform === 'win32') return;

    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);

    // Trailing literal backslash directory on POSIX.
    const parentBackslash = path.join(sandbox, 'parent\\');
    const nestedChild = path.join(parentBackslash, 'children', 'kid');
    runGitOrThrow(['worktree', 'add', '-b', 'wt/parent-bs', parentBackslash, 'main'], repoDir);
    runGitOrThrow(['worktree', 'add', '-b', 'wt/kid-bs', nestedChild, 'main'], repoDir);

    const blocked = invokeRemove(variant, repoDir, { worktree_path: parentBackslash, cwd: repoDir });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toMatch(/registered descendant worktree/i);
    expect(fs.existsSync(parentBackslash)).toBe(true);
    expect(fs.existsSync(nestedChild)).toBe(true);

    // Newline-containing worktree path (tests NUL-delimited parsing in .sh and --porcelain -z).
    const newlineWt = path.join(sandbox, 'wt-line1\nline2');
    runGitOrThrow(['worktree', 'add', '-b', 'wt/newline-wt', newlineWt, 'main'], repoDir);
    const rmNl = invokeRemove(variant, repoDir, { worktree_path: newlineWt, cwd: repoDir });
    expect(rmNl.status).toBe(0);
    expect(rmNl.stdout).toBe('');
    expect(fs.existsSync(newlineWt)).toBe(false);
    expect(branchExists(repoDir, 'wt/newline-wt')).toBe(false);
  });

  it('v0.1.5 #8a: pre-publish ownership check fails with empty stdout if worktree is removed mid-check', () => {
    const repoDir = initRepo();
    const sandbox = path.dirname(repoDir);
    const saboteur = path.join(sandbox, 'saboteur.mjs');
    const targetWt = path.join(repoDir, '.claude', 'worktrees', 'vanished-wt');

    writeFile(
      saboteur,
      [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync('git', ['worktree', 'remove', '--force', ${JSON.stringify(targetWt)}], { cwd: process.cwd() });`,
        'process.exit(0);',
      ].join('\n'),
    );

    const res = invokeCreate(
      variant,
      repoDir,
      { name: 'vanished-wt', cwd: repoDir },
      { WT_GUARD_BIN: saboteur },
    );
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr).toMatch(/no longer registered/i);
  });
});
