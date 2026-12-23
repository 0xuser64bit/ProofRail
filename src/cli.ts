import { execFile } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { promisify } from 'node:util';
import { APP_NAME, APP_VERSION } from './app-info.ts';
import { ConfigurationError, loadConfig, type AppConfig } from './config/env.ts';
import { GIT_BINARY, GitError, resolveCommit, resolveRepositoryRoot } from './domain/git.ts';
import { captureGitManifest } from './domain/manifest.ts';
import { suggestVerifyCommand } from './domain/repo-inspect.ts';
import { createLogger } from './logging/logger.ts';
import { createRuntime } from './runtime.ts';
import { openDatabase } from './storage/database.ts';
import {
  RUN_STATUSES,
  createStore,
  type ProofrailStore,
  type RunDetail,
  type RunSummary,
} from './storage/store.ts';
import { detectSandbox } from './verification/sandbox.ts';
import { createProcessor } from './workflow/processor.ts';
import { promoteRun } from './workflow/promotion.ts';
import type { Logger } from 'pino';

const execFileAsync = promisify(execFile);

const USAGE = [
  `Usage: ${APP_NAME} <command> [options]`,
  '',
  'Proofrail — autonomous CI repair and test-integrity control plane.',
  '',
  'Commands:',
  '  serve                         Start the HTTP API and web dashboard',
  '  doctor                        Check store, git, and sandbox readiness',
  '  repo add <path>               Register a local git repository',
  '  repo list                     List registered repositories',
  '  baseline capture --repo <p>   Capture a trusted test baseline at a git ref',
  '  verify --repo <p> --command <c>',
  '                                Run integrity analysis and independent sandboxed verification',
  '  runs list                     List verification runs',
  '  runs show <runId>             Show a run with findings, evidence, and approvals',
  '  review <runId> --decision approve|reject --reviewer <name> [--note <text>]',
  '                                Record a human review decision',
  '  promote <runId>               Generate the idempotent draft PR evidence bundle',
  '  nightshift <run|watch|resume|start|gate|demo|report>\n                                Run the Omega + Tirion + SonarQube night crew; report generates the morning HTML',
  '',
  'Common options:',
  '  --store <dir>                 Store directory (default: $PROOFRAIL_STORE_DIR or .proofrail)',
  '  --json                        Emit machine-readable JSON on stdout',
  '  -h, --help                    Show help',
  '  -v, --version                 Print the version',
  '',
  'Run `%s <command> --help` for command-specific options.'.replace('%s', APP_NAME),
  '',
].join('\n');

const COMMAND_USAGE: Readonly<Record<string, string>> = {
  serve: [
    'Usage: proofrail serve [--host <host>] [--port <port>] [--store <dir>]',
    '',
    'Starts the local Proofrail HTTP API, SSE stream and web dashboard.',
    'Binds to 127.0.0.1:4319 by default. No credentials or external services are required.',
    '',
    'Options:',
    '  --host <host>    Bind address (default: $PROOFRAIL_HOST or 127.0.0.1)',
    '  --port <port>    TCP port, 1–65535 (default: $PROOFRAIL_PORT or 4319)',
    '  --store <dir>    Store directory',
    '  -h, --help       Show this help',
    '',
  ].join('\n'),
  doctor: [
    'Usage: proofrail doctor [--store <dir>] [--json]',
    '',
    'Checks runtime configuration, SQLite store integrity, git, and sandbox confinement.',
    '',
  ].join('\n'),
  repo: ['Usage: proofrail repo <add <path> | list> [--store <dir>] [--json]', ''].join('\n'),
  baseline: [
    'Usage: proofrail baseline capture --repo <path> [--ref <ref>] [--store <dir>] [--json]',
    '',
    'Captures an immutable trusted baseline manifest (files, hashes, test metadata) from a git ref.',
    'Defaults to HEAD and never includes local .env files.',
    '',
  ].join('\n'),
  verify: [
    'Usage: proofrail verify --repo <path> --command <cmd> [options]',
    '',
    'Captures (or reuses) a trusted baseline, snapshots the candidate workspace, runs deterministic',
    'test-integrity analysis, and runs the verification command inside required sandbox confinement.',
    '',
    'Options:',
    '  --repo <path>          Repository path',
    '  --command <cmd>        Verification command executed inside the sandbox',
    '  --baseline <id>        Existing trusted baseline id (default: latest, captured at HEAD if none)',
    '  --candidate <ref>      Git commit/branch/tag or "working-tree" (default: working-tree)',
    '  --timeout <seconds>    Verification timeout, 1–600 (default: 120)',
    '  --store <dir>          Store directory',
    '  --json                 Emit full run detail JSON on stdout',
    '',
    'Exit codes: 0 passed, 3 needs human review, 1 failed/cancelled/error.',
    '',
  ].join('\n'),
  runs: ['Usage: proofrail runs <list|show> [--store <dir>] [--json]', ''].join('\n'),
  review: [
    'Usage: proofrail review <runId> --decision approve|reject --reviewer <name> [--note <text>]',
    '',
    'Records an append-only human decision. A note is required when integrity findings need approval.',
    'Proofrail never approves or merges pull requests; this records human review evidence.',
    '',
  ].join('\n'),
  promote: [
    'Usage: proofrail promote <runId> [--store <dir>] [--json]',
    '',
    'Idempotently generates draft-pr.md, evidence.json, and candidate.patch for an approved run.',
    '',
  ].join('\n'),
  nightshift: [
    'Usage: proofrail nightshift <run|watch|resume|start|gate|demo|report> [options]',
    '',
    'Run two Omega agents around a supervised Tirion repair and independent Proofrail verification.',
    '  gate --repo <p> --command <c> --shift <id>  Run SonarQube candidate gate for a completed shift.',
    '  report [--runs <dir>] [--log <file>] [--send]  Write night-report.html and night-report.md.',
    'Use `proofrail nightshift demo` for the keyless SIGKILL/resume proof.',
    'Live mode requires OMEGA_MODEL, SONAR_PROJECT_KEY, a configured Tirion provider, and sandbox confinement.',
    'The candidate gate also requires SONAR_TOKEN.',
    'report does not require any model or Sonar settings.',
    '',
  ].join('\n'),
};

