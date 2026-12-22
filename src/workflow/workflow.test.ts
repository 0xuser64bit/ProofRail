import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestGitRepo, type TestGitRepo } from '../../tests/helpers/git-repo.ts';
import { captureGitManifest } from '../domain/manifest.ts';
import { resolveCommit, resolveRepositoryRoot } from '../domain/git.ts';
import { createLogger } from '../logging/logger.ts';
import { openDatabase, type ProofrailDatabase } from '../storage/database.ts';
import {
  createStore,
  type BaselineSummary,
  type ProofrailStore,
  type RepositorySummary,
  type RunSummary,
} from '../storage/store.ts';
import { createProcessor, type RunProcessor } from './processor.ts';
import { processPendingPromotions, promoteRun } from './promotion.ts';
import type { VerificationRequest, VerificationResult } from '../verification/runner.ts';

const silentLogger = createLogger({
  service: 'proofrail',
  version: '0.0.0-test',
  environment: 'test',
  level: 'silent',
});

function fakeVerification(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    status: 'passed',
    exitCode: 0,
    signal: null,
    durationMs: 12,
    stdout: 'tests passed\n',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
    errorCode: null,
    errorMessage: null,
    sandbox: 'sandbox-exec',
    toolVersions: {
      proofrail: '0.0.0-test',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: 'test',
      git: 'git version test',
      sandbox: 'sandbox-exec',
    },
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    ...overrides,
  };
}

interface Fixture {
  repo: TestGitRepo;
  db: ProofrailDatabase;
  store: ProofrailStore;
  repoRecord: RepositorySummary;
  baseline: BaselineSummary;
  artifactsDir: string;
}

