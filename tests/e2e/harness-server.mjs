import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_VERSION } from '../../src/app-info.ts';
import { createLogger } from '../../src/logging/logger.ts';
import { createRuntime } from '../../src/runtime.ts';
import { detectSandbox } from '../../src/verification/sandbox.ts';

const port = Number(process.env['PROOFRAIL_E2E_PORT'] ?? '4399');
const storeDir = mkdtempSync(join(tmpdir(), 'proofrail-e2e-store-'));
const logger = createLogger(
  {
    service: 'proofrail',
    version: APP_VERSION,
    environment: 'test',
    level: 'silent',
  },
  process.stdout,
);

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toolVersions(sandbox) {
  return {
    proofrail: APP_VERSION,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: 'e2e',
    git: 'git version e2e',
    sandbox,
  };
}

// Browser tests exercise the real runtime, store, integrity engine, workspace
// snapshotting, SSE stream and UI. Only sandboxed process execution is replaced
// with a deterministic test double so browser coverage works on every host.
async function deterministicVerifier(request) {
  const startedAt = new Date().toISOString();
  const sandbox = detectSandbox().backend === 'none' ? 'sandbox-exec' : detectSandbox().backend;
  const base = {
    status: 'passed',
    exitCode: 0,
    signal: null,
    durationMs: 150,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
    errorCode: null,
    errorMessage: null,
    sandbox,
    toolVersions: toolVersions(sandbox),
    startedAt,
    finishedAt: startedAt,
  };

  if (request.command.includes('slow-command')) {
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 8000);
      if (request.signal?.aborted) {
        finish();
        return;
      }
      request.signal?.addEventListener('abort', finish, { once: true });
    });
    if (request.signal?.aborted) {
      const finishedAt = new Date().toISOString();
      return {
        ...base,
        status: 'cancelled',
        exitCode: null,
        cancelled: true,
        errorCode: 'CANCELLED',
        errorMessage: 'Verification cancelled',
        finishedAt,
      };
    }
  }

  await delay(260);
  const finishedAt = new Date().toISOString();
  if (request.command.includes('fail-command')) {
    return {
      ...base,
      status: 'failed',
      exitCode: 2,
      stderr: 'simulated verification failure\n',
      finishedAt,
    };
  }
  if (request.command.includes('timeout-command')) {
    return {
      ...base,
      status: 'timed_out',
      exitCode: null,
      timedOut: true,
      errorCode: 'VERIFICATION_TIMED_OUT',
      errorMessage: `Verification timed out after ${String(request.timeoutSeconds)}s`,
      finishedAt,
    };
  }
  return {
    ...base,
    stdout: `verification passed for ${request.command}\n`,
    finishedAt,
  };
}

const runtime = createRuntime({
  storeDir,
  host: '127.0.0.1',
  port,
  logger,
  processor: {
    ownerId: 'e2e-worker',
    pollIntervalMs: 40,
    leaseTtlMs: 5000,
    heartbeatIntervalMs: 1000,
    verify: deterministicVerifier,
  },
});

let closing = false;
async function shutdown() {
  if (closing) {
    return;
  }
  closing = true;
  try {
    await runtime.close();
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});

const address = await runtime.start();
process.stdout.write(`PROOFRAIL_E2E_READY ${address.url}\n`);