class UsageError extends Error {
  readonly usageKey: string | undefined;

  constructor(message: string, usageKey?: string) {
    super(message);
    this.name = 'UsageError';
    this.usageKey = usageKey;
  }
}

interface ParsedFlags {
  readonly positionals: string[];
  readonly values: Map<string, string | boolean>;
}

interface FlagSpec {
  readonly type: 'string' | 'boolean';
  readonly short?: string;
}

function parseFlags(
  args: readonly string[],
  specs: Readonly<Record<string, FlagSpec>>,
  usageKey?: string,
): ParsedFlags {
  const shortSpecs = new Map<string, string>();
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.short !== undefined) {
      shortSpecs.set(spec.short, name);
    }
  }
  const values = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) {
      break;
    }
    if (arg === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const equalsIndex = arg.indexOf('=');
      const name = equalsIndex === -1 ? arg.slice(2) : arg.slice(2, equalsIndex);
      const spec = specs[name];
      if (spec === undefined) {
        throw new UsageError(`Unknown option --${name}`, usageKey);
      }
      if (spec.type === 'boolean') {
        if (equalsIndex !== -1) {
          throw new UsageError(`Option --${name} does not take a value`, usageKey);
        }
        values.set(name, true);
        index += 1;
        continue;
      }
      if (equalsIndex !== -1) {
        values.set(name, arg.slice(equalsIndex + 1));
        index += 1;
        continue;
      }
      const next = args[index + 1];
      if (next === undefined) {
        throw new UsageError(`Option --${name} requires a value`, usageKey);
      }
      values.set(name, next);
      index += 2;
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const short = arg.slice(1);
      const name = shortSpecs.get(short);
      if (name === undefined) {
        throw new UsageError(`Unknown option -${short}`, usageKey);
      }
      const spec = specs[name];
      if (spec?.type === 'boolean') {
        values.set(name, true);
        index += 1;
        continue;
      }
      const next = args[index + 1];
      if (next === undefined) {
        throw new UsageError(`Option -${short} requires a value`, usageKey);
      }
      values.set(name, next);
      index += 2;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw new UsageError(`Unknown option ${arg.split('=')[0] ?? arg}`, usageKey);
    }
    positionals.push(arg);
    index += 1;
  }
  return { positionals, values };
}

function flagString(flags: ParsedFlags, name: string): string | undefined {
  const value = flags.values.get(name);
  return typeof value === 'string' ? value : undefined;
}

function flagBoolean(flags: ParsedFlags, name: string): boolean {
  return flags.values.get(name) === true;
}

function flagHelp(flags: ParsedFlags, usageKey: string): boolean {
  if (flagBoolean(flags, 'help')) {
    process.stdout.write(COMMAND_USAGE[usageKey] ?? USAGE);
    return true;
  }
  return false;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) => {
    let width = header.length;
    for (const row of rows) {
      width = Math.max(width, (row[column] ?? '').length);
    }
    return width;
  });
  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, column) =>
        column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0),
      )
      .join('  ');
  return [renderRow(headers), ...rows.map(renderRow)].join('\n');
}

