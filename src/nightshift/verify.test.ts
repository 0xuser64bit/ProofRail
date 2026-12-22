import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { runProofrailVerification } from './verify.ts';

describe('runProofrailVerification', () => {
  it('returns parsed needs_review evidence and hides ambient secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-verify-adapter-'));
    const script = join(root, 'fixture.mjs');
    await fs.writeFile(
      script,
      `process.stdout.write(JSON.stringify({ id: 'run_1234567890abcdef', status: 'needs_review', verificationStatus: 'passed', secretVisible: Boolean(process.env.PROOFRAIL_TEST_SECRET_CANARY) })); process.exitCode = 3;`,
    );
    process.env['PROOFRAIL_TEST_SECRET_CANARY'] = 'must-not-leak';
    try {
      const result = await runProofrailVerification(
        {
          repository: root,
          verifyCommand: 'pnpm test',
          storeDir: join(root, 'store'),
          timeoutSeconds: 10,
        },
        { entrypoint: script },
      );
      expect(result.exitCode).toBe(3);
      expect(result.run).toMatchObject({ id: 'run_1234567890abcdef', status: 'needs_review' });
      expect(JSON.stringify(result.run)).toContain('"secretVisible":false');
      expect(JSON.stringify(result.run)).not.toContain('must-not-leak');
    } finally {
      delete process.env['PROOFRAIL_TEST_SECRET_CANARY'];
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not start verification when the watch signal is aborted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-verify-abort-'));
    const script = join(root, 'fixture.mjs');
    await fs.writeFile(
      script,
      `process.stdout.write(JSON.stringify({ id: 'run_late', status: 'passed', verificationStatus: 'passed' }));`,
    );
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        runProofrailVerification(
          {
            repository: root,
            verifyCommand: 'pnpm test',
            storeDir: join(root, 'store'),
            timeoutSeconds: 10,
          },
          { entrypoint: script, signal: controller.signal },
        ),
      ).rejects.toThrow('aborted');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed on malformed CLI output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-verify-adapter-'));
    const script = join(root, 'fixture.mjs');
    await fs.writeFile(script, `process.stdout.write('not json');`);
    try {
      await expect(
        runProofrailVerification(
          {
            repository: root,
            verifyCommand: 'pnpm test',
            storeDir: join(root, 'store'),
            timeoutSeconds: 10,
          },
          { entrypoint: script },
        ),
      ).rejects.toThrow('valid JSON');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
