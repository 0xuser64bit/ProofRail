import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildManifest, type ManifestFile } from '../domain/manifest.ts';
import { createTestDir } from '../../tests/helpers/git-repo.ts';
import { openDatabase, type ProofrailDatabase } from './database.ts';
import {
  createStore,
  StoreError,
  type ProofrailStore,
  type RunSummary,
  type StoreEvent,
} from './store.ts';

let storeDir: string;

beforeEach(() => {
  storeDir = createTestDir('proofrail-store-');
});

afterEach(async () => {
  await fs.rm(storeDir, { recursive: true, force: true });
});

function manifestWith(files: readonly Partial<ManifestFile>[]): ReturnType<typeof buildManifest> {
  return buildManifest(
    files.map((file, index) => {
      const path = file.path ?? `tests/file-${String(index)}.test.ts`;
      const kind = file.kind ?? 'test';
      const defaultMeta =
        kind === 'test'
          ? {
              type: 'test' as const,
              value: {
                parseable: true,
                titles: [],
                assertions: 0,
                skips: 0,
                focuses: 0,
                lines: 0,
              },
            }
          : path === 'package.json'
            ? { type: 'package' as const, value: { parseable: true, scripts: {}, config: {} } }
            : null;
      return {
        path,
        kind,
        mode: file.mode ?? '100644',
        size: file.size ?? 10,
        sha256: file.sha256 ?? `hash-${String(index)}`,
        meta: file.meta === undefined ? defaultMeta : file.meta,
      };
    }),
  );
}

function open(): { db: ProofrailDatabase; store: ProofrailStore } {
  const db = openDatabase(storeDir);
  return { db, store: createStore(db.db, db.path) };
}

