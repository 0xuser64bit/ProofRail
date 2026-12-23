import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimShift, findInterruptedShift } from './recovery.ts';

function makeTempDir(): string {
  return mkdtempSync(join(process.cwd(), '.proofrail-test-recovery-'));
}

const MATCH = {
  repository: '/repo/root',
  verifyCommand: 'pnpm test',
};

function alwaysDead(_pid: number): boolean {
  return false;
}

function alwaysAlive(_pid: number): boolean {
  return true;
}

async function writeShiftDir(
  runsDir: string,
  shiftId: string,
  options: {
    repository?: string;
    verifyCommand?: string;
    startedAt?: string;
    checkpointPhase?: string;
    completedNodeIds?: string[];
    nextNodeIds?: string[];
    hasSummary?: boolean;
    hasFailedEvent?: boolean;
    ownerPid?: number;
  } = {},
): Promise<string> {
  const dir = join(runsDir, shiftId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    join(dir, 'input.json'),
    JSON.stringify({
      repository: options.repository ?? MATCH.repository,
      verifyCommand: options.verifyCommand ?? MATCH.verifyCommand,
      storeDir: '/store',
      verificationTimeoutSeconds: 120,
      startedAt: options.startedAt ?? '2026-12-22T00:00:00.000Z',
    }),
  );
  await fs.writeFile(
    join(dir, 'checkpoint.json'),
    JSON.stringify({
      id: 'cp-1',
      phase: options.checkpointPhase ?? 'after_superstep',
      superstep: 2,
      createdAt: '2026-12-22T00:01:00.000Z',
      completedNodeIds: options.completedNodeIds ?? ['input', 'fetch_sonar'],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: options.nextNodeIds ?? ['triage'],
      state: {},
    }),
  );
  if (options.hasSummary === true) {
    await fs.writeFile(join(dir, 'summary.json'), JSON.stringify({ status: 'completed' }));
  }
  const failedLine =
    options.hasFailedEvent === true ? '{"event":"shift.failed","shiftId":"x"}\n' : '';
  await fs.writeFile(join(dir, 'events.jsonl'), `{"event":"shift.started"}\n${failedLine}`);
  if (options.ownerPid !== undefined) {
    await fs.writeFile(
      join(dir, 'owner.json'),
      JSON.stringify({ pid: options.ownerPid, claimedAt: '2026-12-22T00:00:00.000Z' }),
    );
  }
  return dir;
}

describe('claimShift', () => {
  it('refuses a shift that another live process already owns', async () => {
    const dir = makeTempDir();
    try {
      // The parent of the test worker is a real, live process.
      await claimShift(dir, process.ppid);
      await expect(claimShift(dir)).rejects.toThrow('already running in another process');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('writes owner.json and returns a release that removes it', async () => {
    const root = makeTempDir();
    try {
      const dir = join(root, 'shift_test_claim');
      await fs.mkdir(dir);
      const release = await claimShift(dir, 12345);
      const raw = await fs.readFile(join(dir, 'owner.json'), 'utf8');
      const parsed = JSON.parse(raw) as { pid: number; claimedAt: string };
      expect(parsed.pid).toBe(12345);
      expect(parsed.claimedAt).toMatch(/^\d{4}-/);
      await release();
      await expect(fs.access(join(dir, 'owner.json'))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('release ignores ENOENT', async () => {
    const root = makeTempDir();
    try {
      const dir = join(root, 'shift_test_enoent');
      await fs.mkdir(dir);
      const release = await claimShift(dir, 12345);
      await fs.unlink(join(dir, 'owner.json'));
      await expect(release()).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('findInterruptedShift', () => {
  it('returns null when runsDir does not exist', async () => {
    const result = await findInterruptedShift('/nonexistent/path/xyz', MATCH, alwaysDead);
    expect(result).toBeNull();
  });

  it('skips shift_demo_ directories', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_demo_abc123');
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns an interrupted shift with matching repo and verifyCommand', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_ok_001');
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).not.toBeNull();
      expect(result?.shiftId).toBe('shift_test_ok_001');
      expect(result?.completedSteps).toEqual(['input', 'fetch_sonar']);
      expect(result?.nextSteps).toEqual(['triage']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips shifts with a different repository', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_other_repo', { repository: '/other/repo' });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips shifts with a different verifyCommand', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_other_cmd', { verifyCommand: 'other command' });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips shifts with a live owner pid', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_live_owner', { ownerPid: 99999 });
      const result = await findInterruptedShift(root, MATCH, alwaysAlive);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('includes shifts with a dead owner pid', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_dead_owner', { ownerPid: 99999 });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result?.shiftId).toBe('shift_test_dead_owner');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips finished shifts (summary.json exists)', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_finished', { hasSummary: true });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips failed shifts (shift.failed event in events.jsonl)', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_failed', { hasFailedEvent: true });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips shifts with checkpoint phase other than after_superstep', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_waiting', { checkpointPhase: 'waiting' });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips shifts with empty nextNodeIds', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_nonext', { nextNodeIds: [] });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns the newest interrupted shift by startedAt', async () => {
    const root = makeTempDir();
    try {
      await writeShiftDir(root, 'shift_test_older', { startedAt: '2026-12-20T00:00:00.000Z' });
      await writeShiftDir(root, 'shift_test_newer', { startedAt: '2026-12-22T00:00:00.000Z' });
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result?.shiftId).toBe('shift_test_newer');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips entries that are not shift_ prefixed', async () => {
    const root = makeTempDir();
    try {
      await fs.mkdir(join(root, 'other_dir'));
      const result = await findInterruptedShift(root, MATCH, alwaysDead);
      expect(result).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
