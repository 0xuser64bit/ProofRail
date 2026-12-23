import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '../scripts/verify-watch-evidence.mjs');
const start = Date.parse('2026-12-23T00:00:00.000Z');
let directory: string;

/** Builds a watch log from [minutes since start, event name] pairs. */
function check(events: readonly (readonly [number, string])[]): {
  code: number | null;
  stderr: string;
  summary: Record<string, unknown>;
} {
  const log = join(directory, 'watch.jsonl');
  const lines = events.map(([minutes, event]) =>
    JSON.stringify({
      timestamp: new Date(start + minutes * 60_000).toISOString(),
      event,
      ...(event === 'watch.started' ? { intervalMs: 1_800_000 } : {}),
    }),
  );
  writeFileSync(log, `${lines.join('\n')}\n`);
  const result = spawnSync(process.execPath, [script, log], { encoding: 'utf8' });
  return {
    code: result.status,
    stderr: result.stderr,
    summary: JSON.parse(result.stdout) as Record<string, unknown>,
  };
}

const heartbeats = (from: number, to: number): [number, string][] =>
  Array.from({ length: (to - from) / 30 }, (_, index) => [
    from + (index + 1) * 30,
    'watch.heartbeat',
  ]);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'proofrail-evidence-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('verify-watch-evidence', () => {
  it('accepts six unbroken hours and reports the longest pause', () => {
    const { code, summary } = check([[0, 'watch.started'], ...heartbeats(0, 360)]);
    expect(code).toBe(0);
    expect(summary).toMatchObject({ ok: true, spanHours: 6, maxGapMinutes: 30, gapCount: 0 });
  });

  it('rejects a long log with a sleep gap in it', () => {
    const { code, summary, stderr } = check([
      [0, 'watch.started'],
      ...heartbeats(0, 60),
      ...heartbeats(600, 660),
    ]);
    expect(code).toBe(1);
    expect(summary).toMatchObject({ ok: false, gapCount: 1, maxGapMinutes: 570 });
    expect(stderr).toContain('Longest gap: 570 min');
  });

  it('counts only the latest watch, not earlier ones in the same file', () => {
    const { code, summary } = check([
      [0, 'watch.started'],
      ...heartbeats(0, 360),
      [370, 'watch.started'],
      ...heartbeats(370, 430),
    ]);
    expect(code).toBe(1);
    expect(summary).toMatchObject({ ok: false, spanHours: 1 });
  });
});
