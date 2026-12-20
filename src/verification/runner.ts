import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { APP_VERSION } from '../app-info.ts';
import {
  buildSandboxInvocation,
  detectSandbox,
  SandboxUnavailableError,
  type SandboxAvailability,
  type SandboxBackend,
} from './sandbox.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
// eslint-disable-next-line no-control-regex -- Intentional: strips terminal control sequences from untrusted output.
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex -- Intentional: removes non-printable control bytes from untrusted output.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const REDACTION_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1 [redacted]' },
  { pattern: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, replacement: '$1 [redacted]' },
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[redacted]',
  },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: '[redacted]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[redacted]',
  },
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: '[redacted private key]',
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: '$1[redacted]@',
  },
  {
    pattern:
      /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_-]*)\s*([:=])\s*["']?[^\s"']{4,}["']?/gi,
    replacement: '$1$2[redacted]',
  },
];

export interface ToolVersions {
  readonly proofrail: string;
  readonly node: string;
  readonly platform: string;
  readonly arch: string;
  readonly osRelease: string;
  readonly git: string | null;
  readonly sandbox: SandboxBackend;
}

export interface VerificationRequest {
  readonly command: string;
  readonly workspaceDir: string;
  readonly baseDir: string;
  readonly timeoutSeconds: number;
  readonly signal?: AbortSignal;
}

export interface VerificationResult {
  readonly status: 'passed' | 'failed' | 'timed_out' | 'cancelled' | 'error';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly sandbox: SandboxBackend;
  readonly toolVersions: ToolVersions;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface RunVerificationOptions {
  readonly sandbox?: SandboxAvailability;
  readonly maxOutputBytes?: number;
}

let cachedGitVersion: Promise<string | null> | undefined;

async function readGitVersion(): Promise<string | null> {
  cachedGitVersion ??= execFileAsync('git', ['--version'], {
    timeout: 2000,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
  })
    .then((result) => result.stdout.trim() || null)
    .catch(() => null);
  return await cachedGitVersion;
}

export async function collectToolVersions(sandbox: SandboxBackend): Promise<ToolVersions> {
  return {
    proofrail: APP_VERSION,
    node: process.version,
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    git: await readGitVersion(),
    sandbox,
  };
}

/** Remove terminal escapes, control characters, and common credential shapes from captured output. */
export function sanitizeOutput(text: string): string {
  let sanitized = text.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, '');
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

class OutputCollector {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private truncated = false;
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): void {
    if (this.size >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.maxBytes - this.size;
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.size += remaining;
      this.truncated = true;
    } else {
      this.chunks.push(chunk);
      this.size += chunk.length;
    }
  }

  result(): { text: string; truncated: boolean } {
    return {
      text: sanitizeOutput(Buffer.concat(this.chunks).toString('utf8')),
      truncated: this.truncated,
    };
  }
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to signaling the direct child.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Process already exited.
  }
}

function emptyOutput(): { text: string; truncated: boolean } {
  return { text: '', truncated: false };
}

