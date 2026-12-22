import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import { createShiftJournal } from './journal.ts';
import { runNightshift, type NightshiftDependencies } from './workflow.ts';
import type { NightshiftOutcome, SonarSnapshot } from './types.ts';

const effectSchema = z.object({
  effect: z.enum(['fetch', 'triage', 'repair', 'verify', 'report']),
});
type Effect = z.infer<typeof effectSchema>['effect'];

export interface CrashRecoveryDemoResult {
  readonly crash: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  readonly resumedFrom: AgentWorkflowCheckpoint;
  readonly outcome: NightshiftOutcome;
  readonly counts: Record<Effect, number>;
}

async function appendEffect(root: string, effect: Effect): Promise<void> {
  await fs.appendFile(
    join(root, 'effects.jsonl'),
    `${JSON.stringify({ timestamp: new Date().toISOString(), effect })}\n`,
  );
}

async function readEffects(root: string): Promise<Effect[]> {
  const raw = await fs.readFile(join(root, 'effects.jsonl'), 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => effectSchema.parse(JSON.parse(line) as unknown).effect);
}

function demoSnapshot(): SonarSnapshot {
  return {
    projectKey: 'demo-project',
    fetchedAt: new Date().toISOString(),
    issues: [
      {
        key: 'demo-issue-1',
        rule: 'typescript:DEMO',
        path: 'src/example.ts',
        message: 'Demonstration issue; no real repository is changed.',
        severity: 'MINOR',
        type: 'CODE_SMELL',
      },
    ],
    qualityGate: { status: 'OK', analysisId: 'demo-analysis', conditions: [] },
  };
}

function demoDependencies(
  root: string,
  journal: Awaited<ReturnType<typeof createShiftJournal>>,
  hangDuringRepair: boolean,
): NightshiftDependencies {
  const stateDir = journal.directory;
  return {
    journal,
    model: functionModel({
      id: 'proofrail-demo-model',
      respond: async (request) => {
        if (request.agent.id === 'sonar-triage-planner') {
          await appendEffect(stateDir, 'triage');
          return JSON.stringify({
            issueKey: 'demo-issue-1',
            summary: 'Demonstrate a constrained source-only repair.',
            rationale: 'Keyless deterministic pull-the-plug evidence.',
          });
        }
        await appendEffect(stateDir, 'report');
        return [
          '# Proofrail DEMO morning report',
          '',
          '**DEMO ONLY — this is not six-hour unattended-run evidence.**',
          '',
          '- The child process was killed during the Tirion worker boundary.',
          '- Completed SonarQube fetch and triage steps were not repeated.',
          '- Demo Proofrail run `run_demo1234567890abcdef` passed verification and awaits a human.',
          '- No real repository, external service, pull request, or merge was touched.',
        ].join('\n');
      },
    }),
    sonar: {
      getSnapshot: async () => {
        await appendEffect(stateDir, 'fetch');
        return demoSnapshot();
      },
    },
    repair: async () => {
      await appendEffect(stateDir, 'repair');
      if (hangDuringRepair) {
        await fs.writeFile(join(stateDir, 'worker-started'), new Date().toISOString());
        await new Promise<never>(() => {
          setInterval(() => undefined, 1000);
        });
      }
      return {
        status: 'succeeded',
        exitCode: 0,
        timedOut: false,
        omegaSessionId: 'demo-omega-session',
        tirionSessionId: 'demo-tirion-session',
        finalText: 'Demo repair completed after resume.',
        rawJson: '{"final_text":"Demo repair completed after resume."}',
        stderr: '',
      };
    },
    verify: async () => {
      await appendEffect(stateDir, 'verify');
      return {
        exitCode: 0,
        run: {
          id: 'run_demo1234567890abcdef',
          status: 'passed',
          verificationStatus: 'passed',
        },
        stderr: '',
      };
    },
    input: {
      repository: root,
      verifyCommand: 'demo-only',
      storeDir: join(root, 'store'),
      verificationTimeoutSeconds: 120,
      startedAt: new Date().toISOString(),
    },
  };
}

async function runDemoChild(root: string, shiftId: string): Promise<void> {
  const journal = await createShiftJournal({ runsDir: root, shiftId, mode: 'demo' });
  await runNightshift(demoDependencies(root, journal, true));
}

export async function runCrashRecoveryDemo(options: {
  readonly runsDir: string;
  readonly shiftId: string;
}): Promise<CrashRecoveryDemoResult> {
  const root = resolve(options.runsDir);
  await fs.mkdir(root, { recursive: true });
  const journal = await createShiftJournal({
    runsDir: root,
    shiftId: options.shiftId,
    mode: 'demo',
  });
  if ((await journal.readCheckpoint()) !== null) {
    throw new Error('Demo shift already has a checkpoint; choose a new shift id');
  }
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), '--child', root, options.shiftId],
    { stdio: 'ignore' },
  );
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal });
      });
    },
  );
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      await fs.access(join(journal.directory, 'worker-started'));
      break;
    } catch {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error('Demo child did not reach the repair step');
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  }
  child.kill('SIGKILL');
  const crash = await exited;
  const resumedFrom = await journal.readCheckpoint();
  if (resumedFrom === null) {
    throw new Error('Demo child did not save a checkpoint');
  }
  const outcome = await runNightshift(demoDependencies(root, journal, false));
  const effects = await readEffects(journal.directory);
  const counts: Record<Effect, number> = { fetch: 0, triage: 0, repair: 0, verify: 0, report: 0 };
  for (const effect of effects) {
    counts[effect] += 1;
  }
  return { crash, resumedFrom, outcome, counts };
}

if (process.argv[2] === '--child') {
  const root = process.argv[3];
  const shiftId = process.argv[4];
  if (root === undefined || shiftId === undefined) {
    throw new Error('Demo child requires a runs directory and shift id');
  }
  await runDemoChild(root, shiftId);
}
