import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureGitManifest } from '../domain/manifest.ts';
import { resolveRepositoryRoot } from '../domain/git.ts';
import { createLogger } from '../logging/logger.ts';
import { createRuntime, type ProofrailRuntime } from '../runtime.ts';
import { openDatabase } from '../storage/database.ts';
import { createStore } from '../storage/store.ts';
import { createProofrailServer, type ServerAddress } from '../server/server.ts';
import type { SandboxAvailability } from '../verification/sandbox.ts';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { VerificationRequest, VerificationResult } from '../verification/runner.ts';
import {
  createTestDir,
  createTestGitRepo,
  type TestGitRepo,
} from '../../tests/helpers/git-repo.ts';
import { createTestUiDir } from '../../tests/helpers/ui-fixture.ts';

const silentLogger = createLogger({
  service: 'proofrail',
  version: '0.0.0-test',
  environment: 'test',
  level: 'silent',
});

const fakeSandbox: SandboxAvailability = {
  backend: 'sandbox-exec',
  binaryPath: '/usr/bin/sandbox-exec',
  detail: 'test sandbox',
};

type VerifyMode = 'pass' | 'fail' | 'wait';

function verificationResult(
  mode: VerifyMode,
  overrides: Partial<VerificationResult> = {},
): VerificationResult {
  const base: VerificationResult = {
    status: mode === 'fail' ? 'failed' : 'passed',
    exitCode: mode === 'fail' ? 1 : 0,
    signal: null,
    durationMs: 10,
    stdout: mode === 'fail' ? '' : 'verification ok\n',
    stderr: mode === 'fail' ? 'verification failed\n' : '',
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
  };
  return { ...base, ...overrides };
}

interface Harness {
  baseDir: string;
  repo: TestGitRepo;
  repoId: string;
  baselineId: string;
  runtime: ProofrailRuntime;
  address: ServerAddress;
  uiDir: string;
  setMode(mode: VerifyMode): void;
  waitForRun(runId: string): Promise<Record<string, unknown>>;
}

