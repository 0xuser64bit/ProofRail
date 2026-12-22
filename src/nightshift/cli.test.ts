import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { functionModel } from '@future-agi/omega-core/testing';
import type { AppConfig } from '../config/env.ts';
import { createTestGitRepo } from '../../tests/helpers/git-repo.ts';
import { parseNightshiftArgs, runLiveShift, runNightshiftCommand } from './cli.ts';
import { loadNightshiftConfig } from './config.ts';
import type { CrashRecoveryDemoResult } from './demo.ts';
import type { NightshiftOutcome, SonarSnapshot } from './types.ts';

const snapshot: SonarSnapshot = {
  projectKey: 'project',
  fetchedAt: '2026-12-22T00:00:00.000Z',
  issues: [
    {
      key: 'issue-1',
      rule: 'typescript:S1234',
      path: 'src/example.ts',
      message: 'Remove the unused variable.',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
    },
  ],
  qualityGate: { status: 'OK', analysisId: 'analysis-1', conditions: [] },
};

function baseConfig(storeDir: string): AppConfig {
  return {
    environment: 'test',
    logLevel: 'silent',
    storeDir,
    host: '127.0.0.1',
    port: 4319,
  };
}

function liveEnvironment(runsDir: string): NodeJS.ProcessEnv {
  return {
    OMEGA_MODEL: 'claude-code:sonnet',
    SONAR_PROJECT_KEY: 'project',
    PROOFRAIL_RUNS_DIR: runsDir,
  };
}

function fakeModel(): ReturnType<typeof functionModel> {
  return functionModel({
    id: 'test-model',
    respond: (request) => {
      if (request.agent.id === 'sonar-triage-planner') {
        return JSON.stringify({
          issueKey: 'issue-1',
          summary: 'Remove the unused variable.',
          rationale: 'Small source-only cleanup.',
        });
      }
      return '# Morning report\n\n- Verification needs review.\n';
    },
  });
}

function fakeOutcome(
  shiftId: string,
  status: NightshiftOutcome['status'] = 'completed',
): NightshiftOutcome {
  return {
    schema: 'proofrail.nightshift.v1',
    shiftId,
    mode: 'live',
    status,
    startedAt: '2026-12-22T00:00:00.000Z',
    finishedAt: '2026-12-22T00:00:01.000Z',
    reportPath: `runs/${shiftId}/morning-report.md`,
  };
}

function fakeDemo(shiftId: string): CrashRecoveryDemoResult {
  return {
    crash: { code: null, signal: 'SIGKILL' as const },
    resumedFrom: {
      id: 'checkpoint-1',
      phase: 'after_superstep' as const,
      superstep: 3,
      createdAt: '2026-12-22T00:00:00.000Z',
      completedNodeIds: ['input', 'fetch_sonar', 'triage'],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: ['tirion_repair'],
      state: {},
    },
    outcome: { ...fakeOutcome(shiftId, 'completed'), mode: 'demo' as const },
    counts: { fetch: 1, triage: 1, repair: 2, verify: 1, report: 1 },
  };
}

describe('parseNightshiftArgs', () => {
  it('preserves every equals sign in an inline option value', () => {
    const parsed = parseNightshiftArgs(['--command=FOO=bar pnpm test', '--repo=/tmp/a=b']);
    expect(parsed.values.get('command')).toBe('FOO=bar pnpm test');
    expect(parsed.values.get('repo')).toBe('/tmp/a=b');
  });

  it('parses boolean flags, separate values, and help', () => {
    const parsed = parseNightshiftArgs(['--json', '--repo', '/repo', '--help']);
    expect(parsed.json).toBe(true);
    expect(parsed.values.get('repo')).toBe('/repo');
    expect(parsed.values.has('help')).toBe(true);
  });
});

