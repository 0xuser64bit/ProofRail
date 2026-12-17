import type { DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { createApplication } from './app.ts';
import { createLogger } from './logging/logger.ts';

function createCapture(): { readonly events: () => unknown[]; readonly stream: DestinationStream } {
  let buffer = '';

  return {
    stream: {
      write(message: string): void {
        buffer += message;
      },
    },
    events(): unknown[] {
      return buffer
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => (JSON.parse(line) as { readonly event?: unknown }).event);
    },
  };
}

describe('createApplication', () => {
  it('runs the foundation shell and records lifecycle events', () => {
    const capture = createCapture();
    const logger = createLogger(
      { service: 'proofrail', version: '0.1.0', environment: 'test', level: 'info' },
      capture.stream,
    );

    const application = createApplication({ logger });
    application.run();

    expect(capture.events()).toEqual(['application.started', 'application.stopped']);
  });
});
