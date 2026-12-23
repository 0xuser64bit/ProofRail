import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { FileSubagentSessionStore } from '@future-agi/omega-core';
import { runTirionRepair } from './worker.ts';

const workOrder = {
  issueKey: 'issue-1',
  path: 'src/example.ts',
  summary: 'Remove the unused variable.',
  rationale: 'Small safe fix.',
};

async function fixture(source: string): Promise<{ root: string; script: string }> {
  const root = mkdtempSync(join(tmpdir(), 'proofrail-worker-'));
  const script = join(root, 'worker.mjs');
  await fs.writeFile(script, source);
  return { root, script };
}

describe('runTirionRepair', () => {
  it('supervises a headless worker, persists its session, and hides ambient secrets', async () => {
    const { root, script } = await fixture(`
      let task=''; for await (const chunk of process.stdin) task += chunk;
      process.stdout.write(JSON.stringify({ final_text: 'Repair complete', outcome: 'success', session_id: 'tirion-test', secretVisible: Boolean(process.env.PROOFRAIL_TEST_SECRET_CANARY), providerProfile: process.env.TIRION_BUILD_PROVIDER_PROFILE, model: process.env.TIRION_BUILD_BASE_MODEL, task }));
    `);
    process.env['PROOFRAIL_TEST_SECRET_CANARY'] = 'must-not-leak';
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: join(root, 'sessions'),
        timeoutSeconds: 10,
        providerProfile: 'claude_code',
        model: 'claude-sonnet-4-6',
      });
      expect(result).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        tirionSessionId: 'tirion-test',
        finalText: 'Repair complete',
      });
      expect(result.finalText).not.toContain('must-not-leak');
      expect(JSON.parse(result.rawJson)).toMatchObject({
        secretVisible: false,
        providerProfile: 'claude_code',
        model: 'claude-sonnet-4-6',
      });
      expect(result.rawJson).toContain('Do not modify tests');
      const sessions = await new FileSubagentSessionStore(
        join(root, 'sessions', 'worker-sessions.json'),
      ).list();
      expect(sessions.map((session) => session.status)).toEqual(['succeeded']);
    } finally {
      delete process.env['PROOFRAIL_TEST_SECRET_CANARY'];
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('allows Tirion to write its session storage outside the target repository', async () => {
    const root = mkdtempSync(join(process.cwd(), '.proofrail-test-worker-repo-'));
    const sessions = mkdtempSync(join(process.cwd(), '.proofrail-test-worker-sessions-'));
    const script = join(sessions, 'worker.mjs');
    await fs.writeFile(
      script,
      `import { writeFileSync } from 'node:fs'; import { join } from 'node:path'; const index = process.argv.indexOf('--session-storage-dir'); writeFileSync(join(process.argv[index + 1], 'probe'), 'ok'); process.stdout.write(JSON.stringify({ final_text: 'done', outcome: 'success' }));`,
    );
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: sessions,
        timeoutSeconds: 10,
      });
      expect(result.status).toBe('succeeded');
      expect(await fs.readFile(join(sessions, 'tirion', 'probe'), 'utf8')).toBe('ok');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(sessions, { recursive: true, force: true });
    }
  });

  it('reads the full result file when the stdout preview is truncated', async () => {
    const { root, script } = await fixture(`
      import { writeFileSync } from 'node:fs';
      const index = process.argv.indexOf('--result-file');
      writeFileSync(process.argv[index + 1], JSON.stringify({ final_text: 'full-result', outcome: { status: 'completed' } }));
      process.stdout.write('{"truncated":');
    `);
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: join(root, 'sessions'),
        timeoutSeconds: 10,
        shiftId: 'shift_result_file',
      });
      expect(result).toMatchObject({ status: 'succeeded', finalText: 'full-result' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { signal: undefined, attempts: 2, status: 'succeeded' },
    { signal: AbortSignal.abort(), attempts: 0, status: 'cancelled' },
  ])(
    'waits for an orphaned Tirion to release the session ($status)',
    async ({ signal, attempts, status }) => {
      const { root, script } = await fixture(`
      import { existsSync, appendFileSync, writeFileSync } from 'node:fs';
      appendFileSync('attempts.txt', 'x');
      if (!existsSync('released')) {
        writeFileSync('released', '');
        process.stderr.write('error: Session sess_1 runs in another Tirion process (pid 42)');
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ final_text: 'Continued', session_id: 'sess_1' }));
    `);
      try {
        const result = await runTirionRepair(workOrder, {
          command: process.execPath,
          commandArgs: [script],
          repository: root,
          sessionsDir: join(root, 'sessions'),
          timeoutSeconds: 10,
          busyRetryMs: 5,
          ...(signal !== undefined ? { signal } : {}),
        });
        expect(result.status).toBe(status);
        const log = await fs.readFile(join(root, 'attempts.txt'), 'utf8').catch(() => '');
        expect(log).toHaveLength(attempts);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('fails closed when a successful process returns malformed JSON', async () => {
    const { root, script } = await fixture(`process.stdout.write('not json');`);
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: join(root, 'sessions'),
        timeoutSeconds: 10,
      });
      expect(result.status).toBe('failed');
      expect(result.error).toContain('valid result JSON');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('cancels a worker when the watch signal is already aborted', async () => {
    const { root, script } = await fixture(`process.stdout.write('{"final_text":"late"}');`);
    const controller = new AbortController();
    controller.abort();
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: join(root, 'sessions'),
        timeoutSeconds: 10,
        signal: controller.signal,
      });
      expect(result.status).toBe('cancelled');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('bounds a worker that never finishes', async () => {
    const { root, script } = await fixture(`setInterval(() => {}, 1000);`);
    try {
      const result = await runTirionRepair(workOrder, {
        command: process.execPath,
        commandArgs: [script],
        repository: root,
        sessionsDir: join(root, 'sessions'),
        timeoutSeconds: 1,
      });
      expect(result.status).toBe('timed_out');
      expect(result.timedOut).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 10_000);
});