function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, Math.max(0, length - 1))}…`;
}

function errorMessage(error: unknown): string {
  if (error instanceof GitError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unexpected error';
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function resolveStoreDir(flags: ParsedFlags, config: AppConfig): string {
  const flagValue = flagString(flags, 'store');
  if (flagValue?.trim().length === 0) {
    throw new UsageError('Option --store requires a non-empty path');
  }
  return resolve(process.cwd(), flagValue ?? config.storeDir);
}

function createCliLogger(config: AppConfig): Logger {
  return createLogger(
    {
      service: APP_NAME,
      version: APP_VERSION,
      environment: config.environment,
      level: config.logLevel,
    },
    process.stderr,
  );
}

function openStore(storeDir: string): {
  readonly store: ProofrailStore;
  readonly close: () => void;
} {
  const database = openDatabase(storeDir);
  const store = createStore(database.db, database.path);
  return {
    store,
    close: () => {
      database.close();
    },
  };
}

function printRunSummary(run: RunSummary | RunDetail): void {
  const lines = [
    `Run ${run.id}`,
    `  repository: ${run.repoName}`,
    `  status: ${run.status} (stage ${run.stage})`,
    `  verification: ${run.verificationStatus}${
      run.verificationExitCode === null ? '' : ` (exit ${String(run.verificationExitCode)})`
    }`,
    `  candidate: ${run.candidateRef}${run.candidateCommitSha === null ? '' : ` @ ${run.candidateCommitSha.slice(0, 12)}`}`,
    `  baseline: ${run.baselineId}`,
  ];
  if (run.approvalRequired === true) {
    lines.push('  approval: required');
  }
  if (run.findingCounts !== null) {
    const counts = run.findingCounts;
    lines.push(
      `  findings: critical=${String(counts.critical)} high=${String(counts.high)} medium=${String(counts.medium)} low=${String(counts.low)} info=${String(counts.info)}`,
    );
  }
  if (run.errorCode !== null) {
    lines.push(
      `  error: ${run.errorCode}${run.errorMessage === null ? '' : ` — ${run.errorMessage}`}`,
    );
  }
  if (run.approvedAt !== null) {
    lines.push(`  approved: ${run.approvedAt}`);
  }
  if (run.rejectedAt !== null) {
    lines.push(`  rejected: ${run.rejectedAt}`);
  }
  if (run.promotedAt !== null) {
    lines.push(`  promoted: ${run.promotedAt}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printRunDetail(run: RunDetail): void {
  printRunSummary(run);
  const report = run.integrityReport;
  if (report !== null && report.findings.length > 0) {
    process.stdout.write('\nFindings:\n');
    for (const finding of report.findings) {
      process.stdout.write(
        `  [${finding.severity}] ${finding.ruleId} ${finding.path}\n    ${finding.message}\n`,
      );
    }
  }
  if (run.approvals.length > 0) {
    process.stdout.write('\nReview decisions:\n');
    for (const approval of run.approvals) {
      process.stdout.write(
        `  ${approval.decision} by ${approval.reviewer} at ${approval.createdAt}${approval.note.length > 0 ? `: ${approval.note}` : ''}\n`,
      );
    }
  }
  if (run.artifacts.length > 0) {
    process.stdout.write('\nArtifacts:\n');
    for (const artifact of run.artifacts) {
      process.stdout.write(
        `  ${artifact.kind}: ${artifact.filename} (${String(artifact.bytes)} bytes, sha256 ${artifact.sha256.slice(0, 12)}…)\n`,
      );
    }
  }
  if (run.verificationStdout !== null || run.verificationStderr !== null) {
    process.stdout.write('\nVerification output:\n');
    if (run.verificationStdout !== null && run.verificationStdout.length > 0) {
      process.stdout.write(
        `  stdout${run.verificationStdoutTruncated ? ' (truncated)' : ''}:\n${run.verificationStdout
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n')}\n`,
      );
    }
    if (run.verificationStderr !== null && run.verificationStderr.length > 0) {
      process.stdout.write(
        `  stderr${run.verificationStderrTruncated ? ' (truncated)' : ''}:\n${run.verificationStderr
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n')}\n`,
      );
    }
  }
}

function validateTimeoutFlag(raw: string | undefined): number {
  if (raw === undefined) {
    return 120;
  }
  if (!/^\d+$/.test(raw)) {
    throw new UsageError('Timeout must be a whole number of seconds');
  }
  const value = Number.parseInt(raw, 10);
  if (value < 1 || value > 600) {
    throw new UsageError('Timeout must be between 1 and 600 seconds');
  }
  return value;
}

