import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export interface InterruptedShift {
  readonly shiftId: string;
  readonly startedAt: string;
  readonly completedSteps: string[];
  readonly nextSteps: string[];
}

const ownerSchema = z.object({
  pid: z.number().int().positive(),
  claimedAt: z.string(),
});

const inputSchema = z.object({
  repository: z.string().min(1),
  verifyCommand: z.string().min(1),
  startedAt: z.string().min(1),
});

const checkpointSchema = z.object({
  phase: z.string(),
  completedNodeIds: z.array(z.string()),
  nextNodeIds: z.array(z.string()),
});

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    return code === 'EPERM';
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  const raw = await fs.readFile(path, 'utf8');
  return JSON.parse(raw) as unknown;
}

async function isLiveOwner(directory: string, isAlive: (pid: number) => boolean): Promise<boolean> {
  try {
    const raw = await readJsonFile(join(directory, 'owner.json'));
    const result = ownerSchema.safeParse(raw);
    return result.success && isAlive(result.data.pid);
  } catch {
    return false;
  }
}

async function validateInput(
  directory: string,
  match: { readonly repository: string; readonly verifyCommand: string },
): Promise<{ readonly startedAt: string } | null> {
  try {
    const raw = await readJsonFile(join(directory, 'input.json'));
    const result = inputSchema.safeParse(raw);
    if (!result.success) {
      return null;
    }
    if (
      result.data.repository !== match.repository ||
      result.data.verifyCommand !== match.verifyCommand
    ) {
      return null;
    }
    return { startedAt: result.data.startedAt };
  } catch {
    return null;
  }
}

async function validateCheckpoint(
  directory: string,
): Promise<{ readonly completedNodeIds: string[]; readonly nextNodeIds: string[] } | null> {
  try {
    const raw = await readJsonFile(join(directory, 'checkpoint.json'));
    const result = checkpointSchema.safeParse(raw);
    if (!result.success) {
      return null;
    }
    if (result.data.phase !== 'after_superstep' || result.data.nextNodeIds.length === 0) {
      return null;
    }
    return result.data;
  } catch {
    return null;
  }
}

async function hasSummary(directory: string): Promise<boolean> {
  try {
    await fs.access(join(directory, 'summary.json'));
    return true;
  } catch {
    return false;
  }
}

function isFailedEvent(line: string): boolean {
  if (line.trim() === '') {
    return false;
  }
  try {
    const event = JSON.parse(line) as Record<string, unknown>;
    return event['event'] === 'shift.failed';
  } catch {
    return false;
  }
}

async function hasFailedEvent(directory: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(join(directory, 'events.jsonl'), 'utf8');
    return raw.split('\n').some(isFailedEvent);
  } catch {
    return false;
  }
}

async function readInterruptedShift(
  directory: string,
  shiftId: string,
  match: { readonly repository: string; readonly verifyCommand: string },
  isAlive: (pid: number) => boolean,
): Promise<InterruptedShift | null> {
  if (await isLiveOwner(directory, isAlive)) {
    return null;
  }
  const inputData = await validateInput(directory, match);
  if (inputData === null) {
    return null;
  }
  const checkpoint = await validateCheckpoint(directory);
  if (checkpoint === null) {
    return null;
  }
  if (await hasSummary(directory)) {
    return null;
  }
  if (await hasFailedEvent(directory)) {
    return null;
  }
  return {
    shiftId,
    startedAt: inputData.startedAt,
    completedSteps: checkpoint.completedNodeIds,
    nextSteps: checkpoint.nextNodeIds,
  };
}

export async function claimShift(
  directory: string,
  pid: number = process.pid,
): Promise<() => Promise<void>> {
  const ownerPath = join(directory, 'owner.json');
  if (await isLiveOwner(directory, (owner) => owner !== pid && defaultIsAlive(owner))) {
    throw new Error('Shift is already running in another process');
  }
  await fs.writeFile(
    ownerPath,
    `${JSON.stringify({ pid, claimedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return async (): Promise<void> => {
    try {
      await fs.unlink(ownerPath);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (code === 'ENOENT') {
        return;
      }
      throw error;
    }
  };
}

export async function findInterruptedShift(
  runsDir: string,
  match: { readonly repository: string; readonly verifyCommand: string },
  isAlive: (pid: number) => boolean = defaultIsAlive,
): Promise<InterruptedShift | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(runsDir);
  } catch {
    return null;
  }
  const candidates: InterruptedShift[] = [];
  for (const entry of entries) {
    if (!entry.startsWith('shift_') || entry.startsWith('shift_demo_')) {
      continue;
    }
    const directory = join(runsDir, entry);
    const shift = await readInterruptedShift(directory, entry, match, isAlive);
    if (shift !== null) {
      candidates.push(shift);
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return candidates[0] ?? null;
}
