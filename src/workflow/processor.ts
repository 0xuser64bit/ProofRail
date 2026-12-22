import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { analyzeIntegrity, type IntegrityReport } from '../domain/integrity.ts';
import { GitError, resolveCommit } from '../domain/git.ts';
import {
  copyWorkingTree,
  listWorkingTreeCandidatePaths,
  materializeGitTree,
  scanWorkspaceManifest,
  type Manifest,
} from '../domain/manifest.ts';
import { StoreError } from '../storage/store.ts';
import type {
  ClaimedRun,
  EvidenceInput,
  FinishRunInput,
  ProofrailStore,
  RunStatus,
  RunStepName,
  RunSummary,
  StoreEvent,
  VerificationResultInput,
} from '../storage/store.ts';
import type { SandboxAvailability } from '../verification/sandbox.ts';
import {
  createVerificationBaseDir,
  runVerification,
  type VerificationRequest,
  type VerificationResult,
} from '../verification/runner.ts';

export interface ProcessorOptions {
  readonly store: ProofrailStore;
  readonly logger: Logger;
  readonly ownerId?: string;
  readonly concurrency?: number;
  readonly leaseTtlMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly recoverAllRunning?: boolean;
  readonly sandbox?: SandboxAvailability;
  readonly maxOutputBytes?: number;
  readonly verify?: (request: VerificationRequest) => Promise<VerificationResult>;
}

export interface RunProcessor {
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  awaitRunTerminal(runId: string, timeoutMs?: number): Promise<RunSummary>;
}

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set([
  'passed',
  'needs_review',
  'failed',
  'cancelled',
  'approved',
  'rejected',
]);

class RunExecutionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RunExecutionError';
    this.code = code;
  }
}

function classifyError(error: unknown): { code: string; message: string } {
  if (error instanceof RunExecutionError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof StoreError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof GitError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    return { code: 'INTERNAL_ERROR', message: error.message.slice(0, 500) };
  }
  return { code: 'INTERNAL_ERROR', message: 'Unexpected execution error' };
}

function baselineEvidence(
  baseline: {
    readonly id: string;
    readonly ref: string;
    readonly commitSha: string;
    readonly createdAt: string;
  },
  manifest: Manifest,
): EvidenceInput {
  return {
    kind: 'baseline',
    label: 'Trusted baseline',
    payload: {
      baselineId: baseline.id,
      ref: baseline.ref,
      commitSha: baseline.commitSha,
      manifestDigest: manifest.digest,
      fileCount: manifest.fileCount,
      testFileCount: manifest.testFileCount,
      protectedFileCount: manifest.protectedFileCount,
      createdAt: baseline.createdAt,
    },
  };
}

function candidateEvidence(
  run: ClaimedRun,
  manifest: Manifest,
  candidateCommitSha: string | null,
  workingTreeHead: string | null,
): EvidenceInput {
  return {
    kind: 'candidate',
    label: 'Candidate snapshot',
    payload: {
      kind: run.candidateKind,
      ref: run.candidateRef,
      commitSha: candidateCommitSha,
      workingTreeHead,
      manifestDigest: manifest.digest,
      fileCount: manifest.fileCount,
      testFileCount: manifest.testFileCount,
      protectedFileCount: manifest.protectedFileCount,
    },
  };
}

function integrityEvidence(report: IntegrityReport): EvidenceInput {
  return {
    kind: 'integrity',
    label: 'Deterministic test-integrity analysis',
    payload: {
      policyVersion: report.policyVersion,
      reportDigest: report.digest,
      baselineDigest: report.baselineDigest,
      candidateDigest: report.candidateDigest,
      counts: report.counts,
      approvalRequired: report.approvalRequired,
      autoPassed: report.autoPassed,
      stats: report.stats,
    },
  };
}

function verificationEvidence(run: ClaimedRun, result: VerificationResult): EvidenceInput {
  return {
    kind: 'verification',
    label: 'Independent verification result',
    payload: {
      command: run.verifyCommand,
      timeoutSeconds: run.verifyTimeoutSeconds,
      status: result.status,
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      sandbox: result.sandbox,
      toolVersions: result.toolVersions,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
    },
  };
}