const COMMON_SPECS = {
  store: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies Record<string, FlagSpec>;

async function serveCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(
    args,
    {
      ...COMMON_SPECS,
      host: { type: 'string' },
      port: { type: 'string' },
    },
    'serve',
  );
  if (flagHelp(flags, 'serve')) {
    return 0;
  }
  if (flags.positionals.length > 0) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[0] ?? ''}`, 'serve');
  }
  const host = flagString(flags, 'host') ?? config.host;
  if (!/^[A-Za-z0-9.:[\]_-]+$/.test(host)) {
    throw new UsageError('Host must be a hostname or IP address', 'serve');
  }
  let port = config.port;
  const portFlag = flagString(flags, 'port');
  if (portFlag !== undefined) {
    if (!/^\d+$/.test(portFlag)) {
      throw new UsageError('Port must be an integer between 1 and 65535', 'serve');
    }
    port = Number.parseInt(portFlag, 10);
    if (port < 1 || port > 65535) {
      throw new UsageError('Port must be an integer between 1 and 65535', 'serve');
    }
  }
  const storeDir = resolveStoreDir(flags, config);
  const logger = createLogger(
    {
      service: APP_NAME,
      version: APP_VERSION,
      environment: config.environment,
      level: config.logLevel,
    },
    process.stdout,
  );
  const runtime = createRuntime({ storeDir, host, port, logger });
  try {
    await runtime.start();
  } catch (error) {
    process.stderr.write(
      `Unable to start Proofrail server: ${truncate(errorMessage(error), 300)}\n`,
    );
    await runtime.close();
    return 1;
  }

  return await new Promise<number>((resolveExit) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      void runtime
        .close()
        .then(() => {
          resolveExit(0);
        })
        .catch((error: unknown) => {
          process.stderr.write(
            `Error while stopping Proofrail: ${truncate(errorMessage(error), 300)}\n`,
          );
          resolveExit(1);
        });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

async function doctorCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(args, COMMON_SPECS, 'doctor');
  if (flagHelp(flags, 'doctor')) {
    return 0;
  }
  if (flags.positionals.length > 0) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[0] ?? ''}`, 'doctor');
  }
  const json = flagBoolean(flags, 'json');
  const storeDir = resolveStoreDir(flags, config);
  const sandbox = detectSandbox();
  let gitVersion: string | null;
  try {
    const result = await execFileAsync(GIT_BINARY, ['--version'], {
      timeout: 2000,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    });
    gitVersion = result.stdout.trim();
  } catch {
    gitVersion = null;
  }

  let storeCheck: {
    ok: boolean;
    schemaVersion: number | null;
    repositories: number;
    error?: string;
  };
  try {
    const database = openDatabase(storeDir);
    try {
      const store = createStore(database.db, database.path);
      storeCheck = {
        ok: true,
        schemaVersion: database.schemaVersion,
        repositories: store.listRepositories().length,
      };
    } finally {
      database.close();
    }
  } catch (error) {
    storeCheck = {
      ok: false,
      schemaVersion: null,
      repositories: 0,
      error: truncate(errorMessage(error), 200),
    };
  }

  const status = storeCheck.ok ? (sandbox.backend === 'none' ? 'degraded' : 'ok') : 'error';
  const report = {
    status,
    version: APP_VERSION,
    node: process.version,
    git: gitVersion,
    sandbox: { backend: sandbox.backend, detail: sandbox.detail },
    store: {
      path: storeDir,
      ok: storeCheck.ok,
      schemaVersion: storeCheck.schemaVersion,
      repositories: storeCheck.repositories,
      ...(storeCheck.error !== undefined ? { error: storeCheck.error } : {}),
    },
  };
  if (json) {
    writeJson(report);
  } else {
    process.stdout.write(
      [
        `Proofrail ${APP_VERSION} doctor — ${status}`,
        `  node: ${process.version}`,
        `  git: ${gitVersion ?? 'unavailable'}`,
        `  sandbox: ${sandbox.backend} — ${sandbox.detail}`,
        `  store: ${storeDir} (${storeCheck.ok ? `schema v${String(storeCheck.schemaVersion)}, ${String(storeCheck.repositories)} repositories` : `error: ${storeCheck.error ?? 'unknown'}`})`,
        ...(sandbox.backend === 'none'
          ? [
              '  warning: independent verification will fail closed until sandbox confinement is available',
            ]
          : []),
        '',
      ].join('\n'),
    );
  }
  return storeCheck.ok ? 0 : 1;
}

