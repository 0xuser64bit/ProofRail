import { z } from 'zod';
import { ConfigurationError } from '../config/env.ts';

const nonEmpty = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'));
const seconds = (maximum: number): z.ZodType<number> => z.coerce.number().int().min(1).max(maximum);
const intervalSchema = z.number().int().min(60).max(86_400);

const environmentSchema = z.object({
  OMEGA_MODEL: nonEmpty,
  SONAR_PROJECT_KEY: nonEmpty,
  SONAR_TOKEN: z.string().min(1).max(4096).optional(),
  SONAR_HOST_URL: z.string().trim().min(1).max(2048).default('https://sonarcloud.io'),
  PROOFRAIL_RUNS_DIR: nonEmpty.default('runs'),
  PROOFRAIL_STORE_DIR: nonEmpty.default('.proofrail'),
  PROOFRAIL_TIRION_BIN: nonEmpty.default('tirion'),
  PROOFRAIL_TIRION_PROVIDER_PROFILE: nonEmpty.optional(),
  PROOFRAIL_TIRION_MODEL: nonEmpty.optional(),
  PROOFRAIL_CLAUDE_BIN: nonEmpty.default('claude'),
  PROOFRAIL_CLAUDE_TIMEOUT_SECONDS: seconds(1800).default(180),
  PROOFRAIL_TIRION_TIMEOUT_SECONDS: seconds(3600).default(900),
  PROOFRAIL_VERIFY_TIMEOUT_SECONDS: seconds(600).default(120),
  PROOFRAIL_SHIFT_INTERVAL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(1800),
  PROOFRAIL_SONAR_SCANNER_BIN: nonEmpty.default('npx'),
  PROOFRAIL_SONAR_SCANNER_ARGS: nonEmpty.default('--yes @sonar/scan'),
  PROOFRAIL_SONAR_TIMEOUT_SECONDS: seconds(1800).default(300),
});

export interface NightshiftOverrides {
  readonly repository: string;
  readonly verifyCommand: string;
  readonly runsDir?: string;
  readonly storeDir?: string;
  readonly intervalSeconds?: number;
}

export interface NightshiftConfig {
  readonly model: string;
  readonly repository: string;
  readonly verifyCommand: string;
  readonly runsDir: string;
  readonly storeDir: string;
  readonly tirionCommand: string;
  readonly tirionProviderProfile?: string;
  readonly tirionModel?: string;
  readonly claudeCommand: string;
  readonly claudeTimeoutSeconds: number;
  readonly tirionTimeoutSeconds: number;
  readonly verificationTimeoutSeconds: number;
  readonly intervalSeconds: number;
  readonly scannerCommand: string;
  readonly scannerArgs: readonly string[];
  readonly sonarTimeoutSeconds: number;
  readonly sonar: {
    readonly hostUrl: string;
    readonly projectKey: string;
    readonly token?: string;
  };
}

function parseHostUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('must be a valid URL');
  }
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('must use HTTPS, except for a loopback development server');
  }
  if (
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new Error('must not contain credentials, a query, or a fragment');
  }
  return url.toString().replace(/\/$/, '');
}

export function loadNightshiftConfig(
  env: NodeJS.ProcessEnv,
  overrides: NightshiftOverrides,
): NightshiftConfig {
  const result = environmentSchema.safeParse(env);
  const issues: { variable: string; message: string }[] = [];
  if (!result.success) {
    issues.push(
      ...result.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: issue.message,
      })),
    );
  }
  let hostUrl = 'https://sonarcloud.io';
  if (result.success) {
    try {
      hostUrl = parseHostUrl(result.data.SONAR_HOST_URL);
    } catch (error) {
      issues.push({
        variable: 'SONAR_HOST_URL',
        message: error instanceof Error ? error.message : 'must be a valid URL',
      });
    }
  }
  const repository = nonEmpty.safeParse(overrides.repository);
  const verifyCommand = nonEmpty.safeParse(overrides.verifyCommand);
  if (!repository.success) {
    issues.push({ variable: 'repository', message: 'must be a non-empty safe path' });
  }
  if (!verifyCommand.success) {
    issues.push({ variable: 'verifyCommand', message: 'must be a non-empty command' });
  }
  const interval =
    overrides.intervalSeconds === undefined
      ? undefined
      : intervalSchema.safeParse(overrides.intervalSeconds);
  if (interval !== undefined && !interval.success) {
    issues.push({
      variable: 'PROOFRAIL_SHIFT_INTERVAL_SECONDS',
      message: 'must be an integer between 60 and 86400',
    });
  }
  if (issues.length > 0 || !result.success || !repository.success || !verifyCommand.success) {
    throw new ConfigurationError(issues);
  }
  return {
    model: result.data.OMEGA_MODEL,
    repository: repository.data,
    verifyCommand: verifyCommand.data,
    runsDir: overrides.runsDir ?? result.data.PROOFRAIL_RUNS_DIR,
    storeDir: overrides.storeDir ?? result.data.PROOFRAIL_STORE_DIR,
    tirionCommand: result.data.PROOFRAIL_TIRION_BIN,
    ...(result.data.PROOFRAIL_TIRION_PROVIDER_PROFILE !== undefined
      ? { tirionProviderProfile: result.data.PROOFRAIL_TIRION_PROVIDER_PROFILE }
      : {}),
    ...(result.data.PROOFRAIL_TIRION_MODEL !== undefined
      ? { tirionModel: result.data.PROOFRAIL_TIRION_MODEL }
      : {}),
    claudeCommand: result.data.PROOFRAIL_CLAUDE_BIN,
    claudeTimeoutSeconds: result.data.PROOFRAIL_CLAUDE_TIMEOUT_SECONDS,
    tirionTimeoutSeconds: result.data.PROOFRAIL_TIRION_TIMEOUT_SECONDS,
    verificationTimeoutSeconds: result.data.PROOFRAIL_VERIFY_TIMEOUT_SECONDS,
    intervalSeconds:
      interval?.success === true ? interval.data : result.data.PROOFRAIL_SHIFT_INTERVAL_SECONDS,
    scannerCommand: result.data.PROOFRAIL_SONAR_SCANNER_BIN,
    scannerArgs: result.data.PROOFRAIL_SONAR_SCANNER_ARGS.trim().split(/\s+/),
    sonarTimeoutSeconds: result.data.PROOFRAIL_SONAR_TIMEOUT_SECONDS,
    sonar: {
      hostUrl,
      projectKey: result.data.SONAR_PROJECT_KEY,
      ...(result.data.SONAR_TOKEN !== undefined ? { token: result.data.SONAR_TOKEN } : {}),
    },
  };
}
