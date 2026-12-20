import { createHash } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { createReadStream } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { classifyFile, isLocalPrivateFile, isSafeRelativePath, type FileKind } from './files.ts';
import {
  GitBlobReader,
  GitError,
  listGitTree,
  listWorkingTreePaths,
  type GitTreeEntry,
} from './git.ts';
import {
  MAX_PARSE_BYTES,
  fileMetaSchema,
  parsePackageJson,
  parseTestFile,
  type FileMeta,
  type PackageFileMeta,
  type TestFileMeta,
} from './test-parser.ts';
import { baseName } from './files.ts';

export interface ManifestFile {
  readonly path: string;
  readonly kind: FileKind;
  readonly mode: string;
  readonly size: number;
  readonly sha256: string;
  readonly meta: FileMeta | null;
}

export interface Manifest {
  readonly files: readonly ManifestFile[];
  readonly digest: string;
  readonly fileCount: number;
  readonly testFileCount: number;
  readonly protectedFileCount: number;
}

const MAX_FILES = 50_000;

export function computeManifestDigest(files: readonly ManifestFile[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : 1));
  for (const file of sorted) {
    hash.update(`${file.path}\0${file.kind}\0${file.mode}\0${file.sha256}\n`);
  }
  return hash.digest('hex');
}

export function buildManifest(files: readonly ManifestFile[]): Manifest {
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : 1));
  const testFileCount = sorted.filter((file) => file.kind === 'test').length;
  const protectedFileCount = sorted.filter(
    (file) =>
      file.kind === 'test' ||
      file.kind === 'test-config' ||
      file.kind === 'ci' ||
      file.kind === 'quality-gate' ||
      file.kind === 'fixture' ||
      file.kind === 'manifest',
  ).length;
  return {
    files: sorted,
    digest: computeManifestDigest(sorted),
    fileCount: sorted.length,
    testFileCount,
    protectedFileCount,
  };
}

function containsNull(bytes: Buffer): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

function unparseableTestMeta(): TestFileMeta {
  return { parseable: false, titles: [], assertions: 0, skips: 0, focuses: 0, lines: 0 };
}

function unparseablePackageMeta(): PackageFileMeta {
  return { parseable: false, scripts: {} };
}

function buildMeta(
  relativePath: string,
  kind: FileKind,
  contentPrefix: Buffer,
  totalSize: number,
): FileMeta | null {
  if (kind === 'test') {
    if (totalSize > MAX_PARSE_BYTES || containsNull(contentPrefix)) {
      return { type: 'test', value: unparseableTestMeta() };
    }
    return {
      type: 'test',
      value: parseTestFile(contentPrefix.toString('utf8'), relativePath),
    };
  }
  if (baseName(relativePath) === 'package.json') {
    if (totalSize > MAX_PARSE_BYTES || containsNull(contentPrefix)) {
      return { type: 'package', value: unparseablePackageMeta() };
    }
    return {
      type: 'package',
      value: parsePackageJson(contentPrefix.toString('utf8')),
    };
  }
  return null;
}

export function serializeFileMeta(meta: FileMeta | null): string | null {
  return meta === null ? null : JSON.stringify(meta);
}

export function parseStoredFileMeta(raw: string | null): FileMeta | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = fileMetaSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function assertWithinRoot(relativePath: string): void {
  if (!isSafeRelativePath(relativePath)) {
    throw new GitError('UNSAFE_PATH', 'Repository contains an unsafe file path');
  }
}

