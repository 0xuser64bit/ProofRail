function truncateOnLineBoundary(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const lines = text.split('\n');
  let result = '';
  for (const line of lines) {
    const next = result.length > 0 ? `${result}\n${line}` : line;
    if (next.length > maxLength) break;
    result = next;
  }
  return result;
}

export async function deliverNightReport(
  webhookUrl: string,
  markdown: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!webhookUrl.startsWith('https://')) {
    throw new Error('Webhook URL must use HTTPS (http:// is not allowed)');
  }

  const truncated = truncateOnLineBoundary(markdown, 1900);
  const body = JSON.stringify({
    text: truncated,
    content: truncated,
    // Issue text comes from analysed code, so it must not be able to ping people.
    allowed_mentions: { parse: [] },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 10_000);

  let response: Response;
  try {
    response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const msg = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`Webhook delivery failed: ${msg}`, { cause: error });
  }
  clearTimeout(timer);

  if (!response.ok) {
    throw new Error(`Webhook delivery failed with status ${String(response.status)}`);
  }
}