describe('runNightshiftCommand', () => {
  it('returns usage for help, unknown actions, and malformed options', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-cli-unit-'));
    const base = baseConfig(root);
    try {
      const help = await runNightshiftCommand(['--help'], {}, base);
      expect(help.code).toBe(0);
      expect(help.message).toContain('nightshift');

      const unknown = await runNightshiftCommand(['nope'], {}, base);
      expect(unknown.code).toBe(2);

      const badArg = await runNightshiftCommand(['run', 'stray'], {}, base);
      expect(badArg.code).toBe(2);

      const badOption = await runNightshiftCommand(['run', '--bogus'], {}, base);
      expect(badOption.code).toBe(2);

      const missing = await runNightshiftCommand(['run', '--repo'], {}, base);
      expect(missing.code).toBe(2);

      const demoLive = await runNightshiftCommand(['demo', '--repo', '/repo'], {}, base);
      expect(demoLive.code).toBe(2);

      const missingLive = await runNightshiftCommand(['run'], {}, base);
      expect(missingLive.code).toBe(2);
      expect(missingLive.message).toContain('Live run requires --repo');

      const badInterval = await runNightshiftCommand(
        ['watch', '--repo', '/repo', '--command', 'true', '--interval', 'abc'],
        {},
        base,
      );
      expect(badInterval.code).toBe(2);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('runs demo, run, and watch branches through injected live handlers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-cli-unit-'));
    const base = baseConfig(root);
    const repository = createTestGitRepo();
    try {
      const demo = await runNightshiftCommand(
        ['demo', '--dir', root, '--shift-id', 'shift_demo_unit', '--json'],
        {},
        base,
        { runDemo: () => Promise.resolve(fakeDemo('shift_demo_unit')) },
      );
      expect(demo.code).toBe(0);
      expect(demo.payload).toMatchObject({ counts: { repair: 2 } });

      const liveArgs = [
        'run',
        '--repo',
        repository.root,
        '--command',
        'node --version',
        '--runs',
        root,
        '--store',
        join(root, 'store'),
        '--resume',
        'shift_resume',
        '--json',
      ];
      const run = await runNightshiftCommand(liveArgs, liveEnvironment(root), base, {
        runLive: (_config, shiftId) => Promise.resolve(fakeOutcome(shiftId)),
      });
      expect(run.code).toBe(0);
      expect(run.payload).toMatchObject({ shiftId: 'shift_resume', status: 'completed' });

      const failed = await runNightshiftCommand(liveArgs, liveEnvironment(root), base, {
        runLive: (_config, shiftId) => Promise.resolve(fakeOutcome(shiftId, 'failed')),
      });
      expect(failed.code).toBe(1);

      const watch = await runNightshiftCommand(
        [
          'watch',
          '--repo',
          repository.root,
          '--command',
          'node --version',
          '--runs',
          root,
          '--store',
          join(root, 'store'),
          '--interval',
          '60',
          '--json',
        ],
        liveEnvironment(root),
        base,
        {
          runLive: (_config, shiftId) => {
            process.emit('SIGINT');
            return Promise.resolve(fakeOutcome(shiftId));
          },
        },
      );
      expect(watch.code).toBe(0);
      expect(watch.payload).toMatchObject({ status: 'stopped' });
      expect(await fs.readFile(join(root, 'watch.jsonl'), 'utf8')).toContain('watch.stopped');
    } finally {
      repository.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('runs the live wiring with injected model, Sonar, repair, and verification dependencies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-live-unit-'));
    const repository = createTestGitRepo();
    try {
      const config = loadNightshiftConfig(
        {
          OMEGA_MODEL: 'claude-code:sonnet',
          SONAR_PROJECT_KEY: 'project',
          PROOFRAIL_RUNS_DIR: root,
        },
        {
          repository: repository.root,
          verifyCommand: 'node --version',
          storeDir: join(root, 'store'),
        },
      );
      const outcome = await runLiveShift(config, 'shift_live_unit', undefined, {
        model: fakeModel(),
        sonar: { getSnapshot: () => Promise.resolve(snapshot) },
        repair: () =>
          Promise.resolve({
            status: 'succeeded',
            exitCode: 0,
            timedOut: false,
            omegaSessionId: 'omega-unit',
            tirionSessionId: 'tirion-unit',
            finalText: 'Unit repair',
            rawJson: '{}',
            stderr: '',
          }),
        verify: () =>
          Promise.resolve({
            exitCode: 3,
            run: {
              id: 'run_unit1234567890abcdef',
              status: 'needs_review',
              verificationStatus: 'passed',
            },
            stderr: '',
          }),
      });
      expect(outcome).toMatchObject({
        shiftId: 'shift_live_unit',
        mode: 'live',
        status: 'completed',
        verificationStatus: 'needs_review',
      });
      expect(await fs.readFile(outcome.reportPath, 'utf8')).toContain('Verification needs review');
    } finally {
      repository.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
