import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/env.ts';
import { resolveRepositoryRoot } from '../domain/git.ts';
import { loadNightshiftConfig, type NightshiftConfig } from './config.ts';
import { runCrashRecoveryDemo, type CrashRecoveryDemoResult } from './demo.ts';
import { createShiftJournal } from './journal.ts';
import { createNightshiftModel } from './model.ts';
import { claimShift, findInterruptedShift, type InterruptedShift } from './recovery.ts';
import { createRetryingFetch } from './retry.ts';
import { runWatchLoop } from './schedule.ts';
import { createSonarClient } from './sonar.ts';
import { sanitizeOutput } from '../verification/runner.ts';
import { runProofrailVerification } from './verify.ts';
import { runTirionRepair } from './worker.ts';
import { runNightshift, type NightshiftDependencies } from './workflow.ts';
import type { NightshiftOutcome } from './types.ts';
import { withoutHandledIssues } from './handled.ts';
import { runGateForShift } from './gate-cli.ts';
import { announceShift, announceWatch, describeOutcome, type Say } from './progress.ts';
import {
  type ReportOptions,
  type ReportResult,
  runReportAction,
  regenerateReport,
} from './report-cli.ts';

export const NIGHTSHIFT_USAGE = [
  'Usage: proofrail nightshift <run|watch|resume|start|gate|demo|report> [options]',
  '',
  '  run --repo <path> --command <cmd> [--resume <shiftId>]',
  '  watch --repo <path> --command <cmd> [--interval <seconds>]',
  '  resume --repo <path> --command <cmd>',
  '  start --repo <path> --command <cmd> [--interval <seconds>]',
  '  gate --repo <path> --command <cmd> --shift <shiftId>',
  '  demo [--dir <runsDir>] [--shift-id <id>]',
  '  report [--runs <dir>] [--log <file>] [--send] [--voice]',
  '',
  'Live runs require OMEGA_MODEL and SONAR_PROJECT_KEY. SONAR_TOKEN is optional for public projects.',
  'The keyless demo is explicitly marked and is not six-hour submission evidence.',
  'report writes night-report.html and night-report.md from the watch log. --send needs PROOFRAIL_REPORT_WEBHOOK. --voice also writes night-report.m4a using /usr/bin/say.',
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
  'shift',
  'log',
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
    if (arg === '--send') {
      values.set('send', 'true');
      continue;
    }
    if (arg === '--voice') {
      values.set('voice', 'true');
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
  readonly say?: Say;
}

type RunLiveFn = (
  config: NightshiftConfig,
  shiftId: string,
  signal?: AbortSignal,
) => Promise<NightshiftOutcome>;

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
  const release = await claimShift(journal.directory);
  try {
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
    const work = {
      sonar: overrides.sonar ?? createSonarClient(config.sonar, createRetryingFetch()),
      repair,
      verify,
    };
    return await runNightshift({
      model,
      journal,
      ...(overrides.say !== undefined ? announceShift(work, overrides.say) : work),
      input: {
        repository,
        verifyCommand: config.verifyCommand,
        storeDir: resolve(config.storeDir),
        verificationTimeoutSeconds: config.verificationTimeoutSeconds,
        startedAt: new Date().toISOString(),
      },
      ...(signal !== undefined ? { signal } : {}),
    });
  } finally {
    await release();
  }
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
  readonly runLive?: RunLiveFn;
  readonly runGate?: typeof runGateForShift;
  readonly runDemo?: (options: {
    readonly runsDir: string;
    readonly shiftId: string;
  }) => Promise<CrashRecoveryDemoResult>;
  readonly runReport?: (options: ReportOptions) => Promise<ReportResult>;
  /** Live progress for `start`. Without it, nothing is printed until the end. */
  readonly say?: Say;
}

