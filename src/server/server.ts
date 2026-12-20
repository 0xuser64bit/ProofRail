import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import { APP_VERSION } from '../app-info.ts';
import { RULES, policySummary } from '../domain/policy.ts';
import { GitError, resolveCommit, resolveRepositoryRoot } from '../domain/git.ts';
import { captureGitManifest } from '../domain/manifest.ts';
import { suggestVerifyCommand } from '../domain/repo-inspect.ts';
import {
  StoreError,
  type ArtifactKind,
  type ProofrailStore,
  type RepositorySummary,
  type StoreEvent,
} from '../storage/store.ts';
import type { SandboxAvailability } from '../verification/sandbox.ts';
import {
  applySecurityHeaders,
  assertSameOrigin,
  HttpError,
  parseBodyWithSchema,
  parseQueryWithSchema,
  readJsonBody,
  sendError,
  sendJson,
  sendText,
} from './http.ts';
import { loadStaticAssets, serveStaticAsset, type StaticAssets } from './static.ts';
import {
  addRepositorySchema,
  baselineFilesQuerySchema,
  baselineListQuerySchema,
  captureBaselineSchema,
  createRunSchema,
  decisionSchema,
  runListQuerySchema,
} from './validation.ts';
import { promoteRun } from '../workflow/promotion.ts';

export interface ProofrailServerOptions {
  readonly store: ProofrailStore;
  readonly processor: { wake(): void };
  readonly logger: Logger;
  readonly artifactsDir: string;
  readonly sandbox: SandboxAvailability;
  readonly uiDir?: string;
  readonly startedAt?: number;
}

export interface ServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface ProofrailServer {
  listen(host: string, port: number): Promise<ServerAddress>;
  close(): Promise<void>;
  address(): ServerAddress | null;
}

const ARTIFACT_KINDS: readonly ArtifactKind[] = ['draft-pr', 'evidence', 'patch'];
const SSE_HEARTBEAT_MS = 15_000;
const SSE_POLL_MS = 750;
const MAX_SSE_CLIENTS = 64;
const SSE_MAX_BUFFERED_BYTES = 1024 * 1024;
const SAFE_ID = /^[a-z]+_[a-f0-9]{16,32}$/;
const DEFAULT_UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));

function safeGitErrorMessage(error: GitError): string {
  switch (error.code) {
    case 'INVALID_REF':
      return 'Revision is invalid or does not resolve to a commit';
    case 'REPOSITORY_NOT_FOUND':
      return 'Repository path does not exist';
    case 'REPOSITORY_NOT_DIRECTORY':
      return 'Repository path must be a directory';
    case 'NOT_A_GIT_REPOSITORY':
      return 'Path is not inside a git repository';
    case 'REPOSITORY_TOO_LARGE':
      return 'Repository contains too many files to analyze';
    case 'UNSAFE_PATH':
      return 'Repository contains an unsafe file path';
    case 'GIT_TIMEOUT':
      return 'Repository operation timed out';
    default:
      return 'Repository operation failed';
  }
}

function parseIdParam(value: string | undefined): string {
  if (value === undefined || !SAFE_ID.test(value)) {
    throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
  }
  return value;
}

function formatAddress(host: string, port: number): ServerAddress {
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return { host, port, url: `http://${displayHost}:${String(port)}` };
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Reject DNS-rebinding style requests when bound to loopback: browsers must
 * address the dashboard with a loopback hostname and the actual listening port.
 */
function assertTrustedHost(req: IncomingMessage, address: ServerAddress | null): void {
  if (address === null || !isLoopbackHostname(address.host)) {
    return;
  }
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) {
    throw new HttpError(403, 'UNTRUSTED_HOST', 'Request host is not allowed');
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    throw new HttpError(403, 'UNTRUSTED_HOST', 'Request host is not allowed');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new HttpError(403, 'UNTRUSTED_HOST', 'Request host is not allowed');
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new HttpError(403, 'UNTRUSTED_HOST', 'Request host is not allowed');
  }
  const requestPort = parsed.port.length > 0 ? parsed.port : '80';
  if (requestPort !== String(address.port)) {
    throw new HttpError(403, 'UNTRUSTED_HOST', 'Request host is not allowed');
  }
}