export function createProcessor(options: ProcessorOptions): RunProcessor {
  const { store, logger } = options;
  const ownerId =
    options.ownerId ?? `proofrail:${String(process.pid)}:${randomBytes(4).toString('hex')}`;
  const concurrency = Math.max(1, Math.min(8, Math.trunc(options.concurrency ?? 2)));
  const leaseTtlMs = Math.max(1000, Math.trunc(options.leaseTtlMs ?? 15_000));
  const heartbeatIntervalMs = Math.max(
    100,
    Math.min(leaseTtlMs - 1, Math.trunc(options.heartbeatIntervalMs ?? Math.floor(leaseTtlMs / 4))),
  );
  const pollIntervalMs = Math.max(50, Math.trunc(options.pollIntervalMs ?? 250));
  const recoverAllRunning = options.recoverAllRunning ?? false;
  const verifyImplementation =
    options.verify ??
    ((request: VerificationRequest) =>
      runVerification(request, {
        ...(options.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      }));

  const active = new Map<string, Promise<void>>();
  const activeControllers = new Map<string, AbortController>();
  let started = false;
  let stopping = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let ticking = false;
  let lastRecoverySweep = 0;

  function parseOwnerPid(owner: string): number | null {
    const match = /^proofrail:(\d+):[0-9a-f]+$/.exec(owner);
    if (match === null) {
      return null;
    }
    const pid = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  }

  function isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'EPERM'
      ) {
        return true;
      }
      return false;
    }
  }

  function recoverUnhealthyRuns(forceAll: boolean): string[] {
    if (forceAll) {
      return store.recoverRuns({ allRunning: true });
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deadLeases: {
      id: string;
      leaseOwner: string | null;
      leaseToken: number;
      leaseExpiresAt: string | null;
    }[] = [];
    for (const run of store.listRunningRuns()) {
      if (run.leaseOwner === ownerId) {
        continue;
      }
      const snapshot = {
        id: run.id,
        leaseOwner: run.leaseOwner,
        leaseToken: run.leaseToken,
        leaseExpiresAt: run.leaseExpiresAt,
      };
      if (run.leaseOwner === null || run.leaseExpiresAt === null || run.leaseExpiresAt <= nowIso) {
        deadLeases.push(snapshot);
        continue;
      }
      const pid = parseOwnerPid(run.leaseOwner);
      if (pid === null) {
        deadLeases.push(snapshot);
        continue;
      }
      if (pid !== process.pid && !isProcessAlive(pid)) {
        deadLeases.push(snapshot);
      }
    }
    return deadLeases.length === 0 ? [] : store.recoverRuns({ leases: deadLeases, nowMs });
  }

  async function executeRun(run: ClaimedRun, token: number): Promise<void> {
    const controller = new AbortController();
    activeControllers.set(run.id, controller);
    const state: { fenced: boolean; currentStep: RunStepName | null } = {
      fenced: false,
      currentStep: null,
    };
    let baseDir: string | null = null;
    const evidence: EvidenceInput[] = [];

    const unsubscribeCancel = store.onEvent((event: StoreEvent) => {
      if (event.type === 'run.cancel_requested' && event.payload['runId'] === run.id) {
        controller.abort();
      }
    });
    const heartbeat = setInterval(() => {
      try {
        const renewed = store.renewLease(
          run.id,
          ownerId,
          token,
          new Date(Date.now() + leaseTtlMs).toISOString(),
        );
        if (!renewed) {
          state.fenced = true;
          controller.abort();
        }
      } catch (error) {
        state.fenced = true;
        controller.abort();
        logger.error(
          { event: 'run.heartbeat_failed', runId: run.id, err: error },
          'Lease heartbeat failed; abandoning run for recovery',
        );
      }
    }, heartbeatIntervalMs);
    heartbeat.unref();

    const startStep = (step: RunStepName): boolean => {
      if (state.fenced) {
        return false;
      }
      const began = store.startRunStep(run.id, ownerId, token, step);
      if (!began) {
        state.fenced = true;
        return false;
      }
      state.currentStep = step;
      return true;
    };

    const completeStep = (step: RunStepName, detail?: unknown): boolean => {
      const completed = store.completeRunStep(run.id, ownerId, token, step, detail);
      if (!completed) {
        state.fenced = true;
        return false;
      }
      return true;
    };

    const releaseIfStopping = (): boolean => {
      if (!stopping) {
        return false;
      }
      if (!state.fenced) {
        store.releaseRun(run.id, ownerId, token);
      }
      return true;
    };

    const finishCancelled = (reason: string): void => {
      if (state.fenced) {
        return;
      }
      if (state.currentStep !== null) {
        store.failRunStep(run.id, ownerId, token, state.currentStep, { cancelled: true, reason });
      }
      const finished = store.finishRun(run.id, ownerId, token, {
        status: 'cancelled',
        verificationStatus: 'cancelled',
        errorCode: 'CANCELLED',
        errorMessage: reason,
        evidence: [
          ...evidence,
          {
            kind: 'cancellation',
            label: 'Run cancelled',
            payload: { reason, cancelledAt: new Date().toISOString() },
          },
        ],
      });
      if (finished === null) {
        state.fenced = true;
      } else {
        logger.info(
          { event: 'run.finished', runId: run.id, status: finished.status },
          'Run cancelled',
        );
      }
    };

    const interrupt = (): boolean => {
      if (state.fenced || releaseIfStopping()) {
        return true;
      }
      if (store.getCancelRequested(run.id)) {
        finishCancelled('Run cancelled while executing');
        return true;
      }
      return false;
    };

    try {
      if (!startStep('prepare')) {
        return;
      }
      if (interrupt()) {
        return;
      }

      const baseline = store.getBaseline(run.baselineId);
      if (baseline === null) {
        throw new RunExecutionError('BASELINE_NOT_FOUND', 'Trusted baseline no longer exists');
      }
      const baselineManifest = store.getBaselineManifest(run.baselineId);
      evidence.push(baselineEvidence(baseline, baselineManifest));

      baseDir = await createVerificationBaseDir();
      const workspaceDir = join(baseDir, 'workspace');
      let candidateManifest: Manifest;
      let candidateCommitSha = run.candidateCommitSha;
      let workingTreeHead: string | null = null;

      if (run.candidateKind === 'ref') {
        const commit =
          run.candidateCommitSha ?? (await resolveCommit(run.repoPath, run.candidateRef));
        candidateCommitSha = commit;
        const paths = await materializeGitTree(run.repoPath, commit, workspaceDir, {
          signal: controller.signal,
        });
        candidateManifest = await scanWorkspaceManifest(workspaceDir, paths, {
          signal: controller.signal,
        });
      } else {
        const paths = await listWorkingTreeCandidatePaths(run.repoPath);
        await copyWorkingTree(run.repoPath, workspaceDir, paths, {
          signal: controller.signal,
        });
        candidateManifest = await scanWorkspaceManifest(workspaceDir, paths, {
          signal: controller.signal,
        });
        try {
          workingTreeHead = await resolveCommit(run.repoPath, 'HEAD');
        } catch {
          workingTreeHead = null;
        }
      }

      if (interrupt()) {
        return;
      }
      if (
        !store.recordCandidateSnapshot(run.id, ownerId, token, {
          candidateCommitSha,
          candidateDigest: candidateManifest.digest,
        })
      ) {
        state.fenced = true;
        return;
      }
      evidence.push(candidateEvidence(run, candidateManifest, candidateCommitSha, workingTreeHead));
      if (
        !completeStep('prepare', {
          candidateDigest: candidateManifest.digest,
          candidateCommitSha,
          fileCount: candidateManifest.fileCount,
        })
      ) {
        return;
      }

      if (interrupt()) {
        return;
      }
      if (!startStep('integrity')) {
        return;
      }
      const report = analyzeIntegrity({ baseline: baselineManifest, candidate: candidateManifest });
      evidence.push(integrityEvidence(report));
      if (!store.recordIntegrity(run.id, ownerId, token, report)) {
        state.fenced = true;
        return;
      }
      if (
        !completeStep('integrity', {
          digest: report.digest,
          counts: report.counts,
          approvalRequired: report.approvalRequired,
        })
      ) {
        return;
      }

      if (interrupt()) {
        return;
      }
      if (!startStep('verify')) {
        return;
      }
      const verification = await verifyImplementation({
        command: run.verifyCommand,
        workspaceDir,
        baseDir,
        timeoutSeconds: run.verifyTimeoutSeconds,
        signal: controller.signal,
      });
      if (state.fenced) {
        return;
      }
      if (releaseIfStopping()) {
        return;
      }

      const cancelRequested = store.getCancelRequested(run.id) || verification.cancelled;
      const verificationInput: VerificationResultInput = {
        status: verification.status,
        exitCode: verification.exitCode,
        durationMs: verification.durationMs,
        stdout: verification.stdout,
        stderr: verification.stderr,
        stdoutTruncated: verification.stdoutTruncated,
        stderrTruncated: verification.stderrTruncated,
        timedOut: verification.timedOut,
      };
      if (!store.recordVerification(run.id, ownerId, token, verificationInput)) {
        state.fenced = true;
        return;
      }
      evidence.push(verificationEvidence(run, verification));
      const verificationDetail = {
        status: verification.status,
        exitCode: verification.exitCode,
        durationMs: verification.durationMs,
        timedOut: verification.timedOut,
        cancelled: verification.cancelled,
        stdoutTruncated: verification.stdoutTruncated,
        stderrTruncated: verification.stderrTruncated,
        sandbox: verification.sandbox,
      };

      if (cancelRequested) {
        store.failRunStep(run.id, ownerId, token, 'verify', verificationDetail);
        const finished = store.finishRun(run.id, ownerId, token, {
          status: 'cancelled',
          verificationStatus: 'cancelled',
          errorCode: 'CANCELLED',
          errorMessage: 'Run cancelled while executing',
          evidence: [
            ...evidence,
            {
              kind: 'cancellation',
              label: 'Run cancelled',
              payload: {
                reason: 'Run cancelled while executing',
                cancelledAt: new Date().toISOString(),
              },
            },
          ],
        });
        if (finished === null) {
          state.fenced = true;
        } else {
          logger.info(
            { event: 'run.finished', runId: run.id, status: finished.status },
            'Run cancelled',
          );
        }
        return;
      }

      if (!completeStep('verify', verificationDetail)) {
        return;
      }
      if (interrupt()) {
        return;
      }
      if (!startStep('finalize')) {
        return;
      }

      let input: FinishRunInput;
      if (verification.status === 'passed') {
        input = {
          status: report.approvalRequired ? 'needs_review' : 'passed',
          verificationStatus: 'passed',
          errorCode: null,
          errorMessage: null,
          evidence,
        };
      } else {
        const verificationStatus =
          verification.status === 'timed_out'
            ? 'timed_out'
            : verification.status === 'error'
              ? 'error'
              : 'failed';
        input = {
          status: 'failed',
          verificationStatus,
          errorCode: verification.errorCode ?? 'VERIFICATION_FAILED',
          errorMessage:
            verification.errorMessage ??
            (verification.exitCode === null
              ? `Verification command terminated by signal ${verification.signal ?? 'unknown'}`
              : `Verification command exited with code ${String(verification.exitCode)}`),
          evidence,
        };
      }
      const finished = store.finishRun(run.id, ownerId, token, input);
      if (finished === null) {
        state.fenced = true;
        return;
      }
      logger.info(
        {
          event: 'run.finished',
          runId: run.id,
          status: finished.status,
          verificationStatus: finished.verificationStatus,
          durationMs: verification.durationMs,
        },
        'Run finished',
      );
    } catch (error) {
      if (state.fenced) {
        return;
      }
      if (releaseIfStopping()) {
        return;
      }
      if (controller.signal.aborted && store.getCancelRequested(run.id)) {
        finishCancelled('Run cancelled while executing');
        return;
      }
      const classified = classifyError(error);
      logger.error(
        { event: 'run.failed', runId: run.id, errorCode: classified.code, err: error },
        'Run failed unexpectedly',
      );
      if (state.currentStep !== null) {
        store.failRunStep(run.id, ownerId, token, state.currentStep, {
          errorCode: classified.code,
        });
      }
      const finished = store.finishRun(run.id, ownerId, token, {
        status: 'failed',
        verificationStatus: 'error',
        errorCode: classified.code,
        errorMessage: classified.message,
        evidence: [
          ...evidence,
          {
            kind: 'error',
            label: 'Execution error',
            payload: { errorCode: classified.code, message: classified.message },
          },
        ],
      });
      if (finished === null) {
        state.fenced = true;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribeCancel();
      if (state.fenced) {
        try {
          store.releaseRun(run.id, ownerId, token);
        } catch (error) {
          logger.error(
            { event: 'run.abandoned_release_failed', runId: run.id, err: error },
            'Unable to release an abandoned run lease',
          );
        }
      }
      activeControllers.delete(run.id);
      if (baseDir !== null) {
        try {
          await fs.rm(baseDir, { recursive: true, force: true });
        } catch {
          logger.warn(
            { event: 'run.workspace_cleanup_failed', runId: run.id },
            'Workspace cleanup failed',
          );
        }
      }
    }
  }

  function tick(): void {
    if (!started || stopping || ticking) {
      return;
    }
    ticking = true;
    try {
      for (const [runId, controller] of activeControllers) {
        if (!controller.signal.aborted && store.getCancelRequested(runId)) {
          controller.abort();
        }
      }
      if (Date.now() - lastRecoverySweep > 2000) {
        lastRecoverySweep = Date.now();
        const swept = recoverUnhealthyRuns(false);
        if (swept.length > 0) {
          logger.info(
            { event: 'processor.recovered', runIds: swept },
            'Recovered interrupted runs from unhealthy workers',
          );
        }
      }
      while (active.size < concurrency) {
        const claim = store.claimNextRun(ownerId, leaseTtlMs);
        if (claim === null) {
          break;
        }
        const { run, token } = claim;
        const task = executeRun(run, token)
          .catch((error: unknown) => {
            logger.error(
              { event: 'processor.run_error', runId: run.id, err: error },
              'Run execution failed outside normal handling',
            );
          })
          .finally(() => {
            active.delete(run.id);
            scheduleTick();
          });
        active.set(run.id, task);
      }
    } catch (error) {
      logger.error({ event: 'processor.tick_failed', err: error }, 'Processor tick failed');
    } finally {
      ticking = false;
    }
  }

  function scheduleTick(): void {
    if (!started || stopping) {
      return;
    }
    queueMicrotask(() => {
      tick();
    });
  }

  return {
    start(): void {
      if (started) {
        return;
      }
      started = true;
      stopping = false;
      lastRecoverySweep = Date.now();
      let recovered: string[];
      try {
        recovered = recoverUnhealthyRuns(recoverAllRunning);
      } catch (error) {
        started = false;
        stopping = false;
        throw error;
      }
      if (recovered.length > 0) {
        logger.info(
          { event: 'processor.recovered', runIds: recovered },
          'Recovered interrupted runs',
        );
      }
      pollTimer = setInterval(() => {
        tick();
      }, pollIntervalMs);
      tick();
    },

    async stop(): Promise<void> {
      if (!started) {
        return;
      }
      stopping = true;
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      for (const controller of activeControllers.values()) {
        controller.abort();
      }
      await Promise.allSettled([...active.values()]);
      started = false;
      stopping = false;
    },

    wake(): void {
      scheduleTick();
    },

    async awaitRunTerminal(runId: string, timeoutMs = 10 * 60 * 1000): Promise<RunSummary> {
      const initial = store.getRunSummary(runId);
      if (initial === null) {
        throw new RunExecutionError('RUN_NOT_FOUND', 'Run not found');
      }
      if (TERMINAL_STATUSES.has(initial.status)) {
        return initial;
      }
      return await new Promise<RunSummary>((resolveWait, rejectWait) => {
        let settled = false;
        let unsubscribe = (): void => undefined;

        const settle = (result: { summary?: RunSummary; error?: Error }): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          unsubscribe();
          if (result.summary !== undefined) {
            resolveWait(result.summary);
          } else {
            rejectWait(result.error ?? new RunExecutionError('RUN_WAIT_FAILED', 'Run wait failed'));
          }
        };

        const check = (): void => {
          const summary = store.getRunSummary(runId);
          if (summary !== null && TERMINAL_STATUSES.has(summary.status)) {
            settle({ summary });
          }
        };

        unsubscribe = store.onEvent((event) => {
          if (event.payload['runId'] !== runId) {
            return;
          }
          if (
            event.type !== 'run.finished' &&
            event.type !== 'run.updated' &&
            event.type !== 'run.decided'
          ) {
            return;
          }
          check();
        });
        const timer = setTimeout(() => {
          settle({ error: new RunExecutionError('RUN_WAIT_TIMEOUT', 'Timed out waiting for run') });
        }, timeoutMs);
        timer.unref();
        // Polling covers runs completed by another local process sharing the store
        // (for example `proofrail verify` while `proofrail serve` is running).
        const poll = setInterval(check, 150);
        poll.unref();
        check();
      });
    },
  };
}
