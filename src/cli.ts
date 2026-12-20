#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runDemo } from './demo.js';
import { runCheck } from './merge.js';
import { formatJson, formatJsonError, formatSarif, formatTerminal, PKG_VERSION } from './reporters.js';
import { type CliOptions, EnvironmentError, UsageError } from './types.js';

export function getHelpText(): string {
  return [
    'wt-guard - speculative merge and collision gate for parallel git worktrees',
    '',
    'Usage:',
    '  wt-guard check [options]    Check active worktrees or explicit branches',
    '  wt-guard demo [options]     Run a self-contained demo in a temporary git repo',
    '',
    'Options:',
    '  --branches <a,b,c>          Comma-separated branches/refs instead of worktree discovery',
    '  --base <ref>                Base branch/ref (defaults to origin/HEAD, main, master, or HEAD)',
    '  --tsconfig <path>           Relative path to tsconfig.json (default: tsconfig.json)',
    '  --no-tsc                    Skip TypeScript semantic merge check',
    '  --strict                    Exit 1 on runtime warnings too (default: warnings pass)',
    '  --json                      Output machine-readable JSON',
    '  --sarif                     Output SARIF 2.1.0 for GitHub Code Scanning',
    '  --keep-temp                 Keep temporary materialized/demo directories for inspection',
    '  --fail-on-demo              In demo mode, exit with the report status (1) instead of 0',
    '  -v, --version               Print version',
    '  -h, --help                  Print this help text',
    '',
    'Exit codes:',
    '  0  Clean (or demo completed without --fail-on-demo)',
    '  1  Git conflict, new TypeScript semantic error, or strict runtime warning',
    '  2  Usage or environment error (not a git repo, git < 2.38, invalid ref)',
  ].join('\n');
}

export function parseCliArgs(argv: string[], cwd: string = process.cwd()): CliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        branches: { type: 'string' },
        base: { type: 'string' },
        tsconfig: { type: 'string' },
        'no-tsc': { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        sarif: { type: 'boolean', default: false },
        'keep-temp': { type: 'boolean', default: false },
        'fail-on-demo': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }

  const values = parsed.values;
  const positionals = parsed.positionals;

  if (values.help) {
    return {
      command: 'help',
      noTsc: false,
      strict: false,
      json: false,
      sarif: false,
      keepTemp: false,
      failOnDemo: false,
      cwd,
    };
  }

  if (values.version) {
    return {
      command: 'version',
      noTsc: false,
      strict: false,
      json: false,
      sarif: false,
      keepTemp: false,
      failOnDemo: false,
      cwd,
    };
  }

  if (values.json && values.sarif) {
    throw new UsageError(
      '--json and --sarif cannot be used together.',
      'conflicting_flags',
      'Pass either --json or --sarif, not both.',
    );
  }

  const rawCommand = positionals[0];
  if (!rawCommand) {
    return {
      command: 'help',
      noTsc: false,
      strict: false,
      json: false,
      sarif: false,
      keepTemp: false,
      failOnDemo: false,
      cwd,
    };
  }

  if (rawCommand !== 'check' && rawCommand !== 'demo') {
    throw new UsageError(
      `unknown command "${rawCommand}". Expected "check" or "demo".`,
      'unknown_command',
      "Run 'npx --yes wt-guard check' or 'npx --yes wt-guard demo' (see --help).",
    );
  }

  if (positionals.length > 1) {
    throw new UsageError(
      `unexpected positional argument "${positionals[1]}".`,
      'invalid_args',
      `Remove extra positional argument "${positionals[1]}" or run 'npx --yes wt-guard --help'.`,
    );
  }

  const branches = values.branches
    ? values.branches
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  if (values.branches !== undefined && (!branches || branches.length < 2)) {
    throw new UsageError(
      '--branches requires at least two comma-separated branch names.',
      'invalid_args',
      "Pass at least two branches, e.g. 'npx --yes wt-guard check --branches feat/a,feat/b'.",
    );
  }

  return {
    command: rawCommand,
    branches,
    base: values.base,
    tsconfig: values.tsconfig,
    noTsc: values['no-tsc'],
    strict: values.strict,
    json: values.json,
    sarif: values.sarif,
    keepTemp: values['keep-temp'],
    failOnDemo: values['fail-on-demo'],
    cwd,
  };
}

export function runCli(argv: string[], cwd: string = process.cwd()): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  // Detect --json before parseArgs so exit-2 parse/env errors still emit valid JSON on stdout.
  const wantsJson = argv.includes('--json') && !argv.includes('--sarif');

  try {
    const opts = parseCliArgs(argv, cwd);

    if (opts.command === 'help') {
      return { exitCode: 0, stdout: `${getHelpText()}\n`, stderr: '' };
    }

    if (opts.command === 'version') {
      return { exitCode: 0, stdout: `${PKG_VERSION}\n`, stderr: '' };
    }

    if (opts.command === 'demo') {
      const demo = runDemo({
        noTsc: opts.noTsc,
        strict: opts.strict,
        keepTemp: opts.keepTemp,
      });

      let output = opts.json
        ? formatJson(demo.report)
        : opts.sarif
          ? formatSarif(demo.report)
          : formatTerminal(demo.report);

      if (demo.keptTempDir && !opts.json && !opts.sarif) {
        output += `\nkept temp demo repo: ${demo.keptTempDir}`;
      }

      const exitCode = opts.failOnDemo ? demo.report.summary.exitCode : 0;
      return { exitCode, stdout: `${output}\n`, stderr: '' };
    }

    const report = runCheck({
      cwd: opts.cwd,
      branches: opts.branches,
      base: opts.base,
      tsconfig: opts.tsconfig,
      noTsc: opts.noTsc,
      strict: opts.strict,
      keepTemp: opts.keepTemp,
    });

    const output = opts.json
      ? formatJson(report)
      : opts.sarif
        ? formatSarif(report)
        : formatTerminal(report);

    return {
      exitCode: report.summary.exitCode,
      stdout: `${output}\n`,
      stderr: '',
    };
  } catch (err) {
    if (err instanceof UsageError || err instanceof EnvironmentError) {
      if (wantsJson) {
        return {
          exitCode: err.exitCode,
          stdout: `${formatJsonError(err.code, err.message, err.hint)}\n`,
          stderr: '',
        };
      }
      return {
        exitCode: err.exitCode,
        stdout: '',
        stderr: `wt-guard: ${err.message}\n`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      return {
        exitCode: 2,
        stdout: `${formatJsonError('unexpected_error', msg, "Run 'npx --yes wt-guard --help' to verify usage.")}\n`,
        stderr: '',
      };
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `wt-guard: unexpected error: ${msg}\n`,
    };
  }
}

// Only execute when invoked as a CLI entrypoint, resolving symlinks from npm bin shims.
function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedArgv = fs.realpathSync(entry);
    const resolvedSelf = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? resolvedArgv.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedArgv === resolvedSelf;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  const res = runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
