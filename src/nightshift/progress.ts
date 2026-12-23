import { sanitizeOutput } from '../verification/runner.ts';
import type { AnalyzedCandidate, GateDependencies } from './gate.ts';
import type { NightshiftDependencies } from './workflow.ts';

/** Prints one line for the person watching the terminal. The logs stay the record. */
export type Say = (message: string) => void;

type RecordEvent = (event: string, detail?: Record<string, unknown>) => Promise<void>;
type ShiftWork = Pick<NightshiftDependencies, 'sonar' | 'repair' | 'verify'>;
type GateWork = Pick<GateDependencies, 'analyze' | 'repair' | 'verify'>;

const MAX_LENGTH = 200;

function clock(date: Date): string {
  return date.toLocaleTimeString('en-GB');
}

export function createProgress(
  write: (text: string) => void,
  now: () => Date = () => new Date(),
): Say {
  return (message) => {
    const line = sanitizeOutput(message).replaceAll(/\s+/g, ' ').slice(0, MAX_LENGTH);
    write(`${clock(now())}  ${line}\n`);
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : 'unknown';
}

function steps(value: unknown): string {
  return Array.isArray(value) && value.length > 0 ? value.map(text).join(', ') : 'none';
}

function countIssues(count: number): string {
  return `${count} open issue${count === 1 ? '' : 's'}`;
}

function sayRepairResult(status: string, say: Say): void {
  say(status === 'succeeded' ? 'Tirion finished the fix' : `Tirion did not finish: ${status}`);
}

async function announceVerification<T extends { readonly run: { readonly status: string } }>(
  verify: () => Promise<T>,
  say: Say,
): Promise<T> {
  say('Proofrail is checking that no test was weakened, then running the tests');
  const result = await verify();
  say(`Proofrail verification: ${result.run.status}`);
  return result;
}

/**
 * Announces work when it is really called. Omega also starts and skips steps that have nothing to
 * do, so its step events would claim work that never happened.
 */
export function announceShift(work: ShiftWork, say: Say): ShiftWork {
  return {
    sonar: {
      getSnapshot: async () => {
        say('Reading open issues from SonarQube');
        const snapshot = await work.sonar.getSnapshot();
        const count = snapshot.issues.length;
        const next = count > 0 ? '. An Omega agent is choosing one to fix' : '';
        say(`Found ${countIssues(count)}${next}`);
        return snapshot;
      },
    },
    repair: async (order, input) => {
      say(`Tirion is fixing ${order.path}`);
      const result = await work.repair(order, input);
      sayRepairResult(result.status, say);
      return result;
    },
    verify: (input) => announceVerification(() => work.verify(input), say),
  };
}

function describeAnalysis(analysis: AnalyzedCandidate | null): string {
  if (analysis === null) return 'There is no change for SonarQube to analyse';
  if (analysis.status === 'OK') return 'SonarQube passed this change';
  return `SonarQube did not pass this change: ${countIssues(analysis.openIssueCount)}`;
}

export function announceGate(work: GateWork, say: Say): GateWork {
  return {
    analyze: async (round) => {
      say(
        round === 1
          ? 'SonarQube is analysing this exact change'
          : 'SonarQube is analysing the corrected change',
      );
      const analysis = await work.analyze(round);
      say(describeAnalysis(analysis));
      return analysis;
    },
    repair: async (order) => {
      say(`Sent back to Tirion: ${order.path}`);
      const result = await work.repair(order);
      sayRepairResult(result.status, say);
      return result;
    },
    verify: () => announceVerification(work.verify, say),
  };
}

function describeWatchEvent(
  event: string,
  detail: Record<string, unknown>,
  intervalMs: number,
): string | null {
  switch (event) {
    case 'watch.started':
      return 'Night shift started. Press Ctrl-C to stop';
    case 'watch.recovered':
      return `Found an interrupted shift. Already done: ${steps(detail['completedSteps'])}. Carrying on from: ${steps(detail['nextSteps'])}`;
    case 'watch.gate':
      return detail['verdict'] === 'cleared'
        ? 'Cleared. Waiting for a person to review it'
        : `Held back: ${text(detail['reason'])}`;
    case 'watch.shift_failed':
      return `This round failed: ${text(detail['error'])}`;
    case 'watch.heartbeat':
      return `Next round at ${clock(new Date(Date.parse(text(detail['at'])) + intervalMs))}`;
    default:
      return null;
  }
}

/** Writes the event first, so the terminal never shows something the log does not have. */
export function announceWatch(record: RecordEvent, say: Say, intervalMs: number): RecordEvent {
  return async (event, detail = {}) => {
    await record(event, detail);
    const line = describeWatchEvent(event, detail, intervalMs);
    if (line !== null) say(line);
  };
}

export function describeOutcome(status: string): string {
  if (status === 'no_action') return 'Quiet round: nothing was changed';
  return status === 'completed' ? 'The fix is ready for the SonarQube gate' : `Round ${status}`;
}
