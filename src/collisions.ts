import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getBlobOidsAtRef, listAddedFiles, listChangedFiles, readFileAtRef } from './git.js';
import { LOCKFILE_NAMES } from './tsc.js';
import type { RuntimeWarning, TargetRef, WarningLocation } from './types.js';

function buildLocationsFromMap(byBranch: Map<string, Set<string>>): WarningLocation[] {
  const locations: WarningLocation[] = [];
  for (const [ref, files] of byBranch.entries()) {
    for (const file of files) {
      locations.push({ ref, file });
    }
  }
  locations.sort((a, b) => {
    const byRef = a.ref.localeCompare(b.ref);
    return byRef !== 0 ? byRef : a.file.localeCompare(b.file);
  });
  return locations;
}

// More specific nested paths must appear before generic `migrations`.
const MIGRATION_DIR_PATTERNS = [
  /(?:^|\/)(prisma\/migrations)\/([^/]+)(?:\/.*)?$/,
  /(?:^|\/)(supabase\/migrations)\/([^/]+)$/,
  /(?:^|\/)(drizzle)\/([^/]+)$/,
  /(?:^|\/)(migrations)\/([^/]+)(?:\/.*)?$/,
];

const ENV_FILENAMES = ['.env', '.env.local', '.env.development'] as const;
const DB_URL_KEYS = ['DATABASE_URL', 'POSTGRES_URL', 'REDIS_URL'] as const;

const IGNORED_PORT_PATH_REGEX =
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.git|__tests__|test|tests|fixtures|mocks)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const CODE_OR_CONFIG_EXT_REGEX =
  /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|env|sh|dockerfile|conf)$/i;

export function extractMigrationKey(relPath: string): { folder: string; prefix: string } | null {
  const posix = relPath.replace(/\\/g, '/');
  for (const pattern of MIGRATION_DIR_PATTERNS) {
    const match = posix.match(pattern);
    if (!match || !match[1] || !match[2]) continue;
    const folder = match[1];
    const entry = match[2];
    const prefixMatch = entry.match(/^(\d{3,16})[_\-.]/);
    if (prefixMatch && prefixMatch[1]) {
      return { folder, prefix: prefixMatch[1] };
    }
  }
  return null;
}

export function checkMigrationCollisions(
  repoRoot: string,
  baseRef: string,
  targets: TargetRef[],
): RuntimeWarning[] {
  // key: `${folder}|${prefix}` -> map of branch -> set of file paths
  const seen = new Map<string, Map<string, Set<string>>>();

  for (const target of targets) {
    const added = listAddedFiles(repoRoot, baseRef, target.commitOid);
    for (const file of added) {
      const parsed = extractMigrationKey(file);
      if (!parsed) continue;
      const key = `${parsed.folder}|${parsed.prefix}`;
      let byBranch = seen.get(key);
      if (!byBranch) {
        byBranch = new Map();
        seen.set(key, byBranch);
      }
      let files = byBranch.get(target.name);
      if (!files) {
        files = new Set();
        byBranch.set(target.name, files);
      }
      files.add(file);
    }
  }

  const warnings: RuntimeWarning[] = [];
  for (const [key, byBranch] of seen.entries()) {
    if (byBranch.size < 2) continue;
    const [folder, prefix] = key.split('|');
    const refs = [...byBranch.keys()].sort((a, b) => a.localeCompare(b));
    const files = [...byBranch.values()].flatMap((set) => [...set]).sort((a, b) => a.localeCompare(b));
    const locations = buildLocationsFromMap(byBranch);
    warnings.push({
      kind: 'migration-collision',
      severity: 'warning',
      message: `migration prefix ${prefix} in ${folder} added by multiple branches (${refs.join(', ')})`,
      refs,
      files,
      locations,
      remediation: `Rename or regenerate one branch's migration prefix (${prefix}) in ${folder} before merging.`,
      details: { folder: folder ?? '', prefix: prefix ?? '' },
    });
  }

  warnings.sort((a, b) => a.message.localeCompare(b.message));
  return warnings;
}