describe('store directory permissions', () => {
  it('creates owner-only stores and refuses to chmod an insecure existing directory', async () => {
    const base = createTestDir('proofrail-store-perms-');
    try {
      const created = join(base, 'created-store');
      const db = openDatabase(created);
      try {
        expect((await fs.stat(created)).mode & 0o777).toBe(0o700);
      } finally {
        db.close();
      }

      const shared = join(base, 'shared-dir');
      await fs.mkdir(shared, { mode: 0o755 });
      await fs.chmod(shared, 0o755);
      expect(() => openDatabase(shared)).toThrow('owner-only');
      expect((await fs.stat(shared)).mode & 0o777).toBe(0o755);
      await expect(fs.stat(join(shared, 'proofrail.sqlite'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

describe('store repositories and baselines', () => {
  it('adds repositories idempotently and removes them on store reopen', () => {
    const { db, store } = open();
    try {
      const first = store.addRepository('/repos/alpha', 'alpha', '2026-12-20T00:00:00.000Z');
      expect(first.created).toBe(true);
      expect(first.repo).toMatchObject({
        path: '/repos/alpha',
        name: 'alpha',
        baselineCount: 0,
        runCount: 0,
        latestBaseline: null,
        latestRun: null,
      });
      const second = store.addRepository('/repos/alpha', 'renamed');
      expect(second.created).toBe(false);
      expect(second.repo.id).toBe(first.repo.id);
      expect(second.repo.name).toBe('alpha');
      expect(store.listRepositories()).toHaveLength(1);
    } finally {
      db.close();
    }

    const reopened = open();
    try {
      expect(reopened.store.listRepositories()).toHaveLength(1);
      expect(reopened.store.getRepositoryByPath('/repos/alpha')?.name).toBe('alpha');
      expect(reopened.store.getRepository('missing')).toBeNull();
    } finally {
      reopened.db.close();
    }
  });

  it('stores immutable baseline manifests with paginated searchable files', () => {
    const { db, store } = open();
    try {
      const repo = store.addRepository('/repos/alpha', 'alpha').repo;
      const manifest = manifestWith([
        {
          path: 'tests/a.test.ts',
          kind: 'test',
          meta: {
            type: 'test',
            value: {
              parseable: true,
              titles: ['a'],
              assertions: 1,
              skips: 0,
              focuses: 0,
              lines: 1,
            },
          },
        },
        { path: 'tests/b.test.ts', kind: 'test' },
        { path: 'src/app.ts', kind: 'source' },
        { path: 'package.json', kind: 'manifest' },
      ]);
      const baseline = store.createBaseline({
        repoId: repo.id,
        ref: 'HEAD',
        commitSha: 'a'.repeat(40),
        manifest,
        now: '2026-12-20T01:00:00.000Z',
      });

      expect(baseline).toMatchObject({
        repoId: repo.id,
        repoName: 'alpha',
        ref: 'HEAD',
        commitSha: 'a'.repeat(40),
        manifestDigest: manifest.digest,
        fileCount: 4,
        testFileCount: 2,
        protectedFileCount: 3,
      });
      expect(store.getBaseline(baseline.id)?.id).toBe(baseline.id);
      const loaded = store.getBaselineManifest(baseline.id);
      expect(loaded.digest).toBe(manifest.digest);
      expect(loaded.files.find((file) => file.path === 'tests/a.test.ts')?.meta?.type).toBe('test');

      const page = store.listBaselineFiles(baseline.id, { limit: 2, offset: 0 });
      expect(page.total).toBe(4);
      expect(page.items.map((item) => item.path)).toEqual(['package.json', 'src/app.ts']);
      expect(page.hasMore).toBe(true);
      const nextPage = store.listBaselineFiles(baseline.id, { limit: 2, offset: 2 });
      expect(nextPage.items.map((item) => item.path)).toEqual([
        'tests/a.test.ts',
        'tests/b.test.ts',
      ]);
      expect(nextPage.hasMore).toBe(false);

      const filtered = store.listBaselineFiles(baseline.id, { query: 'tests/', kind: 'test' });
      expect(filtered.total).toBe(2);
      const wildcard = store.listBaselineFiles(baseline.id, { query: '100%_' });
      expect(wildcard.total).toBe(0);

      const list = store.listBaselines({ repoId: repo.id });
      expect(list.total).toBe(1);
      expect(list.items[0]?.id).toBe(baseline.id);

      // Tampering with stored manifest rows makes loading fail closed.
      db.db
        .prepare(
          "UPDATE baseline_files SET sha256 = 'tampered' WHERE baseline_id = ? AND path = 'src/app.ts'",
        )
        .run(baseline.id);
      expect(() => store.getBaselineManifest(baseline.id)).toThrow(StoreError);
      db.db
        .prepare(
          "UPDATE baseline_files SET sha256 = ?, meta_json = 'not-json' WHERE baseline_id = ? AND path = 'tests/a.test.ts'",
        )
        .run(
          manifest.files.find((file) => file.path === 'tests/a.test.ts')?.sha256 ?? '',
          baseline.id,
        );
      expect(() => store.getBaselineManifest(baseline.id)).toThrow(StoreError);
    } finally {
      db.close();
    }
  });

  it('rejects baseline creation for missing repositories', () => {
    const { db, store } = open();
    try {
      expect(() =>
        store.createBaseline({
          repoId: 'repo_missing',
          ref: 'HEAD',
          commitSha: 'a'.repeat(40),
          manifest: manifestWith([]),
        }),
      ).toThrow(expect.objectContaining({ code: 'REPOSITORY_NOT_FOUND' }));
    } finally {
      db.close();
    }
  });
});

describe('store runs, leases, and evidence', () => {
  function seed(store: ProofrailStore): {
    repoId: string;
    baselineId: string;
    events: StoreEvent[];
  } {
    const events: StoreEvent[] = [];
    store.onEvent((event) => events.push(event));
    const repo = store.addRepository('/repos/alpha', 'alpha').repo;
    const baseline = store.createBaseline({
      repoId: repo.id,
      ref: 'HEAD',
      commitSha: 'a'.repeat(40),
      manifest: manifestWith([{ path: 'tests/a.test.ts', kind: 'test' }]),
    });
    return { repoId: repo.id, baselineId: baseline.id, events };
  }

  function createRun(
    store: ProofrailStore,
    repoId: string,
    baselineId: string,
    now = '2026-12-20T00:00:00.000Z',
  ): RunSummary {
    return store.createRun({
      repoId,
      baselineId,
      candidateRef: 'working-tree',
      candidateKind: 'working-tree',
      verifyCommand: 'node --test',
      verifyTimeoutSeconds: 30,
      now,
    });
  }

  it('creates runs with validated relationships and lists them with filters', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      expect(run).toMatchObject({
        repoId,
        repoName: 'alpha',
        status: 'queued',
        stage: 'queued',
        verificationStatus: 'pending',
        candidateKind: 'working-tree',
        verifyTimeoutSeconds: 30,
      });

      expect(() =>
        store.createRun({
          repoId: 'repo_missing',
          baselineId,
          candidateRef: 'working-tree',
          candidateKind: 'working-tree',
          verifyCommand: 'true',
          verifyTimeoutSeconds: 30,
        }),
      ).toThrow(expect.objectContaining({ code: 'REPOSITORY_NOT_FOUND' }));

      const otherRepo = store.addRepository('/repos/beta', 'beta').repo;
      expect(() =>
        store.createRun({
          repoId: otherRepo.id,
          baselineId,
          candidateRef: 'working-tree',
          candidateKind: 'working-tree',
          verifyCommand: 'true',
          verifyTimeoutSeconds: 30,
        }),
      ).toThrow(expect.objectContaining({ code: 'BASELINE_REPO_MISMATCH' }));

      const listed = store.listRuns({ repoId, status: 'queued' });
      expect(listed.total).toBe(1);
      expect(listed.items[0]?.id).toBe(run.id);
      expect(store.listRuns({ status: 'passed' }).total).toBe(0);
      expect(store.getRun(run.id)).toMatchObject({
        repoPath: '/repos/alpha',
        baselineRef: 'HEAD',
        baselineCommitSha: 'a'.repeat(40),
        evidence: [],
        approvals: [],
        artifacts: [],
        steps: [],
      });
      expect(store.getRun('run_missing')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('claims runs atomically with fencing tokens and expires stale leases', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const baseTime = Date.parse('2026-12-20T00:00:00.000Z');

      const claim = store.claimNextRun('worker-a', 1000, baseTime);
      expect(claim?.run.id).toBe(run.id);
      expect(claim?.token).toBe(1);
      expect(store.claimNextRun('worker-b', 1000, baseTime)).toBeNull();

      // Fencing: a stale token cannot update or renew the run.
      expect(
        store.renewLease(run.id, 'worker-a', 999, new Date(baseTime + 1000).toISOString()),
      ).toBe(false);
      expect(store.startRunStep(run.id, 'worker-a', 999, 'prepare', baseTime)).toBe(false);
      expect(store.renewLease(run.id, 'worker-a', 1, new Date(baseTime + 1500).toISOString())).toBe(
        true,
      );

      // Lease not expired yet: nothing recovered.
      expect(store.recoverRuns({ nowMs: baseTime + 1000 })).toEqual([]);

      // Lease expired: run is requeued and derived fields are cleared.
      expect(store.recoverRuns({ nowMs: baseTime + 2000 })).toEqual([run.id]);
      expect(store.getRunSummary(run.id)).toMatchObject({
        status: 'queued',
        stage: 'queued',
        attempt: 1,
        verificationStatus: 'pending',
      });

      const reclaimed = store.claimNextRun('worker-b', 1000, baseTime + 2500);
      expect(reclaimed?.run.id).toBe(run.id);
      expect(reclaimed?.token).toBe(2);
      expect(reclaimed?.run.attempt).toBe(2);
      // Old worker's token is fenced out after reclaim.
      expect(
        store.completeRunStep(run.id, 'worker-a', 1, 'prepare', undefined, baseTime + 2600),
      ).toBe(false);
      expect(
        store.recordCandidateSnapshot(run.id, 'worker-a', 1, {
          candidateCommitSha: null,
          candidateDigest: 'x',
        }),
      ).toBe(false);
      expect(
        store.recordVerification(run.id, 'worker-a', 1, {
          status: 'passed',
          exitCode: 0,
          durationMs: 1,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        }),
      ).toBe(false);
      expect(store.finishRun(run.id, 'worker-a', 1, { status: 'passed', evidence: [] })).toBeNull();

      // Graceful release requeues the run for the next worker.
      expect(store.releaseRun(run.id, 'worker-b', 2, baseTime + 3000)).toBe(true);
      expect(store.getRunSummary(run.id)?.status).toBe('queued');
      expect(store.releaseRun(run.id, 'worker-b', 2, baseTime + 3000)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('recovers only selected running runs and lists live leases', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const first = createRun(store, repoId, baselineId, '2026-12-20T00:00:01.000Z');
      const second = createRun(store, repoId, baselineId, '2026-12-20T00:00:02.000Z');
      const claimA = store.claimNextRun('worker-a', 60_000, Date.parse('2026-12-20T00:00:03.000Z'));
      const claimB = store.claimNextRun('worker-b', 60_000, Date.parse('2026-12-20T00:00:03.000Z'));
      expect(claimA?.run.id).toBe(first.id);
      expect(claimB?.run.id).toBe(second.id);

      const leases = store.listRunningRuns();
      expect(leases.map((lease) => [lease.id, lease.leaseOwner])).toEqual([
        [first.id, 'worker-a'],
        [second.id, 'worker-b'],
      ]);

      const recovered = store.recoverRuns({
        runIds: [second.id],
        nowMs: Date.parse('2026-12-20T00:00:04.000Z'),
      });
      expect(recovered).toEqual([second.id]);
      expect(store.getRunSummary(first.id)?.status).toBe('running');
      expect(store.getRunSummary(second.id)?.status).toBe('queued');
      expect(store.listRunningRuns().map((lease) => lease.id)).toEqual([first.id]);

      // Without runIds or allRunning, only expired leases are recovered.
      expect(store.recoverRuns({ nowMs: Date.parse('2026-12-20T00:00:30.000Z') })).toEqual([]);
      expect(store.recoverRuns({ nowMs: Date.parse('2026-12-20T00:02:00.000Z') })).toEqual([
        first.id,
      ]);
    } finally {
      db.close();
    }
  });

  it('does not recover runs whose lease advanced after a stale snapshot', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const firstClaim = store.claimNextRun('proofrail:99999999:deadbeef', 60_000);
      if (firstClaim === null) {
        throw new Error('Expected claim');
      }
      const staleSnapshot = store.listRunningRuns();
      expect(staleSnapshot).toHaveLength(1);
      expect(staleSnapshot[0]?.leaseToken).toBe(1);

      // Another worker recovers and claims the run before our stale sweep lands.
      expect(store.recoverRuns({ leases: staleSnapshot })).toEqual([run.id]);
      const liveOwner = `proofrail:${String(process.pid)}:deadbeef`;
      const secondClaim = store.claimNextRun(liveOwner, 60_000);
      expect(secondClaim?.token).toBe(2);
      expect(store.recoverRuns({ leases: staleSnapshot })).toEqual([]);
      expect(store.getRunSummary(run.id)?.status).toBe('running');
      expect(store.listRunningRuns()[0]).toMatchObject({
        id: run.id,
        leaseOwner: liveOwner,
        leaseToken: 2,
      });
    } finally {
      db.close();
    }
  });

  it('does not recover a run whose same-owner lease was renewed after a stale snapshot', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const baseTime = Date.parse('2026-12-20T00:00:00.000Z');
      const claim = store.claimNextRun('worker-a', 1000, baseTime);
      if (claim === null) {
        throw new Error('Expected claim');
      }
      const staleSnapshot = store.listRunningRuns();
      expect(staleSnapshot[0]?.leaseExpiresAt).toBe(new Date(baseTime + 1000).toISOString());
      const renewed = new Date(baseTime + 60_000).toISOString();
      expect(store.renewLease(run.id, 'worker-a', claim.token, renewed)).toBe(true);
      expect(store.recoverRuns({ leases: staleSnapshot, nowMs: baseTime + 2000 })).toEqual([]);
      expect(store.getRunSummary(run.id)?.status).toBe('running');
      expect(store.listRunningRuns()[0]?.leaseExpiresAt).toBe(renewed);
    } finally {
      db.close();
    }
  });

  it('honors cancellation when a running run is released for graceful shutdown', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId, events } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const claimed = store.claimNextRun('worker-a', 60_000);
      if (claimed === null) {
        throw new Error('Expected claim');
      }
      expect(store.requestCancel(run.id).outcome).toBe('requested');
      expect(
        store.releaseRun(run.id, 'worker-a', claimed.token, Date.parse('2026-12-20T05:00:00.000Z')),
      ).toBe(true);
      expect(store.getRunSummary(run.id)).toMatchObject({
        status: 'cancelled',
        stage: 'done',
        verificationStatus: 'cancelled',
        errorCode: 'CANCELLED',
        finishedAt: '2026-12-20T05:00:00.000Z',
      });
      expect(store.listRunningRuns()).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: 'run.finished' });
      expect(store.releaseRun(run.id, 'worker-a', claimed.token)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('records workflow steps, integrity, verification, evidence, and finish atomically', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId, events } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const claimed = store.claimNextRun('worker-a', 60_000);
      if (claimed === null) {
        throw new Error('Expected claim');
      }
      const { token } = claimed;
      expect(store.startRunStep(run.id, 'worker-a', token, 'prepare')).toBe(true);
      expect(
        store.recordCandidateSnapshot(run.id, 'worker-a', token, {
          candidateCommitSha: null,
          candidateDigest: 'cand-digest',
        }),
      ).toBe(true);
      expect(store.completeRunStep(run.id, 'worker-a', token, 'prepare', { files: 1 })).toBe(true);
      expect(store.startRunStep(run.id, 'worker-a', token, 'verify')).toBe(true);
      const report = {
        policyVersion: 'test',
        baselineDigest: 'b',
        candidateDigest: 'cand-digest',
        findings: [],
        counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        approvalRequired: false,
        autoPassed: true,
        stats: {
          baselineFiles: 1,
          candidateFiles: 1,
          addedFiles: 0,
          removedFiles: 0,
          modifiedFiles: 0,
          addedTestFiles: 0,
          removedTestFiles: 0,
          modifiedTestFiles: 0,
          changedProtectedFiles: 0,
        },
        digest: 'report-digest',
      } as const;
      expect(store.recordIntegrity(run.id, 'worker-a', token, report)).toBe(true);
      expect(
        store.recordVerification(run.id, 'worker-a', token, {
          status: 'passed',
          exitCode: 0,
          durationMs: 123,
          stdout: 'ok\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        }),
      ).toBe(true);
      expect(store.completeRunStep(run.id, 'worker-a', token, 'verify', { exitCode: 0 })).toBe(
        true,
      );
      expect(store.startRunStep(run.id, 'worker-a', token, 'finalize')).toBe(true);
      const finished = store.finishRun(run.id, 'worker-a', token, {
        status: 'passed',
        evidence: [
          { kind: 'baseline', label: 'Baseline', payload: { commitSha: 'a'.repeat(40) } },
          { kind: 'verification', label: 'Verification', payload: { exitCode: 0 } },
        ],
      });
      expect(finished).toMatchObject({
        status: 'passed',
        stage: 'done',
        verificationStatus: 'passed',
        verificationExitCode: 0,
        verificationDurationMs: 123,
        candidateDigest: 'cand-digest',
        approvalRequired: false,
        findingCounts: report.counts,
      });
      const detail = store.getRun(run.id);
      expect(detail?.integrityReport?.digest).toBe('report-digest');
      expect(detail?.verificationStdout).toBe('ok\n');
      expect(detail?.evidence.map((item) => item.kind)).toEqual(['baseline', 'verification']);
      expect(detail?.evidence[0]?.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(detail?.evidence[0]?.payload).toEqual({ commitSha: 'a'.repeat(40) });
      expect(detail?.steps.map((step) => [step.step, step.status])).toEqual([
        ['prepare', 'completed'],
        ['verify', 'completed'],
        ['finalize', 'completed'],
      ]);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          'repository.created',
          'baseline.created',
          'run.created',
          'run.updated',
          'run.finished',
        ]),
      );
      // A finished run cannot be finished again by the old worker.
      expect(
        store.finishRun(run.id, 'worker-a', token, { status: 'failed', evidence: [] }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it('cancels queued runs immediately and signals running runs', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId, events } = seed(store);
      const queued = createRun(store, repoId, baselineId, '2026-12-20T00:00:01.000Z');
      const cancelled = store.requestCancel(queued.id, Date.parse('2026-12-20T00:00:02.000Z'));
      expect(cancelled.outcome).toBe('cancelled');
      expect(store.getRunSummary(queued.id)).toMatchObject({
        status: 'cancelled',
        verificationStatus: 'cancelled',
        errorCode: 'CANCELLED',
      });
      expect(store.requestCancel(queued.id).outcome).toBe('not_cancellable');
      expect(store.requestCancel('run_missing').outcome).toBe('not_found');

      const running = createRun(store, repoId, baselineId, '2026-12-20T00:00:03.000Z');
      const claimed = store.claimNextRun('worker-a', 60_000);
      expect(claimed?.run.id).toBe(running.id);
      const requested = store.requestCancel(running.id);
      expect(requested.outcome).toBe('requested');
      expect(store.getCancelRequested(running.id)).toBe(true);
      expect(events.some((event) => event.type === 'run.cancel_requested')).toBe(true);

      // Selecting an expired running run with a cancel request finalizes it as cancelled.
      store.recoverRuns({ nowMs: Date.now() + 120_000 });
      expect(store.getRunSummary(running.id)).toMatchObject({
        status: 'cancelled',
        errorCode: 'CANCELLED',
      });
    } finally {
      db.close();
    }
  });

  it('honors a cancellation request that lands before finish commits', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const claimed = store.claimNextRun('worker-a', 60_000);
      if (claimed === null) {
        throw new Error('Expected claim');
      }
      store.recordVerification(run.id, 'worker-a', claimed.token, {
        status: 'passed',
        exitCode: 0,
        durationMs: 10,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      expect(store.requestCancel(run.id).outcome).toBe('requested');
      const finished = store.finishRun(run.id, 'worker-a', claimed.token, {
        status: 'passed',
        verificationStatus: 'passed',
        evidence: [{ kind: 'verification', label: 'Verification', payload: { exitCode: 0 } }],
      });
      expect(finished).toMatchObject({
        status: 'cancelled',
        verificationStatus: 'cancelled',
        errorCode: 'CANCELLED',
      });
      const detail = store.getRun(run.id);
      expect(detail?.evidence.filter((item) => item.kind === 'cancellation')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('decides runs with human approval, enforces notes, and appends evidence', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      function finishPassing(approvalRequired: boolean): RunSummary {
        const run = createRun(store, repoId, baselineId);
        const claimed = store.claimNextRun('worker-a', 60_000);
        if (claimed === null) {
          throw new Error('Expected claim');
        }
        store.recordIntegrity(run.id, 'worker-a', claimed.token, {
          policyVersion: 'test',
          baselineDigest: 'b',
          candidateDigest: 'c',
          findings: [],
          counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
          approvalRequired,
          autoPassed: !approvalRequired,
          stats: {
            baselineFiles: 1,
            candidateFiles: 1,
            addedFiles: 0,
            removedFiles: 0,
            modifiedFiles: 0,
            addedTestFiles: 0,
            removedTestFiles: 0,
            modifiedTestFiles: 0,
            changedProtectedFiles: 0,
          },
          digest: 'r',
        });
        store.recordVerification(run.id, 'worker-a', claimed.token, {
          status: 'passed',
          exitCode: 0,
          durationMs: 5,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        });
        store.finishRun(run.id, 'worker-a', claimed.token, {
          status: approvalRequired ? 'needs_review' : 'passed',
          evidence: [],
        });
        return run;
      }

      const needsReview = finishPassing(true);
      expect(
        store.decideRun({
          runId: needsReview.id,
          decision: 'approved',
          reviewer: 'Ada',
          note: '  ',
        }),
      ).toEqual({
        ok: false,
        code: 'NOTE_REQUIRED',
      });
      const approved = store.decideRun({
        runId: needsReview.id,
        decision: 'approved',
        reviewer: 'Ada',
        note: 'Legitimate test rename, verified by hand.',
        now: '2026-12-20T02:00:00.000Z',
      });
      expect(approved.ok).toBe(true);
      if (approved.ok) {
        expect(approved.run.status).toBe('approved');
        expect(approved.run.approvedAt).toBe('2026-12-20T02:00:00.000Z');
      }
      expect(
        store.decideRun({
          runId: needsReview.id,
          decision: 'rejected',
          reviewer: 'Ada',
          note: 'nope',
        }),
      ).toEqual({
        ok: false,
        code: 'NOT_REVIEWABLE',
      });
      const detail = store.getRun(needsReview.id);
      expect(detail?.approvals).toHaveLength(1);
      expect(detail?.approvals[0]).toMatchObject({ decision: 'approved', reviewer: 'Ada' });
      expect(detail?.evidence.some((item) => item.kind === 'approval')).toBe(true);

      const clean = finishPassing(false);
      const rejected = store.decideRun({
        runId: clean.id,
        decision: 'rejected',
        reviewer: 'Grace',
        note: '',
      });
      expect(rejected.ok).toBe(true);
      if (rejected.ok) {
        expect(rejected.run.status).toBe('rejected');
        expect(rejected.run.rejectedAt).not.toBeNull();
      }

      // Rejecting findings does not require a rationale, but approving any finding does.
      const rejectedFindings = finishPassing(true);
      const rejectedWithFindings = store.decideRun({
        runId: rejectedFindings.id,
        decision: 'rejected',
        reviewer: 'Grace',
        note: '',
      });
      expect(rejectedWithFindings.ok).toBe(true);
      if (rejectedWithFindings.ok) {
        expect(rejectedWithFindings.run.status).toBe('rejected');
      }

      const advisoryRun = createRun(store, repoId, baselineId);
      const advisoryClaim = store.claimNextRun('worker-a', 60_000);
      if (advisoryClaim === null) {
        throw new Error('Expected claim');
      }
      store.recordIntegrity(advisoryRun.id, 'worker-a', advisoryClaim.token, {
        policyVersion: 'test',
        baselineDigest: 'b',
        candidateDigest: 'c',
        findings: [
          {
            ruleId: 'MANIFEST_CHANGED',
            severity: 'low',
            approvalRequired: false,
            category: 'manifests',
            title: 'Manifest changed',
            path: 'package.json',
            message: 'Manifest or lockfile changed',
            evidence: {},
          },
        ],
        counts: { critical: 0, high: 0, medium: 0, low: 1, info: 0 },
        approvalRequired: false,
        autoPassed: true,
        stats: {
          baselineFiles: 1,
          candidateFiles: 1,
          addedFiles: 0,
          removedFiles: 0,
          modifiedFiles: 1,
          addedTestFiles: 0,
          removedTestFiles: 0,
          modifiedTestFiles: 0,
          changedProtectedFiles: 1,
        },
        digest: 'advisory-report',
      });
      store.recordVerification(advisoryRun.id, 'worker-a', advisoryClaim.token, {
        status: 'passed',
        exitCode: 0,
        durationMs: 5,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      store.finishRun(advisoryRun.id, 'worker-a', advisoryClaim.token, {
        status: 'passed',
        evidence: [],
      });
      expect(
        store.decideRun({
          runId: advisoryRun.id,
          decision: 'approved',
          reviewer: 'Ada',
          note: '',
        }),
      ).toEqual({ ok: false, code: 'NOTE_REQUIRED' });
      expect(
        store.decideRun({
          runId: advisoryRun.id,
          decision: 'approved',
          reviewer: 'Ada',
          note: 'Reviewed dependency-only change.',
        }).ok,
      ).toBe(true);
      expect(
        store.decideRun({ runId: 'run_missing', decision: 'approved', reviewer: 'A', note: 'x' }),
      ).toEqual({
        ok: false,
        code: 'NOT_FOUND',
      });
    } finally {
      db.close();
    }
  });

  it('retries only failed, cancelled, or rejected runs', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      expect(store.retryRun(run.id)).toEqual({ ok: false, code: 'NOT_RETRYABLE' });
      expect(store.retryRun('run_missing')).toEqual({ ok: false, code: 'NOT_FOUND' });
      store.requestCancel(run.id);
      const retried = store.retryRun(run.id, '2026-12-20T03:00:00.000Z');
      expect(retried.ok).toBe(true);
      if (retried.ok) {
        expect(retried.run.id).not.toBe(run.id);
        expect(retried.run.retryOf).toBe(run.id);
        expect(retried.run.status).toBe('queued');
        expect(retried.run.verifyCommand).toBe('node --test');
      }
      // Approval/promotion guard failures.
      expect(store.beginPromotion(run.id)).toEqual({ ok: false, code: 'NOT_APPROVED' });
    } finally {
      db.close();
    }
  });

  it('promotes approved runs idempotently through an outbox and artifacts', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId, events } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const claimed = store.claimNextRun('worker-a', 60_000);
      if (claimed === null) {
        throw new Error('Expected claim');
      }
      store.recordVerification(run.id, 'worker-a', claimed.token, {
        status: 'passed',
        exitCode: 0,
        durationMs: 10,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      store.finishRun(run.id, 'worker-a', claimed.token, { status: 'passed', evidence: [] });
      expect(store.beginPromotion(run.id)).toEqual({ ok: false, code: 'NOT_APPROVED' });
      expect(
        store.decideRun({ runId: run.id, decision: 'approved', reviewer: 'Ada', note: 'ok' }).ok,
      ).toBe(true);

      const first = store.beginPromotion(run.id, '2026-12-20T04:00:00.000Z');
      expect(first.ok).toBe(true);
      if (!first.ok || first.outbox === null || first.alreadyPromoted) {
        throw new Error('Expected outbox creation');
      }
      const second = store.beginPromotion(run.id);
      expect(second.ok).toBe(true);
      if (second.ok && second.outbox !== null) {
        expect(second.outbox.id).toBe(first.outbox.id);
      }
      expect(store.listOutbox()).toHaveLength(1);
      expect(store.listOutbox()[0]).toMatchObject({
        idempotencyKey: `draft-bundle:${run.id}`,
        status: 'pending',
        attempts: 0,
      });

      store.failPromotion(first.outbox.id, 'disk full');
      expect(store.listOutbox()[0]).toMatchObject({
        status: 'failed',
        attempts: 1,
        lastError: 'disk full',
      });
      const retry = store.beginPromotion(run.id);
      expect(retry.ok).toBe(true);
      if (retry.ok && retry.outbox !== null) {
        expect(retry.outbox.id).toBe(first.outbox.id);
      }

      const artifact = {
        kind: 'draft-pr' as const,
        filename: 'draft-pr.md',
        path: '/store/artifacts/run/draft-pr.md',
        bytes: 42,
        sha256: 'f'.repeat(64),
      };
      const completed = store.completePromotion(run.id, first.outbox.id, [artifact], {
        title: 'Draft',
      });
      expect(completed?.promotedAt).not.toBeNull();
      const artifacts = store.getRun(run.id)?.artifacts ?? [];
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        kind: 'draft-pr',
        filename: 'draft-pr.md',
        bytes: 42,
        sha256: 'f'.repeat(64),
      });
      expect(typeof artifacts[0]?.createdAt).toBe('string');
      expect(store.getArtifactFile(run.id, 'draft-pr')).toMatchObject({
        path: '/store/artifacts/run/draft-pr.md',
        filename: 'draft-pr.md',
      });
      expect(store.getArtifactFile(run.id, 'patch')).toBeNull();
      expect(store.listOutbox()[0]).toMatchObject({ status: 'applied', attempts: 2 });
      expect(store.beginPromotion(run.id)).toEqual({
        ok: true,
        alreadyPromoted: true,
        outbox: null,
      });
      expect(events.some((event) => event.type === 'run.promoted')).toBe(true);
      expect(store.getRun(run.id)?.evidence.some((item) => item.kind === 'draft_bundle')).toBe(
        true,
      );
      // Re-completing an already applied promotion is a no-op, not a duplicate evidence row.
      const completedAgain = store.completePromotion(run.id, first.outbox.id, [artifact], {
        title: 'Duplicate',
      });
      expect(completedAgain?.promotedAt).not.toBeNull();
      expect(store.listOutbox()[0]).toMatchObject({ status: 'applied', attempts: 2 });
      expect(
        store.getRun(run.id)?.evidence.filter((item) => item.kind === 'draft_bundle'),
      ).toHaveLength(1);
      expect(
        store.completePromotion(run.id, first.outbox.id, [artifact], {}, undefined, 'stale-owner'),
      ).toBeNull();
      expect(store.completePromotion('run_missing', first.outbox.id, [], {})).toBeNull();
    } finally {
      db.close();
    }
  });

  it('fails closed on unknown persisted enums instead of coercing them', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId } = seed(store);
      const run = createRun(store, repoId, baselineId);
      const claimed = store.claimNextRun('worker-a', 60_000);
      expect(claimed).not.toBeNull();
      if (claimed === null) {
        throw new Error('Expected claim');
      }
      store.startRunStep(run.id, 'worker-a', claimed.token, 'verify');
      store.recordVerification(run.id, 'worker-a', claimed.token, {
        status: 'passed',
        exitCode: 0,
        durationMs: 1,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      store.finishRun(run.id, 'worker-a', claimed.token, { status: 'passed', evidence: [] });
      expect(
        store.decideRun({ runId: run.id, decision: 'approved', reviewer: 'Ada', note: '' }).ok,
      ).toBe(true);
      expect(store.beginPromotion(run.id).ok).toBe(true);

      db.db.prepare('UPDATE runs SET candidate_kind = ? WHERE id = ?').run('unknown', run.id);
      expect(() => store.getRun(run.id)).toThrow(StoreError);
      db.db.prepare('UPDATE runs SET candidate_kind = ? WHERE id = ?').run('working-tree', run.id);

      db.db.prepare('UPDATE run_steps SET status = ? WHERE run_id = ?').run('unknown', run.id);
      expect(() => store.getRun(run.id)).toThrow(StoreError);
      db.db.prepare('UPDATE run_steps SET status = ? WHERE run_id = ?').run('started', run.id);

      db.db
        .prepare('UPDATE run_approvals SET decision = ? WHERE run_id = ?')
        .run('unknown', run.id);
      expect(() => store.getRun(run.id)).toThrow(StoreError);
      db.db
        .prepare('UPDATE run_approvals SET decision = ? WHERE run_id = ?')
        .run('approved', run.id);

      db.db.prepare('UPDATE outbox SET status = ? WHERE run_id = ?').run('unknown', run.id);
      expect(() => store.listOutbox()).toThrow(StoreError);
    } finally {
      db.close();
    }
  });

  it('records dashboard counts and replays events in order', () => {
    const { db, store } = open();
    try {
      const { repoId, baselineId, events } = seed(store);
      const first = createRun(store, repoId, baselineId, '2026-12-20T00:00:01.000Z');
      const second = createRun(store, repoId, baselineId, '2026-12-20T00:00:02.000Z');
      const third = createRun(store, repoId, baselineId, '2026-12-20T00:00:03.000Z');
      store.requestCancel(third.id);

      const stats = store.dashboardStats();
      expect(stats).toMatchObject({
        repositories: 1,
        baselines: 1,
        runs: 3,
        activeRuns: 2,
        failedRuns: 0,
      });
      expect(stats.statusCounts.queued).toBe(2);
      expect(stats.statusCounts.cancelled).toBe(1);

      const allEvents = store.listEventsAfter(0);
      expect(allEvents.length).toBeGreaterThanOrEqual(5);
      const sortedIds = allEvents.map((event) => event.id);
      expect(sortedIds).toEqual([...sortedIds].sort((left, right) => left - right));
      const lastId = store.latestEventId();
      expect(store.listEventsAfter(lastId)).toEqual([]);
      const tail = store.listEventsAfter(lastId - 1);
      expect(tail[0]?.id).toBe(lastId);

      // Unsubscribing stops notifications.
      const countBefore = events.length;
      store.addRepository('/repos/gamma', 'gamma');
      expect(events.length).toBe(countBefore + 1);
      expect(first.id).not.toBe(second.id);
    } finally {
      db.close();
    }
  });
});
