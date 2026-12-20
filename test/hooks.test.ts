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
});
