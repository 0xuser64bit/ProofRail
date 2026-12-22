import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/env.ts';
import { resolveRepositoryRoot } from '../domain/git.ts';
import { loadNightshiftConfig, type NightshiftConfig } from './config.ts';
import { runCrashRecoveryDemo, type CrashRecoveryDemoResult } from './demo.ts';
import { createShiftJournal } from './journal.ts';
import { createNightshiftModel } from './model.ts';
import { runWatchLoop } from './schedule.ts';
import { createSonarClient } from './sonar.ts';
import { runProofrailVerification } from './verify.ts';
import { runTirionRepair } from './worker.ts';
import { runNightshift, type NightshiftDependencies } from './workflow.ts';
import type { NightshiftOutcome } from './types.ts';

export const NIGHTSHIFT_USAGE = [
  'Usage: proofrail nightshift <run|watch|demo> [options]',
  '',
  '  run --repo <path> --command <cmd> [--resume <shiftId>]',
  '  watch --repo <path> --command <cmd> [--interval <seconds>]',
  '  demo [--dir <runsDir>] [--shift-id <id>]',
  '',
  'Live runs require OMEGA_MODEL and SONAR_PROJECT_KEY. SONAR_TOKEN is optional for public projects.',
  'The keyless demo is explicitly marked and is not six-hour submission evidence.',
  '',
].join('\n');

interface ParsedArgs {
  readonly values: Map<string, string>;
  readonly json: boolean;
}

export interface NightshiftCommandResult {
  readonly code: number;
  readonly json: boolean;
  readonly message: string;
  readonly payload?: unknown;
}

const VALUE_OPTIONS = new Set([
  'repo',
  'command',
  'store',
  'runs',
  'resume',
  'interval',
  'dir',
  'shift-id',
]);

