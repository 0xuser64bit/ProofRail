import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { functionModel } from '@future-agi/omega-core/testing';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { createShiftJournal } from './journal.ts';
import { runNightshift, type NightshiftDependencies } from './workflow.ts';
import type { SonarSnapshot } from './types.ts';

const snapshot: SonarSnapshot = {
  projectKey: 'project',
  fetchedAt: '2026-12-21T00:00:00.000Z',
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

function model(): ReturnType<typeof functionModel> {
  return functionModel({
    id: 'test-model',
    respond: (request) => {
      if (request.agent.id === 'sonar-triage-planner') {
        return JSON.stringify({
          issueKey: 'issue-1',
          summary: 'Remove the unused variable.',
          rationale: 'It is a small source-only cleanup.',
        });
      }
      return '# Morning report\n\n- Tirion repaired issue-1.\n- Proofrail run run_1234567890abcdef needs human review.\n';
    },
  });
}

function dependencies(
  root: string,
  journal: Awaited<ReturnType<typeof createShiftJournal>>,
): NightshiftDependencies {
  return {
    model: model(),
    journal,
    sonar: { getSnapshot: () => Promise.resolve(snapshot) },
    repair: (_order, repairInput) => {
      expect(repairInput.repository).toBe(root);
      return Promise.resolve({
        status: 'succeeded',
        exitCode: 0,
        timedOut: false,
        omegaSessionId: 'omega-session-1',
        tirionSessionId: 'tirion-session-1',
        finalText: 'Repair complete',
        rawJson: '{"final_text":"Repair complete"}',
        stderr: '',
      });
    },
    verify: () =>
      Promise.resolve({
        exitCode: 3,
        run: {
          id: 'run_1234567890abcdef',
          status: 'needs_review',
          verificationStatus: 'passed',
        },
        stderr: '',
      }),
    input: {
      repository: root,
      verifyCommand: 'pnpm test',
      storeDir: join(root, 'store'),
      verificationTimeoutSeconds: 120,
      startedAt: '2026-12-21T00:00:00.000Z',
    },
  };
}

describe('runNightshift', () => {
  it('hands a validated issue to Tirion, independently verifies it, and persists an honest report', async () => {
    const root = mkdtempSync(join(process.cwd(), '.proofrail-test-workflow-'));
    try {
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_test',
        mode: 'live',
      });
      const outcome = await runNightshift(dependencies(root, journal));
      expect(outcome).toMatchObject({
        schema: 'proofrail.nightshift.v1',
        shiftId: 'shift_test',
        mode: 'live',
        status: 'completed',
        verificationRunId: 'run_1234567890abcdef',
        verificationStatus: 'needs_review',
      });
      expect(await fs.readFile(join(journal.directory, 'morning-report.md'), 'utf8')).toContain(
        'needs human review',
      );
      const events = await fs.readFile(join(journal.directory, 'events.jsonl'), 'utf8');
      expect(events).toContain('workflow.step.finished');
      expect(events).toContain('"nodeId":"tirion_repair"');
      expect(events).toContain('"nodeId":"proofrail_verify"');
      const memory = new FileMemoryStore(join(journal.directory, 'memory.json'), {
        encryption: false,
      });
      const records = (await memory.list('workspace')).filter(
        (record) => record.workspaceId === root,
      );
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'episodic', metadata: { shiftId: 'shift_test' } });
      expect(await memory.isDurable(records[0]?.id ?? '')).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports the latest attempt when a gracefully stopped shift is resumed', async () => {
    const root = mkdtempSync(join(process.cwd(), '.proofrail-test-workflow-abort-'));
    try {
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_abort',
        mode: 'live',
      });
      const controller = new AbortController();
      const interrupted = dependencies(root, journal);
      interrupted.signal = controller.signal;
      interrupted.repair = () => {
        controller.abort();
        return Promise.reject(new Error('worker stopped'));
      };
      expect((await runNightshift(interrupted)).status).toBe('failed');

      const resumed = await runNightshift(dependencies(root, journal));
      expect(resumed).toMatchObject({
        status: 'completed',
        verificationRunId: 'run_1234567890abcdef',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['exception', 'cancelled', 'repair_exception'])(
    'marks %s outcomes as failed instead of completing the shift',
    async (failure) => {
      const root = mkdtempSync(join(process.cwd(), '.proofrail-test-workflow-failure-'));
      try {
        const journal = await createShiftJournal({
          runsDir: root,
          shiftId: 'shift_failure',
          mode: 'live',
        });
        const deps = dependencies(root, journal);
        if (failure === 'exception') {
          deps.verify = () => Promise.reject(new Error('verifier unavailable'));
        } else if (failure === 'cancelled') {
          deps.verify = () =>
            Promise.resolve({
              exitCode: 1,
              run: { id: 'run_cancelled', status: 'cancelled', verificationStatus: 'cancelled' },
              stderr: '',
            });
        } else {
          deps.repair = () => Promise.reject(new Error('worker unavailable'));
        }
        const outcome = await runNightshift(deps);
        expect(outcome.status).toBe('failed');
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('does not call Tirion or verification when no eligible issues exist', async () => {
    const root = mkdtempSync(join(process.cwd(), '.proofrail-test-workflow-empty-'));
    try {
      const journal = await createShiftJournal({
        runsDir: root,
        shiftId: 'shift_empty',
        mode: 'demo',
      });
      let repairCalls = 0;
      let verifyCalls = 0;
      const deps = dependencies(root, journal);
      deps.sonar.getSnapshot = () => Promise.resolve({ ...snapshot, issues: [] });
      deps.model = functionModel({
        id: 'test-model',
        respond: (request) =>
          request.agent.id === 'sonar-triage-planner'
            ? 'NO_ACTION'
            : '# Morning report\n\nNo eligible issues.',
      });
      deps.repair = () => {
        repairCalls += 1;
        throw new Error('must not run');
      };
      deps.verify = () => {
        verifyCalls += 1;
        throw new Error('must not run');
      };
      const outcome = await runNightshift(deps);
      expect(outcome.status).toBe('no_action');
      expect(repairCalls).toBe(0);
      expect(verifyCalls).toBe(0);
      expect(await fs.readFile(join(journal.directory, 'morning-report.md'), 'utf8')).toContain(
        'No eligible issues',
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