async function repoCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(args, COMMON_SPECS, 'repo');
  if (flagHelp(flags, 'repo')) {
    return 0;
  }
  const action = flags.positionals[0];
  const json = flagBoolean(flags, 'json');
  const storeDir = resolveStoreDir(flags, config);
  if (action === 'add') {
    const pathInput = flags.positionals[1];
    if (pathInput === undefined || pathInput.trim().length === 0) {
      throw new UsageError('repo add requires a repository path', 'repo');
    }
    if (flags.positionals.length > 2) {
      throw new UsageError('repo add accepts exactly one repository path', 'repo');
    }
    const root = await resolveRepositoryRoot(pathInput);
    const opened = openStore(storeDir);
    try {
      const result = opened.store.addRepository(root, basename(root));
      const payload = {
        repository: {
          ...result.repo,
          suggestedVerifyCommand: await suggestVerifyCommand(result.repo.path),
        },
        created: result.created,
      };
      if (json) {
        writeJson(payload);
      } else {
        process.stdout.write(
          `${result.created ? 'Registered' : 'Already registered'}: ${result.repo.name} (${result.repo.id})\n  path: ${result.repo.path}\n  suggested command: ${payload.repository.suggestedVerifyCommand || 'none detected'}\n`,
        );
      }
      return 0;
    } finally {
      opened.close();
    }
  }
  if (action === 'list') {
    if (flags.positionals.length > 1) {
      throw new UsageError('repo list takes no positional arguments', 'repo');
    }
    const opened = openStore(storeDir);
    try {
      const repos = await Promise.all(
        opened.store.listRepositories().map(async (repo) => ({
          ...repo,
          suggestedVerifyCommand: await suggestVerifyCommand(repo.path),
        })),
      );
      if (json) {
        writeJson({ items: repos, total: repos.length });
      } else if (repos.length === 0) {
        process.stdout.write(
          'No repositories registered. Add one with: proofrail repo add <path>\n',
        );
      } else {
        process.stdout.write(
          `${formatTable(
            ['ID', 'NAME', 'PATH', 'BASELINES', 'RUNS', 'SUGGESTED COMMAND'],
            repos.map((repo) => [
              repo.id,
              repo.name,
              repo.path,
              String(repo.baselineCount),
              String(repo.runCount),
              truncate(repo.suggestedVerifyCommand || '—', 30),
            ]),
          )}\n`,
        );
      }
      return 0;
    } finally {
      opened.close();
    }
  }
  throw new UsageError('repo requires an action: add or list', 'repo');
}

