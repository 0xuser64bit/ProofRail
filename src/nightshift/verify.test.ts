import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { defaultVerifierEntrypoint, runProofrailVerification } from './verify.ts';

describe('defaultVerifierEntrypoint', () => {
  it('returns main.ts sibling when moduleUrl ends in .ts', () => {
    const result = defaultVerifierEntrypoint('file:///some/path/nightshift/verify.ts');
    expect(result).toMatch(/main\.ts$/);
    expect(result).not.toMatch(/main\.js$/);
  });

  it('returns main.js sibling when moduleUrl does not end in .ts', () => {
    const result = defaultVerifierEntrypoint('file:///some/path/nightshift/verify.js');
    expect(result).toMatch(/main\.js$/);
    expect(result).not.toMatch(/main\.ts$/);
  });
});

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

  it('rejects invalid run evidence and propagates nonzero CLI exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-verify-invalid-'));
    const invalid = join(root, 'invalid.mjs');
    const nonzero = join(root, 'nonzero.mjs');
    await fs.writeFile(invalid, `process.stdout.write(JSON.stringify({}));`);
    await fs.writeFile(
      nonzero,
      `process.stdout.write(JSON.stringify({ id: 'run_123', status: 'failed', verificationStatus: 'failed' })); process.exitCode = 2;`,
    );
    try {
      await expect(
        runProofrailVerification(
          {
            repository: root,
            verifyCommand: 'true',
            storeDir: join(root, 'store'),
            timeoutSeconds: 10,
          },
          { entrypoint: invalid },
        ),
      ).rejects.toThrow('invalid run evidence');
      await expect(
        runProofrailVerification(
          {
            repository: root,
            verifyCommand: 'true',
            storeDir: join(root, 'store'),
            timeoutSeconds: 10,
          },
          { entrypoint: nonzero },
        ),
      ).resolves.toMatchObject({ exitCode: 2, run: { status: 'failed' } });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('kills the verifier when aborted during execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-verify-abort-mid-'));
    const script = join(root, 'hang.mjs');
    await fs.writeFile(script, `setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const pending = runProofrailVerification(
      {
        repository: root,
        verifyCommand: 'true',
        storeDir: join(root, 'store'),
        timeoutSeconds: 10,
      },
      { entrypoint: script, signal: controller.signal },
    );
    setTimeout(() => {
      controller.abort();
    }, 20);
    try {
      await expect(pending).rejects.toThrow('aborted');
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
