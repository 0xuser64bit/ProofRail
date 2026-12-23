import { announceGate, type Say } from './progress.ts';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { resolveRepositoryRoot } from '../domain/git.ts';
import { createShiftJournal } from './journal.ts';
import { claimShift } from './recovery.ts';
import { createRetryingFetch } from './retry.ts';
import { createNightshiftModel } from './model.ts';
import { snapshotCandidate } from './candidate.ts';
import { createCandidateAnalyzer } from './sonar-analysis.ts';
import {
  runCandidateGate,
  type AnalyzedCandidate,
  type GateDependencies,
  type GateOutcome,
} from './gate.ts';
import type { NightshiftConfig } from './config.ts';
import { runProofrailVerification } from './verify.ts';
import { runTirionRepair } from './worker.ts';
import type { RepairWorkOrder } from './types.ts';

const SHIFT_ID = /^shift_[A-Za-z0-9_-]{1,90}$/;

const summarySchema = z.object({
  status: z.string(),
  shiftId: z.string(),
});

async function readFinishedGate(directory: string): Promise<GateOutcome | null> {
  try {
    const raw = await fs.readFile(join(directory, 'summary.json'), 'utf8');
    return JSON.parse(raw) as GateOutcome;
  } catch {
    return null;
  }
}

export async function runGateForShift(
  config: NightshiftConfig,
  shiftId: string,
  signal?: AbortSignal,
  overrides: Partial<Pick<GateDependencies, 'model' | 'repair' | 'verify'>> & {
    readonly say?: Say;
  } = {},
): Promise<GateOutcome> {
  if (!SHIFT_ID.test(shiftId)) {
    throw new Error('Invalid shift id');
  }
  const repository = await resolveRepositoryRoot(config.repository);
  const runsDir = resolve(config.runsDir);
  const shiftDir = join(runsDir, shiftId);
  const summaryPath = join(shiftDir, 'summary.json');
  let summaryRaw: string;
  try {
    summaryRaw = await fs.readFile(summaryPath, 'utf8');
  } catch {
    throw new Error(`Shift summary not found for ${shiftId}; run the shift first`);
  }
  const summary = summarySchema.safeParse(JSON.parse(summaryRaw) as unknown);
  if (!summary.success || summary.data.status !== 'completed') {
    throw new Error(`Shift ${shiftId} has not completed successfully`);
  }

  const gateShiftId = `${shiftId}_gate`;
  await fs.mkdir(join(runsDir, gateShiftId), { recursive: true, mode: 0o700 });
  const journal = await createShiftJournal({ runsDir, shiftId: gateShiftId, mode: 'live' });

  const finished = await readFinishedGate(journal.directory);
  if (finished !== null && finished.rounds.length > 0) {
    return finished;
  }

  const release = await claimShift(journal.directory);
  if (finished !== null) {
    // SonarQube never saw this change (no token, scanner failure), so start over.
    for (const name of ['summary.json', 'checkpoint.json', 'tool-journal.jsonl']) {
      await fs.rm(join(journal.directory, name), { force: true });
    }
  }
  const tempBase = await fs.mkdtemp(join(tmpdir(), 'proofrail-gate-'));
  try {
    const model =
      overrides.model ??
      createNightshiftModel(config.model, {
        claudeCommand: config.claudeCommand,
        claudeTimeoutMs: config.claudeTimeoutSeconds * 1000,
      });

    const analyze = async (round: number): Promise<AnalyzedCandidate | null> => {
      const analyzer = createCandidateAnalyzer(
        {
          hostUrl: config.sonar.hostUrl,
          projectKey: config.sonar.projectKey,
          ...(config.sonar.token !== undefined ? { token: config.sonar.token } : {}),
          scannerCommand: config.scannerCommand,
          scannerArgs: config.scannerArgs,
          timeoutSeconds: config.sonarTimeoutSeconds,
        },
        { fetchImpl: createRetryingFetch() },
      );
      const cloneDir = join(tempBase, `clone${String(round)}`);
      const workDir = join(tempBase, `scanner${String(round)}`);
      const branch = `nightshift/${shiftId}`;
      const snapshot = await snapshotCandidate({
        repository,
        targetDir: cloneDir,
        branch,
      });
      if (snapshot === null) {
        return null;
      }
      const analysis = await analyzer.analyze({
        directory: cloneDir,
        workDir,
        pullRequest: gateShiftId,
        branch,
        baseBranch: snapshot.baseBranch,
        ...(signal !== undefined ? { signal } : {}),
      });
      return {
        ...analysis,
        commit: snapshot.commit,
        tree: snapshot.tree,
        changedFiles: snapshot.changedFiles,
      };
    };

    const repair = (order: RepairWorkOrder): ReturnType<typeof runTirionRepair> =>
      runTirionRepair(order, {
        command: config.tirionCommand,
        repository,
        sessionsDir: join(journal.directory, 'worker'),
        timeoutSeconds: config.tirionTimeoutSeconds,
        shiftId: gateShiftId,
        ...(config.tirionProviderProfile !== undefined
          ? { providerProfile: config.tirionProviderProfile }
          : {}),
        ...(config.tirionModel !== undefined ? { model: config.tirionModel } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });

    const verify = (): ReturnType<typeof runProofrailVerification> =>
      runProofrailVerification(
        {
          repository,
          verifyCommand: config.verifyCommand,
          storeDir: resolve(config.storeDir),
          timeoutSeconds: config.verificationTimeoutSeconds,
        },
        { ...(signal !== undefined ? { signal } : {}) },
      );

    const work = {
      analyze,
      repair: overrides.repair ?? repair,
      verify: overrides.verify ?? verify,
    };
    return await runCandidateGate({
      model,
      journal,
      ...(overrides.say !== undefined ? announceGate(work, overrides.say) : work),
      input: {
        shiftId,
        repository,
        verifyCommand: config.verifyCommand,
        storeDir: resolve(config.storeDir),
        verificationTimeoutSeconds: config.verificationTimeoutSeconds,
        gateStartedAt: new Date().toISOString(),
      },
      ...(signal !== undefined ? { signal } : {}),
    });
  } finally {
    await release();
    await fs.rm(tempBase, { recursive: true, force: true });
  }
}