async function baselineCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(
    args,
    {
      ...COMMON_SPECS,
      repo: { type: 'string' },
      ref: { type: 'string' },
    },
    'baseline',
  );
  if (flagHelp(flags, 'baseline')) {
    return 0;
  }
  const action = flags.positionals[0];
  if (action !== 'capture') {
    throw new UsageError('baseline requires the action: capture', 'baseline');
  }
  if (flags.positionals.length > 1) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[1] ?? ''}`, 'baseline');
  }
  const repoInput = flagString(flags, 'repo');
  if (repoInput === undefined || repoInput.trim().length === 0) {
    throw new UsageError('baseline capture requires --repo <path>', 'baseline');
  }
  const ref = flagString(flags, 'ref') ?? 'HEAD';
  const json = flagBoolean(flags, 'json');
  const root = await resolveRepositoryRoot(repoInput);
  const commitSha = await resolveCommit(root, ref);
  const manifest = await captureGitManifest(root, commitSha);
  const opened = openStore(resolveStoreDir(flags, config));
  try {
    const { repo } = opened.store.addRepository(root, basename(root));
    const baseline = opened.store.createBaseline({
      repoId: repo.id,
      ref,
      commitSha,
      manifest,
    });
    if (json) {
      writeJson({ repository: repo, baseline });
    } else {
      process.stdout.write(
        [
          `Captured trusted baseline ${baseline.id}`,
          `  repository: ${baseline.repoName} (${baseline.repoId})`,
          `  ref: ${baseline.ref} @ ${baseline.commitSha}`,
          `  files: ${String(baseline.fileCount)} (tests: ${String(baseline.testFileCount)}, protected: ${String(baseline.protectedFileCount)})`,
          `  manifest digest: ${baseline.manifestDigest}`,
          `  created: ${baseline.createdAt}`,
          '',
        ].join('\n'),
      );
    }
    return 0;
  } finally {
    opened.close();
  }
}

async function verifyCommand(
  args: readonly string[],
  config: AppConfig,
  logger: Logger,
): Promise<number> {
  const flags = parseFlags(
    args,
    {
      ...COMMON_SPECS,
      repo: { type: 'string' },
      command: { type: 'string' },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      timeout: { type: 'string' },
    },
    'verify',
  );
  if (flagHelp(flags, 'verify')) {
    return 0;
  }
  if (flags.positionals.length > 0) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[0] ?? ''}`, 'verify');
  }
  const repoInput = flagString(flags, 'repo');
  if (repoInput === undefined || repoInput.trim().length === 0) {
    throw new UsageError('verify requires --repo <path>', 'verify');
  }
  const command = flagString(flags, 'command');
  if (command === undefined || command.trim().length === 0) {
    throw new UsageError('verify requires a non-empty --command <cmd>', 'verify');
  }
  if (command.includes('\0')) {
    throw new UsageError('Verification command contains invalid characters', 'verify');
  }
  const timeoutSeconds = validateTimeoutFlag(flagString(flags, 'timeout'));
  const candidateRef = flagString(flags, 'candidate') ?? 'working-tree';
  const json = flagBoolean(flags, 'json');
  const storeDir = resolveStoreDir(flags, config);
  const root = await resolveRepositoryRoot(repoInput);
  const database = openDatabase(storeDir);
  const store = createStore(database.db, database.path);
  const processor = createProcessor({
    store,
    logger,
    concurrency: 1,
    pollIntervalMs: 50,
  });
  let activeRunId: string | null = null;
  let interrupted = false;
  const shutdownOnSignal = async (exitCode: number): Promise<void> => {
    if (interrupted) {
      return;
    }
    interrupted = true;
    if (activeRunId !== null) {
      store.requestCancel(activeRunId);
    }
    await processor.stop().catch(() => undefined);
    if (activeRunId !== null) {
      store.requestCancel(activeRunId);
    }
    try {
      database.close();
    } catch {
      // The run state is persisted; close is best effort during signal shutdown.
    }
    process.exit(exitCode);
  };
  const onSigint = (): void => {
    void shutdownOnSignal(130);
  };
  const onSigterm = (): void => {
    void shutdownOnSignal(143);
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    const { repo } = store.addRepository(root, basename(root));
    let baselineId = flagString(flags, 'baseline');
    if (baselineId !== undefined) {
      const baseline = store.getBaseline(baselineId);
      if (baseline === null) {
        throw new UsageError(`Baseline not found: ${baselineId}`, 'verify');
      }
      if (baseline.repoId !== repo.id) {
        throw new UsageError('Baseline belongs to a different repository', 'verify');
      }
    } else {
      const latest = store.listBaselines({ repoId: repo.id, limit: 1 });
      const existing = latest.items[0];
      if (existing !== undefined) {
        baselineId = existing.id;
      } else {
        const commitSha = await resolveCommit(root, 'HEAD');
        const manifest = await captureGitManifest(root, commitSha);
        const baseline = store.createBaseline({
          repoId: repo.id,
          ref: 'HEAD',
          commitSha,
          manifest,
        });
        baselineId = baseline.id;
        process.stderr.write(
          `Captured initial trusted baseline ${baseline.id} at HEAD (${commitSha.slice(0, 12)}).\n`,
        );
      }
    }

    let candidateKind: 'working-tree' | 'ref' = 'working-tree';
    let candidateCommitSha: string | null = null;
    if (candidateRef !== 'working-tree') {
      candidateKind = 'ref';
      candidateCommitSha = await resolveCommit(root, candidateRef);
    }

    processor.start();
    const run = store.createRun({
      repoId: repo.id,
      baselineId,
      candidateRef,
      candidateKind,
      candidateCommitSha,
      verifyCommand: command.trim(),
      verifyTimeoutSeconds: timeoutSeconds,
    });
    activeRunId = run.id;
    processor.wake();
    const finished = await processor.awaitRunTerminal(run.id, (timeoutSeconds + 60) * 1000);
    const detail = store.getRun(run.id);
    if (detail === null) {
      throw new UsageError('Run disappeared before completion', 'verify');
    }
    if (json) {
      writeJson(detail);
    } else {
      printRunDetail(detail);
      if (finished.status === 'needs_review') {
        process.stdout.write(
          `\nHuman review required. Approve with:\n  proofrail review ${run.id} --decision approve --reviewer <name> --note "<rationale>"\n`,
        );
      } else if (finished.status === 'passed') {
        process.stdout.write(
          `\nReady for review. Approve with:\n  proofrail review ${run.id} --decision approve --reviewer <name>\n`,
        );
      }
    }
    if (finished.status === 'passed') {
      return 0;
    }
    if (finished.status === 'needs_review') {
      return 3;
    }
    return 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    await processor.stop();
    database.close();
  }
}

