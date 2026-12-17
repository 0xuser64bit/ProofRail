import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const baseEnv = { PATH: process.env['PATH'] ?? '' };

type LogRecord = Record<string, unknown>;

function run(
  args: readonly string[] = [],
  env: Record<string, string | undefined> = {},
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['src/main.ts', ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });
}

function parseLogs(stdout: string): LogRecord[] {
  return stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LogRecord);
}

describe('proofrail CLI shell', () => {
  it('runs with development defaults and emits structured JSON logs', () => {
    const result = run();

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');

    const logs = parseLogs(result.stdout);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      level: 'info',
      service: 'proofrail',
      version: '0.1.0',
      environment: 'development',
      component: 'application',
      event: 'application.started',
    });
    expect(logs[1]).toMatchObject({
      event: 'application.stopped',
    });
  });

  it('applies valid configuration overrides', () => {
    const result = run([], {
      PROOFRAIL_ENV: 'test',
      PROOFRAIL_LOG_LEVEL: 'debug',
      UNRELATED_VARIABLE: 'ignored',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');

    const logs = parseLogs(result.stdout);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      environment: 'test',
      level: 'info',
      service: 'proofrail',
    });
  });

  it('fails safely and clearly on invalid configuration', () => {
    const invalidEnvironment = 'staging-secret-sentinel';
    const invalidLogLevel = 'verbose-secret-sentinel';
    const result = run([], {
      PROOFRAIL_ENV: invalidEnvironment,
      PROOFRAIL_LOG_LEVEL: invalidLogLevel,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Invalid Proofrail configuration:');
    expect(result.stderr).toContain('PROOFRAIL_ENV');
    expect(result.stderr).toContain('PROOFRAIL_LOG_LEVEL');
    expect(result.stderr).not.toContain(invalidEnvironment);
    expect(result.stderr).not.toContain(invalidLogLevel);
  });

  it.each(['--help', '-h'])('%s prints usage without loading configuration', (flag) => {
    const result = run([flag], { PROOFRAIL_ENV: 'invalid' });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Usage: proofrail [--help] [--version]');
    expect(result.stdout).toContain('No product workflows are implemented yet.');
  });

  it.each(['--version', '-v'])('%s prints the version without loading configuration', (flag) => {
    const result = run([flag], { PROOFRAIL_ENV: 'invalid' });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('proofrail 0.1.0\n');
  });

  it('rejects unknown arguments with exit code 2', () => {
    const result = run(['--unknown']);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unexpected arguments: --unknown');
    expect(result.stderr).toContain('Usage: proofrail [--help] [--version]');
  });
});
