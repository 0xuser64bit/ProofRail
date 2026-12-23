import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectNight } from './night.ts';

function tmpDir(): string {
  return mkdtempSync(join(process.cwd(), '.proofrail-test-night-'));
}

function watchLineAt(ts: string, event: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ timestamp: ts, event, ...extra }) + '\n';
}

function shiftSummary(
  status: 'completed' | 'no_action' | 'failed',
  extras: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    status,
    startedAt: '2026-12-22T20:00:00.000Z',
    finishedAt: '2026-12-22T20:30:00.000Z',
    ...extras,
  });
}

describe('collectNight', () => {
  it('returns empty night when watch.jsonl does not exist', async () => {
    const root = tmpDir();
    try {
      const night = await collectNight({ runsDir: root });
      expect(night.shifts).toHaveLength(0);
      expect(night.malformedLines).toBe(0);
      expect(night.totals.shifts).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('handles a quiet night with no shifts', async () => {
    const root = tmpDir();
    try {
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T20:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T22:00:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T22:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T22:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T23:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      expect(night.startedAt).toBe('2026-12-22T20:00:00.000Z');
      expect(night.lastEventAt).toBe('2026-12-22T23:00:00.000Z');
      expect(night.intervalMs).toBe(1_800_000);
      expect(night.spanMs).toBe(3 * 60 * 60 * 1000);
      expect(night.stopped).toBe(true);
      expect(night.shifts).toHaveLength(0);
      // 20-min heartbeats are below the 30+15=45min threshold, so no gaps
      expect(night.gaps).toHaveLength(0);
      expect(night.totals).toEqual({
        shifts: 0,
        completed: 0,
        noAction: 0,
        failed: 0,
        recovered: 0,
        cleared: 0,
        held: 0,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('collects completed, failed, recovered, held, and cleared shifts', async () => {
    const root = tmpDir();
    try {
      // Set up shift directories
      await fs.mkdir(join(root, 'shift_a'));
      await fs.mkdir(join(root, 'shift_b'));
      await fs.mkdir(join(root, 'shift_c'));
      await fs.mkdir(join(root, 'shift_b_gate'));

      await fs.writeFile(
        join(root, 'shift_a', 'summary.json'),
        shiftSummary('completed', {
          verificationRunId: 'run_abc123',
          verificationStatus: 'needs_review',
          workOrder: { issueKey: 'issue-1', path: 'src/x.ts', summary: 'Fix it' },
        }),
      );
      await fs.writeFile(join(root, 'shift_a', 'events.jsonl'), '');

      await fs.writeFile(join(root, 'shift_b', 'summary.json'), shiftSummary('failed'));
      await fs.writeFile(
        join(root, 'shift_b', 'events.jsonl'),
        JSON.stringify({ timestamp: '2026-12-22T20:00:00.000Z', event: 'shift.started' }) +
          '\n' +
          JSON.stringify({
            timestamp: '2026-12-22T20:30:00.000Z',
            event: 'shift.failed',
            error: 'Triage timed out',
          }) +
          '\n',
      );

      await fs.writeFile(
        join(root, 'shift_b_gate', 'summary.json'),
        JSON.stringify({
          verdict: 'held',
          reason: 'SonarQube analysis failed',
          rounds: [{ pullRequest: 'nightshift/shift_b' }],
        }),
      );

      await fs.writeFile(join(root, 'shift_c', 'summary.json'), shiftSummary('completed'));
      await fs.writeFile(join(root, 'shift_c', 'events.jsonl'), '');
      await fs.mkdir(join(root, 'shift_c_gate'));
      await fs.writeFile(
        join(root, 'shift_c_gate', 'summary.json'),
        JSON.stringify({ verdict: 'cleared', reason: 'SonarQube passed this change', rounds: [] }),
      );

      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:30:00.000Z', 'watch.shift_finished', { shiftId: 'shift_a' }),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.recovered', {
          shiftId: 'shift_b',
          completedSteps: ['fetch_sonar', 'triage'],
          nextSteps: ['tirion_repair'],
        }),
        watchLineAt('2026-12-22T21:30:00.000Z', 'watch.shift_finished', { shiftId: 'shift_b' }),
        watchLineAt('2026-12-22T21:35:00.000Z', 'watch.gate', {
          shiftId: 'shift_b',
          verdict: 'held',
          reason: 'SonarQube analysis failed',
        }),
        watchLineAt('2026-12-22T22:00:00.000Z', 'watch.shift_finished', { shiftId: 'shift_c' }),
        watchLineAt('2026-12-22T22:05:00.000Z', 'watch.gate', {
          shiftId: 'shift_c',
          verdict: 'cleared',
          reason: 'SonarQube passed this change',
        }),
        watchLineAt('2026-12-22T23:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });

      expect(night.shifts).toHaveLength(3);

      const shiftA = night.shifts.find((s) => s.shiftId === 'shift_a');
      expect(shiftA).toBeDefined();
      expect(shiftA?.status).toBe('completed');
      expect(shiftA?.verificationRunId).toBe('run_abc123');
      expect(shiftA?.issueKey).toBe('issue-1');

      const shiftB = night.shifts.find((s) => s.shiftId === 'shift_b');
      expect(shiftB).toBeDefined();
      expect(shiftB?.status).toBe('failed');
      expect(shiftB?.error).toBe('Triage timed out');
      expect(shiftB?.resumedFrom).toEqual({
        completedSteps: ['fetch_sonar', 'triage'],
        nextSteps: ['tirion_repair'],
      });
      expect(shiftB?.gate?.verdict).toBe('held');
      expect(shiftB?.gate?.pullRequest).toBe('nightshift/shift_b');

      const shiftC = night.shifts.find((s) => s.shiftId === 'shift_c');
      expect(shiftC?.gate?.verdict).toBe('cleared');

      expect(night.totals.completed).toBe(2);
      expect(night.totals.failed).toBe(1);
      expect(night.totals.recovered).toBe(1);
      expect(night.totals.cleared).toBe(1);
      expect(night.totals.held).toBe(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('detects a sleep gap and computes unattendedMs', async () => {
    const root = tmpDir();
    try {
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T20:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T21:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T22:00:00.000Z', 'watch.heartbeat'),
        // Big gap: 22:00 to 08:00 next day (10h) >> 45min threshold
        watchLineAt('2026-12-23T08:00:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-23T08:20:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-23T08:40:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-23T09:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      expect(night.gaps).toHaveLength(1);
      expect(night.gaps[0]?.from).toBe('2026-12-22T22:00:00.000Z');
      expect(night.gaps[0]?.to).toBe('2026-12-23T08:00:00.000Z');
      expect(night.longestGapMs).toBe(10 * 60 * 60 * 1000);
      // unattendedMs = max(2h chunk 20:00-22:00, 1h chunk 08:00-09:00)
      expect(night.unattendedMs).toBe(2 * 60 * 60 * 1000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('counts malformed lines but continues parsing', async () => {
    const root = tmpDir();
    try {
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        'this is not json\n',
        '{"broken": true}\n', // missing timestamp and event fields
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      expect(night.malformedLines).toBe(2);
      expect(night.startedAt).toBe('2026-12-22T20:00:00.000Z');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('follows back watch.started when directly followed by watch.recovered', async () => {
    const root = tmpDir();
    try {
      // First night: watch.started at 20:00, then some events
      // Process killed, restarted at 22:00 (new watch.started)
      // The 22:00 watch.started is followed by watch.recovered → go back to 20:00
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:30:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-22T22:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T22:00:01.000Z', 'watch.recovered', {
          shiftId: 'shift_x',
          completedSteps: ['fetch_sonar'],
          nextSteps: ['triage'],
        }),
        watchLineAt('2026-12-22T23:00:00.000Z', 'watch.heartbeat'),
        watchLineAt('2026-12-23T02:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      // Should use 20:00 as start, not 22:00
      expect(night.startedAt).toBe('2026-12-22T20:00:00.000Z');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('counts watch.shift_failed without shiftId as anonymous failed', async () => {
    const root = tmpDir();
    try {
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:30:00.000Z', 'watch.shift_failed', { error: 'spawn failed' }),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      expect(night.totals.failed).toBe(1);
      expect(night.totals.shifts).toBe(1);
      expect(night.shifts).toHaveLength(0); // anonymous, no shiftId
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses a custom log file when logFile option is provided', async () => {
    const root = tmpDir();
    try {
      const customLog = join(root, 'custom.jsonl');
      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T23:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(customLog, log);

      const night = await collectNight({ runsDir: root, logFile: customLog });
      expect(night.startedAt).toBe('2026-12-22T20:00:00.000Z');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('marks a shift whose summary says failed even when log says shift_finished', async () => {
    const root = tmpDir();
    try {
      await fs.mkdir(join(root, 'shift_fail'));
      await fs.writeFile(join(root, 'shift_fail', 'summary.json'), shiftSummary('failed'));
      await fs.writeFile(
        join(root, 'shift_fail', 'events.jsonl'),
        JSON.stringify({ timestamp: '2026-12-22T20:00:00.000Z', event: 'shift.started' }) +
          '\n' +
          JSON.stringify({
            timestamp: '2026-12-22T20:30:00.000Z',
            event: 'some.event',
            error: 'repair error',
          }) +
          '\n',
      );

      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        // Log says finished, but summary says failed
        watchLineAt('2026-12-22T20:30:00.000Z', 'watch.shift_finished', { shiftId: 'shift_fail' }),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      const shift = night.shifts.find((s) => s.shiftId === 'shift_fail');
      expect(shift?.status).toBe('failed');
      expect(shift?.error).toBe('repair error');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports no_action totals for no_action shifts', async () => {
    const root = tmpDir();
    try {
      await fs.mkdir(join(root, 'shift_quiet'));
      await fs.writeFile(join(root, 'shift_quiet', 'summary.json'), shiftSummary('no_action'));
      await fs.writeFile(join(root, 'shift_quiet', 'events.jsonl'), '');

      const log = [
        watchLineAt('2026-12-22T20:00:00.000Z', 'watch.started', { intervalMs: 1_800_000 }),
        watchLineAt('2026-12-22T20:30:00.000Z', 'watch.shift_finished', { shiftId: 'shift_quiet' }),
        watchLineAt('2026-12-22T21:00:00.000Z', 'watch.stopped'),
      ].join('');
      await fs.writeFile(join(root, 'watch.jsonl'), log);

      const night = await collectNight({ runsDir: root });
      expect(night.totals.noAction).toBe(1);
      expect(night.totals.completed).toBe(0);
      expect(night.totals.failed).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('gate rework', () => {
  it.each([
    [{ status: 'succeeded' }, true],
    [undefined, undefined],
  ])('reads rework %o from the gate record', async (rework, reworked) => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'proofrail-rework-'));
    try {
      const timestamp = '2026-12-23T00:00:00.000Z';
      await fs.mkdir(join(directory, 'shift_a_gate'));
      await fs.writeFile(
        join(directory, 'shift_a_gate', 'summary.json'),
        JSON.stringify({ verdict: 'cleared', reason: 'ok', rework }),
      );
      await fs.writeFile(
        join(directory, 'watch.jsonl'),
        [
          { timestamp, event: 'watch.started', intervalMs: 1_800_000 },
          { timestamp, event: 'watch.shift_finished', shiftId: 'shift_a' },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
      );
      const night = await collectNight({ runsDir: directory });
      expect(night.shifts[0]?.gate?.reworked ?? undefined).toBe(reworked);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
