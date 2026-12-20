import { promises as fs } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildSanitizedEnv,
  buildSandboxExecProfile,
  buildSandboxInvocation,
  detectSandbox,
  SandboxUnavailableError,
} from './sandbox.ts';
import { runVerification, sanitizeOutput } from './runner.ts';

const sandbox = detectSandbox();

describe('sandbox configuration', () => {
  it('builds a Seatbelt profile that denies network and writes outside the run directory', () => {
    const profile = buildSandboxExecProfile(
      '/tmp/run"one',
      '/tmp/run"one/workspace',
      '/tmp/run"one/tmp',
    );

    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(deny file-write* (subpath "/"))');
    expect(profile).toContain(
      '(allow file-write* (subpath "/tmp/run\\"one") (literal "/dev/null"))',
    );
    expect(profile).toContain('(deny file-read* (subpath "/Users")');
    expect(profile).toContain('(subpath "/private/var/folders")');
    expect(profile).toContain('(allow file-read* (literal "/private/tmp") (literal "/tmp")');
    expect(profile).toContain('(subpath "/tmp/run\\"one")');
  });

  it('builds a bubblewrap invocation with namespaces, minimal binds, and cleared env', () => {
    const invocation = buildSandboxInvocation({
      backend: { backend: 'bwrap', binaryPath: '/usr/bin/bwrap', detail: 'test bwrap' },
      command: 'node test.js',
      workspaceDir: '/tmp/run/workspace',
      tmpDir: '/tmp/run/tmp',
      baseDir: '/tmp/run',
    });

    expect(invocation.file).toBe('/usr/bin/bwrap');
    expect(invocation.env).toEqual({});
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--tmpfs',
        '/',
        '--bind',
        '/tmp/run',
        '/tmp/run',
        '--chdir',
        '/tmp/run/workspace',
        '--clearenv',
      ]),
    );
    expect(invocation.args).toContain('--ro-bind');
    expect(invocation.args).toContain('--proc');
    expect(invocation.args.slice(-3)).toEqual(['/bin/sh', '-c', 'node test.js']);
    const homeIndex = invocation.args.indexOf('HOME');
    expect(homeIndex).toBeGreaterThan(-1);
    expect(invocation.args[homeIndex + 1]).toBe('/tmp/run/tmp');
  });

  it('builds a sanitized environment without inheriting host variables', () => {
    process.env['PROOFRAIL_TEST_SECRET_CANARY'] = 'must-not-leak';
    try {
      const env = buildSanitizedEnv('/sandbox/tmp');
      expect(env['HOME']).toBe('/sandbox/tmp');
      expect(env['TMPDIR']).toBe('/sandbox/tmp');
      expect(env['PATH']).not.toContain('/sandbox/tmp');
      expect(Object.values(env)).not.toContain('must-not-leak');
      expect(env['PROOFRAIL_TEST_SECRET_CANARY']).toBeUndefined();
      expect(env['CI']).toBe('true');
    } finally {
      delete process.env['PROOFRAIL_TEST_SECRET_CANARY'];
    }
  });

  it('fails closed when no confinement backend is available', () => {
    expect(() =>
      buildSandboxInvocation({
        backend: { backend: 'none', binaryPath: null, detail: 'not installed' },
        command: 'true',
        workspaceDir: '/w',
        tmpDir: '/t',
        baseDir: '/b',
      }),
    ).toThrow(SandboxUnavailableError);
  });

  it('redacts credentials and strips terminal control sequences from output', () => {
    const dirty =
      '\u001b[31mAuthorization: Bearer abcdefghijklmnop\u001b[0m\n' +
      'token=supersecret123 password: "hunter2" ghp_abcdefghijklmnopqrstuvwx\n' +
      'Authorization: Basic dXNlcjpwYXNzd29yZA==\n' +
      'AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz1234567890\n' +
      '-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretmaterial\n-----END PRIVATE KEY-----\n' +
      'postgres://user:dbpassword@db.example/app\n' +
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123\n' +
      'clean line\u0000with null';
    const clean = sanitizeOutput(dirty);

    expect(clean).not.toContain('abcdefghijklmnop');
    expect(clean).not.toContain('supersecret123');
    expect(clean).not.toContain('hunter2');
    expect(clean).not.toContain('ghp_abcdefghijklmnopqrstuvwx');
    expect(clean).not.toContain('dXNlcjpwYXNzd29yZA==');
    expect(clean).not.toContain('abcdefghijklmnopqrstuvwxyz1234567890');
    expect(clean).not.toContain('secretmaterial');
    expect(clean).not.toContain('dbpassword');
    expect(clean).not.toContain('signature123');
    expect(clean).not.toContain('\u001b');
    expect(clean).not.toContain('\u0000');
    expect(clean).toContain('Authorization: Bearer [redacted]');
    expect(clean).toContain('Authorization: Basic [redacted]');
    expect(clean).toContain('AWS_SECRET_ACCESS_KEY=[redacted]');
    expect(clean).toContain('[redacted private key]');
    expect(clean).toContain('postgres://[redacted]@db.example/app');
    expect(clean).toContain('jwt=[redacted]');
    expect(clean).toContain('token=[redacted]');
    expect(clean).toContain('clean linewith null');
  });
});

