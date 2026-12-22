import { sanitizeOutput } from '../verification/runner.ts';

export interface WatchLoopOptions {
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  run(signal: AbortSignal): Promise<string>;
  record(event: string, detail?: Record<string, unknown>): Promise<void> | void;
}

async function delay(intervalMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolveWait) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveWait();
    }, intervalMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolveWait();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWatchLoop(options: WatchLoopOptions): Promise<void> {
  await options.record('watch.started', { intervalMs: options.intervalMs });
  while (!options.signal.aborted) {
    try {
      const shiftId = await options.run(options.signal);
      await options.record('watch.shift_finished', { shiftId });
    } catch (error) {
      await options.record('watch.shift_failed', {
        error: sanitizeOutput(error instanceof Error ? error.message : 'Unknown shift error').slice(
          0,
          2000,
        ),
      });
    }
    await options.record('watch.heartbeat', { at: new Date().toISOString() });
    await delay(options.intervalMs, options.signal);
  }
  await options.record('watch.stopped', { at: new Date().toISOString() });
}
