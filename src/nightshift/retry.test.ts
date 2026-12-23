import { describe, expect, it } from 'vitest';
import { createRetryingFetch } from './retry.ts';

function makeSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: (ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    },
  };
}

function makeResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

describe('createRetryingFetch', () => {
  it('passes through non-GET methods without retry', async () => {
    const { sleep, delays } = makeSleep();
    let calls = 0;
    const fetcher = createRetryingFetch(
      () => {
        calls += 1;
        return Promise.resolve(makeResponse(503));
      },
      { sleep },
    );
    const response = await fetcher('http://example.test/', { method: 'POST' });
    expect(response.status).toBe(503);
    expect(calls).toBe(1);
    expect(delays).toHaveLength(0);
  });

  it('retries on retryable status codes and returns final response', async () => {
    const { sleep, delays } = makeSleep();
    const statuses = [500, 502, 200];
    let index = 0;
    const fetcher = createRetryingFetch(
      () => Promise.resolve(makeResponse(statuses[index++] ?? 200)),
      {
        attempts: 3,
        baseDelayMs: 100,
        sleep,
      },
    );
    const response = await fetcher('http://example.test/');
    expect(response.status).toBe(200);
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBe(100);
    expect(delays[1]).toBe(200);
  });

  it('retries on thrown errors and rethrows the last one', async () => {
    const { sleep } = makeSleep();
    let calls = 0;
    const fetcher = createRetryingFetch(
      () => {
        calls += 1;
        return Promise.reject(new Error(`network error ${String(calls)}`));
      },
      { attempts: 3, sleep },
    );
    await expect(fetcher('http://example.test/')).rejects.toThrow('network error 3');
    expect(calls).toBe(3);
  });

  it('retries all retryable status codes: 408 429 500 502 503 504', async () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      const { sleep } = makeSleep();
      const statuses = [status, 200];
      let idx = 0;
      const fetcher = createRetryingFetch(
        () => Promise.resolve(makeResponse(statuses[idx++] ?? 200)),
        {
          attempts: 2,
          sleep,
        },
      );
      const response = await fetcher('http://example.test/');
      expect(response.status).toBe(200);
    }
  });

  it('does not retry non-retryable status codes', async () => {
    const { sleep, delays } = makeSleep();
    let calls = 0;
    const fetcher = createRetryingFetch(
      () => {
        calls += 1;
        return Promise.resolve(makeResponse(404));
      },
      { attempts: 3, sleep },
    );
    const response = await fetcher('http://example.test/');
    expect(response.status).toBe(404);
    expect(calls).toBe(1);
    expect(delays).toHaveLength(0);
  });

  it('honours numeric Retry-After header capped at 15 seconds', async () => {
    const { sleep, delays } = makeSleep();
    const responses = [
      makeResponse(429, { 'Retry-After': '5' }),
      makeResponse(429, { 'Retry-After': '999' }),
      makeResponse(200),
    ];
    let idx = 0;
    const fetcher = createRetryingFetch(
      () => Promise.resolve(responses[idx++] ?? makeResponse(200)),
      {
        attempts: 3,
        sleep,
      },
    );
    await fetcher('http://example.test/');
    expect(delays[0]).toBe(5000);
    expect(delays[1]).toBe(15_000);
  });

  it('replaces init.signal with per-attempt timeout', async () => {
    const { sleep } = makeSleep();
    const receivedSignals: (AbortSignal | null | undefined)[] = [];
    const callerSignal = new AbortController().signal;
    const fetcher = createRetryingFetch(
      (_input, init) => {
        receivedSignals.push(init?.signal);
        return Promise.resolve(makeResponse(200));
      },
      { attemptTimeoutMs: 1000, sleep },
    );
    await fetcher('http://example.test/', { signal: callerSignal });
    expect(receivedSignals).toHaveLength(1);
    expect(receivedSignals[0]).not.toBe(callerSignal);
    expect(receivedSignals[0]).toBeDefined();
  });

  it('returns the last failed response when all attempts are exhausted', async () => {
    const { sleep } = makeSleep();
    let calls = 0;
    const fetcher = createRetryingFetch(
      () => {
        calls += 1;
        return Promise.resolve(makeResponse(503));
      },
      { attempts: 2, sleep },
    );
    const response = await fetcher('http://example.test/');
    expect(response.status).toBe(503);
    expect(calls).toBe(2);
  });

  it('treats undefined method as GET and retries', async () => {
    const { sleep } = makeSleep();
    const statuses = [500, 200];
    let idx = 0;
    const fetcher = createRetryingFetch(
      () => Promise.resolve(makeResponse(statuses[idx++] ?? 200)),
      {
        attempts: 2,
        sleep,
      },
    );
    const response = await fetcher('http://example.test/');
    expect(response.status).toBe(200);
  });
});
