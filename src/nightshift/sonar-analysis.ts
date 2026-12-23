import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { sanitizeOutput } from '../verification/runner.ts';
import {
  isActionable,
  issuePath,
  issuesResponseSchema,
  qualityGateSchema,
  readJson,
} from './sonar.ts';
import type { SonarIssue } from './types.ts';

const MAX_SCANNER_BYTES = 2 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const ENV_ALLOWLIST = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG'] as const;

const ceTaskSchema = z.object({
  task: z.object({
    id: z.string(),
    status: z.enum(['SUCCESS', 'FAILED', 'CANCELED', 'PENDING', 'IN_PROGRESS']),
    analysisId: z.string().optional(),
  }),
});

const issuesWithTotalSchema = issuesResponseSchema.extend({
  total: z.number().int().nonnegative().optional(),
});

export interface GateCondition {
  readonly metric: string;
  readonly status: string;
  readonly actual?: string | undefined;
  readonly threshold?: string | undefined;
}

export interface CandidateAnalysis {
  readonly pullRequest: string;
  readonly status: 'OK' | 'ERROR' | 'WARN' | 'NONE';
  readonly ceTaskId: string;
  readonly analysisId?: string;
  readonly conditions: readonly GateCondition[];
  readonly issues: readonly SonarIssue[];
  readonly openIssueCount: number;
}

export interface CandidateAnalyzerConfig {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly token?: string;
  readonly scannerCommand: string;
  readonly scannerArgs: readonly string[];
  readonly timeoutSeconds: number;
  readonly pollIntervalMs?: number;
}

export interface AnalyzerDeps {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface CandidateAnalyzeOptions {
  readonly directory: string;
  readonly workDir: string;
  readonly pullRequest: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly signal?: AbortSignal;
}

function redactToken(text: string, token: string): string {
  if (token.length === 0) {
    return text;
  }
  return text.replaceAll(token, '[REDACTED]');
}

function pickEnv(keys: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

async function readCeTaskId(workDir: string): Promise<string> {
  const content = await fs.readFile(join(workDir, 'report-task.txt'), 'utf8');
  const line = content.split('\n').find((l) => l.startsWith('ceTaskId='));
  if (line === undefined) {
    throw new Error('report-task.txt does not contain ceTaskId');
  }
  return line.slice('ceTaskId='.length).trim();
}

async function runScanner(
  config: CandidateAnalyzerConfig,
  token: string,
  options: CandidateAnalyzeOptions,
): Promise<void> {
  const args = [
    ...config.scannerArgs,
    `-Dsonar.projectKey=${config.projectKey}`,
    `-Dsonar.pullrequest.key=${options.pullRequest}`,
    `-Dsonar.pullrequest.branch=${options.branch}`,
    `-Dsonar.pullrequest.base=${options.baseBranch}`,
    `-Dsonar.working.directory=${options.workDir}`,
  ];
  const env = {
    ...pickEnv(ENV_ALLOWLIST),
    SONAR_TOKEN: token,
    SONAR_HOST_URL: config.hostUrl,
  };
  const child = spawn(config.scannerCommand, args, {
    cwd: options.directory,
    shell: false,
    // Own process group, so a timeout also stops what npx started.
    detached: true,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let outputBytes = 0;
  let combined = '';
  let killed = false;

  const kill = (): void => {
    if (killed || child.pid === undefined) {
      return;
    }
    killed = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };

  const collect = (chunk: Buffer): void => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_SCANNER_BYTES) {
      kill();
      return;
    }
    combined += chunk.toString('utf8');
  };

  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  options.signal?.addEventListener('abort', kill, { once: true });
  const timeout = setTimeout(kill, config.timeoutSeconds * 1000);

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', () => {
        reject(new Error('SonarQube scanner could not be started'));
      });
      child.once('close', (code, sig) => {
        resolve({ code, signal: sig });
      });
    },
  ).finally(() => {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', kill);
  });

  if (options.signal?.aborted === true) {
    throw new Error('Scanner aborted');
  }
  if (exit.code !== 0) {
    const detail = sanitizeOutput(redactToken(combined, token)).trim().slice(0, 2000);
    throw new Error(
      `Scanner exited with code ${String(exit.code ?? exit.signal ?? 'unknown')}: ${detail}`,
    );
  }
}

