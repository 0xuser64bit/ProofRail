import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { functionModel } from '@future-agi/omega-core/testing';
import { createTestGitRepo } from '../../tests/helpers/git-repo.ts';
import { runGit } from '../domain/git.ts';
import { snapshotCandidate } from './candidate.ts';
import { loadNightshiftConfig, type NightshiftConfig } from './config.ts';
import { runGateForShift } from './gate-cli.ts';
import {
  runCandidateGate,
  type AnalyzedCandidate,
  type GateDependencies,
  type GateOutcome,
} from './gate.ts';
import { runNightshiftCommand as command } from './cli.ts';
import type { AppConfig } from '../config/env.ts';
import { withoutHandledIssues } from './handled.ts';
import { createShiftJournal } from './journal.ts';
import { createCandidateAnalyzer } from './sonar-analysis.ts';
import type { SonarSnapshot } from './types.ts';

const TOKEN = 'secret-token-value';
const issue = {
  key: 'new-1',
  rule: 'typescript:S2871',
  path: 'src/a.ts',
  message: 'Provide a compare function.',
  severity: 'CRITICAL',
  type: 'BUG',
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.proofrail-test-gate-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

function analysis(status: 'OK' | 'ERROR' | 'WARN' | 'NONE'): AnalyzedCandidate {
  return {
    pullRequest: 'pr',
    status,
    ceTaskId: 'task',
    analysisId: 'analysis',
    conditions: [{ metric: 'new_reliability_rating', status, actual: '4', threshold: '1' }],
    issues: status === 'OK' ? [] : [issue],
    openIssueCount: status === 'OK' ? 0 : 1,
    commit: 'c'.repeat(40),
    tree: 't'.repeat(40),
    changedFiles: ['src/a.ts'],
  };
}

function model(): ReturnType<typeof functionModel> {
  return functionModel({
    id: 'gate-model',
    respond: (request) =>
      request.agent.id === 'sonar-gate-analyst'
        ? JSON.stringify({ issueKey: 'new-1', summary: 'Add a comparator.', rationale: 'Small.' })
        : '# Gate note\n',
  });
}

async function gateDependencies(
  results: (AnalyzedCandidate | null | Error)[],
  calls: string[],
): Promise<GateDependencies> {
  return {
    model: model(),
    journal: await createShiftJournal({ runsDir: root, shiftId: 'shift_a_gate', mode: 'live' }),
    analyze: (round) => {
      calls.push(`analyze${round}`);
      const result = results[round - 1] ?? null;
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    repair: () => {
      calls.push('repair');
      return Promise.resolve({
        status: 'succeeded',
        exitCode: 0,
        timedOut: false,
        omegaSessionId: 'o',
        finalText: 'done',
        rawJson: '{}',
        stderr: '',
      });
    },
    verify: () => {
      calls.push('verify');
      return Promise.resolve({
        exitCode: 0,
        run: { id: 'run_2', status: 'passed', verificationStatus: 'passed' },
        stderr: '',
      });
    },
    input: {
      shiftId: 'shift_a',
      repository: root,
      verifyCommand: 'node --test',
      storeDir: join(root, 'store'),
      verificationTimeoutSeconds: 10,
      gateStartedAt: '2026-12-23T00:00:00.000Z',
    },
  };
}

describe('runCandidateGate', () => {
  it('clears a passing change and ignores a model that still asks for a rework', async () => {
    const calls: string[] = [];
    const outcome = await runCandidateGate(await gateDependencies([analysis('OK')], calls));
    expect(outcome).toMatchObject({ verdict: 'cleared', rounds: [{ round: 1, status: 'OK' }] });
    expect(outcome.rework).toBeUndefined();
    expect(calls).toEqual(['analyze1']);
    await expect(fs.readFile(outcome.reportPath, 'utf8')).resolves.toContain('Gate note');
  });

  it('hands a failing change back to Tirion and clears it after SonarQube passes', async () => {
    const calls: string[] = [];
    const outcome = await runCandidateGate(
      await gateDependencies([analysis('ERROR'), analysis('OK')], calls),
    );
    expect(calls).toEqual(['analyze1', 'repair', 'verify', 'analyze2']);
    expect(outcome).toMatchObject({
      verdict: 'cleared',
      rework: { issueKey: 'new-1', status: 'succeeded' },
      verificationRunId: 'run_2',
    });
    expect(outcome.rounds).toHaveLength(2);
  });

  it.each([
    ['still failing', [analysis('ERROR'), analysis('ERROR')], 'quality gate status is ERROR'],
    ['a round 2 error', [analysis('ERROR'), new Error('scanner down')], 'scanner down'],
    ['a rework that removed the change', [analysis('ERROR'), null], 'no change left'],
    ['a round 1 error', [new Error('SONAR_TOKEN is required')], 'SONAR_TOKEN is required'],
    ['no change', [null], 'no change left'],
  ])('holds %s', async (_name, results, reason) => {
    const outcome = await runCandidateGate(await gateDependencies(results, []));
    expect(outcome.verdict).toBe('held');
    expect(outcome.reason).toContain(reason);
  });

  it('holds a rework that fails verification without asking SonarQube again', async () => {
    const calls: string[] = [];
    const base = await gateDependencies([analysis('ERROR'), analysis('OK')], calls);
    const outcome = await runCandidateGate({
      ...base,
      verify: () =>
        Promise.resolve({
          exitCode: 1,
          run: { id: 'run_3', status: 'failed', verificationStatus: 'passed' },
          stderr: '',
        }),
    });
    expect(outcome).toMatchObject({ verdict: 'held' });
    expect(calls).toEqual(['analyze1', 'repair']);
  });

  it('keeps no verdict when interrupted, then resumes without analysing round 1 again', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const base = await gateDependencies([analysis('ERROR'), analysis('OK')], calls);
    await expect(
      runCandidateGate({
        ...base,
        signal: controller.signal,
        repair: () => {
          controller.abort();
          return Promise.reject(new Error('stopped'));
        },
      }),
    ).rejects.toThrow('Gate interrupted');
    await expect(fs.access(join(root, 'shift_a_gate', 'summary.json'))).rejects.toThrow();

    expect(await runCandidateGate(base)).toMatchObject({ verdict: 'cleared' });
    expect(calls).toEqual(['analyze1', 'repair', 'verify', 'analyze2']);
  });
});

describe('snapshotCandidate', () => {
  it('commits edits, additions and deletions without touching the source repository', async () => {
    const repo = createTestGitRepo();
    try {
      await fs.writeFile(join(repo.root, 'gone.txt'), 'x');
      await fs.writeFile(join(repo.root, 'kept.txt'), 'before');
      await fs.writeFile(join(repo.root, '.env.example'), 'NAME=');
      await runGit(repo.root, ['add', '--all']);
      await runGit(repo.root, ['commit', '-m', 'files']);
      const options = {
        repository: repo.root,
        targetDir: join(root, 'clone'),
        branch: 'nightshift/shift_a',
      };
      expect(await snapshotCandidate(options)).toBeNull();

      await fs.rm(join(repo.root, 'gone.txt'));
      await fs.writeFile(join(repo.root, 'kept.txt'), 'after');
      await fs.writeFile(join(repo.root, 'new.txt'), 'new');
      const state = async (): Promise<string> =>
        (await runGit(repo.root, ['status', '--porcelain', '--branch'])).stdout.toString('utf8');
      const before = await state();
      const snapshot = await snapshotCandidate(options);
      expect([...(snapshot?.changedFiles ?? [])].sort((a, b) => a.localeCompare(b))).toEqual([
        'gone.txt',
        'kept.txt',
        'new.txt',
      ]);
      expect(await state()).toBe(before);

      await runGit(repo.root, ['checkout', '--detach']);
      await expect(snapshotCandidate(options)).rejects.toThrow('detached HEAD');
    } finally {
      repo.cleanup();
    }
  });
});

const SCANNER = `
import { mkdirSync, writeFileSync } from 'node:fs';
const dir = process.argv.find((a) => a.startsWith('-Dsonar.working.directory=')).split('=')[1];
if (process.argv.includes('--fail')) { console.error('bad ' + process.env.SONAR_TOKEN); process.exit(2); }
if (process.argv.includes('--hang')) { setInterval(() => {}, 1000); } else {
mkdirSync(dir, { recursive: true });
writeFileSync(dir + '/report-task.txt', process.argv.includes('--no-task') ? 'x=1' : 'ceTaskId=task-1\\n'); }
`;

function sonarFetch(gate: string, tasks: string[] = ['PENDING', 'SUCCESS']): typeof fetch {
  const queue = [...tasks];
  return (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('api/ce/task')) {
      return Promise.resolve(
        Response.json({ task: { id: 'task-1', status: queue.shift() ?? 'PENDING' } }),
      );
    }
    if (url.includes('project_status')) {
      return Promise.resolve(
        Response.json({
          projectStatus: {
            status: gate,
            conditions: [{ metricKey: 'm', status: gate, actualValue: '4', errorThreshold: '1' }],
          },
        }),
      );
    }
    const issues =
      gate === 'OK' ? [] : [{ ...issue, component: `p:${issue.path}`, line: 2, effort: '5min' }];
    return Promise.resolve(Response.json({ issues, total: issues.length }));
  };
}