export function checkLockfileDivergence(
  repoRoot: string,
  targets: TargetRef[],
): RuntimeWarning[] {
  const warnings: RuntimeWarning[] = [];
  const targetOids = new Map<string, Map<string, string | null>>();
  for (const target of targets) {
    targetOids.set(target.name, getBlobOidsAtRef(repoRoot, target.commitOid, LOCKFILE_NAMES));
  }

  for (const lockfile of LOCKFILE_NAMES) {
    const oids = new Map<string, string[]>();
    for (const target of targets) {
      const oid = targetOids.get(target.name)?.get(lockfile) ?? '<absent>';
      const list = oids.get(oid) ?? [];
      list.push(target.name);
      oids.set(oid, list);
    }

    if (oids.size > 1) {
      const refs = targets.map((t) => t.name).sort((a, b) => a.localeCompare(b));
      const locations: WarningLocation[] = targets
        .filter((t) => (targetOids.get(t.name)?.get(lockfile) ?? null) !== null)
        .map((t) => ({ ref: t.name, file: lockfile }))
        .sort((a, b) => a.ref.localeCompare(b.ref));
      warnings.push({
        kind: 'lockfile-divergence',
        severity: 'warning',
        message: `${lockfile} diverges across branches (${refs.join(', ')})`,
        refs,
        files: [lockfile],
        locations,
        remediation: `Merge one branch first, regenerate ${lockfile} on the other branch, and re-run wt-guard check.`,
        details: { lockfile, distinctVersions: oids.size },
      });
    }
  }

  return warnings;
}

export function extractHardcodedPorts(content: string): number[] {
  const ports = new Set<number>();
  const patterns = [
    /\.listen\(\s*(\d{2,5})\b/g,
    /\bPORT\s*[:=]\s*['"]?(\d{2,5})['"]?/g,
    /\bport\s*:\s*(\d{2,5})\b/g,
  ];

  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const raw = match[1];
      if (!raw) continue;
      const port = Number.parseInt(raw, 10);
      if (port === 80 || port === 443 || (port >= 1024 && port <= 65535)) {
        ports.add(port);
      }
    }
  }

  return [...ports].sort((a, b) => a - b);
}

export function checkPortCollisions(
  repoRoot: string,
  baseRef: string,
  targets: TargetRef[],
): RuntimeWarning[] {
  // port -> map of branch -> set of files
  const portUsage = new Map<number, Map<string, Set<string>>>();

  for (const target of targets) {
    const changed = listChangedFiles(repoRoot, baseRef, target.commitOid);
    for (const file of changed) {
      const posix = file.replace(/\\/g, '/');
      if (IGNORED_PORT_PATH_REGEX.test(posix)) continue;
      if (!CODE_OR_CONFIG_EXT_REGEX.test(posix) && !path.posix.basename(posix).startsWith('.env')) {
        continue;
      }

      const content = readFileAtRef(repoRoot, target.commitOid, posix);
      if (!content) continue;
      const ports = extractHardcodedPorts(content);
      for (const port of ports) {
        let byBranch = portUsage.get(port);
        if (!byBranch) {
          byBranch = new Map();
          portUsage.set(port, byBranch);
        }
        let files = byBranch.get(target.name);
        if (!files) {
          files = new Set();
          byBranch.set(target.name, files);
        }
        files.add(posix);
      }
    }
  }

  const warnings: RuntimeWarning[] = [];
  for (const [port, byBranch] of [...portUsage.entries()].sort((a, b) => a[0] - b[0])) {
    if (byBranch.size < 2) continue;
    const refs = [...byBranch.keys()].sort((a, b) => a.localeCompare(b));
    const files = [...byBranch.values()].flatMap((s) => [...s]).sort((a, b) => a.localeCompare(b));
    const locations = buildLocationsFromMap(byBranch);
    warnings.push({
      kind: 'port-collision',
      severity: 'warning',
      message: `hardcoded dev port ${port} configured across multiple branches (${refs.join(', ')})`,
      refs,
      files,
      locations,
      remediation: `Read port from process.env.PORT or assign distinct dev ports instead of hardcoding ${port} across worktrees.`,
      details: { port },
    });
  }

  return warnings;
}

export interface RedactedDbTarget {
  key: string;
  redactedEndpoint: string;
  fingerprint: string;
}

/**
 * Normalizes and redacts a database or Redis URL so credentials, usernames, and
 * query tokens are never retained or emitted in terminal, JSON, or SARIF output.
 */
