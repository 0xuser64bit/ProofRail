import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from './cli.ts';

describe('runCli nightshift dispatch', () => {
  it('prints nightshift help and executes the keyless demo through dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-cli-dispatch-'));
    const writes: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    try {
      const helpCode = await runCli(['nightshift', '--help']);
      expect(helpCode).toBe(0);
      expect(writes.join('')).toContain('proofrail nightshift');

      writes.length = 0;
      const demoCode = await runCli([
        'nightshift',
        'demo',
        '--dir',
        root,
        '--shift-id',
        'shift_cli_dispatch',
        '--json',
      ]);
      expect(demoCode).toBe(0);
      const payload = JSON.parse(writes.join('')) as Record<string, unknown>;
      expect(payload['counts']).toEqual({ fetch: 1, triage: 1, repair: 2, verify: 1, report: 1 });
    } finally {
      stdout.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
