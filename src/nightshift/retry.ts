const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 15_000;

export interface RetryOptions {
  readonly attempts?: number;
  readonly attemptTimeoutMs?: number;
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function isRetryableMethod(init: RequestInit | undefined): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  return method === 'GET';
}

function retryDelayMs(response: Response, baseDelayMs: number, attempt: number): number {
  const header = response.headers.get('Retry-After');
  if (header !== null) {
    const numeric = Number(header);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(numeric * 1000, MAX_RETRY_AFTER_MS);
    }
  }
  return Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_AFTER_MS);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function createRetryingFetch(
  fetchImpl: typeof fetch = fetch,
  options: RetryOptions = {},
): typeof fetch {
  const maxAttempts = options.attempts ?? 3;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 10_000;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const sleep = options.sleep ?? defaultSleep;

  const retrying = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!isRetryableMethod(init)) {
      return fetchImpl(input, init);
    }
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const isLast = attempt === maxAttempts - 1;
      const timeoutSignal = AbortSignal.timeout(attemptTimeoutMs);
      const attemptInit: RequestInit = { ...init, signal: timeoutSignal };
      let response: Response;
      try {
        response = await fetchImpl(input, attemptInit);
      } catch (error) {
        if (isLast) {
          throw error;
        }
        await sleep(Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_AFTER_MS));
        continue;
      }
      if (!RETRYABLE_STATUSES.has(response.status) || isLast) {
        return response;
      }
      await sleep(retryDelayMs(response, baseDelayMs, attempt));
    }
    throw new Error('createRetryingFetch: no attempts configured');
  };
  // retrying matches typeof fetch: same params (string|URL|Request, RequestInit?) and return type
  return retrying satisfies typeof fetch;
}