async function pollCeTask(
  taskId: string,
  deadline: number,
  token: string,
  hostUrl: string,
  pollIntervalMs: number,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const auth = `Basic ${Buffer.from(`${token}:`).toString('base64')}`;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) {
      throw new Error('Analysis aborted');
    }
    const url = new URL(`api/ce/task?id=${encodeURIComponent(taskId)}`, `${hostUrl}/`);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: 'application/json', Authorization: auth },
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error('SonarQube CE task request failed');
    }
    if (!response.ok) {
      throw new Error(`SonarQube CE task request failed (${String(response.status)})`);
    }
    const raw = await readJson(response, 'CE task');
    const result = ceTaskSchema.safeParse(raw);
    if (!result.success) {
      throw new Error('SonarQube CE task response invalid');
    }
    const { status, analysisId } = result.data.task;
    if (status === 'SUCCESS') {
      return analysisId;
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new Error(`SonarQube CE task ${status.toLowerCase()}`);
    }
    await sleep(pollIntervalMs);
  }
  throw new Error('SonarQube CE task timed out');
}

async function fetchGateAndIssues(
  config: CandidateAnalyzerConfig,
  token: string,
  pullRequest: string,
  fetchImpl: typeof fetch,
): Promise<{ gateRaw: unknown; issuesRaw: unknown }> {
  const auth = `Basic ${Buffer.from(`${token}:`).toString('base64')}`;
  const request = async (path: string, label: string): Promise<unknown> => {
    const url = new URL(path, `${config.hostUrl}/`);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: 'application/json', Authorization: auth },
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(`SonarQube ${label} request failed`);
    }
    if (!response.ok) {
      throw new Error(`SonarQube ${label} request failed (${String(response.status)})`);
    }
    return readJson(response, label);
  };
  const gateQuery = new URLSearchParams({
    projectKey: config.projectKey,
    pullRequest,
  });
  const issueQuery = new URLSearchParams({
    componentKeys: config.projectKey,
    pullRequest,
    resolved: 'false',
    ps: '50',
  });
  const [gateRaw, issuesRaw] = await Promise.all([
    request(`api/qualitygates/project_status?${gateQuery.toString()}`, 'quality gate'),
    request(`api/issues/search?${issueQuery.toString()}`, 'issues'),
  ]);
  return { gateRaw, issuesRaw };
}

export function createCandidateAnalyzer(
  config: CandidateAnalyzerConfig,
  deps: AnalyzerDeps = {},
): { analyze(options: CandidateAnalyzeOptions): Promise<CandidateAnalysis> } {
  if (config.token === undefined) {
    throw new Error('SONAR_TOKEN is required to analyse a candidate');
  }
  const token = config.token;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  return {
    async analyze(options: CandidateAnalyzeOptions): Promise<CandidateAnalysis> {
      const deadline = Date.now() + config.timeoutSeconds * 1000;
      await fs.mkdir(options.workDir, { recursive: true });
      await runScanner(config, token, options);
      const ceTaskId = await readCeTaskId(options.workDir);
      const analysisId = await pollCeTask(
        ceTaskId,
        deadline,
        token,
        config.hostUrl,
        pollIntervalMs,
        fetchImpl,
        sleep,
        options.signal,
      );
      const { gateRaw, issuesRaw } = await fetchGateAndIssues(
        config,
        token,
        options.pullRequest,
        fetchImpl,
      );

      const gateResult = qualityGateSchema.safeParse(gateRaw);
      if (!gateResult.success) {
        throw new Error('SonarQube quality gate response invalid');
      }
      const issuesResult = issuesWithTotalSchema.safeParse(issuesRaw);
      if (!issuesResult.success) {
        throw new Error('SonarQube issues response invalid');
      }

      const issues = issuesResult.data.issues
        .map((item) => ({
          key: item.key,
          rule: item.rule,
          path: issuePath(item.component),
          message: item.message,
          severity: item.severity,
          type: item.type,
          ...(item.line !== undefined ? { line: item.line } : {}),
          ...(item.effort !== undefined ? { effort: item.effort } : {}),
        }))
        .filter(isActionable);

      const { status, conditions } = gateResult.data.projectStatus;

      return {
        pullRequest: options.pullRequest,
        status,
        ceTaskId,
        ...(analysisId !== undefined ? { analysisId } : {}),
        conditions: conditions.map((c) => ({
          metric: c.metricKey,
          status: c.status,
          ...(c.actualValue !== undefined ? { actual: c.actualValue } : {}),
          ...(c.errorThreshold !== undefined ? { threshold: c.errorThreshold } : {}),
        })),
        issues,
        openIssueCount: issuesResult.data.total ?? issuesResult.data.issues.length,
      };
    },
  };
}