describe('independent verification runner', () => {
  let baseDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(join(tmpdir(), 'proofrail-runner-test-'));
    workspaceDir = join(baseDir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  async function script(name: string, content: string): Promise<string> {
    await fs.writeFile(join(workspaceDir, name), content, 'utf8');
    return name;
  }

  if (sandbox.backend === 'none') {
    it('returns a fail-closed error when confinement is unavailable', async () => {
      await script('ok.mjs', 'console.log("ok");');
      const result = await runVerification(
        { command: 'node ok.mjs', workspaceDir, baseDir, timeoutSeconds: 10 },
        { sandbox },
      );
      expect(result.status).toBe('error');
      expect(result.errorCode).toBe('SANDBOX_UNAVAILABLE');
      expect(result.toolVersions.sandbox).toBe('none');
    });
  } else {
    it('runs a command inside confinement with sanitized environment and captures output', async () => {
      process.env['PROOFRAIL_SECRET_CANARY'] = 'host-secret-value';
      try {
        await script(
          'ok.mjs',
          [
            'console.log(JSON.stringify({',
            '  cwd: process.cwd(),',
            '  home: process.env.HOME,',
            '  canary: process.env.PROOFRAIL_SECRET_CANARY ?? null,',
            '  node: process.version,',
            '}));',
            'console.error("\\u001b[32mstderr line\\u001b[0m");',
          ].join('\n'),
        );
        const result = await runVerification({
          command: 'node ok.mjs',
          workspaceDir,
          baseDir,
          timeoutSeconds: 15,
        });

        expect(result.status).toBe('passed');
        expect(result.exitCode).toBe(0);
        expect(result.timedOut).toBe(false);
        expect(result.cancelled).toBe(false);
        const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(parsed['cwd']).toContain('workspace');
        expect(parsed['home']).not.toBe(homedir());
        expect(parsed['canary']).toBeNull();
        expect(result.stderr).toBe('stderr line\n');
        expect(result.toolVersions.node).toBe(process.version);
        expect(result.toolVersions.sandbox).toBe(sandbox.backend);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(result.startedAt)).toBeLessThanOrEqual(Date.parse(result.finishedAt));
      } finally {
        delete process.env['PROOFRAIL_SECRET_CANARY'];
      }
    });

    it('denies network access, writes outside the workspace, and reads of the host home', async () => {
      const outsideTarget = join(homedir(), `proofrail-sandbox-escape-${String(Date.now())}.txt`);
      const siblingDir = await fs.mkdtemp(join(tmpdir(), 'proofrail-sibling-'));
      const siblingSecret = join(siblingDir, 'secret.txt');
      await fs.writeFile(siblingSecret, 'do-not-read\n', 'utf8');
      await script(
        'escape.mjs',
        [
          "import fs from 'node:fs';",
          "import net from 'node:net';",
          'const checks = {};',
          'try { fs.writeFileSync(process.argv[2], "escaped"); checks.writeOutside = "allowed"; } catch { checks.writeOutside = "denied"; }',
          'try { fs.readdirSync(process.argv[3]); checks.readHome = "allowed"; } catch { checks.readHome = "denied"; }',
          'try { fs.readFileSync(process.argv[4], "utf8"); checks.readOtherTemp = "allowed"; } catch { checks.readOtherTemp = "denied"; }',
          "fs.writeFileSync('inside.txt', 'ok'); checks.writeInside = 'allowed';",
          'const socket = net.connect(443, "1.1.1.1");',
          'await new Promise((resolve) => {',
          '  socket.setTimeout(1500);',
          '  socket.on("connect", () => { checks.network = "allowed"; socket.destroy(); resolve(); });',
          '  socket.on("error", () => { checks.network = "denied"; resolve(); });',
          '  socket.on("timeout", () => { checks.network = "denied"; socket.destroy(); resolve(); });',
          '});',
          'console.log(JSON.stringify(checks));',
        ].join('\n'),
      );

      const result = await runVerification({
        command: `node escape.mjs ${JSON.stringify(outsideTarget)} ${JSON.stringify(homedir())} ${JSON.stringify(siblingSecret)}`,
        workspaceDir,
        baseDir,
        timeoutSeconds: 15,
      });

      expect(result.status, `${result.stderr} :: ${result.stdout}`).toBe('passed');
      const checks = JSON.parse(result.stdout) as Record<string, string>;
      expect(checks).toEqual({
        writeOutside: 'denied',
        readHome: 'denied',
        readOtherTemp: 'denied',
        writeInside: 'allowed',
        network: 'denied',
      });
      await expect(fs.stat(outsideTarget)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(join(workspaceDir, 'inside.txt'), 'utf8')).toBe('ok');
      await fs.rm(siblingDir, { recursive: true, force: true });
    });

    it('reports non-zero exits, timeouts, cancellation, and bounded output', async () => {
      await script('fail.mjs', 'console.error("boom"); process.exit(3);');
      const failed = await runVerification({
        command: 'node fail.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 10,
      });
      expect(failed).toMatchObject({
        status: 'failed',
        exitCode: 3,
        stderr: 'boom\n',
        timedOut: false,
      });

      await script('hang.mjs', 'console.log("started"); setTimeout(() => {}, 30000);');
      const timedOut = await runVerification({
        command: 'node hang.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 0.35,
      });
      expect(timedOut.status).toBe('timed_out');
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.errorCode).toBe('VERIFICATION_TIMED_OUT');
      expect(timedOut.durationMs).toBeLessThan(5000);

      const controller = new AbortController();
      const cancelledPromise = runVerification({
        command: 'node hang.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 15,
        signal: controller.signal,
      });
      setTimeout(() => {
        controller.abort();
      }, 150);
      const cancelled = await cancelledPromise;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.errorCode).toBe('CANCELLED');

      await script('loud.mjs', 'process.stdout.write("x".repeat(100000));');
      const truncated = await runVerification(
        { command: 'node loud.mjs', workspaceDir, baseDir, timeoutSeconds: 10 },
        { maxOutputBytes: 512 },
      );
      expect(truncated.status).toBe('passed');
      expect(truncated.stdoutTruncated).toBe(true);
      expect(truncated.stdout.length).toBeLessThanOrEqual(512);
    });

    it('settles timeouts and cancellations promptly when a detached descendant holds stdio pipes', async () => {
      await script(
        'detached.mjs',
        [
          "import { spawn } from 'node:child_process';",
          "const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 8000)'], {",
          '  detached: true,',
          "  stdio: 'inherit',",
          '});',
          'child.unref();',
          "console.log('spawned descendant');",
        ].join('\n'),
      );

      const timeoutStart = Date.now();
      const timedOut = await runVerification({
        command: 'node detached.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 0.4,
      });
      expect(timedOut.status).toBe('timed_out');
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.errorCode).toBe('VERIFICATION_TIMED_OUT');
      expect(Date.now() - timeoutStart).toBeLessThan(3000);

      const controller = new AbortController();
      const cancelStart = Date.now();
      const pending = runVerification({
        command: 'node detached.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 15,
        signal: controller.signal,
      });
      setTimeout(() => {
        controller.abort();
      }, 100);
      const cancelled = await pending;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelled).toBe(true);
      expect(Date.now() - cancelStart).toBeLessThan(3000);
    });

    it('respects a signal aborted while the sandbox is being prepared', async () => {
      await script('marker.mjs', 'import fs from "node:fs"; fs.writeFileSync("ran.txt", "yes");');
      const controller = new AbortController();
      const pending = runVerification({
        command: 'node marker.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 10,
        signal: controller.signal,
      });
      controller.abort();
      const result = await pending;
      expect(result.status).toBe('cancelled');
      await expect(fs.stat(join(workspaceDir, 'ran.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('respects an already-aborted signal without starting the command', async () => {
      await script('marker.mjs', 'import fs from "node:fs"; fs.writeFileSync("ran.txt", "yes");');
      const controller = new AbortController();
      controller.abort();
      const result = await runVerification({
        command: 'node marker.mjs',
        workspaceDir,
        baseDir,
        timeoutSeconds: 10,
        signal: controller.signal,
      });
      expect(result.status).toBe('cancelled');
      await expect(fs.stat(join(workspaceDir, 'ran.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  }
});
