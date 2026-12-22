import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createShiftJournal } from './journal.ts';
import { runCrashRecoveryDemo } from './demo.ts';

describe('runCrashRecoveryDemo', () => {
  it('SIGKILLs a real child and resumes without repeating completed steps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-crash-demo-'));
    try {
      const result = await runCrashRecoveryDemo({ runsDir: root, shiftId: 'shift_demo_test' });
      expect(result.crash.signal).toBe('SIGKILL');
      expect(result.outcome).toMatchObject({ status: 'completed', mode: 'demo' });
      expect(result.counts).toEqual({ fetch: 1, triage: 1, repair: 2, verify: 1, report: 1 });
      expect(result.resumedFrom.nextNodeIds).toContain('tirion_repair');
      const report = await fs.readFile(result.outcome.reportPath, 'utf8');
      expect(report).toContain('DEMO');
      expect(report).toContain('run_demo1234567890abcdef');
      const events = await fs.readFile(join(root, 'shift_demo_test', 'events.jsonl'), 'utf8');
      expect(events).toContain('shift.resumed');
      expect(events).toContain('shift.finished');

      const second = await runCrashRecoveryDemo({ runsDir: root, shiftId: 'shift_demo_second' });
      expect(second.counts).toEqual({ fetch: 1, triage: 1, repair: 2, verify: 1, report: 1 });

      const existing = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_demo_existing',
        mode: 'demo',
      });
      await existing.saveCheckpoint({
        id: 'checkpoint-existing',
        phase: 'after_superstep',
        superstep: 0,
        createdAt: new Date().toISOString(),
        completedNodeIds: [],
        scheduledNodeIds: [],
        matchedEdgeIds: [],
        nextNodeIds: [],
        state: {},
      });
      await expect(
        runCrashRecoveryDemo({ runsDir: root, shiftId: 'shift_demo_existing' }),
      ).rejects.toThrow('already has a checkpoint');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