/** Build a manifest of the repository files at an immutable git commit. */
export async function captureGitManifest(root: string, commit: string): Promise<Manifest> {
  const entries = (await listGitTree(root, commit)).filter(
    (entry) => !isLocalPrivateFile(entry.path),
  );
  if (entries.length > MAX_FILES) {
    throw new GitError('REPOSITORY_TOO_LARGE', `Repository has more than ${MAX_FILES} files`);
  }
  const files: ManifestFile[] = [];
  const reader = new GitBlobReader(root);
  try {
    for (const entry of entries) {
      assertWithinRoot(entry.path);
      if (entry.type === 'commit') {
        const kind = classifyFile(entry.path);
        files.push({
          path: entry.path,
          kind,
          mode: entry.mode,
          size: 0,
          sha256: createHash('sha256').update(`gitlink:${entry.oid}`).digest('hex'),
          meta: null,
        });
        continue;
      }

      const kind = classifyFile(entry.path);
      const hash = createHash('sha256');
      const prefixChunks: Buffer[] = [];
      let prefixLength = 0;
      let totalSize = 0;

      await reader.consumeBlob(entry.oid, (chunk) => {
        hash.update(chunk);
        totalSize += chunk.length;
        if (prefixLength < MAX_PARSE_BYTES) {
          const remaining = MAX_PARSE_BYTES - prefixLength;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          prefixChunks.push(slice);
          prefixLength += slice.length;
        }
      });

      const prefix = Buffer.concat(prefixChunks);
      files.push({
        path: entry.path,
        kind,
        mode: entry.mode,
        size: totalSize,
        sha256: hash.digest('hex'),
        meta: buildMeta(entry.path, kind, prefix, totalSize),
      });
    }
  } finally {
    await reader.close();
  }
  return buildManifest(files);
}

/** Materialize the tracked files of a commit into a workspace directory without using the shell. */
export async function materializeGitTree(
  root: string,
  commit: string,
  workspaceDir: string,
): Promise<string[]> {
  const entries = (await listGitTree(root, commit)).filter(
    (entry) => !isLocalPrivateFile(entry.path),
  );
  if (entries.length > MAX_FILES) {
    throw new GitError('REPOSITORY_TOO_LARGE', `Repository has more than ${MAX_FILES} files`);
  }
  await fs.mkdir(workspaceDir, { recursive: true });
  const reader = new GitBlobReader(root);
  const writtenPaths: string[] = [];
  try {
    for (const entry of entries) {
      await writeTreeEntry(reader, entry, workspaceDir);
      writtenPaths.push(entry.path);
    }
  } finally {
    await reader.close();
  }
  return writtenPaths;
}

async function writeTreeEntry(
  reader: GitBlobReader,
  entry: GitTreeEntry,
  workspaceDir: string,
): Promise<void> {
  assertWithinRoot(entry.path);
  if (entry.type === 'commit') {
    // Gitlinks are recorded in manifests but submodule contents are not fetched.
    return;
  }
  const targetPath = join(workspaceDir, ...entry.path.split('/'));
  const resolved = relative(workspaceDir, targetPath);
  if (resolved.startsWith('..') || isAbsolute(resolved)) {
    throw new GitError('UNSAFE_PATH', 'Repository entry escapes the workspace');
  }
  await fs.mkdir(dirname(targetPath), { recursive: true });

  if (entry.mode === '120000') {
    const chunks: Buffer[] = [];
    await reader.consumeBlob(entry.oid, (chunk) => {
      chunks.push(Buffer.from(chunk));
    });
    const linkTarget = Buffer.concat(chunks).toString('utf8');
    await fs.rm(targetPath, { force: true });
    await fs.symlink(linkTarget, targetPath);
    return;
  }

  const fileMode = entry.mode === '100755' ? 0o755 : 0o644;
  const descriptor = openSync(targetPath, 'w', fileMode);
  try {
    await reader.consumeBlob(entry.oid, (chunk) => {
      // Write synchronously per streamed chunk; git object chunks are bounded.
      writeSync(descriptor, chunk);
    });
  } finally {
    closeSync(descriptor);
  }
  await fs.chmod(targetPath, fileMode);
}

