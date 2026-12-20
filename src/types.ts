export type CommandName = 'check' | 'demo' | 'help' | 'version';

export interface CliOptions {
  command: CommandName;
  branches?: string[];
  base?: string;
  tsconfig?: string;
  noTsc: boolean;
  strict: boolean;
  json: boolean;
  sarif: boolean;
  keepTemp: boolean;
  failOnDemo: boolean;
  cwd: string;
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
}

export interface TargetRef {
  name: string;
  ref: string;
  commitOid: string;
  treeOid: string;
  worktreePath?: string;
}

export interface TsDiagnostic {
  code: string;
  file: string;
  line: number;
  column: number;
  message: string;
  normalizedKey: string;
}

export type TscStatus = 'clean' | 'errors' | 'skipped';
export type PairStatus = 'clean' | 'conflict' | 'semantic-error';

export interface PairMergeResult {
  left: string;
  right: string;
  mergeBase: string | null;
  unrelatedHistories: boolean;
  gitConflict: boolean;
  conflictingFiles: string[];
  mergedTreeOid: string | null;
  lockfileDiverged: boolean;
  divergedLockfiles: string[];
  tscStatus: TscStatus;
  tscSkipReason?: string;
  newDiagnostics: TsDiagnostic[];
  status: PairStatus;
}

export type RuntimeWarningKind =
  | 'migration-collision'
  | 'lockfile-divergence'
  | 'port-collision'
  | 'env-db-collision';

export interface WarningLocation {
  ref: string;
  file: string;
}

export interface RuntimeWarning {
  kind: RuntimeWarningKind;
  severity: 'warning';
  message: string;
  refs: string[];
  files: string[];
  locations: WarningLocation[];
  remediation: string;
  details?: Record<string, string | number | string[]>;
}

export interface ConflictingPairSummary {
  left: string;
  right: string;
  reason: string;
  remediation: string;
}

export interface MergeOrderResult {
  parallelGroups: string[][];
  conflictingPairs: ConflictingPairSummary[];
  suggestedOrder: string[];
  orderingRationale: string;
}

export interface CheckSummary {
  totalTargets: number;
  totalPairs: number;
  cleanPairs: number;
  gitConflicts: number;
  semanticErrors: number;
  runtimeWarnings: number;
  passed: boolean;
  exitCode: number;
}

export interface CheckReport {
  schemaVersion: '1.0.0';
  base: string;
  targets: Array<{ name: string; worktreePath?: string }>;
  notes: string[];
  pairs: PairMergeResult[];
  runtimeWarnings: RuntimeWarning[];
  mergeOrder: MergeOrderResult;
  summary: CheckSummary;
}

export type CliErrorCode =
  | 'invalid_args'
  | 'unknown_command'
  | 'conflicting_flags'
  | 'git_not_found'
  | 'git_version_unsupported'
  | 'not_a_git_repo'
  | 'invalid_ref'
  | 'git_error'
  | 'unexpected_error';

export class UsageError extends Error {
  readonly exitCode = 2;
  readonly code: CliErrorCode;
  readonly hint: string;
  constructor(
    message: string,
    code: CliErrorCode = 'invalid_args',
    hint: string = "Check CLI flags with 'npx --yes wt-guard --help'.",
  ) {
    super(message);
    this.name = 'UsageError';
    this.code = code;
    this.hint = hint;
  }
}

export class EnvironmentError extends Error {
  readonly exitCode = 2;
  readonly code: CliErrorCode;
  readonly hint: string;
  constructor(
    message: string,
    code: CliErrorCode = 'git_error',
    hint: string = "Inspect git status/worktrees and retry with 'npx --yes wt-guard check'.",
  ) {
    super(message);
    this.name = 'EnvironmentError';
    this.code = code;
    this.hint = hint;
  }
}
