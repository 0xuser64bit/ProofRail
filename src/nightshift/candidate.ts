import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { copyWorkingTree, listWorkingTreeCandidatePaths } from '../domain/manifest.ts';
import { runGit } from '../domain/git.ts';

export interface CandidateSnapshot {
  readonly directory: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly commit: string;
  readonly tree: string;
  readonly changedFiles: readonly string[];
}

export interface SnapshotCandidateOptions {
  readonly repository: string;
  readonly targetDir: string;
  readonly branch: string;
}

async function getSourceBranch(repository: string): Promise<string> {
  const result = await runGit(repository, ['symbolic-ref', '--quiet', 'HEAD'], {
    allowFailure: true,
  });
  if (result.exitCode !== 0) {
    throw new Error('Repository is in detached HEAD state; cannot snapshot candidate');
  }
  return result.stdout
    .toString('utf8')
    .trim()
    .replace(/^refs\/heads\//, '');
}

async function cloneRepo(repository: string, targetDir: string): Promise<void> {
  await runGit(repository, [
    'clone',
    '--local',
    '--no-hardlinks',
    '--quiet',
    repository,
    targetDir,
  ]);
}

async function getTrackedPaths(directory: string): Promise<Set<string>> {
  const result = await runGit(directory, ['ls-files', '-z', '--cached']);
  const paths = result.stdout
    .toString('utf8')
    .split('\0')
    .filter((p) => p.length > 0);
  return new Set(paths);
}

async function removeDeletedFiles(
  targetDir: string,
  trackedPaths: Set<string>,
  repository: string,
): Promise<void> {
  for (const tracked of trackedPaths) {
    const segments = tracked.split('/');
    try {
      await fs.lstat(join(repository, ...segments));
    } catch {
      await fs.rm(join(targetDir, ...segments), { force: true });
    }
  }
}

async function commitSnapshot(targetDir: string): Promise<{ commit: string; tree: string }> {
  await runGit(targetDir, [
    '-c',
    'user.name=Proofrail Gate',
    '-c',
    'user.email=gate@proofrail.local',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-m',
    'proofrail: candidate snapshot',
  ]);
  const commit = (await runGit(targetDir, ['rev-parse', 'HEAD'])).stdout.toString('utf8').trim();
  const tree = (await runGit(targetDir, ['rev-parse', 'HEAD^{tree}'])).stdout
    .toString('utf8')
    .trim();
  return { commit, tree };
}

export async function snapshotCandidate(
  options: SnapshotCandidateOptions,
): Promise<CandidateSnapshot | null> {
  const { repository, targetDir, branch } = options;

  const baseBranch = await getSourceBranch(repository);
  const baseCommit = (await runGit(repository, ['rev-parse', 'HEAD'])).stdout
    .toString('utf8')
    .trim();
  const candidatePaths = await listWorkingTreeCandidatePaths(repository);

  await fs.rm(targetDir, { recursive: true, force: true });
  await cloneRepo(repository, targetDir);
  await runGit(targetDir, ['checkout', '-b', branch]);

  const trackedPaths = await getTrackedPaths(targetDir);
  await copyWorkingTree(repository, targetDir, candidatePaths);
  await removeDeletedFiles(targetDir, trackedPaths, repository);

  await runGit(targetDir, ['add', '--all']);

  const diffResult = await runGit(targetDir, ['diff', '--cached', '--quiet'], {
    allowFailure: true,
  });
  if (diffResult.exitCode === 0) {
    return null;
  }

  const namesResult = await runGit(targetDir, ['diff', '--cached', '--name-only', '-z']);
  const changedFiles = namesResult.stdout
    .toString('utf8')
    .split('\0')
    .filter((p) => p.length > 0);

  const { commit, tree } = await commitSnapshot(targetDir);

  return { directory: targetDir, baseBranch, baseCommit, commit, tree, changedFiles };
}
