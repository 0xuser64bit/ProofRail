import { describe, expect, it } from 'vitest';
import { deliverNightReport } from './deliver.ts';

function makeFetch(status = 200, throws?: Error): typeof fetch {
  return (_url, _init) => {
    if (throws !== undefined) return Promise.reject(throws);
    return Promise.resolve(new Response(null, { status }));
  };
}

function captureBody(): {
  fetchImpl: typeof fetch;
  captured: { url: string; body: unknown };
} {
  const captured = { url: '', body: undefined as unknown };
  const fetchImpl: typeof fetch = (url, init) => {
    captured.url = typeof url === 'string' ? url : url instanceof URL ? url.href : '';
    captured.body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as unknown;
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  return { fetchImpl, captured };
}

describe('deliverNightReport', () => {
  it('rejects http:// URLs', async () => {
    await expect(
      deliverNightReport('http://example.com/hook', 'hello', makeFetch()),
    ).rejects.toThrow('HTTPS');
  });

  it('rejects plain http with no double-slash', async () => {
    await expect(deliverNightReport('http://hook.example.com', 'msg', makeFetch())).rejects.toThrow(
      'HTTPS',
    );
  });

  it('sends correct JSON with text and content fields', async () => {
    const { fetchImpl, captured } = captureBody();
    await deliverNightReport('https://hooks.example.com/abc', 'Hello night.', fetchImpl);
    expect(captured.url).toBe('https://hooks.example.com/abc');
    expect(captured.body).toMatchObject({ text: 'Hello night.', content: 'Hello night.' });
  });

  it('truncates to 1900 chars on a line boundary', async () => {
    const { fetchImpl, captured } = captureBody();
    // Build a markdown with many lines > 1900 total
    const lines = Array.from(
      { length: 50 },
      (_, i) => `Line ${String(i).padStart(3, '0')}: ${'x'.repeat(50)}`,
    );
    const markdown = lines.join('\n');
    await deliverNightReport('https://hooks.example.com/abc', markdown, fetchImpl);
    const body = captured.body as { text: string; content: string };
    expect(body.text.length).toBeLessThanOrEqual(1900);
    expect(body.content.length).toBeLessThanOrEqual(1900);
    // First line must be present
    expect(body.text).toContain('Line 000');
    // Last line (line 49) must be cut
    expect(body.text).not.toContain('Line 049');
    // The truncated text must not end mid-line: last char is 'x' (end of a line) or '' (empty)
    const lastLine = body.text.split('\n').pop() ?? '';
    expect(lastLine.startsWith('Line')).toBe(true);
  });

  it('does not include the URL in error messages', async () => {
    const secretUrl = 'https://secret-webhook.example.com/secret-token';
    await expect(deliverNightReport(secretUrl, 'msg', makeFetch(500))).rejects.toSatisfy(
      (e: unknown) => {
        const msg = e instanceof Error ? e.message : '';
        return !msg.includes(secretUrl) && !msg.includes('secret-token');
      },
    );
  });

  it('wraps network errors without including the URL', async () => {
    const secretUrl = 'https://secret-hook.example.com/token123';
    await expect(
      deliverNightReport(secretUrl, 'msg', makeFetch(200, new Error('connection refused'))),
    ).rejects.toSatisfy((e: unknown) => {
      const msg = e instanceof Error ? e.message : '';
      return msg.includes('connection refused') && !msg.includes('token123');
    });
  });

  it('succeeds for short messages without truncation', async () => {
    const { fetchImpl, captured } = captureBody();
    const short = 'Short message.';
    await deliverNightReport('https://hooks.example.com/xyz', short, fetchImpl);
    const body = captured.body as Record<string, string>;
    expect(body['text']).toBe(short);
  });
});
