import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitError,
  listGitTree,
  listWorkingTreePaths,
  resolveCommit,
  resolveRepositoryRoot,
} from './git.ts';
import {
  captureGitManifest,
  copyWorkingTree,
  listWorkingTreeCandidatePaths,
  materializeGitTree,
  scanWorkspaceManifest,
  serializeFileMeta,
  parseStoredFileMeta,
} from './manifest.ts';
import { createTestGitRepo, createTestDir } from '../../tests/helpers/git-repo.ts';

describe('git repository helpers', () => {
  it('resolves repositories, commits, and rejects unsafe refs', async () => {
    const repo = createTestGitRepo();
    try {
      repo.write('tests/a.test.ts', "it('works', () => { expect(1).toBe(1); });\n");
      repo.write('package.json', '{"scripts":{"test":"vitest run"}}');
      const commit = repo.commit('initial');

      const root = await resolveRepositoryRoot(repo.root);
      expect(root).toBe(await fs.realpath(repo.root));
      expect(await resolveRepositoryRoot(join(repo.root, 'tests'))).toBe(root);
      expect(await resolveCommit(root, 'HEAD')).toBe(commit);
      await expect(resolveCommit(root, '--help')).rejects.toBeInstanceOf(GitError);
      await expect(resolveCommit(root, 'missing-ref')).rejects.toMatchObject({
        code: 'INVALID_REF',
      });
      await expect(resolveRepositoryRoot(join(repo.root, 'missing'))).rejects.toMatchObject({
        code: 'REPOSITORY_NOT_FOUND',
      });

      const tree = await listGitTree(root, commit);
      expect(tree.map((entry) => entry.path)).toEqual(['package.json', 'tests/a.test.ts']);
      expect(await listWorkingTreePaths(root)).toEqual(['package.json', 'tests/a.test.ts']);
    } finally {
      repo.cleanup();
    }
  });

  it('rejects paths outside git repositories', async () => {
    const dir = createTestDir();
    try {
      await expect(resolveRepositoryRoot(dir)).rejects.toMatchObject({
        code: 'NOT_A_GIT_REPOSITORY',
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('manifest capture and workspace scanning', () => {
  it('captures deterministic manifests with parsed test and package metadata', async () => {
    const repo = createTestGitRepo();
    try {
      repo.write(
        'tests/math.test.ts',
        "import { it, expect } from 'vitest';\nit('adds', () => { expect(1+1).toBe(2); });\n",
      );
      repo.write(
        'package.json',
        JSON.stringify({ scripts: { test: 'vitest run', start: 'node .' } }),
      );
      repo.write('src/app.ts', 'export const value = 1;\n');
      repo.write('.env', 'SECRET=do-not-capture\n');
      const commit = repo.commit('initial');

      const root = await resolveRepositoryRoot(repo.root);
      const first = await captureGitManifest(root, commit);
      const second = await captureGitManifest(root, commit);

      expect(first.digest).toBe(second.digest);
      expect(first.files.map((file) => file.path)).toEqual([
        'package.json',
        'src/app.ts',
        'tests/math.test.ts',
      ]);
      const testFile = first.files.find((file) => file.path === 'tests/math.test.ts');
      expect(testFile?.kind).toBe('test');
      expect(testFile?.meta).toMatchObject({
        type: 'test',
        value: { parseable: true, titles: ['adds'], assertions: 1 },
      });
      const packageJson = first.files.find((file) => file.path === 'package.json');
      expect(packageJson?.meta).toMatchObject({
        type: 'package',
        value: { parseable: true, scripts: { test: 'vitest run', start: 'node .' }, config: {} },
      });
      expect(serializeFileMeta(testFile?.meta ?? null)).toContain('"type":"test"');
      expect(parseStoredFileMeta(serializeFileMeta(testFile?.meta ?? null))).toEqual(
        testFile?.meta,
      );
      expect(parseStoredFileMeta('not-json')).toBeNull();
      expect(parseStoredFileMeta(null)).toBeNull();

      // Materialize the tree and rescan: manifests must agree exactly.
      const temp = createTestDir();
      try {
        const workspace = join(temp, 'workspace');
        const paths = await materializeGitTree(root, commit, workspace);
        expect(paths).toEqual(['package.json', 'src/app.ts', 'tests/math.test.ts']);
        const scanned = await scanWorkspaceManifest(workspace, paths);
        expect(scanned.digest).toBe(first.digest);
        expect(await fs.readFile(join(workspace, 'src/app.ts'), 'utf8')).toBe(
          'export const value = 1;\n',
        );
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    } finally {
      repo.cleanup();
    }
  });

  it('snapshots working trees, detects modifications, deletions, and skips local secrets', async () => {
    const repo = createTestGitRepo();
    const temp = createTestDir();
    try {
      repo.write('tests/a.test.ts', "it('one', () => { expect(1).toBe(1); });\n");
      repo.write('src/a.ts', 'export const a = 1;\n');
      repo.write('.gitignore', 'node_modules/\n.proofrail/\n');
      repo.commit('initial');
      const root = await resolveRepositoryRoot(repo.root);
      const baseManifest = await captureGitManifest(root, await resolveCommit(root, 'HEAD'));

      repo.write('tests/a.test.ts', "it('one', () => { expect(1).toBe(2); });\n");
      repo.write('src/new.ts', 'export const n = 2;\n');
      repo.write('.env.local', 'TOKEN=sensitive\n');
      repo.write('.envrc', 'export AWS_SECRET_ACCESS_KEY=sensitive\n');
      repo.write('.npmrc', '//registry.example/:_authToken=sensitive\n');
      await fs.mkdir(join(repo.root, 'node_modules', 'pkg'), { recursive: true });
      repo.write('node_modules/pkg/index.js', 'module.exports = 1;\n');
      const storeDir = join(repo.root, '.proofrail');
      await fs.mkdir(storeDir, { recursive: true });
      repo.write('.proofrail/secret.txt', 'store state\n');

      const paths = await listWorkingTreeCandidatePaths(root);
      expect(paths).toEqual(['.gitignore', 'src/a.ts', 'src/new.ts', 'tests/a.test.ts']);

      const workspace = join(temp, 'workspace');
      await copyWorkingTree(root, workspace, paths);
      expect(await fs.readFile(join(workspace, 'src/new.ts'), 'utf8')).toBe(
        'export const n = 2;\n',
      );
      expect(await fs.stat(join(workspace, 'node_modules/pkg/index.js'))).toBeDefined();
      await expect(fs.stat(join(workspace, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(join(workspace, '.env.local'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.stat(join(workspace, '.proofrail'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const candidate = await scanWorkspaceManifest(workspace, paths);
      expect(candidate.digest).not.toBe(baseManifest.digest);
      expect(candidate.files.find((file) => file.path === 'src/new.ts')?.kind).toBe('source');

      // External symlinks are hashed by link target, never by reading the host target.
      await fs.symlink('/etc/hosts', join(workspace, 'escape-link'));
      const symlinkManifest = await scanWorkspaceManifest(workspace, [...paths, 'escape-link']);
      const link = symlinkManifest.files.find((file) => file.path === 'escape-link');
      expect(link?.mode).toBe('120000');
      expect(link?.size).toBe('/etc/hosts'.length);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
      repo.cleanup();
    }
  });

  it('rejects working-tree snapshots with too many files before copying', async () => {
    const repo = createTestGitRepo();
    const temp = createTestDir();
    try {
      repo.write('src/a.ts', 'export const a = 1;\n');
      repo.commit('initial');
      const root = await resolveRepositoryRoot(repo.root);
      const tooMany = Array.from({ length: 50_001 }, (_, index) => `src/file-${String(index)}.ts`);
      await expect(copyWorkingTree(root, join(temp, 'workspace'), tooMany)).rejects.toMatchObject({
        code: 'REPOSITORY_TOO_LARGE',
      });
      await expect(fs.stat(join(temp, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
      repo.cleanup();
    }
  });

  it('rejects snapshot paths whose parent directory is a symlink escape', async () => {
    const repo = createTestGitRepo();
    const temp = createTestDir();
    try {
      repo.write('linked/secret.txt', 'tracked\n');
      repo.commit('initial');
      const outside = join(temp, 'outside');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(join(outside, 'secret.txt'), 'HOST_SECRET\n', 'utf8');
      await fs.rm(join(repo.root, 'linked'), { recursive: true, force: true });
      await fs.symlink(outside, join(repo.root, 'linked'));

      const root = await resolveRepositoryRoot(repo.root);
      const paths = await listWorkingTreeCandidatePaths(root);
      expect(paths).toContain('linked/secret.txt');
      const workspace = join(temp, 'workspace');
      await expect(copyWorkingTree(root, workspace, paths)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      });

      const scanWorkspace = join(temp, 'scan-workspace');
      await fs.mkdir(scanWorkspace, { recursive: true });
      await fs.symlink(outside, join(scanWorkspace, 'linked'));
      await expect(
        scanWorkspaceManifest(scanWorkspace, ['linked/secret.txt']),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
      repo.cleanup();
    }
  });

  it('detects deleted tracked files and supports executable and symlink git entries', async () => {
    const repo = createTestGitRepo();
    const temp = createTestDir();
    try {
      repo.write('tests/del.test.ts', "it('gone', () => { expect(1).toBe(1); });\n");
      repo.write('scripts/run.sh', '#!/bin/sh\necho ok\n');
      repo.write('linked.txt', 'target.txt\n');
      repo.write('target.txt', 'hello\n');
      repo.commit('initial');
      await fs.chmod(join(repo.root, 'scripts/run.sh'), 0o755);
      await fs.rm(join(repo.root, 'linked.txt'));
      await fs.symlink('target.txt', join(repo.root, 'linked.txt'));
      repo.commit('executable and link');
      const root = await resolveRepositoryRoot(repo.root);

      const manifest = await captureGitManifest(root, await resolveCommit(root, 'HEAD'));
      const script = manifest.files.find((file) => file.path === 'scripts/run.sh');
      expect(script?.mode).toBe('100755');
      const link = manifest.files.find((file) => file.path === 'linked.txt');
      expect(link?.mode).toBe('120000');

      const workspace = join(temp, 'workspace');
      const paths = await materializeGitTree(root, await resolveCommit(root, 'HEAD'), workspace);
      expect(await fs.readlink(join(workspace, 'linked.txt'))).toBe('target.txt');
      expect((await fs.stat(join(workspace, 'scripts/run.sh'))).mode & 0o111).toBeTruthy();
      const scanned = await scanWorkspaceManifest(workspace, paths);
      expect(scanned.digest).toBe(manifest.digest);

      // Delete a tracked test in the working tree: it disappears from candidate paths.
      await fs.rm(join(repo.root, 'tests/del.test.ts'));
      const candidatePaths = await listWorkingTreeCandidatePaths(root);
      const scanWorkspace = join(temp, 'worktree');
      await copyWorkingTree(root, scanWorkspace, candidatePaths);
      const candidateManifest = await scanWorkspaceManifest(scanWorkspace, candidatePaths);
      const manifestPaths = candidateManifest.files.map((file) => file.path);
      expect(manifestPaths).not.toContain('tests/del.test.ts');
      expect(manifestPaths).toEqual(['linked.txt', 'scripts/run.sh', 'target.txt']);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
      repo.cleanup();
    }
  });
});
