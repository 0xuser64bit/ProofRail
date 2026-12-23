import { describe, expect, it } from 'vitest';
import type { Night, NightShift } from './night.ts';
import { renderNightHtml, renderNightMarkdown } from './night-report.ts';

function quietNight(): Night {
  return {
    startedAt: '2026-12-22T20:00:00.000Z',
    lastEventAt: '2026-12-23T02:00:00.000Z',
    intervalMs: 1_800_000,
    spanMs: 6 * 60 * 60 * 1000,
    longestGapMs: 0,
    gaps: [],
    unattendedMs: 6 * 60 * 60 * 1000,
    stopped: true,
    malformedLines: 0,
    shifts: [
      {
        shiftId: 'shift_quiet1',
        startedAt: '2026-12-22T20:00:00.000Z',
        finishedAt: '2026-12-22T20:30:00.000Z',
        status: 'no_action',
      },
      {
        shiftId: 'shift_quiet2',
        startedAt: '2026-12-22T21:00:00.000Z',
        finishedAt: '2026-12-22T21:30:00.000Z',
        status: 'no_action',
      },
    ],
    totals: { shifts: 2, completed: 0, noAction: 2, failed: 0, recovered: 0, cleared: 0, held: 0 },
  };
}

function fullNight(): Night {
  return {
    startedAt: '2026-12-22T20:00:00.000Z',
    lastEventAt: '2026-12-23T02:00:00.000Z',
    intervalMs: 1_800_000,
    spanMs: 6 * 60 * 60 * 1000,
    longestGapMs: 0,
    gaps: [],
    unattendedMs: 6 * 60 * 60 * 1000,
    stopped: true,
    malformedLines: 0,
    shifts: [
      {
        shiftId: 'shift_done1',
        startedAt: '2026-12-22T20:00:00.000Z',
        finishedAt: '2026-12-22T20:30:00.000Z',
        status: 'completed',
        issueKey: 'issue-123',
        path: 'src/app.ts',
        summary: 'Fix the thing',
        verificationRunId: 'run_abc123',
        verificationStatus: 'needs_review',
        gate: { verdict: 'cleared', reason: 'SonarQube passed this change' },
      },
      {
        shiftId: 'shift_fail1',
        startedAt: '2026-12-22T21:00:00.000Z',
        finishedAt: '2026-12-22T21:30:00.000Z',
        status: 'failed',
        error: 'repair timed out',
      },
      {
        shiftId: 'shift_held1',
        startedAt: '2026-12-22T22:00:00.000Z',
        finishedAt: '2026-12-22T22:30:00.000Z',
        status: 'completed',
        verificationRunId: 'run_def456',
        gate: { verdict: 'held', reason: 'SonarQube analysis failed' },
      },
      {
        shiftId: 'shift_recv1',
        startedAt: '2026-12-22T23:00:00.000Z',
        finishedAt: '2026-12-22T23:30:00.000Z',
        status: 'completed',
        resumedFrom: { completedSteps: ['fetch_sonar'], nextSteps: ['triage'] },
        gate: { verdict: 'cleared', reason: 'SonarQube passed this change after one rework' },
      },
    ],
    totals: { shifts: 4, completed: 3, noAction: 0, failed: 1, recovered: 1, cleared: 2, held: 1 },
  };
}

function nightWithGap(): Night {
  return {
    startedAt: '2026-12-22T20:00:00.000Z',
    lastEventAt: '2026-12-23T08:00:00.000Z',
    intervalMs: 1_800_000,
    spanMs: 12 * 60 * 60 * 1000,
    longestGapMs: 10 * 60 * 60 * 1000,
    gaps: [
      { from: '2026-12-22T22:00:00.000Z', to: '2026-12-23T08:00:00.000Z', ms: 10 * 60 * 60 * 1000 },
    ],
    unattendedMs: 2 * 60 * 60 * 1000,
    stopped: false,
    malformedLines: 0,
    shifts: [],
    totals: { shifts: 0, completed: 0, noAction: 0, failed: 0, recovered: 0, cleared: 0, held: 0 },
  };
}