/** Copy a working-tree snapshot into an isolated workspace without local secrets or git metadata. */
export async function copyWorkingTree(
  root: string,
  workspaceDir: string,
  relativePaths: readonly string[],
): Promise<void> {
  const rootReal = await fs.realpath(root);
  await fs.mkdir(workspaceDir, { recursive: true });
  for (const relativePath of relativePaths) {
    assertWithinRoot(relativePath);
    if (isLocalPrivateFile(relativePath)) {
      continue;
    }
    const parts = relativePath.split('/');
    const source = join(rootReal, ...parts);
    const destination = join(workspaceDir, ...parts);
    const resolvedDestination = relative(workspaceDir, destination);
    if (resolvedDestination.startsWith('..') || isAbsolute(resolvedDestination)) {
      throw new GitError('UNSAFE_PATH', 'Snapshot path escapes the workspace');
    }
    let stats;
    try {
      stats = await fs.lstat(source);
    } catch {
      // A tracked file deleted from the working tree is absent from the snapshot.
      continue;
    }
    await fs.mkdir(dirname(destination), { recursive: true });
    if (stats.isSymbolicLink()) {
      const linkTarget = await fs.readlink(source);
      await fs.rm(destination, { force: true });
      await fs.symlink(linkTarget, destination);
    } else if (stats.isFile()) {
      await fs.copyFile(source, destination);
      await fs.chmod(destination, stats.mode & 0o777);
    }
  }

  // Dependencies are ignored by git but usually required to run the verification command.
  // Only the repository root node_modules directory is copied, and never when the snapshot
  // explicitly tracks files beneath it.
  if (!relativePaths.some((path) => path === 'node_modules' || path.startsWith('node_modules/'))) {
    const nodeModules = join(rootReal, 'node_modules');
    try {
      const stats = await fs.lstat(nodeModules);
      if (stats.isDirectory()) {
        await fs.cp(nodeModules, join(workspaceDir, 'node_modules'), {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
    } catch {
      // No installed dependencies in this repository.
    }
  }
}

function emptyMetaFor(kind: FileKind, relativePath: string): FileMeta | null {
  if (kind === 'test') {
    return { type: 'test', value: unparseableTestMeta() };
  }
  if (baseName(relativePath) === 'package.json') {
    return { type: 'package', value: unparseablePackageMeta() };
  }
  return null;
}

/** Scan a materialized workspace snapshot and build its manifest. */
export async function scanWorkspaceManifest(
  workspaceDir: string,
  relativePaths: readonly string[],
): Promise<Manifest> {
  if (relativePaths.length > MAX_FILES) {
    throw new GitError('REPOSITORY_TOO_LARGE', `Repository has more than ${MAX_FILES} files`);
  }
  const files: ManifestFile[] = [];
  for (const relativePath of relativePaths) {
    assertWithinRoot(relativePath);
    const absolutePath = join(workspaceDir, ...relativePath.split('/'));
    let stats;
    try {
      stats = await fs.lstat(absolutePath);
    } catch {
      // A tracked file deleted from the working tree is intentionally absent
      // from the candidate manifest so integrity analysis detects the removal.
      continue;
    }
    const kind = classifyFile(relativePath);

    if (stats.isSymbolicLink()) {
      const target = await fs.readlink(absolutePath);
      const bytes = Buffer.from(target, 'utf8');
      files.push({
        path: relativePath,
        kind,
        mode: '120000',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        meta: emptyMetaFor(kind, relativePath),
      });
      continue;
    }
    if (!stats.isFile()) {
      continue;
    }

    const result = await hashWorkspaceFile(absolutePath);
    files.push({
      path: relativePath,
      kind,
      mode: stats.mode & 0o111 ? '100755' : '100644',
      size: result.size,
      sha256: result.sha256,
      meta: buildMeta(relativePath, kind, result.prefix, result.size),
    });
  }
  return buildManifest(files);
}

async function hashWorkspaceFile(absolutePath: string): Promise<{
  readonly size: number;
  readonly sha256: string;
  readonly prefix: Buffer;
}> {
  const hash = createHash('sha256');
  const prefixChunks: Buffer[] = [];
  let prefixLength = 0;
  let totalSize = 0;

  await new Promise<void>((resolveStream, rejectStream) => {
    const stream = createReadStream(absolutePath);
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      hash.update(bytes);
      totalSize += bytes.length;
      if (prefixLength < MAX_PARSE_BYTES) {
        const remaining = MAX_PARSE_BYTES - prefixLength;
        const slice = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
        prefixChunks.push(slice);
        prefixLength += slice.length;
      }
    });
    stream.on('error', rejectStream);
    stream.on('end', resolveStream);
  });

  return {
    size: totalSize,
    sha256: hash.digest('hex'),
    prefix: Buffer.concat(prefixChunks),
  };
}

/** List candidate files for a working-tree snapshot, respecting .gitignore. */
export async function listWorkingTreeCandidatePaths(root: string): Promise<string[]> {
  const paths = await listWorkingTreePaths(root);
  return paths.filter((path) => isSafeRelativePath(path) && !isLocalPrivateFile(path));
}
