import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const GIT_BINARY = '/usr/bin/git';

export class GitError extends Error {
  readonly code: string;
  readonly detail: string | undefined;

  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.detail = detail;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: process.env['HOME'] ?? '/nonexistent',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_PAGER: 'cat',
  };
}

interface ExecFailure {
  readonly code?: number | string;
  readonly stdout?: string | Buffer;
  readonly stderr?: string | Buffer;
  readonly killed?: boolean;
  readonly signal?: string;
}

function asExecFailure(error: unknown): ExecFailure {
  if (typeof error === 'object' && error !== null) {
    return error;
  }
  return {};
}

export async function runGit(
  root: string,
  args: readonly string[],
  options: { readonly allowFailure?: boolean; readonly timeoutMs?: number } = {},
): Promise<{ readonly stdout: Buffer; readonly stderr: Buffer; readonly exitCode: number }> {
  try {
    const result = await execFileAsync(
      GIT_BINARY,
      [
        '-C',
        root,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.pager=cat',
        ...args,
      ],
      {
        encoding: 'buffer',
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: gitEnv(),
      },
    );
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const failure = asExecFailure(error);
    const stdoutBuffer = Buffer.isBuffer(failure.stdout)
      ? failure.stdout
      : Buffer.from(failure.stdout ?? '', 'utf8');
    const stderrBuffer = Buffer.isBuffer(failure.stderr)
      ? failure.stderr
      : Buffer.from(failure.stderr ?? '', 'utf8');
    const numericCode = typeof failure.code === 'number' ? failure.code : 1;
    if (options.allowFailure === true) {
      return { stdout: stdoutBuffer, stderr: stderrBuffer, exitCode: numericCode };
    }
    const detail = stderrBuffer.toString('utf8').trim().slice(0, 500);
    throw new GitError(
      failure.killed === true ? 'GIT_TIMEOUT' : 'GIT_FAILED',
      `git ${args[0] ?? ''} failed (${detail.length > 0 ? detail : 'no diagnostics'})`,
      detail,
    );
  }
}

/** Validate and resolve a user-supplied revision before handing it to git. */
export function assertSafeRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0 || trimmed.length > 255) {
    throw new GitError('INVALID_REF', 'Revision must be between 1 and 255 characters');
  }
  if (trimmed.startsWith('-')) {
    throw new GitError('INVALID_REF', 'Revision must not start with "-"');
  }
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) {
      throw new GitError('INVALID_REF', 'Revision contains whitespace or control characters');
    }
  }
  return trimmed;
}

/** Resolve the canonical root of a local git repository, accepting a subdirectory or symlink. */
export async function resolveRepositoryRoot(pathInput: string): Promise<string> {
  if (typeof pathInput !== 'string' || pathInput.trim().length === 0) {
    throw new GitError('REPOSITORY_PATH_REQUIRED', 'Repository path is required');
  }
  const absolute = resolve(pathInput);
  let canonical: string;
  try {
    canonical = await fs.realpath(absolute);
  } catch {
    throw new GitError('REPOSITORY_NOT_FOUND', 'Repository path does not exist');
  }
  let stats;
  try {
    stats = await fs.stat(canonical);
  } catch {
    throw new GitError('REPOSITORY_NOT_FOUND', 'Repository path cannot be read');
  }
  if (!stats.isDirectory()) {
    throw new GitError('REPOSITORY_NOT_DIRECTORY', 'Repository path must be a directory');
  }

  let topLevel: Buffer;
  try {
    const result = await runGit(canonical, ['rev-parse', '--show-toplevel']);
    topLevel = result.stdout;
  } catch (error) {
    if (error instanceof GitError) {
      throw new GitError('NOT_A_GIT_REPOSITORY', 'Path is not inside a git repository');
    }
    throw error;
  }
  const rootPath = topLevel.toString('utf8').trim();
  if (rootPath.length === 0) {
    throw new GitError('NOT_A_GIT_REPOSITORY', 'Path is not inside a git repository');
  }
  try {
    return await fs.realpath(rootPath);
  } catch {
    throw new GitError('NOT_A_GIT_REPOSITORY', 'Repository root cannot be resolved');
  }
}

export async function resolveCommit(root: string, refInput: string): Promise<string> {
  const ref = assertSafeRef(refInput);
  try {
    const result = await runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const commit = result.stdout.toString('utf8').trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new GitError('INVALID_REF', 'Revision did not resolve to a commit');
    }
    return commit;
  } catch (error) {
    if (error instanceof GitError) {
      if (error.code === 'GIT_TIMEOUT') {
        throw error;
      }
      throw new GitError('INVALID_REF', `Revision "${ref}" does not resolve to a commit`);
    }
    throw error;
  }
}

export interface GitTreeEntry {
  readonly mode: string;
  readonly type: 'blob' | 'commit';
  readonly oid: string;
  readonly path: string;
}