export function createProofrailServer(options: ProofrailServerOptions): ProofrailServer {
  const { store, processor, logger, artifactsDir, sandbox } = options;
  const startedAt = options.startedAt ?? Date.now();
  const assets: StaticAssets = loadStaticAssets(options.uiDir ?? DEFAULT_UI_DIR);
  const log = logger.child({ component: 'http' });
  const sseClients = new Map<ServerResponse, number>();
  let lastFlushedEventId = store.latestEventId();
  let flushingEvents = false;

  const deliverEvent = (client: ServerResponse, event: StoreEvent): boolean => {
    const lastId = sseClients.get(client) ?? 0;
    if (event.id <= lastId) {
      return true;
    }
    const data = JSON.stringify({
      id: event.id,
      type: event.type,
      payload: event.payload,
      createdAt: event.createdAt,
    });
    try {
      if (client.destroyed || client.writableEnded) {
        return false;
      }
      client.write(`id: ${String(event.id)}\ndata: ${data}\n\n`);
      sseClients.set(client, event.id);
      if (client.writableLength > SSE_MAX_BUFFERED_BYTES) {
        client.destroy();
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const broadcastEvent = (event: StoreEvent): void => {
    for (const client of [...sseClients.keys()]) {
      if (!deliverEvent(client, event)) {
        sseClients.delete(client);
      }
    }
  };

  function flushEvents(): void {
    if (flushingEvents) {
      return;
    }
    flushingEvents = true;
    try {
      for (;;) {
        const events = store.listEventsAfter(lastFlushedEventId, 500);
        if (events.length === 0) {
          break;
        }
        for (const event of events) {
          lastFlushedEventId = Math.max(lastFlushedEventId, event.id);
          if (sseClients.size > 0) {
            broadcastEvent(event);
          }
        }
        if (events.length < 500) {
          break;
        }
      }
    } catch (error) {
      log.error({ event: 'sse.flush_failed', err: error }, 'Event stream flush failed');
    } finally {
      flushingEvents = false;
    }
  }

  const unsubscribeStore = store.onEvent((event) => {
    if (sseClients.size === 0) {
      if (event.id > lastFlushedEventId) {
        lastFlushedEventId = event.id;
      }
      return;
    }
    flushEvents();
  });
  // Events written by another process sharing this store are picked up by polling.
  const ssePollTimer = setInterval(() => {
    if (sseClients.size > 0) {
      flushEvents();
    }
  }, SSE_POLL_MS);
  ssePollTimer.unref();

  const sseHeartbeat = setInterval(() => {
    for (const client of [...sseClients.keys()]) {
      try {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        client.write(': ping\n\n');
        if (client.writableLength > SSE_MAX_BUFFERED_BYTES) {
          client.destroy();
          sseClients.delete(client);
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeat.unref();

  function handleEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      throw new HttpError(503, 'TOO_MANY_EVENT_STREAMS', 'Too many active event streams');
    }
    const header = req.headers['last-event-id'];
    const queryValue = url.searchParams.get('lastEventId');
    const rawLastId = typeof header === 'string' ? header : queryValue;
    const parsedLastId = rawLastId === null ? Number.NaN : Number.parseInt(rawLastId, 10);
    const lastEventId =
      Number.isFinite(parsedLastId) && parsedLastId >= 0 ? parsedLastId : store.latestEventId();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(': connected\n\n');
    sseClients.set(res, lastEventId);

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    let cursor = lastEventId;
    for (let batch = 0; batch < 20; batch += 1) {
      const events = store.listEventsAfter(cursor, 500);
      if (events.length === 0) {
        break;
      }
      for (const event of events) {
        cursor = Math.max(cursor, event.id);
        if (!deliverEvent(res, event)) {
          cleanup();
          try {
            res.end();
          } catch {
            // Client already disconnected.
          }
          return;
        }
      }
      if (events.length < 500) {
        break;
      }
    }
    flushEvents();
  }

  async function repositoryResponse(
    repo: RepositorySummary,
  ): Promise<RepositorySummary & { suggestedVerifyCommand: string }> {
    return {
      ...repo,
      suggestedVerifyCommand: await suggestVerifyCommand(repo.path),
    };
  }

  function handleOverview(req: IncomingMessage, res: ServerResponse): void {
    const stats = store.dashboardStats();
    const recentRuns = store.listRuns({ limit: 6 }).items;
    const needsReview = store.listRuns({ status: 'needs_review', limit: 5 }).items;
    const passed = store.listRuns({ status: 'passed', limit: 5 }).items;
    const reviewQueue = [...needsReview, ...passed]
      .sort((left, right) =>
        left.createdAt === right.createdAt
          ? right.id.localeCompare(left.id)
          : right.createdAt.localeCompare(left.createdAt),
      )
      .slice(0, 5);
    sendJson(
      req,
      res,
      200,
      {
        stats,
        recentRuns,
        reviewQueue,
        policy: policySummary(),
        sandbox: { backend: sandbox.backend, detail: sandbox.detail },
        version: APP_VERSION,
      },
      { cacheable: true },
    );
  }

  function handleHealth(req: IncomingMessage, res: ServerResponse): void {
    let databaseOk = true;
    try {
      store.latestEventId();
    } catch {
      databaseOk = false;
    }
    const verificationReady = sandbox.backend !== 'none';
    sendJson(req, res, 200, {
      status: databaseOk && verificationReady ? 'ok' : 'degraded',
      version: APP_VERSION,
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      node: process.version,
      platform: process.platform,
      database: databaseOk ? 'ok' : 'error',
      verificationReady,
      sandbox: { backend: sandbox.backend, detail: sandbox.detail },
    });
  }

  async function createRunHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    assertSameOrigin(req);
    const body = parseBodyWithSchema(createRunSchema, await readJsonBody(req));
    const repo = store.getRepository(body.repoId);
    if (repo === null) {
      throw new HttpError(422, 'REPOSITORY_NOT_FOUND', 'Repository not found');
    }

    let baselineId: string;
    if (body.baselineId !== undefined) {
      const baseline = store.getBaseline(body.baselineId);
      if (baseline === null) {
        throw new HttpError(422, 'BASELINE_NOT_FOUND', 'Trusted baseline not found');
      }
      if (baseline.repoId !== repo.id) {
        throw new HttpError(
          422,
          'BASELINE_REPO_MISMATCH',
          'Baseline belongs to a different repository',
        );
      }
      baselineId = baseline.id;
    } else {
      const latest = store.listBaselines({ repoId: repo.id, limit: 1 });
      const first = latest.items[0];
      if (first === undefined) {
        throw new HttpError(
          409,
          'BASELINE_REQUIRED',
          'Capture a trusted baseline for this repository before starting verification',
        );
      }
      baselineId = first.id;
    }

    const candidateRef = body.candidateRef;
    let candidateKind: 'working-tree' | 'ref';
    let candidateCommitSha: string | null;
    if (candidateRef === 'working-tree') {
      candidateKind = 'working-tree';
      candidateCommitSha = null;
    } else {
      candidateKind = 'ref';
      candidateCommitSha = await resolveCommit(repo.path, candidateRef);
    }

    const run = store.createRun({
      repoId: repo.id,
      baselineId,
      candidateRef,
      candidateKind,
      candidateCommitSha,
      verifyCommand: body.verifyCommand,
      verifyTimeoutSeconds: body.verifyTimeoutSeconds,
    });
    processor.wake();
    sendJson(req, res, 201, { run });
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
    const rawSegments = url.pathname.split('/').filter((segment) => segment.length > 0);
    let segments: string[];
    try {
      segments = rawSegments.map((segment) => decodeURIComponent(segment));
    } catch {
      throw new HttpError(400, 'INVALID_PATH', 'Malformed URL path');
    }
    if (segments[0] !== 'api') {
      throw new HttpError(404, 'NOT_FOUND', 'Not found');
    }
    const resource = segments[1];
    const requireMethod = (allowed: readonly string[], actual: string): void => {
      if (!allowed.includes(actual)) {
        res.setHeader('Allow', allowed.join(', '));
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Method ${actual} is not allowed here`);
      }
    };

    if (resource === 'health' && segments.length === 2) {
      requireMethod(['GET'], method);
      handleHealth(req, res);
      return;
    }
    if (resource === 'overview' && segments.length === 2) {
      requireMethod(['GET'], method);
      handleOverview(req, res);
      return;
    }
    if (resource === 'policy' && segments.length === 2) {
      requireMethod(['GET'], method);
      sendJson(req, res, 200, { policy: policySummary(), rules: RULES }, { cacheable: true });
      return;
    }
    if (resource === 'events' && segments.length === 2) {
      requireMethod(['GET'], method);
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Use GET for event streaming');
    }

    if (resource === 'repos') {
      if (segments.length === 2) {
        requireMethod(['GET', 'POST'], method);
        if (method === 'GET') {
          const repos = store.listRepositories();
          const items = await Promise.all(repos.map((repo) => repositoryResponse(repo)));
          sendJson(req, res, 200, { items, total: items.length }, { cacheable: true });
          return;
        }
        assertSameOrigin(req);
        const body = parseBodyWithSchema(addRepositorySchema, await readJsonBody(req));
        const root = await resolveRepositoryRoot(body.path);
        const name =
          root
            .split('/')
            .filter((part) => part.length > 0)
            .at(-1) ?? 'repository';
        const { repo, created } = store.addRepository(root, name);
        sendJson(req, res, created ? 201 : 200, {
          repository: await repositoryResponse(repo),
          created,
        });
        return;
      }
      const repoId = parseIdParam(segments[2]);
      if (segments.length === 3) {
        requireMethod(['GET'], method);
        const repo = store.getRepository(repoId);
        if (repo === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Repository not found');
        }
        sendJson(
          req,
          res,
          200,
          { repository: await repositoryResponse(repo) },
          { cacheable: true },
        );
        return;
      }
      if (segments.length === 4 && segments[3] === 'baselines') {
        requireMethod(['POST'], method);
        assertSameOrigin(req);
        const repo = store.getRepository(repoId);
        if (repo === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Repository not found');
        }
        const body = parseBodyWithSchema(captureBaselineSchema, await readJsonBody(req));
        const ref = body.ref ?? 'HEAD';
        const commitSha = await resolveCommit(repo.path, ref);
        const manifest = await captureGitManifest(repo.path, commitSha);
        const baseline = store.createBaseline({ repoId: repo.id, ref, commitSha, manifest });
        sendJson(req, res, 201, { baseline });
        return;
      }
    }

    if (resource === 'baselines') {
      if (segments.length === 2) {
        requireMethod(['GET'], method);
        const query = parseQueryWithSchema(baselineListQuerySchema, url.searchParams);
        const page = store.listBaselines({
          ...(query.repoId !== undefined ? { repoId: query.repoId } : {}),
          limit: query.limit,
          offset: query.offset,
        });
        sendJson(
          req,
          res,
          200,
          {
            items: page.items,
            total: page.total,
            limit: query.limit,
            offset: query.offset,
            hasMore: query.offset + page.items.length < page.total,
          },
          { cacheable: true },
        );
        return;
      }
      const baselineId = parseIdParam(segments[2]);
      if (segments.length === 3) {
        requireMethod(['GET'], method);
        const baseline = store.getBaseline(baselineId);
        if (baseline === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Baseline not found');
        }
        sendJson(req, res, 200, { baseline }, { cacheable: true });
        return;
      }
      if (segments.length === 4 && segments[3] === 'files') {
        requireMethod(['GET'], method);
        const baseline = store.getBaseline(baselineId);
        if (baseline === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Baseline not found');
        }
        const query = parseQueryWithSchema(baselineFilesQuerySchema, url.searchParams);
        const page = store.listBaselineFiles(baselineId, {
          ...(query.q !== undefined ? { query: query.q } : {}),
          ...(query.kind !== undefined ? { kind: query.kind } : {}),
          limit: query.limit,
          offset: query.offset,
        });
        sendJson(req, res, 200, page, { cacheable: true });
        return;
      }
    }

    if (resource === 'runs') {
      if (segments.length === 2) {
        if (method === 'GET') {
          const query = parseQueryWithSchema(runListQuerySchema, url.searchParams);
          const page = store.listRuns({
            ...(query.status !== undefined ? { status: query.status } : {}),
            ...(query.repoId !== undefined ? { repoId: query.repoId } : {}),
            limit: query.limit,
            offset: query.offset,
          });
          sendJson(
            req,
            res,
            200,
            {
              items: page.items,
              total: page.total,
              limit: query.limit,
              offset: query.offset,
              hasMore: query.offset + page.items.length < page.total,
            },
            { cacheable: true },
          );
          return;
        }
        requireMethod(['POST'], method);
        await createRunHandler(req, res);
        return;
      }
      const runId = parseIdParam(segments[2]);
      if (segments.length === 3) {
        requireMethod(['GET'], method);
        const run = store.getRun(runId);
        if (run === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Run not found');
        }
        sendJson(req, res, 200, { run }, { cacheable: true });
        return;
      }
      const action = segments[3];
      if (segments.length === 4 && action === 'cancel') {
        requireMethod(['POST'], method);
        assertSameOrigin(req);
        const result = store.requestCancel(runId);
        if (result.outcome === 'not_found') {
          throw new HttpError(404, 'NOT_FOUND', 'Run not found');
        }
        if (result.outcome === 'not_cancellable') {
          throw new HttpError(409, 'RUN_NOT_CANCELLABLE', 'Run is already finished');
        }
        sendJson(req, res, 200, { run: result.run });
        return;
      }
      if (segments.length === 4 && action === 'retry') {
        requireMethod(['POST'], method);
        assertSameOrigin(req);
        const result = store.retryRun(runId);
        if (!result.ok) {
          if (result.code === 'NOT_FOUND') {
            throw new HttpError(404, 'NOT_FOUND', 'Run not found');
          }
          throw new HttpError(
            409,
            'RUN_NOT_RETRYABLE',
            'Only failed, cancelled, or rejected runs can be retried',
          );
        }
        processor.wake();
        sendJson(req, res, 201, { run: result.run });
        return;
      }
      if (segments.length === 4 && action === 'approval') {
        requireMethod(['POST'], method);
        assertSameOrigin(req);
        const body = parseBodyWithSchema(decisionSchema, await readJsonBody(req));
        const result = store.decideRun({
          runId,
          decision: body.decision,
          reviewer: body.reviewer,
          note: body.note,
        });
        if (!result.ok) {
          switch (result.code) {
            case 'NOT_FOUND':
              throw new HttpError(404, 'NOT_FOUND', 'Run not found');
            case 'NOT_REVIEWABLE':
              throw new HttpError(
                409,
                'RUN_NOT_REVIEWABLE',
                'Run is not awaiting a review decision',
              );
            case 'NOTE_REQUIRED':
              throw new HttpError(
                422,
                'NOTE_REQUIRED',
                'A reviewer note is required when integrity findings need approval',
              );
            case 'VERIFICATION_NOT_PASSED':
              throw new HttpError(
                409,
                'VERIFICATION_NOT_PASSED',
                'Independent verification must pass before a review decision',
              );
          }
        }
        sendJson(req, res, 200, { run: result.run });
        return;
      }
      if (segments.length === 4 && action === 'promote') {
        requireMethod(['POST'], method);
        assertSameOrigin(req);
        const result = await promoteRun({ store, runId, artifactsDir });
        if (!result.ok) {
          switch (result.code) {
            case 'NOT_FOUND':
              throw new HttpError(404, 'NOT_FOUND', result.message);
            case 'NOT_APPROVED':
              throw new HttpError(409, 'NOT_APPROVED', result.message);
            case 'VERIFICATION_NOT_PASSED':
              throw new HttpError(409, 'VERIFICATION_NOT_PASSED', result.message);
            case 'PROMOTION_FAILED':
              throw new HttpError(500, 'PROMOTION_FAILED', result.message);
          }
        }
        sendJson(req, res, 200, {
          runId: result.runId,
          alreadyPromoted: result.alreadyPromoted,
          artifacts: result.artifacts,
        });
        return;
      }
      if (segments.length === 5 && action === 'artifacts') {
        requireMethod(['GET'], method);
        const rawKind = segments[4];
        if (rawKind === undefined || !(ARTIFACT_KINDS as readonly string[]).includes(rawKind)) {
          throw new HttpError(404, 'NOT_FOUND', 'Artifact not found');
        }
        const kind = rawKind as ArtifactKind;
        const artifact = store.getArtifactFile(runId, kind);
        if (artifact === null) {
          throw new HttpError(404, 'NOT_FOUND', 'Artifact not found');
        }
        const rootDir = resolve(artifactsDir);
        const filePath = resolve(artifact.path);
        if (!filePath.startsWith(`${rootDir}${sep}`)) {
          throw new HttpError(
            500,
            'ARTIFACT_PATH_INVALID',
            'Artifact path is outside the artifact store',
          );
        }
        let content: Buffer;
        try {
          content = await fs.readFile(filePath);
        } catch {
          throw new HttpError(404, 'ARTIFACT_MISSING', 'Artifact file is missing');
        }
        const actualDigest = createHash('sha256').update(content).digest('hex');
        if (actualDigest !== artifact.sha256) {
          log.error(
            { event: 'artifact.integrity_failed', runId, kind },
            'Stored artifact digest does not match recorded evidence',
          );
          throw new HttpError(500, 'ARTIFACT_CORRUPT', 'Artifact failed integrity verification');
        }
        const safeFilename = artifact.filename.replaceAll(/[^A-Za-z0-9._-]/g, '_');
        const contentType =
          kind === 'evidence' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
        sendText(
          req,
          res,
          200,
          content,
          contentType,
          { 'Content-Disposition': `inline; filename="${safeFilename}"` },
          { compress: true },
        );
        return;
      }
    }

    throw new HttpError(404, 'NOT_FOUND', 'Endpoint not found');
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res);
    const started = performance.now();
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      sendError(req, res, 400, 'INVALID_URL', 'Malformed request URL');
      return;
    }
    const pathname = url.pathname;

    if (pathname.startsWith('/api/') && pathname !== '/api/events') {
      res.once('finish', () => {
        log.info(
          {
            event: 'http.request',
            method: req.method ?? 'GET',
            path: pathname,
            status: res.statusCode,
            durationMs: Math.round(performance.now() - started),
          },
          'HTTP request',
        );
      });
    }

    try {
      assertTrustedHost(req, listeningAddress);
      if (pathname === '/api/events' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (req.method === 'HEAD') {
          res.setHeader('Allow', 'GET');
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Use GET for event streaming');
        }
        handleEvents(req, res, url);
        return;
      }
      if (serveStaticAsset(req, res, pathname, assets)) {
        return;
      }
      if (!pathname.startsWith('/api/')) {
        throw new HttpError(404, 'NOT_FOUND', 'Page not found');
      }
      await handleApi(req, res, url);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      if (error instanceof HttpError) {
        sendError(req, res, error.status, error.code, error.message, error.details);
        return;
      }
      if (error instanceof GitError) {
        log.warn(
          { event: 'http.git_error', code: error.code, path: pathname, detail: error.detail },
          'Repository operation failed',
        );
        sendError(req, res, 422, error.code, safeGitErrorMessage(error));
        return;
      }
      if (error instanceof StoreError) {
        if (error.code === 'REPOSITORY_NOT_FOUND' || error.code === 'BASELINE_NOT_FOUND') {
          sendError(req, res, 404, 'NOT_FOUND', 'Resource not found');
          return;
        }
        if (error.code === 'BASELINE_REPO_MISMATCH') {
          sendError(req, res, 422, error.code, error.message);
          return;
        }
        log.error({ event: 'http.store_error', code: error.code, path: pathname }, 'Store error');
        sendError(req, res, 500, 'INTERNAL_ERROR', 'Internal server error');
        return;
      }
      log.error(
        { event: 'http.unhandled_error', method: req.method ?? 'GET', path: pathname, err: error },
        'Unhandled request error',
      );
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  }

  let httpServer: Server | null = null;
  let listeningAddress: ServerAddress | null = null;

  return {
    async listen(host: string, port: number): Promise<ServerAddress> {
      if (httpServer !== null) {
        throw new Error('Server is already listening');
      }
      const server = createServer((req, res) => {
        void handleRequest(req, res);
      });
      server.requestTimeout = 30_000;
      server.headersTimeout = 15_000;
      server.keepAliveTimeout = 5_000;
      httpServer = server;
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (error: Error): void => {
          server.removeListener('listening', onListening);
          if (httpServer === server) {
            httpServer = null;
          }
          rejectListen(error);
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolveListen();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        httpServer = null;
        throw new Error('Server did not bind to a TCP address');
      }
      listeningAddress = formatAddress(host, address.port);
      return listeningAddress;
    },

    async close(): Promise<void> {
      unsubscribeStore();
      clearInterval(ssePollTimer);
      clearInterval(sseHeartbeat);
      for (const client of [...sseClients.keys()]) {
        try {
          client.end();
        } catch {
          // Client socket already closed.
        }
      }
      sseClients.clear();
      const server = httpServer;
      httpServer = null;
      listeningAddress = null;
      if (server === null) {
        return;
      }
      await new Promise<void>((resolveClose) => {
        let finished = false;
        const done = (): void => {
          if (finished) {
            return;
          }
          finished = true;
          resolveClose();
        };
        const forceTimer = setTimeout(() => {
          server.closeAllConnections();
          done();
        }, 1500);
        forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          done();
        });
        server.closeIdleConnections();
      });
    },

    address(): ServerAddress | null {
      return listeningAddress;
    },
  };
}
