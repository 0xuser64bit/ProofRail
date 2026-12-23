import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createTestDir, createTestGitRepo } from './helpers/git-repo.ts';
import { detectSandbox } from '../src/verification/sandbox.ts';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const baseEnv = { PATH: process.env['PATH'] ?? '', PROOFRAIL_LOG_LEVEL: 'silent' };

function run(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
  cwd = projectRoot,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['src/main.ts', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
    timeout: 30_000,
  });
}

async function runAsync(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
  timeoutMs = 30_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['src/main.ts', ...args], {
    cwd: projectRoot,
    env: { ...baseEnv, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, timeoutMs);
  const status = await new Promise<number | null>((resolveExit) => {
    child.once('exit', (code) => {
      resolveExit(code);
    });
  });
  clearTimeout(timer);
  return { status, stdout, stderr };
}

function runJson(args: readonly string[]): {
  status: number | null;
  body: Record<string, unknown>;
  stderr: string;
} {
  const result = run([...args, '--json']);
  expect(result.status, result.stderr).toBe(0);
  const parsed: unknown = JSON.parse(result.stdout);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Expected JSON object output');
  }
  return { status: result.status, body: parsed as Record<string, unknown>, stderr: result.stderr };
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Unable to allocate port'));
        return;
      }
      const port = address.port;
      server.close(() => {
        resolvePort(port);
      });
    });
  });
}

