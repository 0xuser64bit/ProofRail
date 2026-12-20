import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 2;

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE repositories (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE baselines (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    manifest_digest TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    test_file_count INTEGER NOT NULL,
    protected_file_count INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_baselines_repo_created ON baselines(repo_id, created_at DESC);

  CREATE TABLE baseline_files (
    baseline_id TEXT NOT NULL REFERENCES baselines(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    mode TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    meta_json TEXT,
    PRIMARY KEY (baseline_id, path)
  ) WITHOUT ROWID;
  CREATE INDEX idx_baseline_files_kind ON baseline_files(baseline_id, kind, path);

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
    baseline_id TEXT NOT NULL REFERENCES baselines(id) ON DELETE RESTRICT,
    candidate_ref TEXT NOT NULL,
    candidate_kind TEXT NOT NULL,
    candidate_commit_sha TEXT,
    candidate_digest TEXT,
    verify_command TEXT NOT NULL,
    verify_timeout_seconds INTEGER NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL,
    verification_status TEXT NOT NULL DEFAULT 'pending',
    verification_exit_code INTEGER,
    verification_duration_ms INTEGER,
    verification_stdout TEXT,
    verification_stderr TEXT,
    verification_stdout_truncated INTEGER NOT NULL DEFAULT 0,
    verification_stderr_truncated INTEGER NOT NULL DEFAULT 0,
    verification_timed_out INTEGER NOT NULL DEFAULT 0,
    integrity_report_json TEXT,
    integrity_digest TEXT,
    integrity_counts_json TEXT,
    approval_required INTEGER,
    error_code TEXT,
    error_message TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT,
    lease_token INTEGER NOT NULL DEFAULT 0,
    lease_expires_at TEXT,
    attempt INTEGER NOT NULL DEFAULT 1,
    retry_of TEXT REFERENCES runs(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    approved_at TEXT,
    rejected_at TEXT,
    promoted_at TEXT
  );
  CREATE INDEX idx_runs_status_created ON runs(status, created_at DESC);
  CREATE INDEX idx_runs_repo_created ON runs(repo_id, created_at DESC);
  CREATE INDEX idx_runs_lease ON runs(status, lease_expires_at);

  CREATE TABLE run_steps (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    detail_json TEXT,
    PRIMARY KEY (run_id, step)
  ) WITHOUT ROWID;

  CREATE TABLE run_evidence (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_evidence_run ON run_evidence(run_id, id);

  CREATE TABLE run_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    decision TEXT NOT NULL,
    reviewer TEXT NOT NULL,
    note TEXT NOT NULL,
    candidate_digest TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_approvals_run ON run_approvals(run_id, id);

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT NOT NULL UNIQUE,
    effect_type TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    applied_at TEXT
  );

  CREATE TABLE artifacts (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, kind)
  ) WITHOUT ROWID;

  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE outbox ADD COLUMN lease_owner TEXT;
  ALTER TABLE outbox ADD COLUMN lease_expires_at TEXT;
  CREATE INDEX idx_outbox_status_lease ON outbox(status, lease_expires_at);
  `,
];

export interface ProofrailDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly schemaVersion: number;
  close(): void;
}

function ensureMetaTable(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}

function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  if (row === undefined) {
    return 0;
  }
  const value = row['value'];
  if (typeof value !== 'string') {
    throw new Error('Store metadata is malformed');
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error('Store schema version is malformed');
  }
  return parsed;
}

function migrate(db: DatabaseSync): void {
  ensureMetaTable(db);
  let version = readSchemaVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Store schema version ${String(version)} is newer than this Proofrail build supports (${String(SCHEMA_VERSION)})`,
    );
  }
  while (version < SCHEMA_VERSION) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) {
      throw new Error('Store migration is missing');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration);
      version += 1;
      db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run('schema_version', String(version));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function ensureOwnerOnlyStoreDir(storeDir: string): void {
  let existing: ReturnType<typeof statSync> | null = null;
  try {
    existing = statSync(storeDir);
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
    if (code !== 'ENOENT') {
      throw error;
    }
  }
  if (existing === null) {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(storeDir, 0o700);
    } catch {
      // Not all filesystems support POSIX permissions; the directory still exists.
    }
    return;
  }
  if (!existing.isDirectory()) {
    throw new Error('Proofrail store path is not a directory');
  }
  if ((existing.mode & 0o077) !== 0) {
    throw new Error('Proofrail store directory must be owner-only (chmod 700)');
  }
}

/** Open (creating if needed) the owner-only SQLite store used by Proofrail. */
export function openDatabase(storeDir: string): ProofrailDatabase {
  ensureOwnerOnlyStoreDir(storeDir);
  const dbPath = join(storeDir, 'proofrail.sqlite');
  const db = new DatabaseSync(dbPath, { timeout: 5000, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA temp_store = MEMORY');
    migrate(db);
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
  } catch (error) {
    db.close();
    throw error;
  }
  let closed = false;
  return {
    db,
    path: dbPath,
    schemaVersion: SCHEMA_VERSION,
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // A checkpoint failure must not prevent closing the store.
      }
      db.close();
    },
  };
}