async function runDemoAction(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  overrides: NightshiftCommandOverrides,
): Promise<NightshiftCommandResult> {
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

async function runGateAction(
  config: NightshiftConfig,
  args: ParsedArgs,
  runGate: typeof runGateForShift,
): Promise<NightshiftCommandResult> {
  const shiftId = args.values.get('shift');
  if (shiftId === undefined) {
    return usageError('gate requires --shift <shiftId>', args.json);
  }
  const outcome = await runGate(config, shiftId);
  return {
    code: outcome.verdict === 'cleared' ? 0 : 3,
    json: args.json,
    message: `Gate ${outcome.verdict}: ${outcome.reason}\nReport: ${outcome.reportPath}`,
    payload: outcome,
  };
}

/** Never throws: a gate problem is recorded and the watcher moves on to the next shift. */
async function gateAndRecord(
  shiftId: string,
  gate: () => ReturnType<typeof runGateForShift>,
  record: (event: string, detail?: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  let verdict = 'held';
  let reason: string;
  try {
    const outcome = await gate();
    verdict = outcome.verdict;
    reason = outcome.reason;
  } catch (error) {
    reason = error instanceof Error ? error.message : 'Unknown gate error';
  }
  await record('watch.gate', { shiftId, verdict, reason: sanitizeOutput(reason).slice(0, 500) });
}

/** Unattended shifts skip issues that already have a fix waiting for a person. */
const unattendedShift =
  (say: Say | undefined): RunLiveFn =>
  (config, shiftId, signal) =>
    runLiveShift(config, shiftId, signal, {
      ...(say !== undefined ? { say } : {}),
      sonar: withoutHandledIssues(
        createSonarClient(config.sonar, createRetryingFetch()),
        resolve(config.runsDir),
      ),
    });

async function runRunAction(
  config: NightshiftConfig,
  args: ParsedArgs,
  runLive: RunLiveFn,
): Promise<NightshiftCommandResult> {
  const outcome = await runLive(config, args.values.get('resume') ?? newShiftId());
  return {
    code: outcome.status === 'failed' ? 1 : 0,
    json: args.json,
    message: `Night shift ${outcome.status}: ${outcome.shiftId}\nMorning report: ${outcome.reportPath}`,
    payload: outcome,
  };
}

async function runResumeAction(
  config: NightshiftConfig,
  args: ParsedArgs,
  runLive: RunLiveFn,
): Promise<NightshiftCommandResult> {
  const runsDir = resolve(config.runsDir);
  const repository = await resolveRepositoryRoot(config.repository);
  const interrupted = await findInterruptedShift(runsDir, {
    repository,
    verifyCommand: config.verifyCommand,
  });
  if (interrupted === null) {
    return {
      code: 0,
      json: args.json,
      message: 'No interrupted shift to resume.',
      payload: { resumed: null },
    };
  }
  const outcome = await runLive(config, interrupted.shiftId);
  const kept = interrupted.completedSteps.join(', ') || 'none';
  const from = interrupted.nextSteps[0] ?? 'unknown';
  return {
    code: outcome.status === 'failed' ? 1 : 0,
    json: args.json,
    message: [
      `Kept steps: ${kept}`,
      `Carried on from: ${from}`,
      `Night shift ${outcome.status}: ${outcome.shiftId}`,
      `Morning report: ${outcome.reportPath}`,
    ].join('\n'),
    payload: { resumed: interrupted, outcome },
  };
}

function buildWatchRecord(
  runsDir: string,
): (event: string, detail?: Record<string, unknown>) => Promise<void> {
  return async (event: string, detail: Record<string, unknown> = {}): Promise<void> => {
    await fs.appendFile(
      resolve(runsDir, 'watch.jsonl'),
      `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...detail })}\n`,
      { mode: 0o600 },
    );
  };
}

async function runWatchOrStartAction(
  config: NightshiftConfig,
  args: ParsedArgs,
  action: string,
  runLive: RunLiveFn,
  runGate: typeof runGateForShift,
  say?: Say,
): Promise<NightshiftCommandResult> {
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const runsDir = resolve(config.runsDir);
  await fs.mkdir(runsDir, { recursive: true, mode: 0o700 });
  const writeEvent = buildWatchRecord(runsDir);
  const record =
    say === undefined ? writeEvent : announceWatch(writeEvent, say, config.intervalSeconds * 1000);

  let interrupted: InterruptedShift | null = null;
  if (action === 'start') {
    const repository = await resolveRepositoryRoot(config.repository);
    interrupted = await findInterruptedShift(runsDir, {
      repository,
      verifyCommand: config.verifyCommand,
    });
  }

  const run = async (signal: AbortSignal): Promise<string> => {
    const recovered = interrupted;
    interrupted = null;
    if (recovered !== null) {
      await record('watch.recovered', {
        shiftId: recovered.shiftId,
        completedSteps: recovered.completedSteps,
        nextSteps: recovered.nextSteps,
      });
    }
    const outcome = await runLive(config, recovered?.shiftId ?? newShiftId(), signal);
    say?.(describeOutcome(outcome.status));
    if (action === 'start' && outcome.status === 'completed') {
      const gate = (): ReturnType<typeof runGateForShift> =>
        runGate(config, outcome.shiftId, signal, say !== undefined ? { say } : {});
      await gateAndRecord(outcome.shiftId, gate, record);
    }
    if (action === 'start') {
      const written = await regenerateReport(runsDir);
      if (written) say?.(`Morning report: ${resolve(runsDir, 'night-report.html')}`);
    }
    return outcome.shiftId;
  };

  try {
    await runWatchLoop({
      intervalMs: config.intervalSeconds * 1000,
      signal: controller.signal,
      run,
      record,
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
    return runDemoAction(args, env, overrides);
  }
  if (action === 'report') {
    const runsDir = resolve(args.values.get('runs') ?? env['PROOFRAIL_RUNS_DIR'] ?? 'runs');
    const logFileArg = args.values.get('log');
    const webhookArg = args.values.has('send') ? env['PROOFRAIL_REPORT_WEBHOOK'] : undefined;
    const reportOptions: ReportOptions = {
      runsDir,
      send: args.values.has('send'),
      ...(logFileArg !== undefined ? { logFile: logFileArg } : {}),
      ...(webhookArg !== undefined ? { webhookUrl: webhookArg } : {}),
      ...(args.values.has('voice') ? { voice: true } : {}),
    };
    const result = await (overrides.runReport ?? runReportAction)(reportOptions);
    return { code: result.code, json: args.json, message: result.message };
  }
  if (!['run', 'watch', 'resume', 'start', 'gate'].includes(action)) {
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
  const runGate = overrides.runGate ?? runGateForShift;
  if (action === 'run') {
    return runRunAction(config, args, runLive);
  }
  if (action === 'resume') {
    return runResumeAction(config, args, runLive);
  }
  if (action === 'gate') {
    return runGateAction(config, args, runGate);
  }
  const unattended = overrides.runLive ?? unattendedShift(overrides.say);
  return runWatchOrStartAction(
    config,
    args,
    action,
    action === 'start' ? unattended : runLive,
    runGate,
    action === 'start' ? overrides.say : undefined,
  );
}
