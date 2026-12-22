import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AgentWorkflowCheckpoint, JsonValue } from '@future-agi/omega-core';

const SHIFT_ID = /^shift_[A-Za-z0-9_-]{1,100}$/;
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

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temporary, content, { mode: 0o600 });
  await fs.rename(temporary, path);
}

export async function createShiftJournal(options: {
  readonly runsDir: string;
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
}): Promise<ShiftJournal> {
  if (!SHIFT_ID.test(options.shiftId)) {
    throw new Error('Invalid shift id');
  }
  const runsRoot = resolve(options.runsDir);
  const directory = join(runsRoot, options.shiftId);
  if (!directory.startsWith(`${runsRoot}/`)) {
    throw new Error('Invalid shift directory');
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const checkpointPath = join(directory, 'checkpoint.json');
  const inputPath = join(directory, 'input.json');

  const record = async (event: string, detail: Record<string, unknown> = {}): Promise<void> => {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      shiftId: options.shiftId,
      mode: options.mode,
      event,
      ...detail,
    });
    await fs.appendFile(join(directory, 'events.jsonl'), `${line}\n`, { mode: 0o600 });
  };

  return {
    directory,
    shiftId: options.shiftId,
    mode: options.mode,
    record,
    async saveInput(input): Promise<void> {
      await atomicWrite(inputPath, `${JSON.stringify(input, null, 2)}\n`);
    },
    async readInput(): Promise<JsonValue> {
      const raw = await fs.readFile(inputPath, 'utf8');
      return JSON.parse(raw) as JsonValue;
    },
    async saveCheckpoint(checkpoint): Promise<void> {
      await atomicWrite(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`);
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
        raw = await fs.readFile(checkpointPath, 'utf8');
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
      await atomicWrite(join(directory, 'morning-report.md'), markdown);
    },
    async writeSummary(summary): Promise<void> {
      await atomicWrite(join(directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    },
  };
}
