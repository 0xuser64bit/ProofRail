import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../config/env.ts';
import { loadNightshiftConfig } from './config.ts';

const validEnvironment = {
  OMEGA_MODEL: 'ollama:qwen3-coder',
  SONAR_PROJECT_KEY: 'example_project',
  SONAR_TOKEN: 'secret-sentinel',
  PROOFRAIL_TIRION_PROVIDER_PROFILE: 'claude_code',
  PROOFRAIL_TIRION_MODEL: 'claude-sonnet-4-6',
} as const;

describe('loadNightshiftConfig', () => {
  it('loads live settings with safe defaults', () => {
    const config = loadNightshiftConfig(validEnvironment, {
      repository: '/repo',
      verifyCommand: 'pnpm test',
    });

    expect(config).toMatchObject({
      model: 'ollama:qwen3-coder',
      repository: '/repo',
      verifyCommand: 'pnpm test',
      runsDir: 'runs',
      storeDir: '.proofrail',
      tirionCommand: 'tirion',
      tirionProviderProfile: 'claude_code',
      tirionModel: 'claude-sonnet-4-6',
      claudeCommand: 'claude',
      claudeTimeoutSeconds: 180,
      tirionTimeoutSeconds: 900,
      verificationTimeoutSeconds: 120,
      intervalSeconds: 1800,
      sonar: {
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'example_project',
        token: 'secret-sentinel',
      },
    });
  });

  it('fails closed for missing live settings without echoing secrets', () => {
    expect(() =>
      loadNightshiftConfig(
        { SONAR_TOKEN: 'secret-sentinel', SONAR_HOST_URL: 'not a url secret-sentinel' },
        { repository: '/repo', verifyCommand: 'pnpm test' },
      ),
    ).toThrow(ConfigurationError);

    try {
      loadNightshiftConfig(
        { SONAR_TOKEN: 'secret-sentinel', SONAR_HOST_URL: 'not a url secret-sentinel' },
        { repository: '/repo', verifyCommand: 'pnpm test' },
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).not.toContain('secret-sentinel');
      expect((error as Error).message).toContain('OMEGA_MODEL');
      expect((error as Error).message).toContain('SONAR_PROJECT_KEY');
    }
  });

  it('rejects non-HTTPS remote SonarQube endpoints and invalid numeric bounds', () => {
    expect(() =>
      loadNightshiftConfig(
        { ...validEnvironment, SONAR_HOST_URL: 'http://sonar.example.com' },
        { repository: '/repo', verifyCommand: 'pnpm test' },
      ),
    ).toThrow('SONAR_HOST_URL');
    expect(() =>
      loadNightshiftConfig(
        { ...validEnvironment, PROOFRAIL_SHIFT_INTERVAL_SECONDS: '1' },
        { repository: '/repo', verifyCommand: 'pnpm test' },
      ),
    ).toThrow('PROOFRAIL_SHIFT_INTERVAL_SECONDS');
  });

  it('applies interval bounds to CLI overrides as well as environment values', () => {
    expect(() =>
      loadNightshiftConfig(validEnvironment, {
        repository: '/repo',
        verifyCommand: 'pnpm test',
        intervalSeconds: 0,
      }),
    ).toThrow('PROOFRAIL_SHIFT_INTERVAL_SECONDS');
  });

  it('allows a loopback HTTP SonarQube server for local development', () => {
    const config = loadNightshiftConfig(
      { ...validEnvironment, SONAR_HOST_URL: 'http://127.0.0.1:9000' },
      { repository: '/repo', verifyCommand: 'pnpm test' },
    );
    expect(config.sonar.hostUrl).toBe('http://127.0.0.1:9000');
  });
});