async function createHarness(options: { sandbox?: SandboxAvailability } = {}): Promise<Harness> {
  const baseDir = createTestDir('proofrail-server-test-');
  const repo = createTestGitRepo();
  repo.write(
    'tests/math.test.ts',
    "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n",
  );
  repo.write('package.json', JSON.stringify({ scripts: { test: 'vitest run' }, dependencies: {} }));
  repo.write('src/math.ts', 'export const add = (a: number, b: number): number => a + b;\n');
  const commit = repo.commit('initial');
  const root = await resolveRepositoryRoot(repo.root);
  const manifest = await captureGitManifest(root, commit);

  let mode: VerifyMode = 'pass';
  const waiters: (() => void)[] = [];

  const runtime = createRuntime({
    storeDir: join(baseDir, 'store'),
    host: '127.0.0.1',
    port: 0,
    logger: silentLogger,
    uiDir: createTestUiDir(baseDir),
    sandbox: options.sandbox ?? fakeSandbox,
    processor: {
      ownerId: 'server-test-worker',
      pollIntervalMs: 50,
      leaseTtlMs: 5000,
      heartbeatIntervalMs: 500,
      verify: (request: VerificationRequest) => {
        if (mode === 'pass') {
          return Promise.resolve(verificationResult('pass'));
        }
        if (mode === 'fail') {
          return Promise.resolve(verificationResult('fail'));
        }
        return new Promise<VerificationResult>((resolve) => {
          const onAbort = (): void => {
            resolve(
              verificationResult('pass', {
                status: 'cancelled',
                exitCode: null,
                cancelled: true,
                errorCode: 'CANCELLED',
                errorMessage: 'Verification cancelled',
              }),
            );
          };
          request.signal?.addEventListener('abort', onAbort, { once: true });
          waiters.push(() => {
            resolve(verificationResult('pass'));
          });
        });
      },
    },
  });

  const { repo: repoRecord } = runtime.store.addRepository(root, 'fixture');
  const baseline = runtime.store.createBaseline({
    repoId: repoRecord.id,
    ref: 'HEAD',
    commitSha: commit,
    manifest,
  });
  const address = await runtime.start();

  return {
    baseDir,
    repo,
    repoId: repoRecord.id,
    baselineId: baseline.id,
    runtime,
    address,
    uiDir: join(baseDir, 'ui'),
    setMode(next: VerifyMode): void {
      mode = next;
      if (next !== 'wait') {
        for (const release of waiters.splice(0)) {
          release();
        }
      }
    },
    async waitForRun(runId: string): Promise<Record<string, unknown>> {
      const deadline = Date.now() + 8000;
      for (;;) {
        const response = await fetch(`${address.url}/api/runs/${runId}`, {
          headers: { accept: 'application/json' },
        });
        const body = (await response.json()) as { run: Record<string, unknown> };
        const status = String(body.run['status']);
        if (
          ['passed', 'needs_review', 'failed', 'cancelled', 'approved', 'rejected'].includes(status)
        ) {
          return body.run;
        }
        if (Date.now() > deadline) {
          throw new Error(`Run ${runId} did not finish (status ${status})`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
  };
}

async function jsonRequest(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed: unknown = text.length === 0 ? {} : JSON.parse(text);
  return {
    status: response.status,
    body: parsed as Record<string, unknown>,
    headers: response.headers,
  };
}

function responseStream(response: Response): NodeReadableStream<Uint8Array> {
  const body = response.body as unknown as NodeReadableStream<Uint8Array> | null;
  if (body === null) {
    throw new Error('Expected streaming response body');
  }
  return body;
}

function errorCodeOf(body: Record<string, unknown>): string {
  const error = body['error'];
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return '';
}

describe('Proofrail HTTP API', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.runtime.close();
    harness.repo.cleanup();
    await fs.rm(harness.baseDir, { recursive: true, force: true });
  });

  it('serves static assets with security headers, etags, compression, and HEAD support', async () => {
    const index = await fetch(`${harness.address.url}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    expect(index.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(index.headers.get('x-content-type-options')).toBe('nosniff');
    expect(index.headers.get('x-frame-options')).toBe('DENY');
    expect(index.headers.get('referrer-policy')).toBe('no-referrer');
    const etag = index.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{24}"$/);
    expect(await index.text()).toContain('Proofrail Test UI');

    const notModified = await fetch(`${harness.address.url}/`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');

    const script = await fetch(`${harness.address.url}/assets/app.js`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect(script.headers.get('content-encoding')).toBe('gzip');
    expect(script.headers.get('vary')).toBe('Accept-Encoding');
    expect(await script.text()).toContain('ui-payload-');

    const refusedBrotli = await fetch(`${harness.address.url}/assets/app.js`, {
      headers: { 'accept-encoding': 'br;q=0, gzip' },
    });
    expect(refusedBrotli.headers.get('content-encoding')).toBe('gzip');
    await refusedBrotli.arrayBuffer();

    const head = await fetch(`${harness.address.url}/assets/styles.css`, {
      method: 'HEAD',
      headers: { 'accept-encoding': 'identity' },
    });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(100);
    expect(await head.text()).toBe('');

    const favicon = await fetch(`${harness.address.url}/favicon.ico`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get('content-type')).toBe('image/svg+xml');

    const postStatic = await fetch(`${harness.address.url}/assets/app.js`, { method: 'POST' });
    expect(postStatic.status).toBe(405);
    expect(postStatic.headers.get('allow')).toBe('GET, HEAD');

    const missing = await fetch(`${harness.address.url}/missing-page`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
  });

  it('reports health, policy, and overview with caching headers', async () => {
    const health = await fetch(`${harness.address.url}/api/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBe('no-store');
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({
      status: 'ok',
      database: 'ok',
      verificationReady: true,
      sandbox: { backend: 'sandbox-exec' },
    });
    expect(healthBody['version']).toBe('0.2.0');

    const policy = await jsonRequest(`${harness.address.url}/api/policy`, 'GET');
    expect(policy.status).toBe(200);
    expect((policy.body['policy'] as Record<string, unknown>)['ruleCount']).toBeGreaterThan(10);
    expect(Array.isArray(policy.body['rules'])).toBe(true);
    expect(policy.headers.get('cache-control')).toBe('no-cache');
    expect(policy.headers.get('etag')).toMatch(/^"/);

    const overview = await jsonRequest(`${harness.address.url}/api/overview`, 'GET');
    expect(overview.status).toBe(200);
    expect(overview.body['stats']).toMatchObject({ repositories: 1, baselines: 1, runs: 0 });
    expect(overview.body['recentRuns']).toEqual([]);
    expect(Array.isArray(overview.body['reviewQueue'])).toBe(true);

    const cached = await fetch(`${harness.address.url}/api/overview`, {
      headers: { 'if-none-match': String(overview.headers.get('etag')) },
    });
    expect(cached.status).toBe(304);

    const wrongMethod = await jsonRequest(`${harness.address.url}/api/health`, 'POST', {});
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET');
    expect(errorCodeOf(wrongMethod.body)).toBe('METHOD_NOT_ALLOWED');

    const unknown = await jsonRequest(`${harness.address.url}/api/nope`, 'GET');
    expect(unknown.status).toBe(404);
  });

  it('validates repository registration and blocks cross-origin and oversized requests', async () => {
    const root = await resolveRepositoryRoot(harness.repo.root);
    const added = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', { path: root });
    expect(added.status).toBe(200);
    expect(added.body['created']).toBe(false);

    const notGit = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
      path: harness.baseDir,
    });
    expect(notGit.status).toBe(422);
    expect(errorCodeOf(notGit.body)).toBe('NOT_A_GIT_REPOSITORY');

    const missing = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
      path: join(harness.baseDir, 'does-not-exist'),
    });
    expect(missing.status).toBe(422);
    expect(errorCodeOf(missing.body)).toBe('REPOSITORY_NOT_FOUND');

    const crossOrigin = await jsonRequest(
      `${harness.address.url}/api/repos`,
      'POST',
      { path: root },
      { origin: 'http://evil.example' },
    );
    expect(crossOrigin.status).toBe(403);
    expect(errorCodeOf(crossOrigin.body)).toBe('CROSS_ORIGIN_FORBIDDEN');

    const crossSite = await jsonRequest(
      `${harness.address.url}/api/repos`,
      'POST',
      { path: root },
      { 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSite.status).toBe(403);
    expect(errorCodeOf(crossSite.body)).toBe('CROSS_ORIGIN_FORBIDDEN');

    const untrustedHost = await new Promise<{ status: number; body: string }>(
      (resolveRequest, rejectRequest) => {
        const request = httpRequest(
          `${harness.address.url}/api/health`,
          { headers: { host: 'evil.example' } },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
              body += chunk;
            });
            response.on('end', () => {
              resolveRequest({ status: response.statusCode ?? 0, body });
            });
          },
        );
        request.on('error', rejectRequest);
        request.end();
      },
    );
    expect(untrustedHost.status).toBe(403);
    expect(errorCodeOf(JSON.parse(untrustedHost.body) as Record<string, unknown>)).toBe(
      'UNTRUSTED_HOST',
    );

    const sameOrigin = await jsonRequest(
      `${harness.address.url}/api/repos`,
      'POST',
      { path: root },
      { origin: harness.address.url },
    );
    expect(sameOrigin.status).toBe(200);

    const wrongType = await fetch(`${harness.address.url}/api/repos`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ path: root }),
    });
    expect(wrongType.status).toBe(415);

    const malformed = await fetch(`${harness.address.url}/api/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(malformed.status).toBe(400);
    expect(errorCodeOf((await malformed.json()) as Record<string, unknown>)).toBe('INVALID_JSON');

    const extraField = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
      path: root,
      unexpected: true,
    });
    expect(extraField.status).toBe(400);
    expect(errorCodeOf(extraField.body)).toBe('VALIDATION_FAILED');

    const huge = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
      path: 'x'.repeat(70 * 1024),
    });
    expect(huge.status).toBe(413);
    expect(errorCodeOf(huge.body)).toBe('PAYLOAD_TOO_LARGE');

    const repos = await jsonRequest(`${harness.address.url}/api/repos`, 'GET');
    expect(repos.status).toBe(200);
    const items = repos.body['items'] as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]?.['suggestedVerifyCommand']).toBe('npm test');

    const detail = await jsonRequest(`${harness.address.url}/api/repos/${harness.repoId}`, 'GET');
    expect(detail.status).toBe(200);
    expect((detail.body['repository'] as Record<string, unknown>)['name']).toBe('fixture');

    const malformedId = await jsonRequest(`${harness.address.url}/api/repos/not-an-id`, 'GET');
    expect(malformedId.status).toBe(404);
    const absent = await jsonRequest(
      `${harness.address.url}/api/repos/repo_${'a'.repeat(20)}`,
      'GET',
    );
    expect(absent.status).toBe(404);
  });

  it('captures baselines and pages through searchable file manifests', async () => {
    harness.repo.write('src/extra.ts', 'export const extra = 1;\n');
    harness.repo.commit('add extra');
    const captured = await jsonRequest(
      `${harness.address.url}/api/repos/${harness.repoId}/baselines`,
      'POST',
      { ref: 'HEAD' },
    );
    expect(captured.status).toBe(201);
    const baseline = captured.body['baseline'] as Record<string, unknown>;
    expect(baseline['commitSha']).toMatch(/^[0-9a-f]{40}$/);
    expect(baseline['fileCount']).toBe(4);

    const invalidRef = await jsonRequest(
      `${harness.address.url}/api/repos/${harness.repoId}/baselines`,
      'POST',
      { ref: 'missing-branch' },
    );
    expect(invalidRef.status).toBe(422);
    expect(errorCodeOf(invalidRef.body)).toBe('INVALID_REF');

    const list = await jsonRequest(
      `${harness.address.url}/api/baselines?repoId=${harness.repoId}`,
      'GET',
    );
    expect(list.status).toBe(200);
    expect(list.body['total']).toBe(2);
    expect((list.body['items'] as unknown[]).length).toBe(2);

    const detail = await jsonRequest(
      `${harness.address.url}/api/baselines/${String(baseline['id'])}`,
      'GET',
    );
    expect(detail.status).toBe(200);

    const files = await jsonRequest(
      `${harness.address.url}/api/baselines/${String(baseline['id'])}/files?kind=test&q=math&limit=10`,
      'GET',
    );
    expect(files.status).toBe(200);
    expect(files.body['total']).toBe(1);
    const items = files.body['items'] as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ path: 'tests/math.test.ts', kind: 'test' });
    expect(items[0]?.['sha256']).toMatch(/^[0-9a-f]{64}$/);

    const badKind = await jsonRequest(
      `${harness.address.url}/api/baselines/${String(baseline['id'])}/files?kind=secrets`,
      'GET',
    );
    expect(badKind.status).toBe(400);

    const missingBaseline = await jsonRequest(
      `${harness.address.url}/api/baselines/bl_${'a'.repeat(20)}/files`,
      'GET',
    );
    expect(missingBaseline.status).toBe(404);
  });

  it('runs verification, exposes evidence, approves, and promotes idempotently', async () => {
    const created = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      candidateRef: 'working-tree',
      verifyCommand: 'npm test',
      verifyTimeoutSeconds: 30,
    });
    expect(created.status).toBe(201);
    const run = created.body['run'] as Record<string, unknown>;
    const runId = String(run['id']);
    expect(run['status']).toBe('queued');

    const finished = await harness.waitForRun(runId);
    expect(finished).toMatchObject({
      status: 'passed',
      verificationStatus: 'passed',
      verificationExitCode: 0,
      approvalRequired: false,
    });
    expect(finished['candidateDigest']).toMatch(/^[0-9a-f]{64}$/);

    const detail = await jsonRequest(`${harness.address.url}/api/runs/${runId}`, 'GET');
    expect(detail.status).toBe(200);
    const detailRun = detail.body['run'] as Record<string, unknown>;
    expect(detailRun['verificationStdout']).toBe('verification ok\n');
    expect((detailRun['integrityReport'] as Record<string, unknown>)['findings']).toEqual([]);
    expect(
      (detailRun['evidence'] as Record<string, unknown>[]).map((item) => item['kind']),
    ).toEqual(['baseline', 'candidate', 'integrity', 'verification']);
    expect(detail.headers.get('etag')).toMatch(/^"/);

    const promoteEarly = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/promote`,
      'POST',
    );
    expect(promoteEarly.status).toBe(409);
    expect(errorCodeOf(promoteEarly.body)).toBe('NOT_APPROVED');

    const approvalWithoutReviewer = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/approval`,
      'POST',
      { decision: 'approved', reviewer: '   ', note: 'ok' },
    );
    expect(approvalWithoutReviewer.status).toBe(400);

    const approved = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/approval`,
      'POST',
      {
        decision: 'approved',
        reviewer: 'Ada Lovelace',
        note: 'Clean change, verified evidence looks correct.',
      },
    );
    expect(approved.status).toBe(200);
    expect((approved.body['run'] as Record<string, unknown>)['status']).toBe('approved');

    const doubleDecision = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/approval`,
      'POST',
      {
        decision: 'rejected',
        reviewer: 'Ada',
        note: 'changed mind',
      },
    );
    expect(doubleDecision.status).toBe(409);

    const promoted = await jsonRequest(`${harness.address.url}/api/runs/${runId}/promote`, 'POST');
    expect(promoted.status).toBe(200);
    expect(promoted.body['alreadyPromoted']).toBe(false);
    const artifacts = promoted.body['artifacts'] as Record<string, unknown>[];
    expect(artifacts.map((artifact) => artifact['kind']).sort()).toEqual([
      'draft-pr',
      'evidence',
      'patch',
    ]);

    const again = await jsonRequest(`${harness.address.url}/api/runs/${runId}/promote`, 'POST');
    expect(again.status).toBe(200);
    expect(again.body['alreadyPromoted']).toBe(true);

    const markdown = await fetch(`${harness.address.url}/api/runs/${runId}/artifacts/draft-pr`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get('content-disposition')).toContain('draft-pr.md');
    const markdownText = await markdown.text();
    expect(markdownText).toContain('Ada Lovelace');
    expect(markdownText).toContain('Proofrail never approves or merges pull requests');

    const evidence = await fetch(`${harness.address.url}/api/runs/${runId}/artifacts/evidence`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(evidence.status).toBe(200);
    expect(evidence.headers.get('content-encoding')).toBe('gzip');
    const evidenceJson = JSON.parse(await evidence.text()) as Record<string, unknown>;
    expect(evidenceJson['schema']).toBe('proofrail.evidence.v1');

    const notFoundKind = await fetch(`${harness.address.url}/api/runs/${runId}/artifacts/unknown`);
    expect(notFoundKind.status).toBe(404);

    // Tampering with the artifact on disk is detected on download.
    const artifactRow = harness.runtime.store.getArtifactFile(runId, 'draft-pr');
    if (artifactRow === null) {
      throw new Error('Expected artifact');
    }
    await fs.writeFile(artifactRow.path, 'tampered', 'utf8');
    const tampered = await fetch(`${harness.address.url}/api/runs/${runId}/artifacts/draft-pr`);
    expect(tampered.status).toBe(500);
    expect(errorCodeOf((await tampered.json()) as Record<string, unknown>)).toBe(
      'ARTIFACT_CORRUPT',
    );

    const list = await jsonRequest(`${harness.address.url}/api/runs?status=approved`, 'GET');
    expect(list.status).toBe(200);
    expect(list.body['total']).toBe(1);

    const retryApproved = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/retry`,
      'POST',
    );
    expect(retryApproved.status).toBe(409);
  });

  it('enforces human review notes for integrity findings and supports retry after failure', async () => {
    harness.repo.write(
      'tests/math.test.ts',
      "import { expect, it } from 'vitest';\nit.skip('adds', () => { expect(1 + 1).toBe(2); });\n",
    );
    const created = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      verifyCommand: 'npm test',
    });
    const runId = String((created.body['run'] as Record<string, unknown>)['id']);
    const finished = await harness.waitForRun(runId);
    expect(finished['status']).toBe('needs_review');

    const noNote = await jsonRequest(`${harness.address.url}/api/runs/${runId}/approval`, 'POST', {
      decision: 'approved',
      reviewer: 'Grace Hopper',
      note: '   ',
    });
    expect(noNote.status).toBe(422);
    expect(errorCodeOf(noNote.body)).toBe('NOTE_REQUIRED');

    const approved = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/approval`,
      'POST',
      {
        decision: 'approved',
        reviewer: 'Grace Hopper',
        note: 'Skipping flaky test temporarily, tracked in issue 42.',
      },
    );
    expect(approved.status).toBe(200);
    expect((approved.body['run'] as Record<string, unknown>)['status']).toBe('approved');

    harness.setMode('fail');
    const failing = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      verifyCommand: 'npm test',
      verifyTimeoutSeconds: 20,
    });
    const failingId = String((failing.body['run'] as Record<string, unknown>)['id']);
    const failed = await harness.waitForRun(failingId);
    expect(failed).toMatchObject({ status: 'failed', verificationStatus: 'failed' });
    expect(failed['errorCode']).toBe('VERIFICATION_FAILED');

    const approveFailed = await jsonRequest(
      `${harness.address.url}/api/runs/${failingId}/approval`,
      'POST',
      { decision: 'approved', reviewer: 'Grace', note: 'try anyway' },
    );
    expect(approveFailed.status).toBe(409);

    const cancelFailed = await jsonRequest(
      `${harness.address.url}/api/runs/${failingId}/cancel`,
      'POST',
    );
    expect(cancelFailed.status).toBe(409);

    harness.setMode('pass');
    harness.repo.write(
      'tests/math.test.ts',
      "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n",
    );
    const retried = await jsonRequest(`${harness.address.url}/api/runs/${failingId}/retry`, 'POST');
    expect(retried.status).toBe(201);
    const retriedRun = retried.body['run'] as Record<string, unknown>;
    expect(retriedRun['retryOf']).toBe(failingId);
    const retriedFinished = await harness.waitForRun(String(retriedRun['id']));
    expect(retriedFinished['status']).toBe('passed');

    const badCreate = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      candidateRef: 'missing-ref',
      verifyCommand: 'npm test',
    });
    expect(badCreate.status).toBe(422);
    expect(errorCodeOf(badCreate.body)).toBe('INVALID_REF');

    const emptyCommand = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      verifyCommand: '   ',
    });
    expect(emptyCommand.status).toBe(400);

    const coercedTimeout = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      verifyCommand: 'npm test',
      verifyTimeoutSeconds: true,
    });
    expect(coercedTimeout.status).toBe(400);
    expect(errorCodeOf(coercedTimeout.body)).toBe('VALIDATION_FAILED');

    const noRepo = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: `repo_${'f'.repeat(20)}`,
      verifyCommand: 'npm test',
    });
    expect(noRepo.status).toBe(422);
  });

  it('supports cancelling running runs through the API', async () => {
    harness.setMode('wait');
    const created = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
      repoId: harness.repoId,
      verifyCommand: 'sleep 60',
      verifyTimeoutSeconds: 60,
    });
    const runId = String((created.body['run'] as Record<string, unknown>)['id']);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const detail = await jsonRequest(`${harness.address.url}/api/runs/${runId}`, 'GET');
      const run = detail.body['run'] as Record<string, unknown>;
      if (run['stage'] === 'verify') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelled = await jsonRequest(`${harness.address.url}/api/runs/${runId}/cancel`, 'POST');
    expect(cancelled.status).toBe(200);
    const finished = await harness.waitForRun(runId);
    expect(finished).toMatchObject({ status: 'cancelled', verificationStatus: 'cancelled' });
    const cancelAgain = await jsonRequest(
      `${harness.address.url}/api/runs/${runId}/cancel`,
      'POST',
    );
    expect(cancelAgain.status).toBe(409);
  });

  it('streams live run events over SSE with replay by last event id', async () => {
    const controller = new AbortController();
    const response = await fetch(`${harness.address.url}/api/events`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toContain('no-cache');
    const reader = responseStream(response).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes(': connected')) {
        break;
      }
    }
    expect(buffer).toContain(': connected');

    const otherRepo = createTestGitRepo();
    try {
      otherRepo.write('src/a.ts', 'export const a = 1;\n');
      otherRepo.commit('init');
      const otherRoot = await resolveRepositoryRoot(otherRepo.root);
      const add = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
        path: otherRoot,
      });
      expect(add.status).toBe(201);
    } finally {
      otherRepo.cleanup();
    }

    let eventData = '';
    for (let attempt = 0; attempt < 50 && !eventData.includes('repository.created'); attempt += 1) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n').filter((chunk) => chunk.includes('data:'));
      const match = events.find((chunk) => chunk.includes('repository.created'));
      if (match !== undefined) {
        eventData = match;
      }
    }
    expect(eventData).toContain('"type":"repository.created"');
    expect(eventData).toMatch(/id: \d+/);
    const idMatch = /id: (\d+)/.exec(eventData);
    const eventId = Number(idMatch?.[1] ?? '0');
    expect(eventId).toBeGreaterThan(0);
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const replayController = new AbortController();
    const replayResponse = await fetch(
      `${harness.address.url}/api/events?lastEventId=${String(eventId - 1)}`,
      { signal: replayController.signal },
    );
    const replayReader = responseStream(replayResponse).getReader();
    let replayText = '';
    const replayDeadline = Date.now() + 2000;
    while (!replayText.includes('repository.created') && Date.now() < replayDeadline) {
      const { value, done } = await replayReader.read();
      if (done) {
        break;
      }
      replayText += decoder.decode(value, { stream: true });
    }
    expect(replayText).toContain('repository.created');
    replayController.abort();
    await replayReader.cancel().catch(() => undefined);
  });

  it('streams events written by another process sharing the same store', async () => {
    const controller = new AbortController();
    const response = await fetch(`${harness.address.url}/api/events`, {
      signal: controller.signal,
    });
    const reader = responseStream(response).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes(': connected')) break;
    }
    expect(buffer).not.toContain('repository.created');

    const secondDb = openDatabase(harness.runtime.storeDir);
    const secondStore = createStore(secondDb.db, secondDb.path);
    try {
      secondStore.addRepository('/external/repo', 'external');
    } finally {
      secondDb.close();
    }

    const timeout = setTimeout(() => {
      controller.abort();
    }, 4000);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('repository.created')) {
          break;
        }
      }
    } catch {
      // Abort after timeout; the assertion below reports the failure.
    } finally {
      clearTimeout(timeout);
    }
    expect(buffer).toContain('"type":"repository.created"');
    expect(buffer).toContain('"name":"external"');
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  it('reports degraded health when confinement is unavailable', async () => {
    const degraded = await createHarness({
      sandbox: { backend: 'none', binaryPath: null, detail: 'not installed' },
    });
    try {
      const response = await fetch(`${degraded.address.url}/api/health`);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body['status']).toBe('degraded');
      expect(body['verificationReady']).toBe(false);
      const overview = await jsonRequest(`${degraded.address.url}/api/overview`, 'GET');
      expect(overview.body['sandbox']).toMatchObject({ backend: 'none' });
    } finally {
      await degraded.runtime.close();
      degraded.repo.cleanup();
      await fs.rm(degraded.baseDir, { recursive: true, force: true });
    }
  });

  it('allows retrying listen after an address-in-use failure', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolveListen) => {
      blocker.listen(0, '127.0.0.1', () => {
        resolveListen();
      });
    });
    const blockerAddress = blocker.address();
    if (blockerAddress === null || typeof blockerAddress === 'string') {
      blocker.close();
      throw new Error('Expected TCP address');
    }
    const server = createProofrailServer({
      store: harness.runtime.store,
      processor: { wake: () => undefined },
      logger: silentLogger,
      artifactsDir: join(harness.baseDir, 'retry-artifacts'),
      sandbox: fakeSandbox,
      uiDir: harness.uiDir,
    });
    try {
      await expect(server.listen('127.0.0.1', blockerAddress.port)).rejects.toMatchObject({
        code: 'EADDRINUSE',
      });
      await new Promise<void>((resolveClose) => {
        blocker.close(() => {
          resolveClose();
        });
      });
      const address = await server.listen('127.0.0.1', 0);
      expect(address.port).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it('fails closed on missing baselines and exposes method constraints', async () => {
    const emptyRepo = createTestGitRepo();
    try {
      emptyRepo.write('src/app.ts', 'export const app = 1;\n');
      emptyRepo.commit('init');
      const emptyRoot = await resolveRepositoryRoot(emptyRepo.root);
      const added = await jsonRequest(`${harness.address.url}/api/repos`, 'POST', {
        path: emptyRoot,
      });
      expect(added.status).toBe(201);
      const repoId = String((added.body['repository'] as Record<string, unknown>)['id']);
      const created = await jsonRequest(`${harness.address.url}/api/runs`, 'POST', {
        repoId,
        verifyCommand: 'true',
      });
      expect(created.status).toBe(409);
      expect(errorCodeOf(created.body)).toBe('BASELINE_REQUIRED');

      const wrongMethod = await jsonRequest(`${harness.address.url}/api/runs`, 'DELETE');
      expect(wrongMethod.status).toBe(405);
    } finally {
      emptyRepo.cleanup();
    }
  });
});