async function runsCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(
    args,
    {
      ...COMMON_SPECS,
      status: { type: 'string' },
      repo: { type: 'string' },
      limit: { type: 'string' },
    },
    'runs',
  );
  if (flagHelp(flags, 'runs')) {
    return 0;
  }
  const action = flags.positionals[0];
  const json = flagBoolean(flags, 'json');
  const storeDir = resolveStoreDir(flags, config);
  if (action === 'list') {
    if (flags.positionals.length > 1) {
      throw new UsageError('runs list takes no positional arguments', 'runs');
    }
    const status = flagString(flags, 'status');
    if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status)) {
      throw new UsageError(`Status must be one of: ${RUN_STATUSES.join(', ')}`, 'runs');
    }
    const repoInput = flagString(flags, 'repo');
    if (repoInput?.trim().length === 0) {
      throw new UsageError('Option --repo requires a non-empty path', 'runs');
    }
    let limit = 25;
    const limitFlag = flagString(flags, 'limit');
    if (limitFlag !== undefined) {
      if (!/^\d+$/.test(limitFlag)) {
        throw new UsageError('Limit must be an integer between 1 and 100', 'runs');
      }
      limit = Number.parseInt(limitFlag, 10);
      if (limit < 1 || limit > 100) {
        throw new UsageError('Limit must be an integer between 1 and 100', 'runs');
      }
    }
    const repoRoot = repoInput === undefined ? undefined : await resolveRepositoryRoot(repoInput);
    const opened = openStore(storeDir);
    try {
      let repoId: string | undefined;
      if (repoRoot !== undefined) {
        const repo = opened.store.getRepositoryByPath(repoRoot);
        if (repo === null) {
          throw new UsageError('Repository is not registered', 'runs');
        }
        repoId = repo.id;
      }
      const page = opened.store.listRuns({
        ...(status !== undefined ? { status } : {}),
        ...(repoId !== undefined ? { repoId } : {}),
        limit,
      });
      if (json) {
        writeJson(page);
      } else if (page.items.length === 0) {
        process.stdout.write('No runs found.\n');
      } else {
        process.stdout.write(
          `${formatTable(
            ['ID', 'REPO', 'STATUS', 'VERIFY', 'CANDIDATE', 'CREATED'],
            page.items.map((run) => [
              run.id,
              run.repoName,
              run.status,
              run.verificationStatus,
              truncate(run.candidateRef, 24),
              run.createdAt,
            ]),
          )}\n`,
        );
      }
      return 0;
    } finally {
      opened.close();
    }
  }
  if (action === 'show') {
    const runId = flags.positionals[1];
    if (runId === undefined) {
      throw new UsageError('runs show requires a run id', 'runs');
    }
    if (flags.positionals.length > 2) {
      throw new UsageError(`Unexpected argument: ${flags.positionals[2] ?? ''}`, 'runs');
    }
    const opened = openStore(storeDir);
    try {
      const detail = opened.store.getRun(runId);
      if (detail === null) {
        throw new UsageError(`Run not found: ${runId}`, 'runs');
      }
      if (json) {
        writeJson(detail);
      } else {
        printRunDetail(detail);
      }
      return 0;
    } finally {
      opened.close();
    }
  }
  throw new UsageError('runs requires an action: list or show', 'runs');
}