export function parseNightshiftArgs(args: readonly string[]): ParsedArgs {
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      values.set('help', 'true');
      continue;
    }
    if (arg?.startsWith('--') !== true) {
      throw new Error(`Unexpected argument: ${arg ?? ''}`);
    }
    const separator = arg.indexOf('=');
    const name = separator === -1 ? arg.slice(2) : arg.slice(2, separator);
    const inline = separator === -1 ? undefined : arg.slice(separator + 1);
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }
    const value = inline ?? args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Option --${name} requires a value`);
    }
    values.set(name, value);
    if (inline === undefined) {
      index += 1;
    }
  }
  return { values, json };
}

function usageError(message: string, json = false): NightshiftCommandResult {
  return { code: 2, json, message: `${message}\n\n${NIGHTSHIFT_USAGE}` };
}

function newShiftId(): string {
  return `shift_${new Date().toISOString().replaceAll(/[^0-9]/g, '')}_${randomBytes(3).toString('hex')}`;
}

export interface LiveShiftOverrides {
  readonly model?: NightshiftDependencies['model'];
  readonly sonar?: NightshiftDependencies['sonar'];
  readonly repair?: NightshiftDependencies['repair'];
  readonly verify?: NightshiftDependencies['verify'];
}

export async function runLiveShift(
  config: NightshiftConfig,
  shiftId: string,
  signal?: AbortSignal,
  overrides: LiveShiftOverrides = {},
): Promise<NightshiftOutcome> {
  const repository = await resolveRepositoryRoot(config.repository);
  const runsDir = resolve(config.runsDir);
  await fs.mkdir(runsDir, { recursive: true, mode: 0o700 });
  const journal = await createShiftJournal({ runsDir, shiftId, mode: 'live' });
  const model =
    overrides.model ??
    createNightshiftModel(config.model, {
      claudeCommand: config.claudeCommand,
      claudeTimeoutMs: config.claudeTimeoutSeconds * 1000,
    });
  const repair: NightshiftDependencies['repair'] =
    overrides.repair ??
    ((order, repairInput) =>
      runTirionRepair(order, {
        command: config.tirionCommand,
        repository: repairInput.repository,
        sessionsDir: joinSessions(journal.directory),
        timeoutSeconds: config.tirionTimeoutSeconds,
        shiftId,
        ...(config.tirionProviderProfile !== undefined
          ? { providerProfile: config.tirionProviderProfile }
          : {}),
        ...(config.tirionModel !== undefined ? { model: config.tirionModel } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }));
  const verify: NightshiftDependencies['verify'] =
    overrides.verify ??
    ((verificationInput) =>
      runProofrailVerification(verificationInput, {
        ...(signal !== undefined ? { signal } : {}),
      }));
  return await runNightshift({
    model,
    journal,
    sonar: overrides.sonar ?? createSonarClient(config.sonar),
    repair,
    verify,
    input: {
      repository,
      verifyCommand: config.verifyCommand,
      storeDir: resolve(config.storeDir),
      verificationTimeoutSeconds: config.verificationTimeoutSeconds,
      startedAt: new Date().toISOString(),
    },
    ...(signal !== undefined ? { signal } : {}),
  });
}

function joinSessions(directory: string): string {
  return resolve(directory, 'worker');
}

function liveConfig(env: NodeJS.ProcessEnv, base: AppConfig, args: ParsedArgs): NightshiftConfig {
  const repository = args.values.get('repo');
  const verifyCommand = args.values.get('command');
  if (repository === undefined || verifyCommand === undefined) {
    throw new Error('Live run requires --repo <path> and --command <cmd>');
  }
  const interval = args.values.get('interval');
  if (interval !== undefined && !/^\d+$/.test(interval)) {
    throw new Error('--interval must be a whole number of seconds');
  }
  return loadNightshiftConfig(env, {
    repository,
    verifyCommand,
    ...(args.values.get('runs') !== undefined ? { runsDir: args.values.get('runs') ?? '' } : {}),
    storeDir: args.values.get('store') ?? base.storeDir,
    ...(interval !== undefined ? { intervalSeconds: Number.parseInt(interval, 10) } : {}),
  });
}

export interface NightshiftCommandOverrides {
  readonly runLive?: (
    config: NightshiftConfig,
    shiftId: string,
    signal?: AbortSignal,
  ) => Promise<NightshiftOutcome>;
  readonly runDemo?: (options: {
    readonly runsDir: string;
    readonly shiftId: string;
  }) => Promise<CrashRecoveryDemoResult>;
}

export async function runNightshiftCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  base: AppConfig,
  overrides: NightshiftCommandOverrides = {},
): Promise<NightshiftCommandResult> {
  const [action, ...rest] = argv;
  if (action === '--help' || action === '-h') {
    return { code: 0, json: false, message: NIGHTSHIFT_USAGE };
  }
  let args: ParsedArgs;
  try {
    args = parseNightshiftArgs(rest);
  } catch (error) {
    return usageError(error instanceof Error ? error.message : 'Invalid options');
  }
  if (action === undefined || args.values.has('help')) {
    return { code: 0, json: args.json, message: NIGHTSHIFT_USAGE };
  }
  if (action === 'demo') {
    if (args.values.has('repo') || args.values.has('command') || args.values.has('resume')) {
      return usageError('Demo does not accept live-run options', args.json);
    }
    const runsDir = resolve(args.values.get('dir') ?? env['PROOFRAIL_RUNS_DIR'] ?? 'runs');
    const shiftId = args.values.get('shift-id') ?? `shift_demo_${Date.now()}`;
    const result = await (overrides.runDemo ?? runCrashRecoveryDemo)({ runsDir, shiftId });
    return {
      code: 0,
      json: args.json,
      message: [
        `Pull-the-plug demo completed: ${result.outcome.status}`,
        `Crash signal: ${result.crash.signal ?? 'none'}`,
        `Effects: ${JSON.stringify(result.counts)}`,
        `Morning report: ${result.outcome.reportPath}`,
        'DEMO ONLY: not six-hour unattended-run evidence.',
      ].join('\n'),
      payload: {
        crash: result.crash,
        resumedFrom: {
          id: result.resumedFrom.id,
          superstep: result.resumedFrom.superstep,
          next: result.resumedFrom.nextNodeIds,
        },
        outcome: result.outcome,
        counts: result.counts,
      },
    };
  }
  if (action !== 'run' && action !== 'watch') {
    return usageError(`Unknown nightshift action: ${action}`, args.json);
  }
  let config: NightshiftConfig;
  try {
    config = liveConfig(env, base, args);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('Live run requires') ||
        error.message.startsWith('--interval must be'))
    ) {
      return usageError(error.message, args.json);
    }
    throw error;
  }
  const runLive = overrides.runLive ?? runLiveShift;
  if (action === 'run') {
    const outcome = await runLive(config, args.values.get('resume') ?? newShiftId());
    return {
      code: outcome.status === 'failed' ? 1 : 0,
      json: args.json,
      message: `Night shift ${outcome.status}: ${outcome.shiftId}\nMorning report: ${outcome.reportPath}`,
      payload: outcome,
    };
  }
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const runsDir = resolve(config.runsDir);
  await fs.mkdir(runsDir, { recursive: true, mode: 0o700 });
  try {
    await runWatchLoop({
      intervalMs: config.intervalSeconds * 1000,
      signal: controller.signal,
      run: (signal) => runLive(config, newShiftId(), signal).then((outcome) => outcome.shiftId),
      record: async (event, detail = {}) => {
        await fs.appendFile(
          resolve(runsDir, 'watch.jsonl'),
          `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...detail })}\n`,
          { mode: 0o600 },
        );
      },
    });
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  return {
    code: 0,
    json: args.json,
    message: `Night shift watcher stopped. Log: ${resolve(runsDir, 'watch.jsonl')}`,
    payload: { status: 'stopped', log: resolve(runsDir, 'watch.jsonl') },
  };
}
