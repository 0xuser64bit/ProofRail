import { z } from 'zod';

export const ENVIRONMENTS = ['development', 'test', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const HOST_PATTERN = /^[A-Za-z0-9.:[\]_-]+$/;

const environmentSchema = z.object({
  PROOFRAIL_ENV: z.enum(ENVIRONMENTS).default('development'),
  PROOFRAIL_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  PROOFRAIL_STORE_DIR: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes('\0'), 'must not contain NUL bytes')
    .default('.proofrail'),
  PROOFRAIL_HOST: z
    .string()
    .min(1)
    .max(255)
    .regex(HOST_PATTERN, 'must be a hostname or IP address')
    .default('127.0.0.1'),
  PROOFRAIL_PORT: z.coerce.number().int().min(1).max(65535).default(4319),
});

export interface ConfigIssue {
  readonly variable: string;
  readonly message: string;
}

export interface AppConfig {
  readonly environment: Environment;
  readonly logLevel: LogLevel;
  readonly storeDir: string;
  readonly host: string;
  readonly port: number;
}

export class ConfigurationError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      [
        'Invalid Proofrail configuration:',
        ...issues.map((issue) => `  - ${issue.variable}: ${issue.message}`),
      ].join('\n'),
    );
    this.name = 'ConfigurationError';
    this.issues = issues;
  }
}

/**
 * Parse runtime configuration without echoing supplied values. Errors identify
 * the offending variable and the accepted shape so secrets can never leak via
 * validation output.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = environmentSchema.safeParse(env);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      variable: String(issue.path[0] ?? 'environment'),
      message: issue.message,
    }));

    throw new ConfigurationError(issues);
  }

  return {
    environment: result.data.PROOFRAIL_ENV,
    logLevel: result.data.PROOFRAIL_LOG_LEVEL,
    storeDir: result.data.PROOFRAIL_STORE_DIR,
    host: result.data.PROOFRAIL_HOST,
    port: result.data.PROOFRAIL_PORT,
  };
}