export async function listGitTree(root: string, commit: string): Promise<GitTreeEntry[]> {
  const { stdout } = await runGit(root, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const records = stdout.toString('utf8').split('\0');
  const entries: GitTreeEntry[] = [];
  for (const record of records) {
    if (record.length === 0) {
      continue;
    }
    const tabIndex = record.indexOf('\t');
    if (tabIndex === -1) {
      throw new GitError('GIT_MALFORMED_OUTPUT', 'git ls-tree returned a malformed entry');
    }
    const meta = record.slice(0, tabIndex).split(' ');
    const path = record.slice(tabIndex + 1);
    const mode = meta[0];
    const rawType = meta[1];
    const oid = meta[2];
    if (mode === undefined || rawType === undefined || oid === undefined) {
      throw new GitError('GIT_MALFORMED_OUTPUT', 'git ls-tree returned a malformed entry');
    }
    if (rawType !== 'blob' && rawType !== 'commit') {
      continue;
    }
    entries.push({ mode, type: rawType, oid, path });
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

export async function listUntrackedPaths(root: string): Promise<string[]> {
  const { stdout } = await runGit(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  return stdout
    .toString('utf8')
    .split('\0')
    .filter((record) => record.length > 0)
    .sort((left, right) => left.localeCompare(right));
}

export async function listWorkingTreePaths(root: string): Promise<string[]> {
  const { stdout } = await runGit(root, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  const paths = new Set<string>();
  for (const record of stdout.toString('utf8').split('\0')) {
    if (record.length > 0) {
      paths.add(record);
    }
  }
  return [...paths].sort((left, right) => left.localeCompare(right));
}

class AsyncByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly iterator: AsyncIterator<string | Buffer>;
  private ended = false;

  constructor(stream: NodeJS.ReadableStream) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async pump(): Promise<boolean> {
    if (this.ended) {
      return false;
    }
    const next = await this.iterator.next();
    if (next.done === true) {
      this.ended = true;
      return false;
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value, 'utf8');
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    return true;
  }

  async readLine(): Promise<string> {
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline !== -1) {
        const line = this.buffer.subarray(0, newline).toString('utf8');
        this.buffer = this.buffer.subarray(newline + 1);
        return line;
      }
      if (!(await this.pump())) {
        throw new GitError('GIT_OBJECT_READ_FAILED', 'git cat-file stream ended unexpectedly');
      }
    }
  }

  async consume(count: number, onChunk: (chunk: Buffer) => void): Promise<void> {
    let remaining = count;
    while (remaining > 0) {
      if (this.buffer.length === 0 && !(await this.pump())) {
        throw new GitError('GIT_OBJECT_READ_FAILED', 'git cat-file stream ended unexpectedly');
      }
      const take = Math.min(remaining, this.buffer.length);
      if (take > 0) {
        const chunk = this.buffer.subarray(0, take);
        onChunk(chunk);
        this.buffer = this.buffer.subarray(take);
        remaining -= take;
      }
    }
  }

  async readByte(): Promise<number> {
    while (this.buffer.length === 0) {
      if (!(await this.pump())) {
        return -1;
      }
    }
    const value = this.buffer[0] ?? -1;
    this.buffer = this.buffer.subarray(1);
    return value;
  }
}

export class GitBlobReader {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly reader: AsyncByteReader;
  private readonly exited: Promise<void>;

  constructor(root: string) {
    this.child = spawn(
      GIT_BINARY,
      ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', 'cat-file', '--batch'],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: gitEnv(),
      },
    );
    this.exited = new Promise((resolveExit) => {
      this.child.once('close', () => {
        resolveExit();
      });
      this.child.once('error', () => {
        resolveExit();
      });
    });
    this.reader = new AsyncByteReader(this.child.stdout);
  }

  private async writeOid(oid: string): Promise<void> {
    await new Promise<void>((resolveWrite, rejectWrite) => {
      this.child.stdin.write(`${oid}\n`, (error) => {
        if (error !== null && error !== undefined) {
          rejectWrite(error);
        } else {
          resolveWrite();
        }
      });
    });
  }

  async consumeBlob(oid: string, onChunk: (chunk: Buffer) => void): Promise<number> {
    await this.writeOid(oid);
    const header = await this.reader.readLine();
    const parts = header.split(' ');
    if (parts.length < 3 || parts[1] === 'missing') {
      throw new GitError('GIT_OBJECT_MISSING', 'Git object is missing from the repository');
    }
    const type = parts[1];
    const size = Number.parseInt(parts[2] ?? '', 10);
    if (type !== 'blob' || !Number.isFinite(size) || size < 0) {
      throw new GitError('GIT_MALFORMED_OUTPUT', 'Unexpected git cat-file response');
    }
    await this.reader.consume(size, onChunk);
    await this.reader.readByte();
    return size;
  }

  async close(): Promise<void> {
    try {
      this.child.stdin.end();
    } catch {
      // The child may already have exited; closing is best effort.
    }
    let killTimer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolveTimeout) => {
      killTimer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolveTimeout();
      }, 2000);
      killTimer.unref();
    });
    await Promise.race([this.exited, timeout]);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
  }
}