export async function runVerification(
  request: VerificationRequest,
  options: RunVerificationOptions = {},
): Promise<VerificationResult> {
  const sandbox = options.sandbox ?? detectSandbox();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const startedAt = new Date().toISOString();
  const startTime = performance.now();
  // Resolve symlinked temp paths (for example /var -> /private/var on macOS)
  // so sandbox profiles and bind mounts match the real filesystem paths.
  const [baseDir, workspaceDir] = await Promise.all([
    fs.realpath(request.baseDir),
    fs.realpath(request.workspaceDir),
  ]);
  const tmpDir = join(baseDir, 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });

  const toolVersions = await collectToolVersions(sandbox.backend);

  const finish = (
    partial: Omit<
      VerificationResult,
      'durationMs' | 'sandbox' | 'toolVersions' | 'startedAt' | 'finishedAt'
    >,
  ): VerificationResult => ({
    ...partial,
    durationMs: Math.max(0, Math.round(performance.now() - startTime)),
    sandbox: sandbox.backend,
    toolVersions,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  const signalAborted = (): boolean => request.signal?.aborted === true;

  if (signalAborted()) {
    const empty = emptyOutput();
    return finish({
      status: 'cancelled',
      exitCode: null,
      signal: null,
      stdout: empty.text,
      stderr: empty.text,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: true,
      errorCode: 'CANCELLED',
      errorMessage: 'Verification cancelled before start',
    });
  }

  let invocation;
  try {
    invocation = buildSandboxInvocation({
      backend: sandbox,
      command: request.command,
      workspaceDir,
      tmpDir,
      baseDir,
    });
  } catch (error) {
    const empty = emptyOutput();
    if (error instanceof SandboxUnavailableError) {
      return finish({
        status: 'error',
        exitCode: null,
        signal: null,
        stdout: empty.text,
        stderr: empty.text,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
        errorCode: error.code,
        errorMessage: error.message,
      });
    }
    return finish({
      status: 'error',
      exitCode: null,
      signal: null,
      stdout: empty.text,
      stderr: empty.text,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
      errorCode: 'SANDBOX_SETUP_FAILED',
      errorMessage: 'Unable to construct sandbox invocation',
    });
  }

  if (signalAborted()) {
    const empty = emptyOutput();
    return finish({
      status: 'cancelled',
      exitCode: null,
      signal: null,
      stdout: empty.text,
      stderr: empty.text,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: true,
      errorCode: 'CANCELLED',
      errorMessage: 'Verification cancelled before start',
    });
  }

  return await new Promise<VerificationResult>((resolveResult) => {
    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd: workspaceDir,
        env: { ...invocation.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch {
      const empty = emptyOutput();
      resolveResult(
        finish({
          status: 'error',
          exitCode: null,
          signal: null,
          stdout: empty.text,
          stderr: empty.text,
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          cancelled: false,
          errorCode: 'SPAWN_FAILED',
          errorMessage: 'Unable to start the verification process',
        }),
      );
      return;
    }

    const stdout = new OutputCollector(maxOutputBytes);
    const stderr = new OutputCollector(maxOutputBytes);
    let timedOut = false;
    let cancelled = false;
    let spawnError = false;
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const settle = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (forceTimer !== undefined) {
        clearTimeout(forceTimer);
        forceTimer = undefined;
      }
      request.signal?.removeEventListener('abort', onAbort);
      const out = stdout.result();
      const err = stderr.result();
      const status = cancelled
        ? 'cancelled'
        : timedOut
          ? 'timed_out'
          : spawnError
            ? 'error'
            : exitCode === 0
              ? 'passed'
              : 'failed';
      resolveResult(
        finish({
          status,
          exitCode: spawnError ? null : exitCode,
          signal: signal ?? null,
          stdout: out.text,
          stderr: err.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
          timedOut,
          cancelled,
          errorCode: cancelled
            ? 'CANCELLED'
            : timedOut
              ? 'VERIFICATION_TIMED_OUT'
              : spawnError
                ? 'SPAWN_FAILED'
                : null,
          errorMessage: cancelled
            ? 'Verification cancelled'
            : timedOut
              ? `Verification timed out after ${String(request.timeoutSeconds)}s`
              : spawnError
                ? 'Unable to start the verification process'
                : null,
        }),
      );
    };

    // A descendant that escapes the process group (for example by creating a new
    // session) can keep inherited stdio pipes open after the direct child exits.
    // Bound how long the control plane waits after a kill so timeouts and
    // cancellations always settle promptly.
    const forceSettleAfterKill = (): void => {
      if (settled || forceTimer !== undefined) {
        return;
      }
      forceTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.removeAllListeners();
        child.unref();
        settle(null, null);
      }, 250);
      forceTimer.unref();
    };

    const timer = setTimeout(
      () => {
        timedOut = true;
        killTree(child);
        forceSettleAfterKill();
      },
      Math.max(1, request.timeoutSeconds * 1000),
    );
    timer.unref();

    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
      forceSettleAfterKill();
    };
    if (signalAborted()) {
      onAbort();
    } else {
      request.signal?.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });

    child.on('error', () => {
      spawnError = true;
      settle(null, null);
    });
    child.once('close', (code, signal) => {
      settle(code, signal);
    });
  });
}

/** Create an isolated temporary directory for a run workspace and sanitized tmp folder. */
export async function createVerificationBaseDir(): Promise<string> {
  return await fs.mkdtemp(join(tmpdir(), 'proofrail-verify-'));
}