describe('renderNightMarkdown', () => {
  it('quiet night uses the "nothing to fix" deadpan line', () => {
    const md = renderNightMarkdown(quietNight(), 'UTC');
    expect(md).toContain('nothing to fix');
    expect(md).toContain('## Needs you');
    expect(md).toContain('Nothing. Go make coffee.');
    expect(md).toContain('## What went wrong');
    expect(md).toContain('Nothing went wrong.');
    expect(md).toContain('## Quiet rounds');
    expect(md).toContain('2 quiet rounds');
    expect(md).toContain('## How to check this');
  });

  it('full night includes all section headers in correct order', () => {
    const md = renderNightMarkdown(fullNight(), 'UTC');
    const sections = [
      '## Needs you',
      '## What went wrong',
      '## Timeline',
      '## What got done',
      '## Quiet rounds',
      '## How to check this',
    ];
    let prev = -1;
    for (const sec of sections) {
      const idx = md.indexOf(sec);
      expect(idx, `${sec} not found`).toBeGreaterThan(-1);
      expect(idx, `${sec} out of order`).toBeGreaterThan(prev);
      prev = idx;
    }
  });

  it('a gap produces the sleep message in what went wrong', () => {
    const md = renderNightMarkdown(nightWithGap(), 'UTC');
    expect(md).toContain('hole in this log');
    expect(md).toContain('slept on the job');
  });

  it('a recovered shift adds crash lines to what went wrong', () => {
    const md = renderNightMarkdown(fullNight(), 'UTC');
    // fullNight has recovered: 1
    expect(md).toContain('The process died once.');
    expect(md).toContain('It carried on from the last saved step.');
    expect(md).not.toContain('Nothing went wrong.');
  });

  it('recovered only (no failures, no gaps) does not say Nothing went wrong', () => {
    const night: Night = {
      ...nightWithGap(),
      gaps: [],
      shifts: [],
      totals: {
        shifts: 1,
        completed: 1,
        noAction: 0,
        failed: 0,
        recovered: 1,
        cleared: 1,
        held: 0,
      },
    };
    const md = renderNightMarkdown(night, 'UTC');
    expect(md).toContain('The process died once.');
    expect(md).not.toContain('Nothing went wrong.');
  });

  it('shows gate status correctly', () => {
    const md = renderNightMarkdown(fullNight(), 'UTC');
    expect(md).toContain('SonarQube passed it.');
    expect(md).toContain('SonarQube analysis failed');
  });

  it('shows held gate in needs you section', () => {
    const md = renderNightMarkdown(fullNight(), 'UTC');
    const needsYouIdx = md.indexOf('## Needs you');
    const wrongIdx = md.indexOf('## What went wrong');
    const needsYouSection = md.slice(needsYouIdx, wrongIdx);
    expect(needsYouSection).toContain('The fix is held back. SonarQube analysis failed.');
  });

  it('shows review command for completed shift with verificationRunId', () => {
    const md = renderNightMarkdown(fullNight(), 'UTC');
    expect(md).toContain('proofrail runs show run_abc123');
    expect(md).toContain('proofrail review run_abc123');
  });
});

