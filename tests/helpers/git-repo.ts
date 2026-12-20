import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface TestGitRepo {
  readonly root: string;
  readonly home: string;
  write(relativePath: string, content: string): void;
  remove(relativePath: string): void;
  commit(message: string): string;
  git(args: readonly string[]): string;
  revParse(ref: string): string;
  cleanup(): void;
}

export function createTestDir(prefix = 'proofrail-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function createTestGitRepo(
  prefix = 'proofrail-repo-',
  repoDirectoryName = 'repo',
): TestGitRepo {
  const base = createTestDir(prefix);
  const root = join(base, repoDirectoryName);
  const home = join(base, 'home');
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };

  const git = (args: readonly string[]): string =>
    execFileSync('git', ['-C', root, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Proofrail Test']);
  git(['config', 'user.email', 'proofrail-test@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);

  return {
    root,
    home,
    write(relativePath: string, content: string): void {
      const target = join(root, ...relativePath.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    },
    remove(relativePath: string): void {
      unlinkSync(join(root, ...relativePath.split('/')));
    },
    commit(message: string): string {
      git(['add', '-A']);
      git(['commit', '-q', '--allow-empty', '-m', message]);
      return git(['rev-parse', 'HEAD']).trim();
    },
    git(args: readonly string[]): string {
      return git(args);
    },
    revParse(ref: string): string {
      return git(['rev-parse', ref]).trim();
    },
    cleanup(): void {
      rmSync(base, { recursive: true, force: true });
    },
  };
}
