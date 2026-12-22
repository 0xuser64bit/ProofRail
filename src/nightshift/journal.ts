import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AgentWorkflowCheckpoint, JsonValue } from '@future-agi/omega-core';

const SHIFT_ID = /^shift_[A-Za-z0-9_-]{1,100}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,160}$/;
const checkpointSchema = z.custom<AgentWorkflowCheckpoint>((value) => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['id'] === 'string' &&
    ['after_superstep', 'waiting', 'failed', 'finished'].includes(String(candidate['phase'])) &&
    typeof candidate['superstep'] === 'number' &&
    typeof candidate['createdAt'] === 'string' &&
    Array.isArray(candidate['completedNodeIds']) &&
    Array.isArray(candidate['nextNodeIds']) &&
    typeof candidate['state'] === 'object' &&
    candidate['state'] !== null
  );
}, 'Invalid Omega checkpoint');

export interface ShiftJournal {
  readonly directory: string;
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
  record(event: string, detail?: Record<string, unknown>): Promise<void>;
  saveInput(input: JsonValue): Promise<void>;
  readInput(): Promise<JsonValue>;
  saveCheckpoint(checkpoint: AgentWorkflowCheckpoint): Promise<void>;
  readCheckpoint(): Promise<AgentWorkflowCheckpoint | null>;
  writeReport(markdown: string): Promise<void>;
  writeSummary(summary: JsonValue): Promise<void>;
}

function safeExistingPath(baseDir: string, name: string): string {
  if (!FILE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error('Invalid journal file name');
  }
  const trustedRoot = fs.realpathSync(process.cwd());
  const canonicalBase = fs.realpathSync(baseDir);
  const candidate = join(canonicalBase, name);
  const resolvedCandidate = fs.realpathSync(candidate);
  if (
    !resolvedCandidate.startsWith(`${trustedRoot}${sep}`) ||
    !resolvedCandidate.startsWith(`${canonicalBase}${sep}`)
  ) {
    throw new Error('Journal path escapes its allowed directory');
  }
  return resolvedCandidate;
}

function safeWritePath(baseDir: string, name: string): string {
  if (!FILE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error('Invalid journal file name');
  }
  const trustedRoot = fs.realpathSync(process.cwd());
  const canonicalBase = fs.realpathSync(baseDir);
  const candidate = join(canonicalBase, name);
  const canonicalParent = fs.realpathSync(dirname(candidate));
  const resolvedCandidate = join(canonicalParent, basename(candidate));
  if (
    !resolvedCandidate.startsWith(`${trustedRoot}${sep}`) ||
    !resolvedCandidate.startsWith(`${canonicalBase}${sep}`)
  ) {
    throw new Error('Journal path escapes its allowed directory');
  }
  return resolvedCandidate;
}

function safeDirectory(baseDir: string, name: string): string {
  if (!SHIFT_ID.test(name)) {
    throw new Error('Invalid shift id');
  }
  const trustedRoot = fs.realpathSync(process.cwd());
  const canonicalBase = fs.realpathSync(baseDir);
  const candidate = join(canonicalBase, name);
  if (
    !candidate.startsWith(`${trustedRoot}${sep}`) ||
    !candidate.startsWith(`${canonicalBase}${sep}`)
  ) {
    throw new Error('Shift directory escapes its allowed root');
  }
  fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
  const canonicalCandidate = fs.realpathSync(candidate);
  if (
    !canonicalCandidate.startsWith(`${trustedRoot}${sep}`) ||
    !canonicalCandidate.startsWith(`${canonicalBase}${sep}`)
  ) {
    throw new Error('Shift directory escapes its allowed root');
  }
  return canonicalCandidate;
}

async function atomicWrite(directory: string, filename: string, content: string): Promise<void> {
  const path = safeWritePath(directory, filename);
  const temporary = safeWritePath(directory, `${filename}.${randomBytes(4).toString('hex')}.tmp`);
  await fsp.writeFile(temporary, content, { mode: 0o600 });
  await fsp.rename(temporary, path);
}

export async function createShiftJournal(options: {
  readonly runsDir: string;
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
}): Promise<ShiftJournal> {
  if (!SHIFT_ID.test(options.shiftId)) {
    throw new Error('Invalid shift id');
  }
  await Promise.resolve();
  const runsRoot = resolve(options.runsDir);
  const canonicalRoot = fs.realpathSync(runsRoot);
  const trustedRoot = fs.realpathSync(process.cwd());
  if (canonicalRoot !== trustedRoot && !canonicalRoot.startsWith(`${trustedRoot}${sep}`)) {
    throw new Error('Runs directory must be inside the current working directory');
  }
  const directory = safeDirectory(canonicalRoot, options.shiftId);

  const record = async (event: string, detail: Record<string, unknown> = {}): Promise<void> => {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      shiftId: options.shiftId,
      mode: options.mode,
      event,
      ...detail,
    });
    await fsp.appendFile(safeWritePath(directory, 'events.jsonl'), `${line}\n`, { mode: 0o600 });
  };

  return {
    directory,
    shiftId: options.shiftId,
    mode: options.mode,
    record,
    async saveInput(input): Promise<void> {
      await atomicWrite(directory, 'input.json', `${JSON.stringify(input, null, 2)}\n`);
    },
    async readInput(): Promise<JsonValue> {
      const raw = await fsp.readFile(safeExistingPath(directory, 'input.json'), 'utf8');
      return JSON.parse(raw) as JsonValue;
    },
    async saveCheckpoint(checkpoint): Promise<void> {
      await atomicWrite(directory, 'checkpoint.json', `${JSON.stringify(checkpoint, null, 2)}\n`);
      await record('workflow.checkpointed', {
        checkpointId: checkpoint.id,
        phase: checkpoint.phase,
        superstep: checkpoint.superstep,
        completed: [...checkpoint.completedNodeIds],
        next: [...checkpoint.nextNodeIds],
      });
    },
    async readCheckpoint(): Promise<AgentWorkflowCheckpoint | null> {
      let raw: string;
      try {
        raw = await fsp.readFile(safeExistingPath(directory, 'checkpoint.json'), 'utf8');
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        ) {
          return null;
        }
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new Error('Saved checkpoint is not valid JSON');
      }
      const result = checkpointSchema.safeParse(parsed);
      if (!result.success) {
        throw new Error('Saved checkpoint is invalid');
      }
      return result.data;
    },
    async writeReport(markdown): Promise<void> {
      await atomicWrite(directory, 'morning-report.md', markdown);
    },
    async writeSummary(summary): Promise<void> {
      await atomicWrite(directory, 'summary.json', `${JSON.stringify(summary, null, 2)}\n`);
    },
  };
}
