import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { createShiftJournal } from './journal.ts';

const checkpoint: AgentWorkflowCheckpoint = {
  id: 'checkpoint-1',
  phase: 'after_superstep',
  superstep: 1,
  createdAt: '2026-12-21T00:00:00.000Z',
  completedNodeIds: ['input'],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: ['fetch_sonar'],
  state: { input: { repository: '/repo' } },
};

describe('ShiftJournal', () => {
  it('writes timestamped events and atomically replaces the latest checkpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-journal-'));
    try {
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_test',
        mode: 'demo',
      });
      await journal.record('shift.started', { source: 'test' });
      await journal.saveCheckpoint(checkpoint);
      await journal.saveCheckpoint({ ...checkpoint, id: 'checkpoint-2', superstep: 2 });

      await expect(journal.readCheckpoint()).resolves.toMatchObject({ id: 'checkpoint-2' });
      const events = await fs.readFile(join(journal.directory, 'events.jsonl'), 'utf8');
      const lines = events
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines).toHaveLength(3);
      expect(lines[0]).toMatchObject({
        shiftId: 'shift_test',
        mode: 'demo',
        event: 'shift.started',
      });
      expect(String(lines[0]?.['timestamp'])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(lines[1]).toMatchObject({
        event: 'workflow.checkpointed',
        checkpointId: 'checkpoint-1',
      });
      expect(await fs.readdir(journal.directory)).not.toContain('checkpoint.json.tmp');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('persists the original input and final report for a restarted process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-journal-'));
    try {
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_test',
        mode: 'live',
      });
      const input = { repository: '/repo', verifyCommand: 'pnpm test' };
      await journal.saveInput(input);
      await journal.writeReport('# Morning report\n\nAll quiet.\n');
      const reopened = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_test',
        mode: 'live',
      });
      await expect(reopened.readInput()).resolves.toEqual(input);
      expect(await fs.readFile(join(reopened.directory, 'morning-report.md'), 'utf8')).toContain(
        'All quiet.',
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt checkpoints and unsafe shift ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-journal-'));
    try {
      await expect(
        createShiftJournal({ runsDir: root, shiftId: '../escape', mode: 'demo' }),
      ).rejects.toThrow('Invalid shift id');
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_test',
        mode: 'demo',
      });
      await fs.writeFile(join(journal.directory, 'checkpoint.json'), '{broken');
      await expect(journal.readCheckpoint()).rejects.toThrow('checkpoint is not valid JSON');
      await expect(journal.readCheckpoint()).rejects.not.toThrow('No saved checkpoint');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
