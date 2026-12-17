import type { DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { createLogger, type LoggerSettings } from './logger.ts';

type LogRecord = Record<string, unknown>;

const baseSettings: LoggerSettings = {
  service: 'proofrail',
  version: '0.1.0',
  environment: 'test',
  level: 'info',
};

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Expected an object');
  }
  return value as Record<string, unknown>;
}

function createCapture(): {
  readonly records: () => LogRecord[];
  readonly stream: DestinationStream;
} {
  let buffer = '';

  return {
    stream: {
      write(message: string): void {
        buffer += message;
      },
    },
    records(): LogRecord[] {
      return buffer
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as LogRecord);
    },
  };
}

describe('createLogger', () => {
  it('emits structured JSON with base context and ISO timestamps', () => {
    const capture = createCapture();
    const logger = createLogger(baseSettings, capture.stream);

    logger.info({ event: 'test.event' }, 'hello');

    const records = capture.records();
    expect(records).toHaveLength(1);
    const record = records[0];
    if (record === undefined) {
      throw new Error('Expected a log record');
    }

    expect(record['level']).toBe('info');
    expect(record['msg']).toBe('hello');
    expect(record['event']).toBe('test.event');
    expect(record['service']).toBe('proofrail');
    expect(record['version']).toBe('0.1.0');
    expect(record['environment']).toBe('test');
    expect(typeof record['time']).toBe('string');
    expect(Number.isNaN(Date.parse(String(record['time'])))).toBe(false);
  });

  it('redacts sensitive top-level, nested and request header fields', () => {
    const capture = createCapture();
    const logger = createLogger(baseSettings, capture.stream);

    logger.info(
      {
        token: 'top-level-secret-token',
        nested: { apiKey: 'nested-secret-key', safe: 'visible' },
        req: { headers: { authorization: 'Bearer header-secret', cookie: 'session=cookie' } },
      },
      'sensitive',
    );

    const record = capture.records()[0];
    if (record === undefined) {
      throw new Error('Expected a log record');
    }

    expect(record['token']).toBe('[redacted]');
    expect(asObject(record['nested'])['apiKey']).toBe('[redacted]');
    expect(asObject(record['nested'])['safe']).toBe('visible');
    expect(asObject(asObject(record['req'])['headers'])['authorization']).toBe('[redacted]');
    expect(asObject(asObject(record['req'])['headers'])['cookie']).toBe('[redacted]');
    expect(JSON.stringify(record)).not.toContain('secret');
  });

  it('filters records below the configured level', () => {
    const capture = createCapture();
    const logger = createLogger({ ...baseSettings, level: 'warn' }, capture.stream);

    logger.info('ignored');
    logger.warn('kept');

    const records = capture.records();
    expect(records).toHaveLength(1);
    expect(records[0]?.['level']).toBe('warn');
    expect(records[0]?.['msg']).toBe('kept');
  });
});