async function createFixture(): Promise<Fixture> {
  const repo = createTestGitRepo();
  repo.write(
    'tests/math.test.ts',
    [
      "import { expect, it } from 'vitest';",
      "it('adds numbers', () => {",
      '  expect(1 + 1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  );
  repo.write('package.json', JSON.stringify({ scripts: { test: 'vitest run' }, dependencies: {} }));
  repo.write('src/math.ts', 'export const add = (a: number, b: number): number => a + b;\n');
  repo.write('.npmrc', '//registry.example/:_authToken=baseline-token\n');
  const commit = repo.commit('initial');
  const root = await resolveRepositoryRoot(repo.root);
  const manifest = await captureGitManifest(root, commit);
  const storeDir = join(repo.home, 'store');
  const db = openDatabase(storeDir);
  const store = createStore(db.db, db.path);
  const repoRecord = store.addRepository(root, 'fixture').repo;
  const baseline = store.createBaseline({
    repoId: repoRecord.id,
    ref: 'HEAD',
    commitSha: commit,
    manifest,
  });
  return {
    repo,
    db,
    store,
    repoRecord,
    baseline,
    artifactsDir: join(storeDir, 'artifacts'),
  };
}

function startProcessor(
  store: ProofrailStore,
  verify: (request: VerificationRequest) => Promise<VerificationResult>,
): RunProcessor {
  const processor = createProcessor({
    store,
    logger: silentLogger,
    ownerId: 'test-worker',
    concurrency: 2,
    leaseTtlMs: 5000,
    heartbeatIntervalMs: 500,
    pollIntervalMs: 100,
    verify,
  });
  return processor;
}

describe('durable run processor', () => {
  let fixture: Fixture;
  const processors: RunProcessor[] = [];

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    for (const processor of processors.splice(0)) {
      await processor.stop();
    }
    fixture.db.close();
    fixture.repo.cleanup();
  });

  function track(processor: RunProcessor): RunProcessor {
    processors.push(processor);
    return processor;
  }

  function queueRun(
    overrides: Partial<{
      candidateRef: string;
      candidateKind: 'working-tree' | 'ref';
      candidateCommitSha: string | null;
      verifyCommand: string;
      verifyTimeoutSeconds: number;
    }> = {},
  ): RunSummary {
    const candidateRef = overrides.candidateRef ?? 'working-tree';
    const candidateKind = overrides.candidateKind ?? 'working-tree';
    return fixture.store.createRun({
      repoId: fixture.repoRecord.id,
      baselineId: fixture.baseline.id,
      candidateRef,
      candidateKind,
      candidateCommitSha: overrides.candidateCommitSha ?? null,
      verifyCommand: overrides.verifyCommand ?? 'node --test',
      verifyTimeoutSeconds: overrides.verifyTimeoutSeconds ?? 30,
    });
  }

  it('verifies a clean candidate end to end and records reproducible evidence', async () => {
    fixture.repo.write(
      'src/math.ts',
      'export const add = (a: number, b: number): number => b + a;\n',
    );
    const run = queueRun();
    const seenRequests: VerificationRequest[] = [];
    const processor = track(
      startProcessor(fixture.store, (request) => {
        seenRequests.push(request);
        // The workspace is an isolated copy containing the candidate code.
        return fs.readFile(join(request.workspaceDir, 'src/math.ts'), 'utf8').then((content) => {
          expect(content).toContain('b + a');
          return fakeVerification({ stdout: 'pass 1 test\n' });
        });
      }),
    );

    processor.start();
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, 10_000);

    expect(finished).toMatchObject({
      status: 'passed',
      stage: 'done',
      verificationStatus: 'passed',
      verificationExitCode: 0,
      approvalRequired: false,
      findingCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      attempt: 1,
    });
    expect(finished.candidateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.timeoutSeconds).toBe(30);
    const detail = fixture.store.getRun(run.id);
    expect(detail?.verificationStdout).toBe('pass 1 test\n');
    expect(detail?.evidence.map((item) => item.kind)).toEqual([
      'baseline',
      'candidate',
      'integrity',
      'verification',
    ]);
    expect(detail?.steps.map((step) => [step.step, step.status])).toEqual([
      ['prepare', 'completed'],
      ['integrity', 'completed'],
      ['verify', 'completed'],
      ['finalize', 'completed'],
    ]);
    expect(detail?.integrityReport?.stats.modifiedFiles).toBe(1);
  });

  it('routes test weakening to needs_review instead of auto-passing', async () => {
    fixture.repo.write(
      'tests/math.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "it.skip('adds numbers', () => {",
        '  expect(1 + 1).toBe(2);',
        '});',
        '',
      ].join('\n'),
    );
    const run = queueRun();
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    processor.start();
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, 10_000);

    expect(finished).toMatchObject({
      status: 'needs_review',
      verificationStatus: 'passed',
      approvalRequired: true,
    });
    expect(finished.findingCounts).toMatchObject({ critical: 1, high: 1 });
    const detail = fixture.store.getRun(run.id);
    expect(detail?.integrityReport?.findings.map((finding) => finding.ruleId)).toEqual(
      expect.arrayContaining(['TEST_SKIP_DIRECTIVE_ADDED', 'TEST_FILE_MODIFIED']),
    );

    const blocked = fixture.store.decideRun({
      runId: run.id,
      decision: 'approved',
      reviewer: 'Reviewer',
      note: '',
    });
    expect(blocked).toEqual({ ok: false, code: 'NOTE_REQUIRED' });
    const approved = fixture.store.decideRun({
      runId: run.id,
      decision: 'approved',
      reviewer: 'Reviewer',
      note: 'Temporary skip approved for flaky test fix.',
    });
    expect(approved.ok).toBe(true);
  });

  it('marks failed and timed-out verification with structured status and evidence', async () => {
    const failedRun = queueRun();
    const processor = track(
      startProcessor(fixture.store, () =>
        Promise.resolve(
          fakeVerification({
            status: 'failed',
            exitCode: 2,
            stdout: '',
            stderr: 'test failed\n',
            errorCode: null,
            errorMessage: null,
          }),
        ),
      ),
    );
    processor.start();
    processor.wake();
    const failed = await processor.awaitRunTerminal(failedRun.id, 10_000);
    expect(failed).toMatchObject({
      status: 'failed',
      verificationStatus: 'failed',
      verificationExitCode: 2,
      errorCode: 'VERIFICATION_FAILED',
    });
    expect(failed.errorMessage).toContain('2');
    expect(fixture.store.getRun(failedRun.id)?.verificationStderr).toBe('test failed\n');

    const timeoutRun = queueRun();
    const timeoutProcessor = track(
      startProcessor(fixture.store, () =>
        Promise.resolve(
          fakeVerification({
            status: 'timed_out',
            exitCode: null,
            timedOut: true,
            errorCode: 'VERIFICATION_TIMED_OUT',
            errorMessage: 'Verification timed out after 30s',
          }),
        ),
      ),
    );
    timeoutProcessor.start();
    timeoutProcessor.wake();
    const timedOut = await timeoutProcessor.awaitRunTerminal(timeoutRun.id, 10_000);
    expect(timedOut).toMatchObject({
      status: 'failed',
      verificationStatus: 'timed_out',
      errorCode: 'VERIFICATION_TIMED_OUT',
    });
  });

  it('fails closed and records the error when candidate preparation fails', async () => {
    const run = queueRun({
      candidateKind: 'ref',
      candidateRef: 'does-not-exist',
      candidateCommitSha: null,
    });
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    processor.start();
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, 10_000);

    expect(finished).toMatchObject({
      status: 'failed',
      verificationStatus: 'error',
      errorCode: 'INVALID_REF',
      stage: 'done',
    });
    const detail = fixture.store.getRun(run.id);
    expect(detail?.steps.find((step) => step.step === 'prepare')?.status).toBe('failed');
    expect(detail?.steps.find((step) => step.step === 'finalize')).toBeUndefined();
    expect(detail?.evidence.some((item) => item.kind === 'error')).toBe(true);
  });

  it('verifies an immutable git ref candidate and records its commit', async () => {
    const baseCommit = await resolveCommit(fixture.repo.root, 'HEAD');
    fixture.repo.write(
      'src/math.ts',
      'export const add = (a: number, b: number): number => a + b + 0;\n',
    );
    const candidateCommit = fixture.repo.commit('fix');
    const run = queueRun({
      candidateKind: 'ref',
      candidateRef: candidateCommit,
      candidateCommitSha: candidateCommit,
    });
    const processor = track(
      startProcessor(fixture.store, (request) =>
        fs.readFile(join(request.workspaceDir, 'src/math.ts'), 'utf8').then((content) => {
          expect(content).toContain('+ 0');
          return fakeVerification();
        }),
      ),
    );
    processor.start();
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, 10_000);
    expect(finished).toMatchObject({
      status: 'passed',
      candidateKind: 'ref',
      candidateCommitSha: candidateCommit,
    });
    const detail = fixture.store.getRun(run.id);
    expect(detail?.baselineCommitSha).toBe(baseCommit);
    expect(detail?.evidence.find((item) => item.kind === 'candidate')?.payload).toMatchObject({
      commitSha: candidateCommit,
      kind: 'ref',
    });
    // Baseline commit remains untouched in the repository.
    expect(await resolveCommit(fixture.repo.root, 'HEAD')).toBe(candidateCommit);
  });

  it('cancels a running verification promptly and aborts the worker signal', async () => {
    const run = queueRun();
    let verificationStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      verificationStarted = resolve;
    });
    let aborted = false;
    const processor = track(
      startProcessor(
        fixture.store,
        (request) =>
          new Promise<VerificationResult>((resolve) => {
            verificationStarted?.();
            request.signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve(
                  fakeVerification({
                    status: 'cancelled',
                    exitCode: null,
                    cancelled: true,
                    errorCode: 'CANCELLED',
                    errorMessage: 'Verification cancelled',
                  }),
                );
              },
              { once: true },
            );
          }),
      ),
    );
    processor.start();
    processor.wake();
    await startedPromise;
    const cancelled = fixture.store.requestCancel(run.id);
    expect(cancelled.outcome).toBe('requested');
    const finished = await processor.awaitRunTerminal(run.id, 10_000);

    expect(aborted).toBe(true);
    expect(finished).toMatchObject({
      status: 'cancelled',
      verificationStatus: 'cancelled',
      errorCode: 'CANCELLED',
      cancelRequested: true,
    });
    const detail = fixture.store.getRun(run.id);
    expect(detail?.steps.find((step) => step.step === 'verify')?.status).toBe('failed');
    expect(detail?.steps.find((step) => step.step === 'finalize')).toBeUndefined();
    expect(detail?.evidence.some((item) => item.kind === 'cancellation')).toBe(true);
  });

  it('can restart after an initial recovery failure without latching a dead processor', async () => {
    const run = queueRun();
    expect(fixture.store.claimNextRun('dead-worker', 60_000)).not.toBeNull();
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    const recovery = vi.spyOn(fixture.store, 'recoverRuns').mockImplementationOnce(() => {
      throw new Error('temporary recovery failure');
    });
    expect(() => {
      processor.start();
    }).toThrow('temporary recovery failure');
    recovery.mockRestore();
    processor.start();
    const finished = await processor.awaitRunTerminal(run.id, 3000);
    expect(finished.status).toBe('passed');
  });

  it('requeues its own abandoned lease after a heartbeat exception', async () => {
    const run = queueRun();
    let verificationCalls = 0;
    let firstStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const processor = track(
      createProcessor({
        store: fixture.store,
        logger: silentLogger,
        ownerId: 'heartbeat-test-worker',
        concurrency: 1,
        leaseTtlMs: 1000,
        heartbeatIntervalMs: 100,
        pollIntervalMs: 50,
        verify: (request) => {
          verificationCalls += 1;
          if (verificationCalls > 1) {
            return Promise.resolve(fakeVerification());
          }
          firstStarted?.();
          return new Promise<VerificationResult>((resolve) => {
            request.signal?.addEventListener(
              'abort',
              () => {
                resolve(fakeVerification({ status: 'cancelled', cancelled: true }));
              },
              { once: true },
            );
          });
        },
      }),
    );
    vi.spyOn(fixture.store, 'renewLease').mockImplementationOnce(() => {
      throw new Error('temporary heartbeat failure');
    });
    processor.start();
    await started;
    const finished = await processor.awaitRunTerminal(run.id, 5000);
    expect(finished).toMatchObject({ status: 'passed', attempt: 2 });
    expect(verificationCalls).toBe(2);
  });

  it('releases active runs on graceful stop and recovers them on restart', async () => {
    const run = queueRun();
    let verificationStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      verificationStarted = resolve;
    });
    const first = track(
      startProcessor(
        fixture.store,
        (request) =>
          new Promise<VerificationResult>((resolve) => {
            verificationStarted?.();
            request.signal?.addEventListener(
              'abort',
              () => {
                resolve(
                  fakeVerification({
                    status: 'cancelled',
                    cancelled: true,
                    errorCode: 'CANCELLED',
                    errorMessage: 'Verification cancelled',
                  }),
                );
              },
              { once: true },
            );
          }),
      ),
    );
    first.start();
    first.wake();
    await startedPromise;
    await first.stop();
    expect(fixture.store.getRunSummary(run.id)).toMatchObject({
      status: 'queued',
      stage: 'queued',
      attempt: 1,
    });

    const second = track(startProcessor(fixture.store, () => Promise.resolve(fakeVerification())));
    second.start();
    second.wake();
    const finished = await second.awaitRunTerminal(run.id, 10_000);
    expect(finished).toMatchObject({ status: 'passed', attempt: 2 });
  });

  it('recovers interrupted runs claimed by a dead worker on startup', async () => {
    const run = queueRun();
    const claim = fixture.store.claimNextRun('dead-worker', 60_000);
    expect(claim?.run.id).toBe(run.id);
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    processor.start();
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, 10_000);
    expect(finished.status).toBe('passed');
    expect(finished.attempt).toBe(2);
  });

  it('does not steal runs owned by a live process but recovers dead owners', async () => {
    const liveRun = queueRun();
    const liveOwner = `proofrail:${String(process.pid)}:deadbeef`;
    const liveClaim = fixture.store.claimNextRun(liveOwner, 60_000);
    expect(liveClaim?.run.id).toBe(liveRun.id);
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    processor.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fixture.store.getRunSummary(liveRun.id)?.status).toBe('running');

    const deadRun = queueRun();
    const deadClaim = fixture.store.claimNextRun('proofrail:99999999:deadbeef', 60_000);
    expect(deadClaim?.run.id).toBe(deadRun.id);
    const recovery = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    recovery.start();
    recovery.wake();
    const finished = await recovery.awaitRunTerminal(deadRun.id, 10_000);
    expect(finished.status).toBe('passed');
  });

  it('observes cancellation requested by another process sharing the same store', async () => {
    const run = queueRun();
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const processor = track(
      startProcessor(
        fixture.store,
        (request) =>
          new Promise<VerificationResult>((resolve) => {
            started?.();
            request.signal?.addEventListener(
              'abort',
              () => {
                resolve(
                  fakeVerification({
                    status: 'cancelled',
                    exitCode: null,
                    cancelled: true,
                    errorCode: 'CANCELLED',
                    errorMessage: 'Verification cancelled',
                  }),
                );
              },
              { once: true },
            );
          }),
      ),
    );
    const externalDb = openDatabase(dirname(fixture.store.databasePath));
    const externalStore = createStore(externalDb.db, externalDb.path);
    try {
      processor.start();
      processor.wake();
      await startedPromise;
      const cancel = externalStore.requestCancel(run.id);
      expect(cancel.outcome).toBe('requested');
      const finished = await processor.awaitRunTerminal(run.id, 5000);
      expect(finished).toMatchObject({ status: 'cancelled', verificationStatus: 'cancelled' });
    } finally {
      externalDb.close();
    }
  });

  it('observes a run completed by another process sharing the same store', async () => {
    const run = queueRun();
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    const externalDb = openDatabase(dirname(fixture.store.databasePath));
    const externalStore = createStore(externalDb.db, externalDb.path);
    try {
      const waiting = processor.awaitRunTerminal(run.id, 5000);
      const claim = externalStore.claimNextRun('external-worker', 60_000);
      expect(claim?.run.id).toBe(run.id);
      if (claim === null) {
        throw new Error('Expected external claim');
      }
      const finished = externalStore.finishRun(run.id, 'external-worker', claim.token, {
        status: 'passed',
        verificationStatus: 'passed',
        evidence: [{ kind: 'verification', label: 'Verification', payload: { external: true } }],
      });
      expect(finished?.status).toBe('passed');
      const observed = await waiting;
      expect(observed.id).toBe(run.id);
      expect(observed.status).toBe('passed');
    } finally {
      externalDb.close();
    }
  });

  it('waits for terminal state with an explicit timeout error', async () => {
    const run = queueRun();
    const processor = track(
      startProcessor(fixture.store, () => Promise.resolve(fakeVerification())),
    );
    await expect(processor.awaitRunTerminal(run.id, 25)).rejects.toMatchObject({
      code: 'RUN_WAIT_TIMEOUT',
    });
  });
});

