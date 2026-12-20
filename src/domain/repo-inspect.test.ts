import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDir } from '../../tests/helpers/git-repo.ts';
import { suggestVerifyCommand } from './repo-inspect.ts';

describe('suggestVerifyCommand', () => {
  it('detects package manager and non-JavaScript test commands', async () => {
    const root = createTestDir('proofrail-inspect-');
    try {
      await fs.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ scripts: { test: 'vitest run' } }),
        'utf8',
      );
      expect(await suggestVerifyCommand(root)).toBe('npm test');
      await fs.writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
      expect(await suggestVerifyCommand(root)).toBe('pnpm test');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not follow a symlinked or oversized package.json outside the repository', async () => {
    const base = createTestDir('proofrail-inspect-escape-');
    try {
      const root = join(base, 'repo');
      await fs.mkdir(root, { recursive: true });
      const outside = join(base, 'outside-package.json');
      await fs.writeFile(outside, JSON.stringify({ scripts: { test: 'echo outside' } }), 'utf8');
      await fs.symlink(outside, join(root, 'package.json'));
      expect(await suggestVerifyCommand(root)).toBe('');

      await fs.rm(join(root, 'package.json'));
      await fs.writeFile(
        join(root, 'package.json'),
        `{"scripts":{"test":"${'x'.repeat(600 * 1024)}"}}`,
        'utf8',
      );
      expect(await suggestVerifyCommand(root)).toBe('');

      await fs.rm(join(root, 'package.json'));
      execFileSync('mkfifo', [join(root, 'package.json')]);
      expect(await suggestVerifyCommand(root)).toBe('');
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
