import { describe, expect, it } from 'vitest';
import type { AnalyzedCandidate } from './gate.ts';
import {
  announceGate,
  announceShift,
  announceWatch,
  createProgress,
  describeOutcome,
} from './progress.ts';

type ShiftWork = Parameters<typeof announceShift>[0];
type GateWork = Parameters<typeof announceGate>[0];

const order = { issueKey: 'k', path: 'src/a.ts', summary: 's', rationale: 'r' };
const input = {} as Parameters<ShiftWork['repair']>[1];
const verified = (status: string): ReturnType<ShiftWork['verify']> =>
  Promise.resolve({ exitCode: 0, run: { status }, stderr: '' } as unknown as Awaited<
    ReturnType<ShiftWork['verify']>
  >);
const repaired = (status: string): ReturnType<ShiftWork['repair']> =>
  Promise.resolve({ status } as unknown as Awaited<ReturnType<ShiftWork['repair']>>);
const analysis = (status: string, openIssueCount: number): AnalyzedCandidate =>
  ({ status, openIssueCount }) as unknown as AnalyzedCandidate;

function collect(): { lines: string[]; say: (line: string) => void } {
  const lines: string[] = [];
  return { lines, say: (line) => lines.push(line) };
}

describe('createProgress', () => {
  it('prints the time and one clean line', () => {
    const written: string[] = [];
    const say = createProgress(
      (line) => written.push(line),
      () => new Date(2026, 11, 23, 18, 5, 9),
    );
    say('fixing\n\u001b[31msrc/a.ts\u001b[0m');
    say('x'.repeat(500));
    expect(written[0]).toBe('18:05:09  fixing src/a.ts\n');
    expect(written[1]).toHaveLength(211);
  });
});

describe('announceShift', () => {
  const work = (issues: number, repair = 'succeeded'): ShiftWork => ({
    sonar: {
      getSnapshot: () =>
        Promise.resolve({ issues: Array.from({ length: issues }) } as unknown as Awaited<
          ReturnType<ShiftWork['sonar']['getSnapshot']>
        >),
    },
    repair: () => repaired(repair),
    verify: () => verified('passed'),
  });

  it('describes each piece of work as it happens', async () => {
    const { lines, say } = collect();
    const announced = announceShift(work(1), say);
    await announced.sonar.getSnapshot();
    await announced.repair(order, input);
    await announced.verify({} as Parameters<ShiftWork['verify']>[0]);
    expect(lines).toEqual([
      'Reading open issues from SonarQube',
      'Found 1 open issue. An Omega agent is choosing one to fix',
      'Tirion is fixing src/a.ts',
      'Tirion finished the fix',
      'Proofrail is checking that no test was weakened, then running the tests',
      'Proofrail verification: passed',
    ]);
  });

  it('does not mention agents when there is nothing to fix, and reports a failed repair', async () => {
    const { lines, say } = collect();
    const announced = announceShift(work(0, 'timed_out'), say);
    await announced.sonar.getSnapshot();
    expect(lines.at(-1)).toBe('Found 0 open issues');
    await announced.repair(order, input);
    expect(lines.at(-1)).toBe('Tirion did not finish: timed_out');
  });
});

describe('announceGate', () => {
  it('shows a rejected change going back and passing the second time', async () => {
    const { lines, say } = collect();
    const work: GateWork = {
      analyze: (round) => Promise.resolve(round === 1 ? analysis('ERROR', 2) : analysis('OK', 0)),
      repair: () => repaired('succeeded'),
      verify: () => verified('passed'),
    };
    const announced = announceGate(work, say);
    await announced.analyze(1);
    await announced.repair(order);
    await announced.verify();
    await announced.analyze(2);
    expect(lines).toEqual([
      'SonarQube is analysing this exact change',
      'SonarQube did not pass this change: 2 open issues',
      'Sent back to Tirion: src/a.ts',
      'Tirion finished the fix',
      'Proofrail is checking that no test was weakened, then running the tests',
      'Proofrail verification: passed',
      'SonarQube is analysing the corrected change',
      'SonarQube passed this change',
    ]);
  });

  it('never claims a pass when there was nothing to analyse', async () => {
    const { lines, say } = collect();
    const work = { analyze: () => Promise.resolve(null) } as unknown as GateWork;
    await announceGate(work, say).analyze(1);
    expect(lines.at(-1)).toBe('There is no change for SonarQube to analyse');
  });
});

describe('announceWatch', () => {
  it.each([
    ['watch.started', {}, 'Night shift started. Press Ctrl-C to stop'],
    [
      'watch.recovered',
      { completedSteps: ['fetch_sonar', 'triage'], nextSteps: [] },
      'Found an interrupted shift. Already done: fetch_sonar, triage. Carrying on from: none',
    ],
    ['watch.gate', { verdict: 'cleared' }, 'Cleared. Waiting for a person to review it'],
    ['watch.gate', { verdict: 'held', reason: 'no token' }, 'Held back: no token'],
    ['watch.shift_failed', {}, 'This round failed: unknown'],
    [
      'watch.heartbeat',
      { at: new Date(2026, 0, 1, 10, 0, 0).toISOString() },
      'Next round at 10:30:00',
    ],
    ['watch.shift_finished', { shiftId: 'shift_a' }, undefined],
  ])('writes %s to the log, then describes it', async (event, detail, line) => {
    const { lines, say } = collect();
    const recorded: unknown[] = [];
    const record = announceWatch(
      (name, value) => {
        expect(lines).toEqual([]);
        recorded.push([name, value]);
        return Promise.resolve();
      },
      say,
      1_800_000,
    );
    await record(event, detail);
    expect(recorded).toEqual([[event, detail]]);
    expect(lines[0]).toBe(line);
  });
});

describe('describeOutcome', () => {
  it('keeps the three outcomes apart', () => {
    expect(['completed', 'no_action', 'failed'].map(describeOutcome)).toEqual([
      'The fix is ready for the SonarQube gate',
      'Quiet round: nothing was changed',
      'Round failed',
    ]);
  });
});