describe('idempotent draft bundle promotion', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(() => {
    fixture.db.close();
    fixture.repo.cleanup();
  });

  async function runToApproval(): Promise<RunSummary> {
    fixture.repo.write(
      'tests/math.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "it('adds numbers', () => {",
        '  expect(1 + 1).toBe(2);',
        '  expect(2 + 2).toBe(4);',
        '});',
        '',
      ].join('\n'),
    );
    fixture.repo.write('tests/extra.test.ts', "it('extra', () => { expect(true).toBe(true); });\n");
    fixture.repo.write(
      'src/math.ts',
      'export const add = (a: number, b: number): number => b + a;\n',
    );
    const run = fixture.store.createRun({
      repoId: fixture.repoRecord.id,
      baselineId: fixture.baseline.id,
      candidateRef: 'working-tree',
      candidateKind: 'working-tree',
      verifyCommand: 'node --test',
      verifyTimeoutSeconds: 30,
    });
    const processor = createProcessor({
      store: fixture.store,
      logger: silentLogger,
      ownerId: 'promotion-worker',
      pollIntervalMs: 50,
      verify: () => Promise.resolve(fakeVerification()),
    });
    try {
      processor.start();
      processor.wake();
      const finished = await processor.awaitRunTerminal(run.id, 10_000);
      expect(finished.status).toBe('needs_review');
    } finally {
      await processor.stop();
    }
    const promotedEarly = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(promotedEarly).toMatchObject({ ok: false, code: 'NOT_APPROVED' });

    const decision = fixture.store.decideRun({
      runId: run.id,
      decision: 'approved',
      reviewer: 'Ada Lovelace',
      note: 'Added regression assertion; reviewed line by line.',
    });
    if (!decision.ok) {
      throw new Error('Expected approval');
    }
    return decision.run;
  }

  it('writes immutable draft PR artifacts once, bound to the approved evidence', async () => {
    // A hostile repository can configure textconv drivers in .gitattributes;
    // diffing for the draft patch must not execute them.
    const textconvSentinel = join(fixture.repo.home, 'textconv-executed');
    const textconvScript = join(fixture.repo.root, 'evil-textconv.sh');
    fixture.repo.write('.gitattributes', '*.ts diff=evil\n');
    await fs.writeFile(
      textconvScript,
      `#!/bin/sh\nprintf pwned > ${JSON.stringify(textconvSentinel)}\n`,
      { mode: 0o755 },
    );
    fixture.repo.git(['config', 'diff.evil.textconv', textconvScript]);

    const run = await runToApproval();
    const first = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error(first.message);
    }
    expect(first.alreadyPromoted).toBe(false);
    expect(first.artifacts.map((artifact) => artifact.kind).sort()).toEqual([
      'draft-pr',
      'evidence',
      'patch',
    ]);

    const directory = join(fixture.artifactsDir, run.id);
    const markdown = await fs.readFile(join(directory, 'draft-pr.md'), 'utf8');
    const evidenceText = await fs.readFile(join(directory, 'evidence.json'), 'utf8');
    const patch = await fs.readFile(join(directory, 'candidate.patch'), 'utf8');
    expect(markdown).toContain('# Proofrail verification: fixture');
    expect(markdown).toContain('Ada Lovelace');
    expect(markdown).toContain('Added regression assertion; reviewed line by line.');
    expect(markdown).toContain('TEST_FILE_MODIFIED');
    expect(markdown).toContain('Proofrail never approves or merges pull requests');
    expect(patch).toContain('tests/math.test.ts');
    expect(patch).toContain('tests/extra.test.ts');
    expect(patch).toContain('b + a');
    expect(patch).not.toContain('.npmrc');
    expect(patch).not.toContain('secret-patch-sentinel');
    await expect(fs.stat(textconvSentinel)).rejects.toMatchObject({ code: 'ENOENT' });

    const evidence = JSON.parse(evidenceText) as Record<string, unknown>;
    expect(evidence['schema']).toBe('proofrail.evidence.v1');
    expect(evidence['notice']).toContain('human review is required');
    expect((evidence['run'] as Record<string, unknown>)['status']).toBe('approved');
    expect((evidence['approvals'] as unknown[]).length).toBe(1);

    for (const artifact of first.artifacts) {
      const file = await fs.readFile(join(directory, artifact.filename));
      expect(file.length).toBe(artifact.bytes);
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // Second promotion is a no-op returning the same recorded artifacts.
    const second = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(second).toMatchObject({ ok: true, alreadyPromoted: true });
    if (second.ok) {
      expect(second.artifacts).toEqual(first.artifacts);
    }
    expect(fixture.store.listOutbox()).toHaveLength(1);
    expect(fixture.store.listOutbox()[0]).toMatchObject({ status: 'applied', attempts: 1 });
    expect(fixture.store.getRunSummary(run.id)?.status).toBe('approved');
    expect(fixture.store.getRunSummary(run.id)?.promotedAt).not.toBeNull();
  });

  it('excludes modified private files while keeping allowed env templates in patches', async () => {
    fixture.repo.write('.npmrc', '//registry.example/:_authToken=private-patch-sentinel\n');
    fixture.repo.write('.env.example', 'PUBLIC_TEMPLATE=1\n');
    fixture.repo.git(['add', '.env.example']);
    const run = await runToApproval();
    const promoted = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(promoted.ok).toBe(true);
    const patch = await fs.readFile(join(fixture.artifactsDir, run.id, 'candidate.patch'), 'utf8');
    expect(patch).toContain('.env.example');
    expect(patch).toContain('PUBLIC_TEMPLATE=1');
    expect(patch).not.toContain('.npmrc');
    expect(patch).not.toContain('private-patch-sentinel');
  });

  it('fails closed when the working tree drifts from the verified candidate digest', async () => {
    const run = await runToApproval();
    const sourcePath = join(fixture.repo.root, 'src', 'math.ts');
    const verifiedSource = await fs.readFile(sourcePath, 'utf8');
    await fs.writeFile(sourcePath, `${verifiedSource}// changed after verification\n`, 'utf8');

    const drifted = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(drifted).toMatchObject({ ok: false, code: 'PROMOTION_FAILED' });
    if (!drifted.ok) {
      expect(drifted.message).toContain('changed since verification');
    }
    expect(fixture.store.getRunSummary(run.id)?.promotedAt).toBeNull();
    expect(fixture.store.getRun(run.id)?.artifacts).toEqual([]);
    const failedOutbox = fixture.store.listOutbox()[0];
    expect(failedOutbox?.status).toBe('failed');
    expect(failedOutbox?.lastError).toContain('changed since verification');

    await fs.writeFile(sourcePath, verifiedSource, 'utf8');
    const promoted = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(promoted.ok).toBe(true);
    if (promoted.ok) {
      expect(promoted.alreadyPromoted).toBe(false);
    }
  });

  it('resumes a pending outbox effect without duplicating artifacts', async () => {
    const run = await runToApproval();
    const begun = fixture.store.beginPromotion(run.id);
    if (!begun.ok || begun.outbox === null) {
      throw new Error('Expected pending outbox');
    }
    expect(begun.outbox.status).toBe('pending');
    const count = await processPendingPromotions({
      store: fixture.store,
      artifactsDir: fixture.artifactsDir,
    });
    expect(count).toBe(1);
    const outbox = fixture.store.listOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.status).toBe('applied');
    expect(fixture.store.getRun(run.id)?.artifacts).toHaveLength(3);
    const again = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
    });
    expect(again).toMatchObject({ ok: true, alreadyPromoted: true });
  });

  it('reclaims a promotion whose worker died mid-flight', async () => {
    const run = await runToApproval();
    const begun = fixture.store.beginPromotion(run.id);
    if (!begun.ok || begun.outbox === null) {
      throw new Error('Expected pending outbox');
    }
    const claim = fixture.store.claimPromotion(
      begun.outbox.id,
      'promotion:99999999:deadbeef',
      60_000,
    );
    expect(claim.claimed).toBe(true);
    const count = await processPendingPromotions({
      store: fixture.store,
      artifactsDir: fixture.artifactsDir,
    });
    expect(count).toBe(1);
    expect(fixture.store.listOutbox()[0]).toMatchObject({ status: 'applied' });
    expect(fixture.store.getRun(run.id)?.artifacts).toHaveLength(3);
  });

  it('serializes concurrent promotion calls into one idempotent bundle', async () => {
    const run = await runToApproval();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        promoteRun({
          store: fixture.store,
          runId: run.id,
          artifactsDir: fixture.artifactsDir,
        }),
      ),
    );
    for (const result of results) {
      expect(result.ok).toBe(true);
    }
    expect(results.filter((result) => result.ok && !result.alreadyPromoted)).toHaveLength(1);
    expect(results.filter((result) => result.ok && result.alreadyPromoted)).toHaveLength(4);
    const artifacts = results.map((result) => (result.ok ? result.artifacts : []));
    for (const entry of artifacts) {
      expect(entry).toEqual(artifacts[0]);
    }
    expect(fixture.store.listOutbox()).toHaveLength(1);
    expect(fixture.store.listOutbox()[0]).toMatchObject({ status: 'applied', attempts: 1 });
    expect(
      fixture.store.getRun(run.id)?.evidence.filter((item) => item.kind === 'draft_bundle'),
    ).toHaveLength(1);
  });

  it('does not block startup when a pending promotion is claimed concurrently', async () => {
    const run = await runToApproval();
    const begun = fixture.store.beginPromotion(run.id);
    if (!begun.ok || begun.outbox === null) {
      throw new Error('Expected pending outbox');
    }
    const liveOwner = `promotion:${String(process.pid)}:abcdef`;
    const outboxId = begun.outbox.id;
    const racingStore: ProofrailStore = {
      ...fixture.store,
      beginPromotion: (runId, now) => {
        const result = fixture.store.beginPromotion(runId, now);
        fixture.store.claimPromotion(outboxId, liveOwner, 60_000);
        return result;
      },
    };
    const started = Date.now();
    const count = await processPendingPromotions({
      store: racingStore,
      artifactsDir: fixture.artifactsDir,
    });
    expect(count).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    const outbox = fixture.store.listOutbox()[0];
    expect(outbox).toMatchObject({ status: 'processing', leaseOwner: liveOwner });
    expect(fixture.store.getRunSummary(run.id)?.promotedAt).toBeNull();
  });

  it('does not steal a promotion lease renewed after a stale snapshot', async () => {
    const run = await runToApproval();
    const begun = fixture.store.beginPromotion(run.id);
    if (!begun.ok || begun.outbox === null) {
      throw new Error('Expected pending outbox');
    }
    const ownerA = 'promotion:99999999:deadbeef';
    const claimed = fixture.store.claimPromotion(begun.outbox.id, ownerA, 1000, Date.now() - 5000);
    expect(claimed.claimed).toBe(true);
    const staleOutbox = fixture.store.listOutbox().find((record) => record.id === begun.outbox?.id);
    if (staleOutbox === undefined) {
      throw new Error('Expected stale outbox');
    }
    const renewedExpiry = new Date(Date.now() + 60_000).toISOString();
    expect(fixture.store.renewPromotionLease(begun.outbox.id, ownerA, renewedExpiry)).toBe(true);

    // Simulate promoteRun having observed the expired lease before ownerA renewed it.
    const racingStore: ProofrailStore = {
      ...fixture.store,
      beginPromotion: () => ({ ok: true, alreadyPromoted: false, outbox: staleOutbox }),
    };
    const result = await promoteRun({
      store: racingStore,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
      waitTimeoutMs: 60,
    });
    expect(result).toMatchObject({ ok: false, code: 'PROMOTION_FAILED' });
    const current = fixture.store.listOutbox().find((record) => record.id === begun.outbox?.id);
    expect(current).toMatchObject({
      status: 'processing',
      leaseOwner: ownerA,
      leaseExpiresAt: renewedExpiry,
    });
    expect(fixture.store.getRunSummary(run.id)?.promotedAt).toBeNull();
  });

  it('stops promotion when the artifact worker loses its lease', async () => {
    const run = await runToApproval();
    vi.spyOn(fixture.store, 'renewPromotionLease').mockReturnValue(false);
    const result = await promoteRun({
      store: fixture.store,
      runId: run.id,
      artifactsDir: fixture.artifactsDir,
      heartbeatIntervalMs: 10,
    });
    expect(result).toMatchObject({ ok: false, code: 'PROMOTION_FAILED' });
    expect(fixture.store.getRunSummary(run.id)?.promotedAt).toBeNull();
    expect(fixture.store.getRun(run.id)?.artifacts).toEqual([]);
  });

  it('fails closed for unknown runs and non-approved runs', async () => {
    expect(
      await promoteRun({
        store: fixture.store,
        runId: 'run_missing',
        artifactsDir: fixture.artifactsDir,
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const run = fixture.store.createRun({
      repoId: fixture.repoRecord.id,
      baselineId: fixture.baseline.id,
      candidateRef: 'working-tree',
      candidateKind: 'working-tree',
      verifyCommand: 'true',
      verifyTimeoutSeconds: 10,
    });
    expect(
      await promoteRun({ store: fixture.store, runId: run.id, artifactsDir: fixture.artifactsDir }),
    ).toMatchObject({ ok: false, code: 'NOT_APPROVED' });
  });
});
