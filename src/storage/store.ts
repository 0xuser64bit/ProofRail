import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  buildManifest,
  parseStoredFileMeta,
  serializeFileMeta,
  type Manifest,
  type ManifestFile,
} from '../domain/manifest.ts';
import {
  parseIntegrityCountsJson,
  parseIntegrityReportJson,
  type IntegrityCounts,
  type IntegrityReport,
} from '../domain/integrity.ts';
import { createId } from '../domain/ids.ts';
import { baseName, type FileKind } from '../domain/files.ts';

type Row = Record<string, SQLOutputValue>;

export const RUN_STATUSES = [
  'queued',
  'running',
  'passed',
  'needs_review',
  'failed',
  'cancelled',
  'approved',
  'rejected',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const RUN_STAGES = ['queued', 'prepare', 'integrity', 'verify', 'finalize', 'done'] as const;
export type RunStage = (typeof RUN_STAGES)[number];

export const VERIFICATION_STATUSES = [
  'pending',
  'passed',
  'failed',
  'timed_out',
  'error',
  'cancelled',
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const RUN_STEP_NAMES = ['prepare', 'integrity', 'verify', 'finalize'] as const;
export type RunStepName = (typeof RUN_STEP_NAMES)[number];

export const ARTIFACT_KINDS = ['draft-pr', 'evidence', 'patch'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export class StoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

export interface StoreEvent {
  readonly id: number;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface RepositorySummary {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly baselineCount: number;
  readonly runCount: number;
  readonly latestBaseline: {
    readonly id: string;
    readonly commitSha: string;
    readonly ref: string;
    readonly createdAt: string;
  } | null;
  readonly latestRun: {
    readonly id: string;
    readonly status: RunStatus;
    readonly createdAt: string;
  } | null;
}

export interface BaselineSummary {
  readonly id: string;
  readonly repoId: string;
  readonly repoName: string;
  readonly repoPath: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly manifestDigest: string;
  readonly fileCount: number;
  readonly testFileCount: number;
  readonly protectedFileCount: number;
  readonly createdAt: string;
}

export interface BaselineFileSummary {
  readonly path: string;
  readonly kind: FileKind;
  readonly mode: string;
  readonly size: number;
  readonly sha256: string;
  readonly meta: ManifestFile['meta'];
}

export interface BaselineFilePage {
  readonly items: readonly BaselineFileSummary[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface RunSummary {
  readonly id: string;
  readonly repoId: string;
  readonly repoName: string;
  readonly baselineId: string;
  readonly candidateRef: string;
  readonly candidateKind: 'working-tree' | 'ref';
  readonly candidateCommitSha: string | null;
  readonly candidateDigest: string | null;
  readonly verifyCommand: string;
  readonly verifyTimeoutSeconds: number;
  readonly status: RunStatus;
  readonly stage: RunStage;
  readonly verificationStatus: VerificationStatus;
  readonly verificationExitCode: number | null;
  readonly verificationDurationMs: number | null;
  readonly approvalRequired: boolean | null;
  readonly findingCounts: IntegrityCounts | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly cancelRequested: boolean;
  readonly attempt: number;
  readonly retryOf: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly approvedAt: string | null;
  readonly rejectedAt: string | null;
  readonly promotedAt: string | null;
}

export interface EvidenceRecord {
  readonly id: number;
  readonly kind: string;
  readonly label: string;
  readonly payload: unknown;
  readonly digest: string;
  readonly createdAt: string;
}

export interface ApprovalRecord {
  readonly id: number;
  readonly decision: ApprovalDecision;
  readonly reviewer: string;
  readonly note: string;
  readonly candidateDigest: string | null;
  readonly createdAt: string;
}

export interface ArtifactSummary {
  readonly kind: ArtifactKind;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface ArtifactFile extends ArtifactSummary {
  readonly path: string;
}

export interface RunStepRecord {
  readonly step: RunStepName;
  readonly status: 'started' | 'completed' | 'failed';
  readonly attempt: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly detail: unknown;
}

export interface RunDetail extends RunSummary {
  readonly repoPath: string;
  readonly baselineRef: string;
  readonly baselineCommitSha: string;
  readonly baselineDigest: string;
  readonly baselineCreatedAt: string;
  readonly verificationStdout: string | null;
  readonly verificationStderr: string | null;
  readonly verificationStdoutTruncated: boolean;
  readonly verificationStderrTruncated: boolean;
  readonly verificationTimedOut: boolean;
  readonly integrityReport: IntegrityReport | null;
  readonly integrityDigest: string | null;
  readonly evidence: readonly EvidenceRecord[];
  readonly approvals: readonly ApprovalRecord[];
  readonly artifacts: readonly ArtifactSummary[];
  readonly steps: readonly RunStepRecord[];
}

export interface RunningRunLease {
  readonly id: string;
  readonly repoId: string;
  readonly leaseOwner: string | null;
  readonly leaseToken: number;
  readonly leaseExpiresAt: string | null;
  readonly cancelRequested: boolean;
}

export interface ClaimedRun {
  readonly id: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly baselineId: string;
  readonly baselineCommitSha: string;
  readonly candidateRef: string;
  readonly candidateKind: 'working-tree' | 'ref';
  readonly candidateCommitSha: string | null;
  readonly verifyCommand: string;
  readonly verifyTimeoutSeconds: number;
  readonly attempt: number;
  readonly retryOf: string | null;
}

export interface OutboxRecord {
  readonly id: number;
  readonly idempotencyKey: string;
  readonly effectType: string;
  readonly runId: string;
  readonly status: 'pending' | 'processing' | 'applied' | 'failed';
  readonly attempts: number;
  readonly result: unknown;
  readonly lastError: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdAt: string;
  readonly appliedAt: string | null;
}

export interface PromotionClaim {
  readonly claimed: boolean;
  readonly status: 'missing' | 'pending' | 'processing' | 'applied' | 'failed';
  readonly runId: string | null;
}

export interface DashboardStats {
  readonly repositories: number;
  readonly baselines: number;
  readonly runs: number;
  readonly activeRuns: number;
  readonly awaitingDecision: number;
  readonly approvedRuns: number;
  readonly failedRuns: number;
  readonly statusCounts: Readonly<Record<RunStatus, number>>;
}

export interface EvidenceInput {
  readonly kind: string;
  readonly label: string;
  readonly payload: unknown;
}

export interface CreateBaselineInput {
  readonly id?: string;
  readonly repoId: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly manifest: Manifest;
  readonly now?: string;
}

export interface CreateRunInput {
  readonly id?: string;
  readonly repoId: string;
  readonly baselineId: string;
  readonly candidateRef: string;
  readonly candidateKind: 'working-tree' | 'ref';
  readonly candidateCommitSha?: string | null;
  readonly verifyCommand: string;
  readonly verifyTimeoutSeconds: number;
  readonly retryOf?: string | null;
  readonly now?: string;
}

export interface FinishRunInput {
  readonly status: 'passed' | 'needs_review' | 'failed' | 'cancelled';
  readonly verificationStatus?: VerificationStatus;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly evidence: readonly EvidenceInput[];
  readonly nowMs?: number;
}

export interface VerificationResultInput {
  readonly status: VerificationStatus;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly stdout: string | null;
  readonly stderr: string | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
}

export interface PromotionArtifactInput {
  readonly kind: ArtifactKind;
  readonly filename: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export type DecisionResult =
  | { readonly ok: true; readonly run: RunSummary }
  | {
      readonly ok: false;
      readonly code: 'NOT_FOUND' | 'NOT_REVIEWABLE' | 'NOTE_REQUIRED' | 'VERIFICATION_NOT_PASSED';
    };

export type CancelResult =
  | { readonly outcome: 'cancelled' | 'requested'; readonly run: RunSummary }
  | { readonly outcome: 'not_cancellable'; readonly run: RunSummary }
  | { readonly outcome: 'not_found' };

export type RetryResult =
  | { readonly ok: true; readonly run: RunSummary }
  | { readonly ok: false; readonly code: 'NOT_FOUND' | 'NOT_RETRYABLE' };

export type BeginPromotionResult =
  | { readonly ok: true; readonly alreadyPromoted: boolean; readonly outbox: OutboxRecord | null }
  | { readonly ok: false; readonly code: 'NOT_FOUND' | 'NOT_APPROVED' | 'VERIFICATION_NOT_PASSED' };

type Emit = (type: string, payload: Record<string, unknown>) => void;

const RUN_SELECT = `
  SELECT u.*, r.name AS repo_name, r.path AS repo_path,
         b.commit_sha AS baseline_commit_sha, b.ref AS baseline_ref,
         b.manifest_digest AS baseline_digest, b.created_at AS baseline_created_at
  FROM runs u
  JOIN repositories r ON r.id = u.repo_id
  JOIN baselines b ON b.id = u.baseline_id
`;

const RUN_SUMMARY_SELECT = `
  SELECT u.id, u.repo_id, r.name AS repo_name, u.baseline_id,
         u.candidate_ref, u.candidate_kind, u.candidate_commit_sha, u.candidate_digest,
         u.verify_command, u.verify_timeout_seconds, u.status, u.stage, u.verification_status,
         u.verification_exit_code, u.verification_duration_ms, u.approval_required,
         u.integrity_counts_json, u.error_code, u.error_message, u.cancel_requested,
         u.attempt, u.retry_of, u.created_at, u.started_at, u.finished_at,
         u.approved_at, u.rejected_at, u.promoted_at
  FROM runs u
  JOIN repositories r ON r.id = u.repo_id
`;

const REPOSITORY_SELECT = `
  SELECT r.*,
    (SELECT COUNT(*) FROM baselines b WHERE b.repo_id = r.id) AS baseline_count,
    (SELECT COUNT(*) FROM runs u WHERE u.repo_id = r.id) AS run_count,
    (SELECT b.id FROM baselines b WHERE b.repo_id = r.id ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS latest_baseline_id,
    (SELECT b.commit_sha FROM baselines b WHERE b.repo_id = r.id ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS latest_baseline_commit,
    (SELECT b.ref FROM baselines b WHERE b.repo_id = r.id ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS latest_baseline_ref,
    (SELECT b.created_at FROM baselines b WHERE b.repo_id = r.id ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS latest_baseline_created_at,
    (SELECT u.id FROM runs u WHERE u.repo_id = r.id ORDER BY u.created_at DESC, u.id DESC LIMIT 1) AS latest_run_id,
    (SELECT u.status FROM runs u WHERE u.repo_id = r.id ORDER BY u.created_at DESC, u.id DESC LIMIT 1) AS latest_run_status,
    (SELECT u.created_at FROM runs u WHERE u.repo_id = r.id ORDER BY u.created_at DESC, u.id DESC LIMIT 1) AS latest_run_created_at
  FROM repositories r
`;

function requireString(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new StoreError('MALFORMED_ROW', `Expected string column ${column}`);
  }
  return value;
}

function optionalString(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new StoreError('MALFORMED_ROW', `Expected string column ${column}`);
  }
  return value;
}

function requireNumber(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') {
    throw new StoreError('MALFORMED_ROW', `Expected number column ${column}`);
  }
  return value;
}

function optionalNumber(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'number') {
    throw new StoreError('MALFORMED_ROW', `Expected number column ${column}`);
  }
  return value;
}

function requireBoolean(row: Row, column: string): boolean {
  return requireNumber(row, column) !== 0;
}

function optionalBoolean(row: Row, column: string): boolean | null {
  const value = optionalNumber(row, column);
  return value === null ? null : value !== 0;
}

function toRunStatus(value: string): RunStatus {
  if ((RUN_STATUSES as readonly string[]).includes(value)) {
    return value as RunStatus;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown run status stored');
}

function toRunStage(value: string): RunStage {
  if ((RUN_STAGES as readonly string[]).includes(value)) {
    return value as RunStage;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown run stage stored');
}

function toVerificationStatus(value: string): VerificationStatus {
  if ((VERIFICATION_STATUSES as readonly string[]).includes(value)) {
    return value as VerificationStatus;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown verification status stored');
}

function toRunStepName(value: string): RunStepName {
  if ((RUN_STEP_NAMES as readonly string[]).includes(value)) {
    return value as RunStepName;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown run step stored');
}

function toArtifactKind(value: string): ArtifactKind {
  if ((ARTIFACT_KINDS as readonly string[]).includes(value)) {
    return value as ArtifactKind;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown artifact kind stored');
}

function toCandidateKind(value: string): 'working-tree' | 'ref' {
  if (value === 'working-tree' || value === 'ref') {
    return value;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown candidate kind stored');
}

function toApprovalDecision(value: string): 'approved' | 'rejected' {
  if (value === 'approved' || value === 'rejected') {
    return value;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown approval decision stored');
}

function toRunStepStatus(value: string): 'started' | 'completed' | 'failed' {
  if (value === 'started' || value === 'completed' || value === 'failed') {
    return value;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown run step status stored');
}

function toOutboxStatus(value: string): 'pending' | 'processing' | 'applied' | 'failed' {
  if (value === 'pending' || value === 'processing' || value === 'applied' || value === 'failed') {
    return value;
  }
  throw new StoreError('MALFORMED_ROW', 'Unknown outbox status stored');
}

function createJsonDigest(serialized: string): string {
  return createHash('sha256').update(serialized).digest('hex');
}

function parseJsonValue(serialized: string): unknown {
  try {
    const parsed: unknown = JSON.parse(serialized);
    return parsed;
  } catch {
    return null;
  }
}

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

function mapRepository(row: Row): RepositorySummary {
  const latestBaselineId = optionalString(row, 'latest_baseline_id');
  const latestRunId = optionalString(row, 'latest_run_id');
  return {
    id: requireString(row, 'id'),
    path: requireString(row, 'path'),
    name: requireString(row, 'name'),
    createdAt: requireString(row, 'created_at'),
    updatedAt: requireString(row, 'updated_at'),
    baselineCount: requireNumber(row, 'baseline_count'),
    runCount: requireNumber(row, 'run_count'),
    latestBaseline:
      latestBaselineId === null
        ? null
        : {
            id: latestBaselineId,
            commitSha: requireString(row, 'latest_baseline_commit'),
            ref: requireString(row, 'latest_baseline_ref'),
            createdAt: requireString(row, 'latest_baseline_created_at'),
          },
    latestRun:
      latestRunId === null
        ? null
        : {
            id: latestRunId,
            status: toRunStatus(requireString(row, 'latest_run_status')),
            createdAt: requireString(row, 'latest_run_created_at'),
          },
  };
}

function mapBaseline(row: Row): BaselineSummary {
  return {
    id: requireString(row, 'id'),
    repoId: requireString(row, 'repo_id'),
    repoName: requireString(row, 'repo_name'),
    repoPath: requireString(row, 'repo_path'),
    ref: requireString(row, 'ref'),
    commitSha: requireString(row, 'commit_sha'),
    manifestDigest: requireString(row, 'manifest_digest'),
    fileCount: requireNumber(row, 'file_count'),
    testFileCount: requireNumber(row, 'test_file_count'),
    protectedFileCount: requireNumber(row, 'protected_file_count'),
    createdAt: requireString(row, 'created_at'),
  };
}

function mapRunSummary(row: Row): RunSummary {
  return {
    id: requireString(row, 'id'),
    repoId: requireString(row, 'repo_id'),
    repoName: requireString(row, 'repo_name'),
    baselineId: requireString(row, 'baseline_id'),
    candidateRef: requireString(row, 'candidate_ref'),
    candidateKind: toCandidateKind(requireString(row, 'candidate_kind')),
    candidateCommitSha: optionalString(row, 'candidate_commit_sha'),
    candidateDigest: optionalString(row, 'candidate_digest'),
    verifyCommand: requireString(row, 'verify_command'),
    verifyTimeoutSeconds: requireNumber(row, 'verify_timeout_seconds'),
    status: toRunStatus(requireString(row, 'status')),
    stage: toRunStage(requireString(row, 'stage')),
    verificationStatus: toVerificationStatus(requireString(row, 'verification_status')),
    verificationExitCode: optionalNumber(row, 'verification_exit_code'),
    verificationDurationMs: optionalNumber(row, 'verification_duration_ms'),
    approvalRequired: optionalBoolean(row, 'approval_required'),
    findingCounts: parseIntegrityCountsJson(optionalString(row, 'integrity_counts_json')),
    errorCode: optionalString(row, 'error_code'),
    errorMessage: optionalString(row, 'error_message'),
    cancelRequested: requireBoolean(row, 'cancel_requested'),
    attempt: requireNumber(row, 'attempt'),
    retryOf: optionalString(row, 'retry_of'),
    createdAt: requireString(row, 'created_at'),
    startedAt: optionalString(row, 'started_at'),
    finishedAt: optionalString(row, 'finished_at'),
    approvedAt: optionalString(row, 'approved_at'),
    rejectedAt: optionalString(row, 'rejected_at'),
    promotedAt: optionalString(row, 'promoted_at'),
  };
}

function mapRunDetail(
  row: Row,
  statement: (sql: string) => ReturnType<DatabaseSync['prepare']>,
): RunDetail {
  const summary = mapRunSummary(row);
  const id = summary.id;
  const evidenceRows = statement(
    'SELECT id, kind, label, payload_json, digest, created_at FROM run_evidence WHERE run_id = ? ORDER BY id ASC',
  ).all(id);
  const approvalRows = statement(
    'SELECT id, decision, reviewer, note, candidate_digest, created_at FROM run_approvals WHERE run_id = ? ORDER BY id ASC',
  ).all(id);
  const artifactRows = statement(
    'SELECT kind, filename, bytes, sha256, created_at FROM artifacts WHERE run_id = ? ORDER BY kind ASC',
  ).all(id);
  const stepRows = statement(
    `SELECT step, status, attempt, started_at, finished_at, detail_json FROM run_steps WHERE run_id = ?
     ORDER BY CASE step WHEN 'prepare' THEN 1 WHEN 'integrity' THEN 2 WHEN 'verify' THEN 3 WHEN 'finalize' THEN 4 ELSE 5 END, started_at ASC`,
  ).all(id);

  const evidence: EvidenceRecord[] = evidenceRows.map((evidenceRow) => ({
    id: requireNumber(evidenceRow, 'id'),
    kind: requireString(evidenceRow, 'kind'),
    label: requireString(evidenceRow, 'label'),
    payload: parseJsonValue(requireString(evidenceRow, 'payload_json')),
    digest: requireString(evidenceRow, 'digest'),
    createdAt: requireString(evidenceRow, 'created_at'),
  }));
  const approvals: ApprovalRecord[] = approvalRows.map((approvalRow) => {
    const decision = requireString(approvalRow, 'decision');
    return {
      id: requireNumber(approvalRow, 'id'),
      decision: toApprovalDecision(decision),
      reviewer: requireString(approvalRow, 'reviewer'),
      note: requireString(approvalRow, 'note'),
      candidateDigest: optionalString(approvalRow, 'candidate_digest'),
      createdAt: requireString(approvalRow, 'created_at'),
    };
  });
  const artifacts: ArtifactSummary[] = artifactRows.map((artifactRow) => ({
    kind: toArtifactKind(requireString(artifactRow, 'kind')),
    filename: requireString(artifactRow, 'filename'),
    bytes: requireNumber(artifactRow, 'bytes'),
    sha256: requireString(artifactRow, 'sha256'),
    createdAt: requireString(artifactRow, 'created_at'),
  }));
  const steps: RunStepRecord[] = stepRows.map((stepRow) => {
    const status = requireString(stepRow, 'status');
    const detailJson = optionalString(stepRow, 'detail_json');
    return {
      step: toRunStepName(requireString(stepRow, 'step')),
      status: toRunStepStatus(status),
      attempt: requireNumber(stepRow, 'attempt'),
      startedAt: requireString(stepRow, 'started_at'),
      finishedAt: optionalString(stepRow, 'finished_at'),
      detail: detailJson === null ? null : parseJsonValue(detailJson),
    };
  });

  return {
    ...summary,
    repoPath: requireString(row, 'repo_path'),
    baselineRef: requireString(row, 'baseline_ref'),
    baselineCommitSha: requireString(row, 'baseline_commit_sha'),
    baselineDigest: requireString(row, 'baseline_digest'),
    baselineCreatedAt: requireString(row, 'baseline_created_at'),
    verificationStdout: optionalString(row, 'verification_stdout'),
    verificationStderr: optionalString(row, 'verification_stderr'),
    verificationStdoutTruncated: requireBoolean(row, 'verification_stdout_truncated'),
    verificationStderrTruncated: requireBoolean(row, 'verification_stderr_truncated'),
    verificationTimedOut: requireBoolean(row, 'verification_timed_out'),
    integrityReport: parseIntegrityReportJson(optionalString(row, 'integrity_report_json')),
    integrityDigest: optionalString(row, 'integrity_digest'),
    evidence,
    approvals,
    artifacts,
    steps,
  };
}

function mapOutbox(row: Row): OutboxRecord {
  const status = toOutboxStatus(requireString(row, 'status'));
  const resultJson = optionalString(row, 'result_json');
  return {
    id: requireNumber(row, 'id'),
    idempotencyKey: requireString(row, 'idempotency_key'),
    effectType: requireString(row, 'effect_type'),
    runId: requireString(row, 'run_id'),
    status,
    attempts: requireNumber(row, 'attempts'),
    result: resultJson === null ? null : parseJsonValue(resultJson),
    lastError: optionalString(row, 'last_error'),
    leaseOwner: optionalString(row, 'lease_owner'),
    leaseExpiresAt: optionalString(row, 'lease_expires_at'),
    createdAt: requireString(row, 'created_at'),
    appliedAt: optionalString(row, 'applied_at'),
  };
}

export interface ProofrailStore {
  readonly databasePath: string;
  onEvent(listener: (event: StoreEvent) => void): () => void;
  listEventsAfter(lastId: number, limit?: number): StoreEvent[];
  latestEventId(): number;

  addRepository(
    path: string,
    name: string,
    now?: string,
  ): { repo: RepositorySummary; created: boolean };
  getRepository(id: string): RepositorySummary | null;
  getRepositoryByPath(path: string): RepositorySummary | null;
  listRepositories(): RepositorySummary[];

  createBaseline(input: CreateBaselineInput): BaselineSummary;
  getBaseline(id: string): BaselineSummary | null;
  getBaselineManifest(id: string): Manifest;
  listBaselines(options?: { repoId?: string; limit?: number; offset?: number }): {
    items: BaselineSummary[];
    total: number;
  };
  listBaselineFiles(
    baselineId: string,
    options?: { query?: string; kind?: string; limit?: number; offset?: number },
  ): BaselineFilePage;

  createRun(input: CreateRunInput): RunSummary;
  getRun(id: string): RunDetail | null;
  getRunSummary(id: string): RunSummary | null;
  listRuns(options?: { status?: string; repoId?: string; limit?: number; offset?: number }): {
    items: RunSummary[];
    total: number;
  };
  claimNextRun(
    owner: string,
    leaseTtlMs: number,
    nowMs?: number,
  ): { run: ClaimedRun; token: number } | null;
  renewLease(runId: string, owner: string, token: number, expiresAt: string): boolean;
  listRunningRuns(): RunningRunLease[];
  recoverRuns(options?: {
    nowMs?: number;
    allRunning?: boolean;
    runIds?: readonly string[];
    leases?: readonly {
      readonly id: string;
      readonly leaseOwner: string | null;
      readonly leaseToken: number;
      readonly leaseExpiresAt: string | null;
    }[];
  }): string[];
  releaseRun(runId: string, owner: string, token: number, nowMs?: number): boolean;
  startRunStep(
    runId: string,
    owner: string,
    token: number,
    step: RunStepName,
    nowMs?: number,
  ): boolean;
  completeRunStep(
    runId: string,
    owner: string,
    token: number,
    step: RunStepName,
    detail?: unknown,
    nowMs?: number,
  ): boolean;
  failRunStep(
    runId: string,
    owner: string,
    token: number,
    step: RunStepName,
    detail?: unknown,
    nowMs?: number,
  ): boolean;
  recordCandidateSnapshot(
    runId: string,
    owner: string,
    token: number,
    snapshot: { candidateCommitSha: string | null; candidateDigest: string },
  ): boolean;
  recordIntegrity(runId: string, owner: string, token: number, report: IntegrityReport): boolean;
  recordVerification(
    runId: string,
    owner: string,
    token: number,
    result: VerificationResultInput,
  ): boolean;
  finishRun(runId: string, owner: string, token: number, input: FinishRunInput): RunSummary | null;
  getCancelRequested(runId: string): boolean;
  requestCancel(runId: string, nowMs?: number): CancelResult;
  decideRun(input: {
    runId: string;
    decision: ApprovalDecision;
    reviewer: string;
    note: string;
    now?: string;
  }): DecisionResult;
  retryRun(runId: string, now?: string): RetryResult;

  beginPromotion(runId: string, now?: string): BeginPromotionResult;
  claimPromotion(
    outboxId: number,
    owner: string,
    leaseTtlMs: number,
    nowMs?: number,
  ): PromotionClaim;
  renewPromotionLease(outboxId: number, owner: string, expiresAt: string): boolean;
  releasePromotionLease(
    outboxId: number,
    expectedOwner: string | null,
    expectedExpiresAt: string | null,
  ): boolean;
  completePromotion(
    runId: string,
    outboxId: number,
    artifacts: readonly PromotionArtifactInput[],
    result: unknown,
    nowMs?: number,
    leaseOwner?: string,
  ): RunSummary | null;
  failPromotion(outboxId: number, errorMessage: string, nowMs?: number, leaseOwner?: string): void;
  listOutbox(): OutboxRecord[];
  getArtifactFile(runId: string, kind: ArtifactKind): ArtifactFile | null;

  dashboardStats(): DashboardStats;
}

export function createStore(db: DatabaseSync, databasePath: string): ProofrailStore {
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const listeners = new Set<(event: StoreEvent) => void>();

  function statement(sql: string): ReturnType<DatabaseSync['prepare']> {
    const existing = statements.get(sql);
    if (existing !== undefined) {
      return existing;
    }
    const prepared = db.prepare(sql);
    statements.set(sql, prepared);
    return prepared;
  }

  function notify(event: StoreEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // A broken SSE listener must never break a persisted mutation.
      }
    }
  }

  function transaction<T>(work: (emit: Emit) => T): T {
    db.exec('BEGIN IMMEDIATE');
    const events: StoreEvent[] = [];
    try {
      const result = work((type, payload) => {
        const createdAt = new Date().toISOString();
        const payloadJson = JSON.stringify(payload);
        const insert = statement(
          'INSERT INTO run_events (type, payload_json, created_at) VALUES (?, ?, ?)',
        ).run(type, payloadJson, createdAt);
        const id = Number(insert.lastInsertRowid);
        const event: StoreEvent = { id, type, payload, createdAt };
        events.push(event);
        if (id % 200 === 0) {
          statement('DELETE FROM run_events WHERE id <= ?').run(id - 1000);
        }
      });
      db.exec('COMMIT');
      for (const event of events) {
        notify(event);
      }
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original error when rollback itself fails.
      }
      throw error;
    }
  }

  function selectRunRow(id: string): Row | undefined {
    return statement(`${RUN_SELECT} WHERE u.id = ?`).get(id);
  }

  function selectRunSummaryRow(id: string): Row | undefined {
    return statement(`${RUN_SUMMARY_SELECT} WHERE u.id = ?`).get(id);
  }

  function getRunSummaryInternal(id: string): RunSummary | null {
    const row = selectRunSummaryRow(id);
    return row === undefined ? null : mapRunSummary(row);
  }

  function getRepositoryInternal(id: string): RepositorySummary | null {
    const row = statement(`${REPOSITORY_SELECT} WHERE r.id = ?`).get(id);
    return row === undefined ? null : mapRepository(row);
  }

  function clearDerivedRunFields(runId: string): void {
    statement(
      `UPDATE runs SET
        status = 'queued', stage = 'queued', lease_owner = NULL, lease_expires_at = NULL,
        verification_status = 'pending', verification_exit_code = NULL,
        verification_duration_ms = NULL, verification_stdout = NULL, verification_stderr = NULL,
        verification_stdout_truncated = 0, verification_stderr_truncated = 0, verification_timed_out = 0,
        candidate_digest = NULL,
        integrity_report_json = NULL, integrity_digest = NULL, integrity_counts_json = NULL,
        approval_required = NULL, error_code = NULL, error_message = NULL, finished_at = NULL
       WHERE id = ?`,
    ).run(runId);
    statement('DELETE FROM run_steps WHERE run_id = ?').run(runId);
    statement('DELETE FROM run_evidence WHERE run_id = ?').run(runId);
  }

  return {
    databasePath,

    onEvent(listener: (event: StoreEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    listEventsAfter(lastId: number, limit = 500): StoreEvent[] {
      const bounded = Math.max(1, Math.min(1000, Math.trunc(limit)));
      const rows = statement(
        'SELECT id, type, payload_json, created_at FROM run_events WHERE id > ? ORDER BY id ASC LIMIT ?',
      ).all(lastId, bounded);
      return rows.map((row) => ({
        id: requireNumber(row, 'id'),
        type: requireString(row, 'type'),
        payload: asPayload(parseJsonValue(requireString(row, 'payload_json'))),
        createdAt: requireString(row, 'created_at'),
      }));
    },

    latestEventId(): number {
      const row = statement('SELECT COALESCE(MAX(id), 0) AS max_id FROM run_events').get();
      return row === undefined ? 0 : requireNumber(row, 'max_id');
    },

    addRepository(
      path: string,
      name: string,
      now?: string,
    ): { repo: RepositorySummary; created: boolean } {
      const existing = statement(`${REPOSITORY_SELECT} WHERE r.path = ?`).get(path);
      if (existing !== undefined) {
        return { repo: mapRepository(existing), created: false };
      }
      const timestamp = nowIso(now);
      const id = createId('repo');
      return transaction((emit) => {
        const inserted = statement(
          `INSERT INTO repositories (id, path, name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO NOTHING`,
        ).run(id, path, name, timestamp, timestamp);
        if (Number(inserted.changes) === 0) {
          const row = statement(`${REPOSITORY_SELECT} WHERE r.path = ?`).get(path);
          if (row === undefined) {
            throw new StoreError('INSERT_FAILED', 'Repository insert failed');
          }
          return { repo: mapRepository(row), created: false };
        }
        emit('repository.created', { repoId: id, name });
        const row = statement(`${REPOSITORY_SELECT} WHERE r.id = ?`).get(id);
        if (row === undefined) {
          throw new StoreError('INSERT_FAILED', 'Repository insert failed');
        }
        return { repo: mapRepository(row), created: true };
      });
    },

    getRepository(id: string): RepositorySummary | null {
      return getRepositoryInternal(id);
    },

    getRepositoryByPath(path: string): RepositorySummary | null {
      const row = statement(`${REPOSITORY_SELECT} WHERE r.path = ?`).get(path);
      return row === undefined ? null : mapRepository(row);
    },

    listRepositories(): RepositorySummary[] {
      return statement(`${REPOSITORY_SELECT} ORDER BY r.name COLLATE NOCASE ASC, r.created_at ASC`)
        .all()
        .map(mapRepository);
    },

    createBaseline(input: CreateBaselineInput): BaselineSummary {
      const id = input.id ?? createId('bl');
      const createdAt = nowIso(input.now);
      return transaction((emit) => {
        const repoRow = statement('SELECT id FROM repositories WHERE id = ?').get(input.repoId);
        if (repoRow === undefined) {
          throw new StoreError('REPOSITORY_NOT_FOUND', 'Repository not found');
        }
        statement(
          `INSERT INTO baselines (id, repo_id, ref, commit_sha, manifest_digest, file_count, test_file_count, protected_file_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.repoId,
          input.ref,
          input.commitSha,
          input.manifest.digest,
          input.manifest.fileCount,
          input.manifest.testFileCount,
          input.manifest.protectedFileCount,
          createdAt,
        );
        const insertFile = statement(
          `INSERT INTO baseline_files (baseline_id, path, kind, mode, size, sha256, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const file of input.manifest.files) {
          insertFile.run(
            id,
            file.path,
            file.kind,
            file.mode,
            file.size,
            file.sha256,
            serializeFileMeta(file.meta),
          );
        }
        emit('baseline.created', {
          baselineId: id,
          repoId: input.repoId,
          commitSha: input.commitSha,
        });
        const row = statement(
          `SELECT b.*, r.name AS repo_name, r.path AS repo_path
           FROM baselines b JOIN repositories r ON r.id = b.repo_id WHERE b.id = ?`,
        ).get(id);
        if (row === undefined) {
          throw new StoreError('INSERT_FAILED', 'Baseline insert failed');
        }
        return mapBaseline(row);
      });
    },

    getBaseline(id: string): BaselineSummary | null {
      const row = statement(
        `SELECT b.*, r.name AS repo_name, r.path AS repo_path
         FROM baselines b JOIN repositories r ON r.id = b.repo_id WHERE b.id = ?`,
      ).get(id);
      return row === undefined ? null : mapBaseline(row);
    },

    getBaselineManifest(id: string): Manifest {
      const baselineRow = statement('SELECT manifest_digest FROM baselines WHERE id = ?').get(id);
      if (baselineRow === undefined) {
        throw new StoreError('BASELINE_NOT_FOUND', 'Baseline not found');
      }
      const expectedDigest = requireString(baselineRow, 'manifest_digest');
      const files: ManifestFile[] = statement(
        'SELECT path, kind, mode, size, sha256, meta_json FROM baseline_files WHERE baseline_id = ? ORDER BY path ASC',
      )
        .all(id)
        .map((row) => {
          const path = requireString(row, 'path');
          const kind = requireString(row, 'kind') as FileKind;
          const mode = requireString(row, 'mode');
          const rawMeta = optionalString(row, 'meta_json');
          const meta = parseStoredFileMeta(rawMeta);
          if (rawMeta !== null && meta === null) {
            throw new StoreError(
              'BASELINE_CORRUPT',
              'Baseline file metadata does not match its stored schema',
            );
          }
          if (
            meta === null &&
            mode !== '160000' &&
            (kind === 'test' || baseName(path) === 'package.json')
          ) {
            throw new StoreError(
              'BASELINE_CORRUPT',
              'Baseline file metadata is missing for a parsed verification input',
            );
          }
          return {
            path,
            kind,
            mode,
            size: requireNumber(row, 'size'),
            sha256: requireString(row, 'sha256'),
            meta,
          };
        });
      const manifest = buildManifest(files);
      if (manifest.digest !== expectedDigest) {
        throw new StoreError(
          'BASELINE_CORRUPT',
          'Baseline manifest digest does not match stored manifest',
        );
      }
      return manifest;
    },

    listBaselines(options = {}): { items: BaselineSummary[]; total: number } {
      const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const where = options.repoId === undefined ? '' : ' WHERE b.repo_id = ?';
      const params = options.repoId === undefined ? [] : [options.repoId];
      const totalRow = statement(`SELECT COUNT(*) AS count FROM baselines b${where}`).get(
        ...params,
      );
      const total = totalRow === undefined ? 0 : requireNumber(totalRow, 'count');
      const rows = statement(
        `SELECT b.*, r.name AS repo_name, r.path AS repo_path
         FROM baselines b JOIN repositories r ON r.id = b.repo_id${where}
         ORDER BY b.created_at DESC, b.id DESC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset);
      return { items: rows.map(mapBaseline), total };
    },

    listBaselineFiles(baselineId, options = {}): BaselineFilePage {
      const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const conditions = ['baseline_id = ?'];
      const params: (string | number)[] = [baselineId];
      if (options.kind !== undefined && options.kind.length > 0) {
        conditions.push('kind = ?');
        params.push(options.kind);
      }
      if (options.query !== undefined && options.query.trim().length > 0) {
        const escaped = options.query
          .trim()
          .replaceAll('\\', '\\\\')
          .replaceAll('%', '\\%')
          .replaceAll('_', '\\_');
        conditions.push("path LIKE ? ESCAPE '\\'");
        params.push(`%${escaped}%`);
      }
      const where = `WHERE ${conditions.join(' AND ')}`;
      const totalRow = statement(`SELECT COUNT(*) AS count FROM baseline_files ${where}`).get(
        ...params,
      );
      const total = totalRow === undefined ? 0 : requireNumber(totalRow, 'count');
      const rows = statement(
        `SELECT path, kind, mode, size, sha256, meta_json FROM baseline_files ${where} ORDER BY path ASC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset);
      const items: BaselineFileSummary[] = rows.map((row) => ({
        path: requireString(row, 'path'),
        kind: requireString(row, 'kind') as FileKind,
        mode: requireString(row, 'mode'),
        size: requireNumber(row, 'size'),
        sha256: requireString(row, 'sha256'),
        meta: parseStoredFileMeta(optionalString(row, 'meta_json')),
      }));
      return { items, total, limit, offset, hasMore: offset + items.length < total };
    },

    createRun(input: CreateRunInput): RunSummary {
      const id = input.id ?? createId('run');
      const createdAt = nowIso(input.now);
      return transaction((emit) => {
        const repoRow = statement('SELECT id FROM repositories WHERE id = ?').get(input.repoId);
        if (repoRow === undefined) {
          throw new StoreError('REPOSITORY_NOT_FOUND', 'Repository not found');
        }
        const baselineRow = statement('SELECT id, repo_id FROM baselines WHERE id = ?').get(
          input.baselineId,
        );
        if (baselineRow === undefined) {
          throw new StoreError('BASELINE_NOT_FOUND', 'Baseline not found');
        }
        if (requireString(baselineRow, 'repo_id') !== input.repoId) {
          throw new StoreError(
            'BASELINE_REPO_MISMATCH',
            'Baseline belongs to a different repository',
          );
        }
        statement(
          `INSERT INTO runs (
            id, repo_id, baseline_id, candidate_ref, candidate_kind, candidate_commit_sha,
            verify_command, verify_timeout_seconds, status, stage, retry_of, attempt, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, 0, ?)`,
        ).run(
          id,
          input.repoId,
          input.baselineId,
          input.candidateRef,
          input.candidateKind,
          input.candidateCommitSha ?? null,
          input.verifyCommand,
          input.verifyTimeoutSeconds,
          input.retryOf ?? null,
          createdAt,
        );
        emit('run.created', { runId: id, repoId: input.repoId, status: 'queued' });
        const row = selectRunSummaryRow(id);
        if (row === undefined) {
          throw new StoreError('INSERT_FAILED', 'Run insert failed');
        }
        return mapRunSummary(row);
      });
    },

    getRun(id: string): RunDetail | null {
      const row = selectRunRow(id);
      return row === undefined ? null : mapRunDetail(row, statement);
    },

    getRunSummary(id: string): RunSummary | null {
      return getRunSummaryInternal(id);
    },

    listRuns(options = {}): { items: RunSummary[]; total: number } {
      const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 25)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const conditions: string[] = [];
      const params: (string | number)[] = [];
      if (options.status !== undefined && options.status.length > 0) {
        conditions.push('u.status = ?');
        params.push(options.status);
      }
      if (options.repoId !== undefined && options.repoId.length > 0) {
        conditions.push('u.repo_id = ?');
        params.push(options.repoId);
      }
      const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
      const totalRow = statement(`SELECT COUNT(*) AS count FROM runs u${where}`).get(...params);
      const total = totalRow === undefined ? 0 : requireNumber(totalRow, 'count');
      const rows = statement(
        `${RUN_SUMMARY_SELECT}${where} ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset);
      return { items: rows.map(mapRunSummary), total };
    },

    claimNextRun(owner, leaseTtlMs, nowMs = Date.now()) {
      return transaction((emit) => {
        const candidate = statement(
          "SELECT id, repo_id FROM runs WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1",
        ).get();
        if (candidate === undefined) {
          return null;
        }
        const runId = requireString(candidate, 'id');
        const repoId = requireString(candidate, 'repo_id');
        const now = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + leaseTtlMs).toISOString();
        const updated = statement(
          `UPDATE runs SET status = 'running', stage = 'prepare', lease_owner = ?,
             lease_token = lease_token + 1, lease_expires_at = ?,
             started_at = COALESCE(started_at, ?), finished_at = NULL,
             error_code = NULL, error_message = NULL, attempt = attempt + 1
           WHERE id = ? AND status = 'queued'`,
        ).run(owner, expiresAt, now, runId);
        if (Number(updated.changes) === 0) {
          return null;
        }
        statement('DELETE FROM run_steps WHERE run_id = ?').run(runId);
        statement('DELETE FROM run_evidence WHERE run_id = ?').run(runId);
        const tokenRow = statement('SELECT lease_token FROM runs WHERE id = ?').get(runId);
        if (tokenRow === undefined) {
          throw new StoreError('CLAIM_FAILED', 'Claimed run disappeared');
        }
        const token = requireNumber(tokenRow, 'lease_token');
        const row = statement(`${RUN_SELECT} WHERE u.id = ?`).get(runId);
        if (row === undefined) {
          throw new StoreError('CLAIM_FAILED', 'Claimed run disappeared');
        }
        const claimed: ClaimedRun = {
          id: runId,
          repoId,
          repoPath: requireString(row, 'repo_path'),
          baselineId: requireString(row, 'baseline_id'),
          baselineCommitSha: requireString(row, 'baseline_commit_sha'),
          candidateRef: requireString(row, 'candidate_ref'),
          candidateKind: toCandidateKind(requireString(row, 'candidate_kind')),
          candidateCommitSha: optionalString(row, 'candidate_commit_sha'),
          verifyCommand: requireString(row, 'verify_command'),
          verifyTimeoutSeconds: requireNumber(row, 'verify_timeout_seconds'),
          attempt: requireNumber(row, 'attempt'),
          retryOf: optionalString(row, 'retry_of'),
        };
        emit('run.updated', { runId, repoId, status: 'running', stage: 'prepare' });
        return { run: claimed, token };
      });
    },

    renewLease(runId, owner, token, expiresAt): boolean {
      const result = statement(
        `UPDATE runs SET lease_expires_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
      ).run(expiresAt, runId, owner, token);
      return Number(result.changes) > 0;
    },

    listRunningRuns(): RunningRunLease[] {
      return statement(
        "SELECT id, repo_id, lease_owner, lease_token, lease_expires_at, cancel_requested FROM runs WHERE status = 'running' ORDER BY created_at ASC",
      )
        .all()
        .map((row) => ({
          id: requireString(row, 'id'),
          repoId: requireString(row, 'repo_id'),
          leaseOwner: optionalString(row, 'lease_owner'),
          leaseToken: requireNumber(row, 'lease_token'),
          leaseExpiresAt: optionalString(row, 'lease_expires_at'),
          cancelRequested: requireBoolean(row, 'cancel_requested'),
        }));
    },

    recoverRuns(options = {}): string[] {
      const nowMs = options.nowMs ?? Date.now();
      const now = new Date(nowMs).toISOString();
      const expectedLeases =
        options.leases === undefined
          ? null
          : new Map(options.leases.map((lease) => [lease.id, lease]));
      const wantedIds =
        expectedLeases !== null
          ? new Set(expectedLeases.keys())
          : options.runIds === undefined
            ? null
            : new Set(options.runIds);
      return transaction((emit) => {
        const rows = statement(
          "SELECT id, repo_id, cancel_requested, lease_owner, lease_token, lease_expires_at FROM runs WHERE status = 'running' ORDER BY created_at ASC",
        ).all();
        const recovered: string[] = [];
        for (const row of rows) {
          const runId = requireString(row, 'id');
          if (wantedIds !== null && !wantedIds.has(runId)) {
            continue;
          }
          if (expectedLeases !== null) {
            const expected = expectedLeases.get(runId);
            if (expected === undefined) {
              continue;
            }
            if (
              optionalString(row, 'lease_owner') !== expected.leaseOwner ||
              requireNumber(row, 'lease_token') !== expected.leaseToken ||
              optionalString(row, 'lease_expires_at') !== expected.leaseExpiresAt
            ) {
              // Another worker reclaimed, renewed, or advanced this run after our snapshot.
              continue;
            }
          }
          if (options.allRunning !== true && wantedIds === null) {
            const expiresAt = optionalString(row, 'lease_expires_at');
            if (expiresAt !== null && expiresAt > now) {
              continue;
            }
          }
          const repoId = requireString(row, 'repo_id');
          const cancelRequested = requireBoolean(row, 'cancel_requested');
          statement('DELETE FROM run_steps WHERE run_id = ?').run(runId);
          statement('DELETE FROM run_evidence WHERE run_id = ?').run(runId);
          if (cancelRequested) {
            statement(
              `UPDATE runs SET status = 'cancelled', stage = 'done', finished_at = ?,
                 lease_owner = NULL, lease_expires_at = NULL, error_code = 'CANCELLED',
                 error_message = 'Run cancelled while executing', verification_status = 'cancelled'
               WHERE id = ?`,
            ).run(now, runId);
            emit('run.finished', { runId, repoId, status: 'cancelled' });
          } else {
            statement(
              `UPDATE runs SET status = 'queued', stage = 'queued', lease_owner = NULL, lease_expires_at = NULL,
                 verification_status = 'pending', verification_exit_code = NULL, verification_duration_ms = NULL,
                 verification_stdout = NULL, verification_stderr = NULL, verification_stdout_truncated = 0,
                 verification_stderr_truncated = 0, verification_timed_out = 0, candidate_digest = NULL,
                 integrity_report_json = NULL, integrity_digest = NULL, integrity_counts_json = NULL,
                 approval_required = NULL, error_code = NULL, error_message = NULL, finished_at = NULL
               WHERE id = ?`,
            ).run(runId);
            emit('run.updated', {
              runId,
              repoId,
              status: 'queued',
              stage: 'queued',
              recovered: true,
            });
          }
          recovered.push(runId);
        }
        return recovered;
      });
    },

    releaseRun(runId, owner, token, nowMs = Date.now()): boolean {
      return transaction((emit) => {
        const row = statement(
          "SELECT repo_id, cancel_requested FROM runs WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?",
        ).get(runId, owner, token);
        if (row === undefined) {
          return false;
        }
        const repoId = requireString(row, 'repo_id');
        clearDerivedRunFields(runId);
        if (requireBoolean(row, 'cancel_requested')) {
          statement(
            `UPDATE runs SET status = 'cancelled', stage = 'done', finished_at = ?,
               verification_status = 'cancelled', error_code = 'CANCELLED',
               error_message = 'Run cancelled while executing'
             WHERE id = ?`,
          ).run(new Date(nowMs).toISOString(), runId);
          emit('run.finished', { runId, repoId, status: 'cancelled' });
          return true;
        }
        emit('run.updated', {
          runId,
          repoId,
          status: 'queued',
          stage: 'queued',
          recovered: true,
        });
        return true;
      });
    },

    startRunStep(runId, owner, token, step, nowMs = Date.now()): boolean {
      const now = new Date(nowMs).toISOString();
      return transaction((emit) => {
        const updated = statement(
          `UPDATE runs SET stage = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
        ).run(step, runId, owner, token);
        if (Number(updated.changes) === 0) {
          return false;
        }
        const row = statement('SELECT attempt, repo_id FROM runs WHERE id = ?').get(runId);
        if (row === undefined) {
          return false;
        }
        statement(
          `INSERT INTO run_steps (run_id, step, status, attempt, started_at, finished_at, detail_json)
           VALUES (?, ?, 'started', ?, ?, NULL, NULL)
           ON CONFLICT(run_id, step) DO UPDATE SET
             status = 'started', attempt = excluded.attempt, started_at = excluded.started_at,
             finished_at = NULL, detail_json = NULL`,
        ).run(runId, step, requireNumber(row, 'attempt'), now);
        emit('run.updated', {
          runId,
          repoId: requireString(row, 'repo_id'),
          status: 'running',
          stage: step,
        });
        return true;
      });
    },

    completeRunStep(runId, owner, token, step, detail, nowMs = Date.now()): boolean {
      const now = new Date(nowMs).toISOString();
      const result = statement(
        `UPDATE run_steps SET status = 'completed', finished_at = ?, detail_json = ?
         WHERE run_id = ? AND step = ?
           AND EXISTS (
             SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?
           )`,
      ).run(
        now,
        detail === undefined ? null : JSON.stringify(detail),
        runId,
        step,
        runId,
        owner,
        token,
      );
      return Number(result.changes) > 0;
    },

    failRunStep(runId, owner, token, step, detail, nowMs = Date.now()): boolean {
      const now = new Date(nowMs).toISOString();
      const result = statement(
        `UPDATE run_steps SET status = 'failed', finished_at = ?, detail_json = ?
         WHERE run_id = ? AND step = ?
           AND EXISTS (
             SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?
           )`,
      ).run(
        now,
        detail === undefined ? null : JSON.stringify(detail),
        runId,
        step,
        runId,
        owner,
        token,
      );
      return Number(result.changes) > 0;
    },

    recordCandidateSnapshot(runId, owner, token, snapshot): boolean {
      const result = statement(
        `UPDATE runs SET candidate_commit_sha = ?, candidate_digest = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
      ).run(snapshot.candidateCommitSha, snapshot.candidateDigest, runId, owner, token);
      return Number(result.changes) > 0;
    },

    recordIntegrity(runId, owner, token, report): boolean {
      return transaction((emit) => {
        const result = statement(
          `UPDATE runs SET integrity_report_json = ?, integrity_digest = ?,
             integrity_counts_json = ?, approval_required = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
        ).run(
          JSON.stringify(report),
          report.digest,
          JSON.stringify(report.counts),
          report.approvalRequired ? 1 : 0,
          runId,
          owner,
          token,
        );
        if (Number(result.changes) === 0) {
          return false;
        }
        const row = statement('SELECT repo_id FROM runs WHERE id = ?').get(runId);
        if (row !== undefined) {
          emit('run.updated', {
            runId,
            repoId: requireString(row, 'repo_id'),
            status: 'running',
            stage: 'integrity',
          });
        }
        return true;
      });
    },

    recordVerification(runId, owner, token, result): boolean {
      const updated = statement(
        `UPDATE runs SET verification_status = ?, verification_exit_code = ?, verification_duration_ms = ?,
           verification_stdout = ?, verification_stderr = ?, verification_stdout_truncated = ?,
           verification_stderr_truncated = ?, verification_timed_out = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
      ).run(
        result.status,
        result.exitCode,
        result.durationMs,
        result.stdout,
        result.stderr,
        result.stdoutTruncated ? 1 : 0,
        result.stderrTruncated ? 1 : 0,
        result.timedOut ? 1 : 0,
        runId,
        owner,
        token,
      );
      return Number(updated.changes) > 0;
    },

    finishRun(runId, owner, token, input): RunSummary | null {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs).toISOString();
      return transaction((emit) => {
        const existing = statement(
          "SELECT repo_id, approval_required, verification_status, cancel_requested FROM runs WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?",
        ).get(runId, owner, token);
        if (existing === undefined) {
          return null;
        }
        const cancelRequested = requireBoolean(existing, 'cancel_requested');
        const forcedCancel = cancelRequested && input.status !== 'cancelled';
        const effectiveStatus = cancelRequested ? 'cancelled' : input.status;
        const effectiveVerificationStatus = forcedCancel
          ? 'cancelled'
          : (input.verificationStatus ?? (cancelRequested ? 'cancelled' : null));
        const effectiveErrorCode = forcedCancel
          ? 'CANCELLED'
          : (input.errorCode ?? (cancelRequested ? 'CANCELLED' : null));
        const effectiveErrorMessage = forcedCancel
          ? 'Run cancelled while executing'
          : (input.errorMessage ?? (cancelRequested ? 'Run cancelled while executing' : null));
        statement(
          `UPDATE runs SET status = ?, stage = 'done', finished_at = ?,
             verification_status = COALESCE(?, verification_status),
             error_code = ?, error_message = ?, lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
        ).run(
          effectiveStatus,
          now,
          effectiveVerificationStatus,
          effectiveErrorCode,
          effectiveErrorMessage,
          runId,
          owner,
          token,
        );
        statement(
          `UPDATE run_steps SET status = 'completed', finished_at = ?
           WHERE run_id = ? AND step = 'finalize' AND status = 'started'`,
        ).run(now, runId);
        const insertEvidence = statement(
          'INSERT INTO run_evidence (run_id, kind, label, payload_json, digest, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (const item of input.evidence) {
          const payloadJson = JSON.stringify(item.payload);
          insertEvidence.run(
            runId,
            item.kind,
            item.label,
            payloadJson,
            createJsonDigest(payloadJson),
            now,
          );
        }
        if (forcedCancel) {
          const payloadJson = JSON.stringify({
            reason: 'Run cancelled while executing',
            recordedAt: now,
          });
          insertEvidence.run(
            runId,
            'cancellation',
            'Run cancelled',
            payloadJson,
            createJsonDigest(payloadJson),
            now,
          );
        }
        emit('run.finished', {
          runId,
          repoId: requireString(existing, 'repo_id'),
          status: effectiveStatus,
          verificationStatus:
            effectiveVerificationStatus ?? requireString(existing, 'verification_status'),
          approvalRequired: optionalBoolean(existing, 'approval_required'),
        });
        const row = selectRunSummaryRow(runId);
        return row === undefined ? null : mapRunSummary(row);
      });
    },

    getCancelRequested(runId: string): boolean {
      const row = statement('SELECT cancel_requested FROM runs WHERE id = ?').get(runId);
      return row === undefined ? false : requireBoolean(row, 'cancel_requested');
    },

    requestCancel(runId, nowMs = Date.now()): CancelResult {
      const now = new Date(nowMs).toISOString();
      return transaction((emit) => {
        const row = statement(
          'SELECT status, repo_id, cancel_requested FROM runs WHERE id = ?',
        ).get(runId);
        if (row === undefined) {
          return { outcome: 'not_found' };
        }
        const status = toRunStatus(requireString(row, 'status'));
        const repoId = requireString(row, 'repo_id');
        if (status === 'queued') {
          statement(
            `UPDATE runs SET status = 'cancelled', stage = 'done', finished_at = ?,
               error_code = 'CANCELLED', error_message = 'Cancelled before execution',
               verification_status = 'cancelled'
             WHERE id = ? AND status = 'queued'`,
          ).run(now, runId);
          emit('run.finished', { runId, repoId, status: 'cancelled' });
          const summary = getRunSummaryInternal(runId);
          if (summary === null) {
            return { outcome: 'not_found' };
          }
          return { outcome: 'cancelled', run: summary };
        }
        if (status === 'running') {
          if (!requireBoolean(row, 'cancel_requested')) {
            statement('UPDATE runs SET cancel_requested = 1 WHERE id = ?').run(runId);
            emit('run.cancel_requested', { runId, repoId, status: 'running' });
          }
          const summary = getRunSummaryInternal(runId);
          if (summary === null) {
            return { outcome: 'not_found' };
          }
          return { outcome: 'requested', run: summary };
        }
        const summary = getRunSummaryInternal(runId);
        if (summary === null) {
          return { outcome: 'not_found' };
        }
        return { outcome: 'not_cancellable', run: summary };
      });
    },

    decideRun(input): DecisionResult {
      const timestamp = nowIso(input.now);
      return transaction((emit) => {
        const row = statement(
          'SELECT status, repo_id, approval_required, verification_status, candidate_digest, integrity_digest, integrity_counts_json FROM runs WHERE id = ?',
        ).get(input.runId);
        if (row === undefined) {
          return { ok: false, code: 'NOT_FOUND' };
        }
        const status = toRunStatus(requireString(row, 'status'));
        if (status !== 'passed' && status !== 'needs_review') {
          return { ok: false, code: 'NOT_REVIEWABLE' };
        }
        if (requireString(row, 'verification_status') !== 'passed') {
          return { ok: false, code: 'VERIFICATION_NOT_PASSED' };
        }
        const counts = parseIntegrityCountsJson(optionalString(row, 'integrity_counts_json'));
        const hasFindings =
          counts !== null &&
          counts.critical + counts.high + counts.medium + counts.low + counts.info > 0;
        if (
          input.decision === 'approved' &&
          (optionalBoolean(row, 'approval_required') === true ||
            status === 'needs_review' ||
            hasFindings) &&
          input.note.trim().length === 0
        ) {
          return { ok: false, code: 'NOTE_REQUIRED' };
        }
        const nextStatus: RunStatus = input.decision === 'approved' ? 'approved' : 'rejected';
        statement(`UPDATE runs SET status = ?, approved_at = ?, rejected_at = ? WHERE id = ?`).run(
          nextStatus,
          input.decision === 'approved' ? timestamp : null,
          input.decision === 'rejected' ? timestamp : null,
          input.runId,
        );
        statement(
          `INSERT INTO run_approvals (run_id, decision, reviewer, note, candidate_digest, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          input.runId,
          input.decision,
          input.reviewer,
          input.note,
          optionalString(row, 'candidate_digest'),
          timestamp,
        );
        const payload = {
          decision: input.decision,
          reviewer: input.reviewer,
          note: input.note,
          candidateDigest: optionalString(row, 'candidate_digest'),
          integrityDigest: optionalString(row, 'integrity_digest'),
          timestamp,
        };
        const payloadJson = JSON.stringify(payload);
        statement(
          'INSERT INTO run_evidence (run_id, kind, label, payload_json, digest, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          input.runId,
          'approval',
          input.decision === 'approved' ? 'Human approval recorded' : 'Human rejection recorded',
          payloadJson,
          createJsonDigest(payloadJson),
          timestamp,
        );
        emit('run.decided', {
          runId: input.runId,
          repoId: requireString(row, 'repo_id'),
          decision: input.decision,
          status: nextStatus,
        });
        const summary = getRunSummaryInternal(input.runId);
        if (summary === null) {
          return { ok: false, code: 'NOT_FOUND' };
        }
        return { ok: true, run: summary };
      });
    },

    retryRun(runId, now?: string): RetryResult {
      const createdAt = nowIso(now);
      return transaction((emit) => {
        const row = statement(`${RUN_SELECT} WHERE u.id = ?`).get(runId);
        if (row === undefined) {
          return { ok: false, code: 'NOT_FOUND' };
        }
        const status = toRunStatus(requireString(row, 'status'));
        if (status !== 'failed' && status !== 'cancelled' && status !== 'rejected') {
          return { ok: false, code: 'NOT_RETRYABLE' };
        }
        const newId = createId('run');
        statement(
          `INSERT INTO runs (
            id, repo_id, baseline_id, candidate_ref, candidate_kind, candidate_commit_sha,
            verify_command, verify_timeout_seconds, status, stage, retry_of, attempt, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, 0, ?)`,
        ).run(
          newId,
          requireString(row, 'repo_id'),
          requireString(row, 'baseline_id'),
          requireString(row, 'candidate_ref'),
          requireString(row, 'candidate_kind'),
          optionalString(row, 'candidate_commit_sha'),
          requireString(row, 'verify_command'),
          requireNumber(row, 'verify_timeout_seconds'),
          runId,
          createdAt,
        );
        emit('run.created', {
          runId: newId,
          repoId: requireString(row, 'repo_id'),
          status: 'queued',
          retryOf: runId,
        });
        const summary = getRunSummaryInternal(newId);
        if (summary === null) {
          return { ok: false, code: 'NOT_FOUND' };
        }
        return { ok: true, run: summary };
      });
    },

    beginPromotion(runId, now?: string): BeginPromotionResult {
      const timestamp = nowIso(now);
      return transaction((emit) => {
        const row = statement(
          'SELECT status, verification_status, promoted_at, repo_id FROM runs WHERE id = ?',
        ).get(runId);
        if (row === undefined) {
          return { ok: false, code: 'NOT_FOUND' };
        }
        if (toRunStatus(requireString(row, 'status')) !== 'approved') {
          return { ok: false, code: 'NOT_APPROVED' };
        }
        if (requireString(row, 'verification_status') !== 'passed') {
          return { ok: false, code: 'VERIFICATION_NOT_PASSED' };
        }
        if (optionalString(row, 'promoted_at') !== null) {
          return { ok: true, alreadyPromoted: true, outbox: null };
        }
        const key = `draft-bundle:${runId}`;
        const existing = statement('SELECT * FROM outbox WHERE idempotency_key = ?').get(key);
        if (existing !== undefined) {
          return { ok: true, alreadyPromoted: false, outbox: mapOutbox(existing) };
        }
        const insert = statement(
          `INSERT INTO outbox (idempotency_key, effect_type, run_id, status, attempts, created_at)
           VALUES (?, 'write_draft_bundle', ?, 'pending', 0, ?)`,
        ).run(key, runId, timestamp);
        emit('run.promotion_queued', {
          runId,
          repoId: requireString(row, 'repo_id'),
          outboxId: Number(insert.lastInsertRowid),
        });
        const outboxRow = statement('SELECT * FROM outbox WHERE id = ?').get(
          Number(insert.lastInsertRowid),
        );
        if (outboxRow === undefined) {
          throw new StoreError('INSERT_FAILED', 'Outbox insert failed');
        }
        return { ok: true, alreadyPromoted: false, outbox: mapOutbox(outboxRow) };
      });
    },

    claimPromotion(
      outboxId: number,
      owner: string,
      leaseTtlMs: number,
      nowMs = Date.now(),
    ): PromotionClaim {
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + Math.max(1000, leaseTtlMs)).toISOString();
      return transaction(() => {
        const row = statement(
          'SELECT run_id, status, lease_owner, lease_expires_at FROM outbox WHERE id = ?',
        ).get(outboxId);
        if (row === undefined) {
          return { claimed: false, status: 'missing', runId: null };
        }
        const runId = requireString(row, 'run_id');
        const statusValue = requireString(row, 'status');
        const status =
          statusValue === 'applied'
            ? 'applied'
            : statusValue === 'failed'
              ? 'failed'
              : statusValue === 'processing'
                ? 'processing'
                : 'pending';
        if (status === 'applied') {
          return { claimed: false, status, runId };
        }
        const leaseOwner = optionalString(row, 'lease_owner');
        const leaseExpiresAt = optionalString(row, 'lease_expires_at');
        if (
          status === 'processing' &&
          leaseOwner !== null &&
          leaseExpiresAt !== null &&
          leaseExpiresAt > now
        ) {
          return { claimed: false, status, runId };
        }
        const updated = statement(
          `UPDATE outbox SET status = 'processing', lease_owner = ?, lease_expires_at = ?
           WHERE id = ? AND status != 'applied'`,
        ).run(owner, expiresAt, outboxId);
        if (Number(updated.changes) === 0) {
          return { claimed: false, status: 'applied', runId };
        }
        return { claimed: true, status: 'processing', runId };
      });
    },

    renewPromotionLease(outboxId: number, owner: string, expiresAt: string): boolean {
      const result = statement(
        `UPDATE outbox SET lease_expires_at = ?
         WHERE id = ? AND status = 'processing' AND lease_owner = ?`,
      ).run(expiresAt, outboxId, owner);
      return Number(result.changes) > 0;
    },

    releasePromotionLease(
      outboxId: number,
      expectedOwner: string | null,
      expectedExpiresAt: string | null,
    ): boolean {
      const result = statement(
        `UPDATE outbox SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'processing' AND lease_owner IS ? AND lease_expires_at IS ?`,
      ).run(outboxId, expectedOwner, expectedExpiresAt);
      return Number(result.changes) > 0;
    },

    completePromotion(
      runId,
      outboxId,
      artifacts,
      result,
      nowMs = Date.now(),
      leaseOwner?: string,
    ): RunSummary | null {
      const now = new Date(nowMs).toISOString();
      return transaction((emit) => {
        const outboxRow = statement(
          'SELECT id, run_id, effect_type, status, lease_owner FROM outbox WHERE id = ?',
        ).get(outboxId);
        if (outboxRow === undefined || requireString(outboxRow, 'run_id') !== runId) {
          return null;
        }
        if (leaseOwner !== undefined && optionalString(outboxRow, 'lease_owner') !== leaseOwner) {
          return null;
        }
        if (requireString(outboxRow, 'status') === 'applied') {
          return getRunSummaryInternal(runId);
        }
        const runRow = statement(
          'SELECT repo_id, status, verification_status FROM runs WHERE id = ?',
        ).get(runId);
        if (runRow === undefined) {
          return null;
        }
        if (toRunStatus(requireString(runRow, 'status')) !== 'approved') {
          return null;
        }
        const updateSql =
          leaseOwner === undefined
            ? `UPDATE outbox SET status = 'applied', attempts = attempts + 1, result_json = ?,
                 last_error = NULL, applied_at = ?, lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND status != 'applied'`
            : `UPDATE outbox SET status = 'applied', attempts = attempts + 1, result_json = ?,
                 last_error = NULL, applied_at = ?, lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND status != 'applied' AND lease_owner = ?`;
        const updated =
          leaseOwner === undefined
            ? statement(updateSql).run(JSON.stringify(result), now, outboxId)
            : statement(updateSql).run(JSON.stringify(result), now, outboxId, leaseOwner);
        if (Number(updated.changes) === 0) {
          return null;
        }
        for (const artifact of artifacts) {
          statement(
            `INSERT INTO artifacts (run_id, kind, filename, path, bytes, sha256, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(run_id, kind) DO UPDATE SET
               filename = excluded.filename, path = excluded.path, bytes = excluded.bytes,
               sha256 = excluded.sha256, created_at = excluded.created_at`,
          ).run(
            runId,
            artifact.kind,
            artifact.filename,
            artifact.path,
            artifact.bytes,
            artifact.sha256,
            now,
          );
        }
        statement('UPDATE runs SET promoted_at = ? WHERE id = ?').run(now, runId);
        const payload = {
          outboxId,
          idempotencyKey: `draft-bundle:${runId}`,
          artifacts: artifacts.map((artifact) => ({
            kind: artifact.kind,
            filename: artifact.filename,
            bytes: artifact.bytes,
            sha256: artifact.sha256,
          })),
          result,
          promotedAt: now,
        };
        const payloadJson = JSON.stringify(payload);
        statement(
          'INSERT INTO run_evidence (run_id, kind, label, payload_json, digest, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          runId,
          'draft_bundle',
          'Draft pull request bundle generated',
          payloadJson,
          createJsonDigest(payloadJson),
          now,
        );
        emit('run.promoted', { runId, repoId: requireString(runRow, 'repo_id'), promotedAt: now });
        return getRunSummaryInternal(runId);
      });
    },

    failPromotion(outboxId, errorMessage, _nowMs = Date.now(), leaseOwner?: string): void {
      transaction((emit) => {
        const row = statement('SELECT run_id, status, lease_owner FROM outbox WHERE id = ?').get(
          outboxId,
        );
        if (row === undefined || requireString(row, 'status') === 'applied') {
          return;
        }
        if (leaseOwner !== undefined && optionalString(row, 'lease_owner') !== leaseOwner) {
          return;
        }
        const updateSql =
          leaseOwner === undefined
            ? `UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ?,
                 lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status != 'applied'`
            : `UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ?,
                 lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND status != 'applied' AND lease_owner = ?`;
        const updated =
          leaseOwner === undefined
            ? statement(updateSql).run(errorMessage.slice(0, 500), outboxId)
            : statement(updateSql).run(errorMessage.slice(0, 500), outboxId, leaseOwner);
        if (Number(updated.changes) === 0) {
          return;
        }
        emit('run.promotion_failed', { runId: requireString(row, 'run_id'), outboxId });
      });
    },

    listOutbox(): OutboxRecord[] {
      return statement('SELECT * FROM outbox ORDER BY id ASC').all().map(mapOutbox);
    },

    getArtifactFile(runId: string, kind: ArtifactKind): ArtifactFile | null {
      const row = statement(
        'SELECT kind, filename, path, bytes, sha256, created_at FROM artifacts WHERE run_id = ? AND kind = ?',
      ).get(runId, kind);
      if (row === undefined) {
        return null;
      }
      return {
        kind: toArtifactKind(requireString(row, 'kind')),
        filename: requireString(row, 'filename'),
        path: requireString(row, 'path'),
        bytes: requireNumber(row, 'bytes'),
        sha256: requireString(row, 'sha256'),
        createdAt: requireString(row, 'created_at'),
      };
    },

    dashboardStats(): DashboardStats {
      const statusRows = statement(
        'SELECT status, COUNT(*) AS count FROM runs GROUP BY status',
      ).all();
      const statusCounts: Record<RunStatus, number> = {
        queued: 0,
        running: 0,
        passed: 0,
        needs_review: 0,
        failed: 0,
        cancelled: 0,
        approved: 0,
        rejected: 0,
      };
      for (const row of statusRows) {
        const status = toRunStatus(requireString(row, 'status'));
        statusCounts[status] = requireNumber(row, 'count');
      }
      const count = (sql: string): number => {
        const row = statement(sql).get();
        return row === undefined ? 0 : requireNumber(row, 'count');
      };
      return {
        repositories: count('SELECT COUNT(*) AS count FROM repositories'),
        baselines: count('SELECT COUNT(*) AS count FROM baselines'),
        runs: count('SELECT COUNT(*) AS count FROM runs'),
        activeRuns: statusCounts.queued + statusCounts.running,
        awaitingDecision: statusCounts.passed + statusCounts.needs_review,
        approvedRuns: statusCounts.approved,
        failedRuns: statusCounts.failed,
        statusCounts,
      };
    },
  };
}

function asPayload(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = entry;
    }
    return result;
  }
  return {};
}