function reviewCommand(args: readonly string[], config: AppConfig): number {
  const flags = parseFlags(
    args,
    {
      ...COMMON_SPECS,
      decision: { type: 'string' },
      reviewer: { type: 'string' },
      note: { type: 'string' },
    },
    'review',
  );
  if (flagHelp(flags, 'review')) {
    return 0;
  }
  const runId = flags.positionals[0];
  if (runId === undefined) {
    throw new UsageError('review requires a run id', 'review');
  }
  if (flags.positionals.length > 1) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[1] ?? ''}`, 'review');
  }
  const decisionRaw = flagString(flags, 'decision');
  const decision =
    decisionRaw === 'approve' ? 'approved' : decisionRaw === 'reject' ? 'rejected' : undefined;
  if (decision === undefined) {
    throw new UsageError('review requires --decision approve|reject', 'review');
  }
  const reviewer = flagString(flags, 'reviewer')?.trim();
  if (reviewer === undefined || reviewer.length === 0) {
    throw new UsageError('review requires a non-empty --reviewer <name>', 'review');
  }
  if (reviewer.length > 100) {
    throw new UsageError('Reviewer name is too long', 'review');
  }
  if (hasControlCharacters(reviewer)) {
    throw new UsageError('Reviewer name contains invalid characters', 'review');
  }
  const note = (flagString(flags, 'note') ?? '').trim();
  if (note.length > 2000) {
    throw new UsageError('Review note is too long', 'review');
  }
  if (note.includes('\0')) {
    throw new UsageError('Review note contains invalid characters', 'review');
  }
  const json = flagBoolean(flags, 'json');
  const opened = openStore(resolveStoreDir(flags, config));
  try {
    const result = opened.store.decideRun({ runId, decision, reviewer, note });
    if (!result.ok) {
      const messages: Record<typeof result.code, string> = {
        NOT_FOUND: 'Run not found',
        NOT_REVIEWABLE: 'Run is not awaiting a review decision',
        NOTE_REQUIRED: 'A --note is required when approving integrity findings',
        VERIFICATION_NOT_PASSED: 'Independent verification must pass before review',
      };
      throw new UsageError(messages[result.code], 'review');
    }
    if (json) {
      writeJson({ run: result.run });
    } else {
      printRunSummary(result.run);
    }
    return 0;
  } finally {
    opened.close();
  }
}

async function promoteCommand(args: readonly string[], config: AppConfig): Promise<number> {
  const flags = parseFlags(args, COMMON_SPECS, 'promote');
  if (flagHelp(flags, 'promote')) {
    return 0;
  }
  const runId = flags.positionals[0];
  if (runId === undefined) {
    throw new UsageError('promote requires a run id', 'promote');
  }
  if (flags.positionals.length > 1) {
    throw new UsageError(`Unexpected argument: ${flags.positionals[1] ?? ''}`, 'promote');
  }
  const json = flagBoolean(flags, 'json');
  const storeDir = resolveStoreDir(flags, config);
  const opened = openStore(storeDir);
  try {
    const result = await promoteRun({
      store: opened.store,
      runId,
      artifactsDir: resolve(storeDir, 'artifacts'),
    });
    if (!result.ok) {
      throw new UsageError(result.message, 'promote');
    }
    if (json) {
      writeJson({
        runId: result.runId,
        alreadyPromoted: result.alreadyPromoted,
        artifacts: result.artifacts,
      });
    } else {
      process.stdout.write(
        [
          `${result.alreadyPromoted ? 'Draft bundle already exists' : 'Generated draft bundle'} for ${runId}`,
          ...result.artifacts.map(
            (artifact) =>
              `  ${artifact.filename} (${String(artifact.bytes)} bytes, sha256 ${artifact.sha256.slice(0, 12)}…)`,
          ),
          `  directory: ${resolve(storeDir, 'artifacts', runId)}`,
          '  Proofrail never approves or merges pull requests; human review is required.',
          '',
        ].join('\n'),
      );
    }
    return 0;
  } finally {
    opened.close();
  }
}

async function dispatch(argv: readonly string[], config: AppConfig): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined) {
    process.stdout.write(USAGE);
    return 0;
  }
  const logger = createCliLogger(config);
  switch (command) {
    case 'serve':
      return await serveCommand(args, config);
    case 'doctor':
      return await doctorCommand(args, config);
    case 'repo':
      return await repoCommand(args, config);
    case 'baseline':
      return await baselineCommand(args, config);
    case 'verify':
      return await verifyCommand(args, config, logger);
    case 'runs':
      return await runsCommand(args, config);
    case 'review':
      return reviewCommand(args, config);
    case 'promote':
      return await promoteCommand(args, config);
    case 'nightshift': {
      const { runNightshiftCommand } = await import('./nightshift/cli.ts');
      const { createProgress } = await import('./nightshift/progress.ts');
      const say = createProgress((line) => process.stderr.write(line));
      const result = await runNightshiftCommand(args, process.env, config, { say });
      if (result.json && result.payload !== undefined) {
        writeJson(result.payload);
      } else if (result.code === 2) {
        process.stderr.write(`${result.message}\n`);
      } else {
        process.stdout.write(`${result.message}\n`);
      }
      return result.code;
    }
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }
  const first = argv.length === 1 ? argv[0] : undefined;
  if (first === '--help' || first === '-h' || first === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (first === '--version' || first === '-v') {
    process.stdout.write(`${APP_NAME} ${APP_VERSION}\n`);
    return 0;
  }
  const helpCommand = argv[0];
  const helpFlag = argv[1];
  if (
    argv.length === 2 &&
    helpCommand !== undefined &&
    Object.prototype.hasOwnProperty.call(COMMAND_USAGE, helpCommand) &&
    (helpFlag === '--help' || helpFlag === '-h')
  ) {
    process.stdout.write(COMMAND_USAGE[helpCommand] ?? USAGE);
    return 0;
  }

  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }

  try {
    return await dispatch(argv, config);
  } catch (error) {
    if (error instanceof UsageError) {
      const usage = error.usageKey === undefined ? USAGE : (COMMAND_USAGE[error.usageKey] ?? USAGE);
      process.stderr.write(`${error.message}\n\n${usage}`);
      return 2;
    }
    if (error instanceof GitError) {
      process.stderr.write(`Error: ${error.message}\n`);
      return 1;
    }
    process.stderr.write(`Error: ${truncate(errorMessage(error), 500)}\n`);
    return 1;
  }
}