export function redactDbUrl(key: string, rawValue: string): RedactedDbTarget {
  const trimmed = rawValue.trim().replace(/^['"]|['"]$/g, '');
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const defaultPort =
      protocol.startsWith('postgres') ? '5432' : protocol.startsWith('redis') ? '6379' : '';
    const port = parsed.port || defaultPort;
    const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const hostPart = port ? `${host}:${port}` : host;
    const redactedEndpoint = `${protocol}//${hostPart}${dbPath}`;
    const fingerprint = crypto.createHash('sha256').update(redactedEndpoint).digest('hex').slice(0, 12);
    return { key, redactedEndpoint, fingerprint };
  } catch {
    // Never fall back to returning rawValue; hash only.
    const fingerprint = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
    return { key, redactedEndpoint: `redacted:sha256:${fingerprint}`, fingerprint };
  }
}

export function parseEnvFileContent(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).replace(/^export\s+/, '').trim();
    let val = line.slice(eqIndex + 1).trim();
    const quote = val[0];
    if (quote === '"' || quote === "'") {
      const endQuote = val.indexOf(quote, 1);
      val = endQuote > 0 ? val.slice(1, endQuote) : val.slice(1);
    } else {
      // Strip inline comments (`KEY=value # note`) on unquoted values.
      val = val.replace(/\s+#.*$/, '').trim();
    }
    if (key && val) {
      values.set(key, val);
    }
  }
  return values;
}

export function checkSharedEnvDbUrls(targets: TargetRef[]): RuntimeWarning[] {
  // key: `${varName}|${fingerprint}` -> { endpoint, refs -> files }
  const seen = new Map<
    string,
    { varName: string; redactedEndpoint: string; fingerprint: string; byBranch: Map<string, Set<string>> }
  >();

  for (const target of targets) {
    if (!target.worktreePath) continue;

    for (const envName of ENV_FILENAMES) {
      const envPath = path.join(target.worktreePath, envName);
      if (!fs.existsSync(envPath)) continue;

      let content: string;
      try {
        content = fs.readFileSync(envPath, 'utf8');
      } catch {
        continue;
      }

      const envMap = parseEnvFileContent(content);
      const found: RedactedDbTarget[] = [];

      for (const dbKey of DB_URL_KEYS) {
        const rawVal = envMap.get(dbKey);
        if (rawVal) {
          found.push(redactDbUrl(dbKey, rawVal));
        }
      }

      const pgHost = envMap.get('PGHOST')?.trim().replace(/^['"]|['"]$/g, '');
      const pgDb = envMap.get('PGDATABASE')?.trim().replace(/^['"]|['"]$/g, '');
      if (pgHost && pgDb) {
        const pgPort = (envMap.get('PGPORT') ?? '5432').trim().replace(/^['"]|['"]$/g, '');
        const synthetic = `postgres://${pgHost.toLowerCase()}:${pgPort}/${pgDb}`;
        found.push(redactDbUrl('PGHOST+PGDATABASE', synthetic));
      }

      for (const item of found) {
        const mapKey = `${item.key}|${item.fingerprint}`;
        let entry = seen.get(mapKey);
        if (!entry) {
          entry = {
            varName: item.key,
            redactedEndpoint: item.redactedEndpoint,
            fingerprint: item.fingerprint,
            byBranch: new Map(),
          };
          seen.set(mapKey, entry);
        }
        let files = entry.byBranch.get(target.name);
        if (!files) {
          files = new Set();
          entry.byBranch.set(target.name, files);
        }
        files.add(envName);
      }
    }
  }

  const warnings: RuntimeWarning[] = [];
  for (const entry of seen.values()) {
    if (entry.byBranch.size < 2) continue;
    const refs = [...entry.byBranch.keys()].sort((a, b) => a.localeCompare(b));
    const files = [...new Set([...entry.byBranch.values()].flatMap((s) => [...s]))].sort((a, b) =>
      a.localeCompare(b),
    );
    const locations = buildLocationsFromMap(entry.byBranch);
    warnings.push({
      kind: 'env-db-collision',
      severity: 'warning',
      message: `${entry.varName} points to the same target (${entry.redactedEndpoint}) across worktrees (${refs.join(', ')})`,
      refs,
      files,
      locations,
      remediation: `Point each worktree's ${entry.varName} to a separate local database or schema before running migrations or tests.`,
      details: {
        variable: entry.varName,
        endpoint: entry.redactedEndpoint,
        fingerprint: entry.fingerprint,
      },
    });
  }

  warnings.sort((a, b) => a.message.localeCompare(b.message));
  return warnings;
}

export function collectRuntimeWarnings(
  repoRoot: string,
  baseRef: string,
  targets: TargetRef[],
): RuntimeWarning[] {
  return [
    ...checkMigrationCollisions(repoRoot, baseRef, targets),
    ...checkLockfileDivergence(repoRoot, targets),
    ...checkPortCollisions(repoRoot, baseRef, targets),
    ...checkSharedEnvDbUrls(targets),
  ];
}
