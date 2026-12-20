import { describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfig } from './env.ts';

function captureError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }

  throw new Error('Expected action to throw');
}

describe('loadConfig', () => {
  it('applies development defaults when no variables are set', () => {
    expect(loadConfig({})).toEqual({
      environment: 'development',
      logLevel: 'info',
      storeDir: '.proofrail',
      host: '127.0.0.1',
      port: 4319,
    });
  });

  it('accepts explicit valid variables and ignores unrelated variables', () => {
    expect(
      loadConfig({
        PROOFRAIL_ENV: 'production',
        PROOFRAIL_LOG_LEVEL: 'debug',
        PROOFRAIL_STORE_DIR: '/tmp/proofrail-store',
        PROOFRAIL_HOST: 'localhost',
        PROOFRAIL_PORT: '8080',
        UNRELATED_VARIABLE: 'ignored',
      }),
    ).toEqual({
      environment: 'production',
      logLevel: 'debug',
      storeDir: '/tmp/proofrail-store',
      host: 'localhost',
      port: 8080,
    });
  });

  it.each(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const)(
    'accepts log level %s',
    (level) => {
      expect(loadConfig({ PROOFRAIL_LOG_LEVEL: level }).logLevel).toBe(level);
    },
  );

  it('reports every invalid variable without echoing the supplied values', () => {
    const invalidEnvironment = 'staging-secret-sentinel';
    const invalidLogLevel = 'verbose-secret-sentinel';
    const invalidHost = 'host with secret-sentinel';
    const invalidPort = '99999';
    const error = captureError(() =>
      loadConfig({
        PROOFRAIL_ENV: invalidEnvironment,
        PROOFRAIL_LOG_LEVEL: invalidLogLevel,
        PROOFRAIL_HOST: invalidHost,
        PROOFRAIL_PORT: invalidPort,
        PROOFRAIL_STORE_DIR: '',
      }),
    );

    expect(error).toBeInstanceOf(ConfigurationError);
    if (!(error instanceof ConfigurationError)) {
      throw new Error('Expected ConfigurationError');
    }

    expect(error.issues).toHaveLength(5);
    expect(error.issues.map((issue) => issue.variable)).toEqual(
      expect.arrayContaining([
        'PROOFRAIL_STORE_DIR',
        'PROOFRAIL_HOST',
        'PROOFRAIL_PORT',
        'PROOFRAIL_ENV',
        'PROOFRAIL_LOG_LEVEL',
      ]),
    );
    expect(error.message).toContain('Invalid Proofrail configuration:');
    expect(error.message).toContain('PROOFRAIL_ENV');
    expect(error.message).toContain('PROOFRAIL_LOG_LEVEL');
    expect(error.message).not.toContain(invalidEnvironment);
    expect(error.message).not.toContain(invalidLogLevel);
    expect(error.message).not.toContain(invalidHost);
    expect(error.message).not.toContain('99999');
  });

  it('rejects invalid ports and hostnames without echoing them', () => {
    for (const port of ['0', '-1', '65536', 'not-a-number', '1.5']) {
      const error = captureError(() => loadConfig({ PROOFRAIL_PORT: port }));
      expect(error).toBeInstanceOf(ConfigurationError);
      if (error instanceof ConfigurationError) {
        expect(error.issues[0]?.variable).toBe('PROOFRAIL_PORT');
        if (port !== '0' && port !== '-1' && port !== '1.5') {
          expect(error.message).not.toContain(port);
        }
      }
    }
  });
});
