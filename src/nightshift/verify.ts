import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { sanitizeOutput } from '../verification/runner.ts';

export function defaultVerifierEntrypoint(moduleUrl: string): string {
  const ext = moduleUrl.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`../main${ext}`, moduleUrl));
}

const runEvidenceSchema = z.looseObject({
  id: z.string().min(1),
  status: z.string().min(1),
  verificationStatus: z.string().min(1),
});
const MAX_OUTPUT_BYTES = 1024 * 1024;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false;
}

export interface ProofrailVerificationInput {
  readonly repository: string;
  readonly verifyCommand: string;
  readonly storeDir: string;
  readonly timeoutSeconds: number;
}

export interface ProofrailRunEvidence {
  readonly id: string;
  readonly status: string;
  readonly verificationStatus: string;
  readonly [key: string]: unknown;
}

export interface ProofrailVerificationResult {
  readonly exitCode: number;
  readonly run: ProofrailRunEvidence;
  readonly stderr: string;
}

export async function runProofrailVerification(
  input: ProofrailVerificationInput,
  options: { readonly entrypoint?: string; readonly signal?: AbortSignal } = {},
): Promise<ProofrailVerificationResult> {
  if (isAborted(options.signal)) {
    throw new Error('Proofrail verification aborted before startup');
  }
  const entrypoint = options.entrypoint ?? defaultVerifierEntrypoint(import.meta.url);
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      'verify',
      '--repo',
      input.repository,
      '--command',
      input.verifyCommand,
      '--store',
      input.storeDir,
      '--timeout',
      String(input.timeoutSeconds),
      '--json',
    ],
    {
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        PROOFRAIL_LOG_LEVEL: 'silent',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  let outputBytes = 0;
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    spawnError = error;
  });
  const collect = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT_BYTES) {
      child.kill('SIGKILL');
      return;
    }
    if (stream === 'stdout') {
      stdout += chunk.toString('utf8');
    } else {
      stderr += chunk.toString('utf8');
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    collect(chunk, 'stdout');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    collect(chunk, 'stderr');
  });
  const abort = (): void => {
    child.kill('SIGKILL');
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(
    () => {
      child.kill('SIGKILL');
    },
    (input.timeoutSeconds + 30) * 1000,
  );
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal });
      });
    },
  );
  clearTimeout(timeout);
  options.signal?.removeEventListener('abort', abort);
  if (isAborted(options.signal)) {
    throw new Error('Proofrail verification aborted');
  }
  if (spawnError !== undefined) {
    throw new Error('Unable to start the Proofrail verifier');
  }
  if (outputBytes > MAX_OUTPUT_BYTES) {
    throw new Error('Proofrail verifier output exceeded the evidence cap');
  }
  if (exit.code === null) {
    throw new Error(`Proofrail verifier terminated by ${exit.signal ?? 'unknown signal'}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('Proofrail verifier did not return valid JSON');
  }
  const result = runEvidenceSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('Proofrail verifier returned invalid run evidence');
  }
  return { exitCode: exit.code, run: result.data, stderr: sanitizeOutput(stderr) };
}
