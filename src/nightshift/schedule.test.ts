import { describe, expect, it } from 'vitest';
import { runWatchLoop } from './schedule.ts';

describe('runWatchLoop', () => {
  it('runs sequentially, records idle heartbeats, and stops on abort', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let active = 0;
    let maximumActive = 0;
    let runs = 0;
    await runWatchLoop({
      intervalMs: 1,
      signal: controller.signal,
      run: async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        if (runs === 3) {
          controller.abort();
        }
        return `shift-${String(runs)}`;
      },
      record: (event) => {
        events.push(event);
      },
    });
    expect(runs).toBe(3);
    expect(maximumActive).toBe(1);
    expect(events).toContain('watch.started');
    expect(events).toContain('watch.heartbeat');
    expect(events).toContain('watch.stopped');
  });

  it('keeps the watcher alive after a failed shift and records the failure', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let runs = 0;
    await runWatchLoop({
      intervalMs: 1,
      signal: controller.signal,
      run: () => {
        runs += 1;
        if (runs === 1) {
          throw new Error('first shift failed');
        }
        controller.abort();
        return Promise.resolve('shift-2');
      },
      record: (event) => {
        events.push(event);
      },
    });
    expect(runs).toBe(2);
    expect(events).toContain('watch.shift_failed');
    expect(events).toContain('watch.stopped');
  });
});
