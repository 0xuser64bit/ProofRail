import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Night } from './night.ts';
import { renderNightSpeech, speak } from './voice.ts';

function base(): Night {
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
    shifts: [],
    totals: { shifts: 0, completed: 0, noAction: 0, failed: 0, recovered: 0, cleared: 0, held: 0 },
  };
}

function t(overrides: Partial<Night['totals']>): Night['totals'] {
  return {
    shifts: 0,
    completed: 0,
    noAction: 0,
    failed: 0,
    recovered: 0,
    cleared: 0,
    held: 0,
    ...overrides,
  };
}

describe('renderNightSpeech exact sentences', () => {
  it('quiet night', () => {
    expect(renderNightSpeech(base())).toBe(
      'Good morning. Nothing needs you. Nothing went wrong. No fixes tonight.',
    );
  });

  it('one cleared fix', () => {
    const night: Night = { ...base(), totals: t({ completed: 1, cleared: 1 }) };
    expect(renderNightSpeech(night)).toBe(
      'Good morning. One fix is ready for your review, and SonarQube passed it. Nothing went wrong.',
    );
  });

  it('held fix is not called ready and uses plain English without dashes', () => {
    const night: Night = { ...base(), totals: t({ completed: 1, held: 1 }) };
    const text = renderNightSpeech(night);
    expect(text).toContain('SonarQube held back one fix.');
    expect(text).not.toMatch(/ready/i);
    expect(text).not.toContain('—');
  });

  it('unanalysed fix', () => {
    const night: Night = { ...base(), totals: t({ completed: 1 }) };
    expect(renderNightSpeech(night)).toContain('One fix is not yet analysed by SonarQube.');
  });

  it('failure night: round mentioned once, not in what went wrong', () => {
    const night: Night = { ...base(), totals: t({ failed: 1 }) };
    const text = renderNightSpeech(night);
    expect(text).toContain('One round failed and needs your attention.');
    expect(text).toContain('Nothing else went wrong.');
    expect((text.match(/failed/g) ?? []).length).toBe(1);
  });

  it('failure + gap: gap stated, then nothing else went wrong', () => {
    const night: Night = {
      ...base(),
      gaps: [{ from: '2026-12-22T22:00:00.000Z', to: '2026-12-23T00:00:00.000Z', ms: 7_200_000 }],
      totals: t({ failed: 1 }),
    };
    const text = renderNightSpeech(night);
    expect(text).toContain('There was a gap in the log.');
    expect(text).toContain('Nothing else went wrong.');
  });

  it('gap only: says "Nothing else went wrong"', () => {
    const night: Night = {
      ...base(),
      gaps: [{ from: '2026-12-22T22:00:00.000Z', to: '2026-12-23T00:00:00.000Z', ms: 7_200_000 }],
    };
    const text = renderNightSpeech(night);
    expect(text).toContain('There was a gap in the log.');
    expect(text).toContain('Nothing else went wrong.');
    expect(text).not.toContain('Nothing went wrong. No');
  });

  it('recovered: exact sentence, and uses nothing-else form', () => {
    const night: Night = { ...base(), totals: t({ completed: 1, cleared: 1, recovered: 1 }) };
    const text = renderNightSpeech(night);
    expect(text).toContain('The process died once, and I carried on from the last saved step.');
    expect(text).toContain('Nothing else went wrong.');
  });

  it('recovered plural', () => {
    const night: Night = { ...base(), totals: t({ completed: 2, cleared: 2, recovered: 3 }) };
    expect(renderNightSpeech(night)).toContain(
      'The process died 3 times, and I carried on from the last saved step each time.',
    );
  });

  it('no closing repairs sentence when fixes are completed', () => {
    const night: Night = { ...base(), totals: t({ completed: 1, cleared: 1 }) };
    expect(renderNightSpeech(night)).not.toMatch(/repair/i);
  });

  it('no fixes tonight when completed is zero', () => {
    expect(renderNightSpeech(base())).toContain('No fixes tonight.');
  });

  it('no fixes tonight even when there were failures', () => {
    const night: Night = { ...base(), totals: t({ failed: 1 }) };
    expect(renderNightSpeech(night)).toContain('No fixes tonight.');
  });

  it('cleared held and unanalysed all stated separately', () => {
    const night: Night = { ...base(), totals: t({ completed: 3, cleared: 1, held: 1 }) };
    const text = renderNightSpeech(night);
    expect(text).toContain('One fix is ready for your review');
    expect(text).toContain('SonarQube held back one fix.');
    expect(text).toContain('One fix is not yet analysed by SonarQube.');
  });

  it('no ids or paths in output', () => {
    const night: Night = { ...base(), totals: t({ completed: 1, cleared: 1 }) };
    const text = renderNightSpeech(night);
    expect(text).not.toMatch(/shift_/);
    expect(text).not.toMatch(/src\//);
    expect(text).not.toMatch(/run_/);
  });

  it('starts with Good morning', () => {
    expect(renderNightSpeech(base())).toMatch(/^Good morning/);
  });

  it('stays under 60 words for all scenarios', () => {
    const nights: Night[] = [
      base(),
      { ...base(), totals: t({ completed: 2, cleared: 1, held: 1, failed: 1, recovered: 1 }) },
      {
        ...base(),
        gaps: [{ from: '2026-12-22T22:00:00.000Z', to: '2026-12-23T00:00:00.000Z', ms: 7_200_000 }],
        totals: t({ failed: 1 }),
      },
    ];
    for (const night of nights) {
      const text = renderNightSpeech(night);
      expect(text.split(/\s+/).length, text).toBeLessThanOrEqual(60);
    }
  });
});

const tmpDirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(process.cwd(), '.proofrail-test-voice-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('speak', () => {
  it('returns code 1 and names the path when the binary does not exist', async () => {
    const dir = tmpDir();
    try {
      const result = await speak('Hello.', join(dir, 'out.m4a'), '/no/such/binary');
      expect(result.code).toBe(1);
      expect(result.message).toContain('/no/such/binary');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('returns code 0 and the saved text equals the input when using a fake script', async () => {
    const dir = tmpDir();
    const scriptPath = join(dir, 'fake-say.sh');
    // The real say args include --output-file=<path>; our fake reads stdin and writes to that path.
    await fs.writeFile(
      scriptPath,
      [
        '#!/bin/sh',
        'outfile=""',
        'for arg in "$@"; do',
        '  case "$arg" in --output-file=*) outfile="${arg#--output-file=}" ;; esac',
        'done',
        'cat > "$outfile"',
      ].join('\n'),
      { mode: 0o700 },
    );
    const outPath = join(dir, 'out.bin');
    const result = await speak('hello voice', outPath, scriptPath);
    expect(result.code).toBe(0);
    const saved = await fs.readFile(outPath, 'utf8');
    expect(saved).toBe('hello voice');
  });

  it('returns the exit code and stderr text when the fake script writes to stderr and exits 3', async () => {
    const dir = tmpDir();
    const scriptPath = join(dir, 'failing-say.sh');
    await fs.writeFile(
      scriptPath,
      ['#!/bin/sh', 'echo "synthesis error" >&2', 'exit 3'].join('\n'),
      { mode: 0o700 },
    );
    const result = await speak('hello', join(dir, 'out.bin'), scriptPath);
    expect(result.code).toBe(3);
    expect(result.message).toContain('synthesis error');
  });

  it('reports the real exit code when the program quits without reading the text', async () => {
    const dir = tmpDir();
    const scriptPath = join(dir, 'quit-early');
    await fs.writeFile(scriptPath, '#!/bin/sh\necho "no such voice" >&2\nexit 3\n', {
      mode: 0o700,
    });
    // More text than a pipe can hold, so the write always breaks.
    const result = await speak('a'.repeat(4_000_000), join(dir, 'out.bin'), scriptPath);
    expect(result).toEqual({ code: 3, message: 'no such voice' });
  });

  it('fails when the program exits cleanly without reading all the text', async () => {
    const dir = tmpDir();
    const scriptPath = join(dir, 'quit-clean');
    await fs.writeFile(scriptPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const result = await speak('a'.repeat(4_000_000), join(dir, 'out.bin'), scriptPath);
    expect(result.code).toBe(1);
    expect(result.message).toContain('stdin write error');
  });
});
