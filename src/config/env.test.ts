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
    });
  });

  it('accepts explicit valid variables and ignores unrelated variables', () => {
    expect(
      loadConfig({
        PROOFRAIL_ENV: 'production',
        PROOFRAIL_LOG_LEVEL: 'debug',
        UNRELATED_VARIABLE: 'ignored',
      }),
    ).toEqual({
      environment: 'production',
      logLevel: 'debug',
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
    const error = captureError(() =>
      loadConfig({
        PROOFRAIL_ENV: invalidEnvironment,
        PROOFRAIL_LOG_LEVEL: invalidLogLevel,
      }),
    );

    expect(error).toBeInstanceOf(ConfigurationError);
    if (!(error instanceof ConfigurationError)) {
      throw new Error('Expected ConfigurationError');
    }

    expect(error.issues).toHaveLength(2);
    expect(error.issues.map((issue) => issue.variable)).toEqual([
      'PROOFRAIL_ENV',
      'PROOFRAIL_LOG_LEVEL',
    ]);
    expect(error.message).toContain('Invalid Proofrail configuration:');
    expect(error.message).toContain('PROOFRAIL_ENV');
    expect(error.message).toContain('PROOFRAIL_LOG_LEVEL');
    expect(error.message).not.toContain(invalidEnvironment);
    expect(error.message).not.toContain(invalidLogLevel);
  });
});