describe('createCandidateAnalyzer', () => {
  async function analyze(
    flags: string[],
    fetchImpl: typeof fetch,
    extra: { command?: string; timeoutSeconds?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const script = join(root, 'scanner.mjs');
    await fs.writeFile(script, SCANNER);
    const analyzer = createCandidateAnalyzer(
      {
        hostUrl: 'https://sonar.example',
        projectKey: 'p',
        token: TOKEN,
        scannerCommand: extra.command ?? process.execPath,
        scannerArgs: [script, ...flags],
        timeoutSeconds: extra.timeoutSeconds ?? 10,
      },
      { fetchImpl, sleep: () => Promise.resolve() },
    );
    return analyzer.analyze({
      directory: root,
      workDir: join(root, 'work'),
      pullRequest: 'pr',
      branch: 'b',
      baseBranch: 'main',
      ...(extra.signal !== undefined ? { signal: extra.signal } : {}),
    });
  }

  it('waits for processing and returns the gate with actionable issues', async () => {
    expect(await analyze([], sonarFetch('ERROR'))).toMatchObject({
      status: 'ERROR',
      ceTaskId: 'task-1',
      openIssueCount: 1,
      issues: [{ key: 'new-1', path: 'src/a.ts', line: 2 }],
      conditions: [{ metric: 'm', actual: '4', threshold: '1' }],
    });
  });

  it('fails closed on scanner and server problems without leaking the token', async () => {
    const failure = await analyze(['--fail'], sonarFetch('OK')).catch(String);
    expect(failure).toContain('Scanner exited with code 2');
    expect(failure).not.toContain(TOKEN);
    await expect(analyze(['--no-task'], sonarFetch('OK'))).rejects.toThrow('ceTaskId');
    await expect(analyze([], sonarFetch('OK', ['FAILED']))).rejects.toThrow('task failed');
    await expect(analyze([], sonarFetch('MAYBE'))).rejects.toThrow('gate response invalid');
    await expect(
      analyze([], () => Promise.resolve(new Response('no', { status: 500 }))),
    ).rejects.toThrow('(500)');
    await expect(analyze([], () => Promise.reject(new Error('offline')))).rejects.toThrow(
      'request failed',
    );
  });

  it('never hangs on a missing scanner, a stuck scanner, or an abort', async () => {
    await expect(analyze([], sonarFetch('OK'), { command: join(root, 'missing') })).rejects.toThrow(
      'could not be started',
    );
    await expect(analyze(['--hang'], sonarFetch('OK'), { timeoutSeconds: 1 })).rejects.toThrow(
      'SIGKILL',
    );
    await expect(
      analyze(['--hang'], sonarFetch('OK'), { signal: AbortSignal.timeout(300) }),
    ).rejects.toThrow('aborted');
  });
});

describe('runGateForShift', () => {
  async function setup(): Promise<{
    config: NightshiftConfig;
    repo: ReturnType<typeof createTestGitRepo>;
  }> {
    const repo = createTestGitRepo();
    await fs.writeFile(join(repo.root, 'base.txt'), 'base');
    await runGit(repo.root, ['add', '--all']);
    await runGit(repo.root, ['commit', '-m', 'base']);
    await fs.writeFile(join(repo.root, 'fix.txt'), 'candidate');
    await fs.mkdir(join(root, 'shift_a'));
    await fs.writeFile(
      join(root, 'shift_a', 'summary.json'),
      JSON.stringify({ shiftId: 'shift_a', status: 'completed' }),
    );
    const script = join(root, 'scanner.mjs');
    await fs.writeFile(script, SCANNER);
    const config = loadNightshiftConfig(
      {
        OMEGA_MODEL: 'claude-code:sonnet',
        SONAR_PROJECT_KEY: 'p',
        PROOFRAIL_SONAR_SCANNER_BIN: process.execPath,
        PROOFRAIL_SONAR_SCANNER_ARGS: script,
      },
      { repository: repo.root, verifyCommand: 'node --test', runsDir: root, storeDir: root },
    );
    return { config, repo };
  }

  it('holds without a token, then clears the same shift once a token exists', async () => {
    const { config, repo } = await setup();
    try {
      const noToken = await runGateForShift(config, 'shift_a', undefined, { model: model() });
      expect(noToken).toMatchObject({ verdict: 'held', rounds: [] });
      expect(noToken.reason).toContain('SONAR_TOKEN is required');

      vi.stubGlobal('fetch', sonarFetch('OK', ['SUCCESS']));
      const withToken = { ...config, sonar: { ...config.sonar, token: TOKEN } };
      const cleared = await runGateForShift(withToken, 'shift_a', undefined, { model: model() });
      expect(cleared.reason).toBe('SonarQube passed this change');
      expect(cleared).toMatchObject({
        verdict: 'cleared',
        rounds: [{ changedFiles: ['fix.txt'] }],
      });
      // A recorded verdict is returned as is, without another analysis.
      vi.unstubAllGlobals();
      expect(await runGateForShift(withToken, 'shift_a')).toEqual(cleared);
      const leftovers = await fs.readdir(tmpdir());
      expect(leftovers.filter((name) => name.startsWith('proofrail-gate-'))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  it('refuses unsafe ids and shifts that did not complete', async () => {
    const { config, repo } = await setup();
    try {
      await expect(runGateForShift(config, '../shift_a')).rejects.toThrow('Invalid shift id');
      await expect(runGateForShift(config, 'shift_none')).rejects.toThrow('not found');
      await fs.writeFile(
        join(root, 'shift_a', 'summary.json'),
        JSON.stringify({ shiftId: 'shift_a', status: 'failed' }),
      );
      await expect(runGateForShift(config, 'shift_a')).rejects.toThrow('has not completed');
    } finally {
      repo.cleanup();
    }
  });
});

describe('withoutHandledIssues', () => {
  it('skips issues with a finished fix or two failures and keeps the rest', async () => {
    const write = async (id: string, body: string): Promise<void> => {
      await fs.mkdir(join(root, id));
      await fs.writeFile(join(root, id, 'summary.json'), body);
    };
    const summary = (status: string, issueKey: string): string =>
      JSON.stringify({ status, workOrder: { issueKey } });
    await write('shift_1', summary('completed', 'done'));
    await write('shift_2', summary('failed', 'twice'));
    await write('shift_3', summary('failed', 'twice'));
    await write('shift_4', summary('failed', 'once'));
    await write('shift_5', 'not json');
    await write('shift_6', '{"status":"no_action"}');
    await fs.mkdir(join(root, 'shift_7'));
    const snapshot: SonarSnapshot = {
      projectKey: 'p',
      fetchedAt: 'now',
      issues: ['done', 'twice', 'once', 'new'].map((key) => ({ ...issue, key })),
      qualityGate: { status: 'OK', conditions: [] },
    };
    const client = { getSnapshot: () => Promise.resolve(snapshot) };
    const kept = await withoutHandledIssues(client, root).getSnapshot();
    expect(kept.issues.map((item) => item.key)).toEqual(['once', 'new']);
    const all = await withoutHandledIssues(client, join(root, 'missing')).getSnapshot();
    expect(all.issues).toHaveLength(4);
  });
});

describe('gate and start commands', () => {
  const outcome = (verdict: 'cleared' | 'held'): GateOutcome => ({
    schema: 'proofrail.gate.v1',
    shiftId: 'shift_a',
    verdict,
    reason: 'because',
    startedAt: 'a',
    finishedAt: 'b',
    rounds: [],
    reportPath: 'report.md',
  });
  const env = { OMEGA_MODEL: 'claude-code:sonnet', SONAR_PROJECT_KEY: 'p' };
  const app = (): AppConfig => ({
    environment: 'test',
    logLevel: 'silent',
    storeDir: root,
    host: '127.0.0.1',
    port: 4319,
  });

  it('maps the verdict to an exit code and requires a shift', async () => {
    const run = (verdict: 'cleared' | 'held', extra: string[]): ReturnType<typeof command> =>
      command(['gate', '--repo', root, '--command', 'x', '--runs', root, ...extra], env, app(), {
        runGate: () => Promise.resolve(outcome(verdict)),
      });
    expect((await run('cleared', ['--shift', 'shift_a'])).code).toBe(0);
    expect(await run('held', ['--shift', 'shift_a'])).toMatchObject({
      code: 3,
      message: 'Gate held: because\nReport: report.md',
    });
    expect((await run('held', [])).code).toBe(2);
  });

  it.each([
    ['cleared', (): Promise<GateOutcome> => Promise.resolve(outcome('cleared')), 'because'],
    ['held', (): Promise<GateOutcome> => Promise.reject(new Error('scanner gone')), 'scanner gone'],
  ])('start gates a completed shift and records %s', async (verdict, runGate, reason) => {
    const repo = createTestGitRepo();
    const said: string[] = [];
    try {
      await command(
        ['start', '--repo', repo.root, '--command', 'x', '--runs', root, '--interval', '60'],
        env,
        app(),
        {
          say: (line) => said.push(line),
          runGate,
          runLive: (_config, shiftId) => {
            setTimeout(() => process.emit('SIGINT'), 20);
            return Promise.resolve({
              schema: 'proofrail.nightshift.v1',
              shiftId,
              mode: 'live',
              status: 'completed',
              startedAt: 'a',
              finishedAt: 'b',
              reportPath: 'r',
            });
          },
        },
      );
      const events = (await fs.readFile(join(root, 'watch.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.find((event) => event['event'] === 'watch.gate')).toMatchObject({
        verdict,
        reason,
      });
      expect(events.some((event) => event['event'] === 'watch.shift_finished')).toBe(true);
      expect(said[0]).toBe('Night shift started. Press Ctrl-C to stop');
      expect(said).toContain('The fix is ready for the SonarQube gate');
      expect(
        said.some((line) => line.startsWith(verdict === 'cleared' ? 'Cleared.' : 'Held back:')),
      ).toBe(true);
      expect(said.some((line) => line.startsWith('Morning report: '))).toBe(true);
    } finally {
      repo.cleanup();
    }
  });
});
