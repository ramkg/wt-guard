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

export interface RuntimeWarning {
  kind: RuntimeWarningKind;
  severity: 'warning';
  message: string;
  refs: string[];
  files: string[];
  details?: Record<string, string | number | string[]>;
}

export interface ConflictingPairSummary {
  left: string;
  right: string;
  reason: string;
}

export interface MergeOrderResult {
  parallelGroups: string[][];
  conflictingPairs: ConflictingPairSummary[];
  suggestedOrder: string[];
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

export class UsageError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export class EnvironmentError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentError';
  }
}