async function waitForCheck(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('proofrail CLI', () => {
  it('prints usage with no arguments and from --help without configuration', () => {
    for (const args of [[], ['--help'], ['-h']]) {
      const result = run(args, { PROOFRAIL_ENV: 'invalid' });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('Usage: proofrail <command> [options]');
      expect(result.stdout).toContain('baseline capture');
      expect(result.stdout).toContain('verify --repo');
      expect(result.stdout).toContain('nightshift <run|watch|resume|start|gate|demo|report>');
      expect(result.stdout).not.toContain('No product workflows are implemented');
    }
  });

  it.each(['--version', '-v'])('%s prints the version without loading configuration', (flag) => {
    const result = run([flag], { PROOFRAIL_ENV: 'invalid' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('proofrail 0.2.0\n');
  });

  it('prints command-specific help without loading configuration', () => {
    const result = run(['verify', '--help'], { PROOFRAIL_ENV: 'invalid' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Usage: proofrail verify');
    expect(result.stdout).toContain('--candidate');
  });

  it('fails safely and clearly on invalid configuration without echoing values', () => {
    const invalidEnvironment = 'staging-secret-sentinel';
    const invalidLogLevel = 'verbose-secret-sentinel';
    const result = run(['doctor'], {
      PROOFRAIL_ENV: invalidEnvironment,
      PROOFRAIL_LOG_LEVEL: invalidLogLevel,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Invalid Proofrail configuration:');
    expect(result.stderr).toContain('PROOFRAIL_ENV');
    expect(result.stderr).toContain('PROOFRAIL_LOG_LEVEL');
    expect(result.stderr).not.toContain(invalidEnvironment);
    expect(result.stderr).not.toContain(invalidLogLevel);
  });

  it('rejects unknown commands and options with exit code 2', () => {
    const unknownCommand = run(['--unknown']);
    expect(unknownCommand.status).toBe(2);
    expect(unknownCommand.stdout).toBe('');
    expect(unknownCommand.stderr).toContain('Unknown command: --unknown');
    expect(unknownCommand.stderr).toContain('Usage: proofrail <command> [options]');

    const unknownOption = run(['repo', 'list', '--bogus']);
    expect(unknownOption.status).toBe(2);
    expect(unknownOption.stderr).toContain('Unknown option --bogus');

    const missingValue = run(['verify', '--repo']);
    expect(missingValue.status).toBe(2);
    expect(missingValue.stderr).toContain('Option --repo requires a value');

    const emptyStore = run(['repo', 'list', '--store', '']);
    expect(emptyStore.status).toBe(2);
    expect(emptyStore.stderr).toContain('Option --store requires a non-empty path');

    const badStatus = run(['runs', 'list', '--status', 'bogus']);
    expect(badStatus.status).toBe(2);
    expect(badStatus.stderr).toContain('Status must be one of');
  });

  it('reports doctor diagnostics for store, git and sandbox', async () => {
    const dir = createTestDir('proofrail-cli-doctor-');
    try {
      const result = run(['doctor', '--store', join(dir, 'store'), '--json']);
      expect(result.status, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        version: '0.2.0',
        store: { ok: true, schemaVersion: 2, repositories: 0 },
        sandbox: { backend: detectSandbox().backend },
      });
      expect(parsed['git']).toMatch(/^git version /);
      expect(existsSync(join(dir, 'store', 'proofrail.sqlite'))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('runs the full baseline → verify → review → promote workflow', async () => {
    const repo = createTestGitRepo();
    const storeDir = createTestDir('proofrail-cli-store-');
    try {
      repo.write(
        'tests/math.test.ts',
        "import { it, expect } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n",
      );
      repo.write('package.json', JSON.stringify({ scripts: { test: 'node verify.mjs' } }));
      repo.write('verify.mjs', "console.log('verification passed');\n");
      repo.write('src/math.ts', 'export const add = (a: number, b: number): number => a + b;\n');
      repo.commit('initial');

      const added = runJson(['repo', 'add', repo.root, '--store', storeDir]);
      expect(added.body).toMatchObject({
        created: true,
        repository: { name: 'repo', suggestedVerifyCommand: 'npm test' },
      });
      const repoRecord = added.body['repository'] as Record<string, unknown>;

      const listed = runJson(['repo', 'list', '--store', storeDir]);
      expect(listed.body['total']).toBe(1);

      const baseline = runJson(['baseline', 'capture', '--repo', repo.root, '--store', storeDir]);
      const baselineRecord = baseline.body['baseline'] as Record<string, unknown>;
      expect(baselineRecord).toMatchObject({ ref: 'HEAD', fileCount: 4, testFileCount: 1 });
      expect(String(baselineRecord['manifestDigest'])).toMatch(/^[0-9a-f]{64}$/);

      repo.write('src/math.ts', 'export const add = (a: number, b: number): number => b + a;\n');
      const sandbox = detectSandbox();
      const verify = run([
        'verify',
        '--repo',
        repo.root,
        '--command',
        'node verify.mjs',
        '--store',
        storeDir,
        '--json',
      ]);

      if (sandbox.backend === 'none') {
        expect(verify.status).toBe(1);
        const detail = JSON.parse(verify.stdout) as Record<string, unknown>;
        expect(detail).toMatchObject({
          status: 'failed',
          verificationStatus: 'error',
          errorCode: 'SANDBOX_UNAVAILABLE',
        });
        return;
      }

      expect(verify.status, verify.stderr).toBe(0);
      const detail = JSON.parse(verify.stdout) as Record<string, unknown>;
      expect(detail).toMatchObject({
        status: 'passed',
        verificationStatus: 'passed',
        verificationExitCode: 0,
        verificationStdout: 'verification passed\n',
      });
      expect((detail['integrityReport'] as Record<string, unknown>)['findings']).toEqual([]);
      const runId = String(detail['id']);

      const shown = runJson(['runs', 'show', runId, '--store', storeDir]);
      expect(shown.body['id']).toBe(runId);
      const extraShowArg = run(['runs', 'show', runId, 'extra', '--store', storeDir]);
      expect(extraShowArg.status).toBe(2);
      expect(extraShowArg.stderr).toContain('Unexpected argument: extra');
      const runList = runJson(['runs', 'list', '--store', storeDir]);
      expect(runList.body['total']).toBe(1);

      const reviewEarly = run(['promote', runId, '--store', storeDir]);
      expect(reviewEarly.status).toBe(2);
      expect(reviewEarly.stderr).toContain('approved by a human reviewer');

      const review = runJson([
        'review',
        runId,
        '--decision',
        'approve',
        '--reviewer',
        'Ada Lovelace',
        '--note',
        'Reviewed the diff and evidence.',
        '--store',
        storeDir,
      ]);
      expect((review.body['run'] as Record<string, unknown>)['status']).toBe('approved');

      const promoted = runJson(['promote', runId, '--store', storeDir]);
      expect(promoted.body['alreadyPromoted']).toBe(false);
      expect((promoted.body['artifacts'] as unknown[]).length).toBe(3);
      const bundleDir = join(storeDir, 'artifacts', runId);
      expect(existsSync(join(bundleDir, 'draft-pr.md'))).toBe(true);
      expect(existsSync(join(bundleDir, 'evidence.json'))).toBe(true);
      expect(existsSync(join(bundleDir, 'candidate.patch'))).toBe(true);
      const markdown = await fs.readFile(join(bundleDir, 'draft-pr.md'), 'utf8');
      expect(markdown).toContain('Ada Lovelace');

      const promotedAgain = runJson(['promote', runId, '--store', storeDir]);
      expect(promotedAgain.body['alreadyPromoted']).toBe(true);

      // A weakened test requires a human note and returns exit code 3.
      repo.write(
        'tests/math.test.ts',
        "import { it, expect } from 'vitest';\nit.skip('adds', () => { expect(1 + 1).toBe(2); });\n",
      );
      const weakened = run([
        'verify',
        '--repo',
        repo.root,
        '--command',
        'node verify.mjs',
        '--store',
        storeDir,
        '--json',
      ]);
      expect(weakened.status).toBe(3);
      const weakenedRun = JSON.parse(weakened.stdout) as Record<string, unknown>;
      expect(weakenedRun['status']).toBe('needs_review');
      const weakenedId = String(weakenedRun['id']);

      const missingNote = run([
        'review',
        weakenedId,
        '--decision',
        'approve',
        '--reviewer',
        'Grace Hopper',
        '--store',
        storeDir,
      ]);
      expect(missingNote.status).toBe(2);
      expect(missingNote.stderr).toContain('--note is required');

      const approvedWithNote = run([
        'review',
        weakenedId,
        '--decision',
        'approve',
        '--reviewer',
        'Grace Hopper',
        '--note',
        'Approved temporary skip.',
        '--store',
        storeDir,
      ]);
      expect(approvedWithNote.status, approvedWithNote.stderr).toBe(0);
      expect(approvedWithNote.stdout).toContain('status: approved');

      // Invalid refs fail with exit 1.
      const invalidCandidate = run([
        'verify',
        '--repo',
        repo.root,
        '--command',
        'node verify.mjs',
        '--candidate',
        'missing-branch',
        '--store',
        storeDir,
      ]);
      expect(invalidCandidate.status).toBe(1);
      expect(invalidCandidate.stderr).toContain('does not resolve');

      expect(repoRecord['path']).toBe(await fs.realpath(repo.root));
    } finally {
      repo.cleanup();
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('auto-captures a baseline when none exists and keeps JSON stdout pure', async () => {
    const repo = createTestGitRepo();
    const storeDir = createTestDir('proofrail-cli-store-');
    try {
      repo.write('tests/a.test.ts', "it('ok', () => { expect(1).toBe(1); });\n");
      repo.write('verify.mjs', "console.log('ok');\n");
      repo.commit('initial');
      const result = run([
        'verify',
        '--repo',
        repo.root,
        '--command',
        'node verify.mjs',
        '--store',
        storeDir,
        '--json',
      ]);
      if (detectSandbox().backend === 'none') {
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ errorCode: 'SANDBOX_UNAVAILABLE' });
      } else {
        expect(result.status, result.stderr).toBe(0);
        const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(parsed['status']).toBe('passed');
      }
      expect(result.stderr).toContain('Captured initial trusted baseline');
    } finally {
      repo.cleanup();
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('keeps CLI verify runs owned by their live process when serve shares the store', async () => {
    const repo = createTestGitRepo();
    const storeDir = createTestDir('proofrail-cli-shared-store-');
    const port = await freePort();
    const server = spawn(
      process.execPath,
      ['src/main.ts', 'serve', '--store', storeDir, '--port', String(port)],
      {
        cwd: projectRoot,
        env: { PATH: process.env['PATH'] ?? '', PROOFRAIL_LOG_LEVEL: 'info' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let serverLog = '';
    server.stdout.on('data', (chunk: Buffer) => {
      serverLog += chunk.toString('utf8');
    });
    try {
      repo.write('tests/a.test.ts', "it('ok', () => { expect(1).toBe(1); });\n");
      repo.write('verify.mjs', "console.log('ok');\n");
      repo.commit('initial');
      await waitForCheck(() => serverLog.includes('server.listening'), 8000);
      const result = await runAsync([
        'verify',
        '--repo',
        repo.root,
        '--command',
        'node -e "setTimeout(()=>{}, 2500)"',
        '--store',
        storeDir,
        '--json',
      ]);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed['attempt']).toBe(1);
      expect(parsed['status']).toBe(detectSandbox().backend === 'none' ? 'failed' : 'passed');
      expect(serverLog).not.toContain('processor.recovered');
    } finally {
      if (server.exitCode === null) {
        await new Promise<void>((resolveExit) => {
          server.once('exit', () => {
            resolveExit();
          });
          server.kill('SIGTERM');
        });
      }
      repo.cleanup();
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('runs the keyless Night Shift pull-the-plug demo through the CLI', async () => {
    const dir = mkdtempSync(join(projectRoot, '.proofrail-test-nightshift-cli-'));
    try {
      const result = run([
        'nightshift',
        'demo',
        '--dir',
        dir,
        '--shift-id',
        'shift_cli_demo',
        '--json',
      ]);
      expect(result.status, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed['crash']).toMatchObject({ signal: 'SIGKILL' });
      expect(parsed['counts']).toEqual({ fetch: 1, triage: 1, repair: 2, verify: 1, report: 1 });
      expect(parsed['outcome']).toMatchObject({ mode: 'demo', status: 'completed' });
      expect(existsSync(join(dir, 'shift_cli_demo', 'morning-report.md'))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects a live Night Shift run without repository and command arguments', () => {
    const result = run(['nightshift', 'run']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Live run requires --repo');
    expect(result.stderr).toContain('Usage: proofrail nightshift');
  });

  it('serves the real dashboard and API and shuts down gracefully on SIGTERM', async () => {
    const storeDir = createTestDir('proofrail-cli-serve-');
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ['src/main.ts', 'serve', '--store', storeDir, '--port', String(port)],
      {
        cwd: projectRoot,
        env: {
          PATH: process.env['PATH'] ?? '',
          PROOFRAIL_LOG_LEVEL: 'info',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    try {
      await waitForCheck(() => stdout.includes('server.listening'), 8000);
      const url = `http://127.0.0.1:${String(port)}`;
      const healthResponse = await fetch(`${url}/api/health`);
      expect(healthResponse.status).toBe(200);
      const health = (await healthResponse.json()) as Record<string, unknown>;
      const sandboxReady = detectSandbox().backend !== 'none';
      expect(health['status']).toBe(sandboxReady ? 'ok' : 'degraded');
      expect(health['verificationReady']).toBe(sandboxReady);
      const indexResponse = await fetch(`${url}/`);
      expect(indexResponse.status).toBe(200);
      expect(indexResponse.headers.get('content-security-policy')).toContain("default-src 'self'");
      const indexHtml = await indexResponse.text();
      expect(indexHtml).toContain('Proofrail');
      expect(indexHtml).toContain('/assets/app.js');
      const appResponse = await fetch(`${url}/assets/app.js`);
      expect(appResponse.status).toBe(200);
      expect(appResponse.headers.get('content-type')).toContain('text/javascript');
      const cssResponse = await fetch(`${url}/assets/styles.css`);
      expect(cssResponse.status).toBe(200);
      expect(cssResponse.headers.get('content-type')).toContain('text/css');

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once('exit', (code) => {
          resolveExit(code);
        });
        child.kill('SIGTERM');
      });
      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).toContain('"event":"server.listening"');
      expect(stdout).toContain('"event":"runtime.stopped"');
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });
});