describe('renderNightHtml', () => {
  it('produces valid HTML structure', () => {
    const html = renderNightHtml(quietNight(), 'UTC');
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain('<title>');
    expect(html).toContain('<h1>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('http://');
  });

  it('light and dark colour palette are present', () => {
    const html = renderNightHtml(quietNight(), 'UTC');
    expect(html).toContain('#eee9df'); // light bg
    expect(html).toContain('#0c1413'); // dark bg
    expect(html).toContain('prefers-color-scheme:dark');
  });

  it('escapes hostile issue summary in HTML output', () => {
    const hostile = fullNight();
    const withHostile: Night = {
      ...hostile,
      shifts: hostile.shifts.map((s, i) =>
        i === 0
          ? {
              ...s,
              summary: '<script>alert("xss")</script>',
              error: '<img src=x onerror=alert(1)>',
            }
          : s,
      ),
    };
    const html = renderNightHtml(withHostile, 'UTC');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
  });

  it('escapes hostile shift IDs', () => {
    const night: Night = {
      ...quietNight(),
      shifts: [
        {
          shiftId: 'shift_<bad>',
          startedAt: '2026-12-22T20:00:00.000Z',
          finishedAt: '2026-12-22T20:30:00.000Z',
          status: 'no_action',
        },
      ],
      totals: {
        shifts: 1,
        completed: 0,
        noAction: 1,
        failed: 0,
        recovered: 0,
        cleared: 0,
        held: 0,
      },
    };
    const html = renderNightHtml(night, 'UTC');
    expect(html).not.toContain('shift_<bad>');
    expect(html).toContain('shift_&lt;bad&gt;');
  });

  it('contains inline SVG timeline', () => {
    const html = renderNightHtml(fullNight(), 'UTC');
    expect(html).toContain('<svg ');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label=');
  });

  it('shows "Nothing. Go make coffee." when needs you is empty', () => {
    const html = renderNightHtml(quietNight(), 'UTC');
    expect(html).toContain('Nothing. Go make coffee.');
  });

  it('contains the timezone name', () => {
    const html = renderNightHtml(quietNight(), 'America/New_York');
    expect(html).toContain('America/New_York');
  });

  it('contains gap dashed line in SVG for a night with a gap', () => {
    const html = renderNightHtml(nightWithGap(), 'UTC');
    expect(html).toContain('svg-gap');
  });
});

describe('what the morning reader is told', () => {
  const base = quietNight();
  const at = (minutes: number): string =>
    new Date(Date.parse('2026-12-22T17:30:00.000Z') + minutes * 60_000).toISOString();
  const shift = (id: string, minutes: number, extra: Partial<NightShift>): NightShift => ({
    shiftId: id,
    startedAt: at(minutes - 1),
    finishedAt: at(minutes),
    status: 'completed',
    ...extra,
  });
  const nightOf = (shifts: NightShift[], extra: Partial<Night> = {}): Night => {
    const count = (status: NightShift['status']): number =>
      shifts.filter((item) => item.status === status).length;
    return {
      ...base,
      startedAt: at(0),
      lastEventAt: at(360),
      spanMs: 21_600_000,
      unattendedMs: 21_600_000,
      gaps: [],
      shifts,
      totals: {
        ...base.totals,
        shifts: shifts.length,
        completed: count('completed'),
        noAction: count('no_action'),
        failed: count('failed'),
      },
      ...extra,
    };
  };
  const text = (night: Night): string =>
    renderNightMarkdown(night, 'Asia/Kolkata', '/Users/someone/project/runs');
  const repair = { path: 'src/a.ts', summary: 'Sort properly', verificationRunId: 'run_1' };

  it('never calls a cleared change unanalysed, and says when SonarQube sent it back', () => {
    const gate = { verdict: 'cleared' as const, reason: 'ok' };
    const passed = text(nightOf([shift('shift_a', 10, { ...repair, gate })]));
    expect(passed).toContain('The fix in src/a.ts is verified and passed SonarQube.');
    expect(passed).toContain('SonarQube passed it.');
    expect(passed).not.toContain('has not analysed');
    const reworked = shift('shift_a', 10, { ...repair, gate: { ...gate, reworked: true } });
    expect(text(nightOf([reworked]))).toContain('SonarQube sent the first version back.');
  });

  it('lists a held change once, with the verification run and no approval command', () => {
    const report = text(
      nightOf([
        shift('shift_a', 10, { ...repair, gate: { verdict: 'held', reason: 'one issue left' } }),
      ]),
    );
    expect(report.match(/^- The fix in src\/a\.ts/gm)).toHaveLength(1);
    expect(report).toContain('is held back. one issue left.');
    expect(report).toContain('proofrail runs show run_1');
    expect(report).not.toContain('--decision approve');
  });

  it('groups repeated failures and keeps a different one apart', () => {
    const failed = (id: string, minutes: number, error?: string): NightShift =>
      shift(id, minutes, { status: 'failed', ...(error === undefined ? {} : { error }) });
    const report = text(
      nightOf([
        failed('shift_a', 30, 'limit'),
        failed('shift_b', 60, 'limit'),
        failed('shift_c', 90),
      ]),
    );
    expect(report).toContain('2 rounds failed between Tue 23:30 and Wed 00:00: limit.');
    expect(report).toContain('The Wed 00:30 round failed: no error was recorded.');
    expect(report).toContain('- 3 rounds failed. See what went wrong.');
    expect(report).toContain('- No fixes tonight.');
  });

  it('explains a recovered shift whether it finished or failed', () => {
    const resumedFrom = { completedSteps: ['fetch_sonar'], nextSteps: ['tirion_repair'] };
    const sentence = 'It resumed at tirion_repair and did not repeat fetch_sonar.';
    expect(text(nightOf([shift('shift_a', 10, { resumedFrom })]))).toContain(sentence);
    const failed = shift('shift_a', 10, { status: 'failed', error: 'x', resumedFrom });
    expect(text(nightOf([failed]))).toContain(sentence);
  });

  it('does not count hours the computer slept', () => {
    const gaps = [{ from: at(60), to: at(240), ms: 10_800_000 }];
    const report = text(
      nightOf([shift('shift_a', 10, { status: 'no_action' })], { gaps, unattendedMs: 7_200_000 }),
    );
    expect(report).toContain('6h 0m on the clock, 2h 0m of them without a gap');
    expect(report).not.toContain('The code behaved');
  });

  it('prints relative paths only', () => {
    const night = nightOf([shift('shift_a', 10, repair)]);
    const html = renderNightHtml(night, 'Asia/Kolkata', '/Users/someone/project/runs');
    for (const report of [text(night), html]) {
      expect(report).toContain('runs/shift_a/summary.json');
      expect(report).not.toContain('/Users/');
    }
    expect(html).toContain('<details>');
  });
});
