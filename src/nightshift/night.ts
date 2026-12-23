import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export interface NightGap {
  readonly from: string;
  readonly to: string;
  readonly ms: number;
}

export interface NightShift {
  readonly shiftId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: 'completed' | 'no_action' | 'failed';
  readonly issueKey?: string;
  readonly path?: string;
  readonly summary?: string;
  readonly verificationRunId?: string;
  readonly verificationStatus?: string;
  readonly error?: string;
  readonly resumedFrom?: {
    readonly completedSteps: readonly string[];
    readonly nextSteps: readonly string[];
  };
  readonly gate?: {
    readonly verdict: 'cleared' | 'held';
    readonly reason: string;
    readonly pullRequest?: string;
    readonly reworked?: boolean;
  };
}

export interface NightTotals {
  readonly shifts: number;
  readonly completed: number;
  readonly noAction: number;
  readonly failed: number;
  readonly recovered: number;
  readonly cleared: number;
  readonly held: number;
}

export interface Night {
  readonly startedAt: string;
  readonly lastEventAt: string;
  readonly intervalMs: number;
  readonly spanMs: number;
  readonly longestGapMs: number;
  readonly gaps: readonly NightGap[];
  readonly unattendedMs: number;
  readonly stopped: boolean;
  readonly malformedLines: number;
  readonly shifts: readonly NightShift[];
  readonly totals: NightTotals;
  readonly logFile?: string;
}

// === Internal types ===

interface WatchLine {
  readonly timestamp: string;
  readonly event: string;
  readonly [key: string]: unknown;
}

interface ShiftMeta {
  resumedFrom?: { completedSteps: string[]; nextSteps: string[] };
  gateEventVerdict?: string | undefined;
  gateEventReason?: string | undefined;
  finishedAtFromLog?: string;
}

// === Zod schemas ===

const watchLineSchema = z.object({ timestamp: z.string(), event: z.string() }).loose();

const nightshiftSummarySchema = z.object({
  status: z.enum(['completed', 'no_action', 'failed']),
  startedAt: z.string(),
  finishedAt: z.string(),
  workOrder: z.object({ issueKey: z.string(), path: z.string(), summary: z.string() }).optional(),
  verificationRunId: z.string().optional(),
  verificationStatus: z.string().optional(),
});

const gateSummarySchema = z.object({
  verdict: z.enum(['cleared', 'held']),
  reason: z.string(),
  rounds: z.array(z.object({ pullRequest: z.string() }).loose()).optional(),
  rework: z.object({ status: z.string() }).optional(),
});

const shiftEventLineSchema = z
  .object({ timestamp: z.string().optional(), error: z.string().optional() })
  .loose();

// === Helpers: log parsing ===

function parseLogLines(content: string): { lines: WatchLine[]; malformed: number } {
  let malformed = 0;
  const lines: WatchLine[] = [];
  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const result = watchLineSchema.safeParse(parsed);
      if (result.success) {
        lines.push(result.data);
      } else {
        malformed += 1;
      }
    } catch {
      malformed += 1;
    }
  }
  return { lines, malformed };
}

function findNightStartIndex(lines: WatchLine[]): number {
  const startIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line?.event === 'watch.started') startIndices.push(i);
  }
  if (startIndices.length === 0) return 0;
  let idx = startIndices.length - 1;
  while (idx > 0) {
    const startPos = startIndices[idx] ?? 0;
    const nextEvent = lines[startPos + 1];
    if (nextEvent?.event !== 'watch.recovered') break;
    idx -= 1;
  }
  return startIndices[idx] ?? 0;
}

// === Helpers: gap computation ===

function computeGaps(events: WatchLine[], intervalMs: number): NightGap[] {
  const threshold = intervalMs + 15 * 60 * 1000;
  const gaps: NightGap[] = [];
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1];
    const curr = events[i];
    if (prev === undefined || curr === undefined) continue;
    const prevTs = new Date(prev.timestamp).getTime();
    const currTs = new Date(curr.timestamp).getTime();
    const delta = currTs - prevTs;
    if (Number.isFinite(delta) && delta > threshold) {
      gaps.push({ from: prev.timestamp, to: curr.timestamp, ms: delta });
    }
  }
  return gaps;
}

function computeUnattendedMs(events: WatchLine[], gaps: NightGap[]): number {
  if (events.length === 0) return 0;
  const first = events[0];
  if (first === undefined) return 0;
  if (gaps.length === 0) {
    const last = events[events.length - 1];
    if (last === undefined) return 0;
    return Math.max(0, new Date(last.timestamp).getTime() - new Date(first.timestamp).getTime());
  }
  const gapFroms = new Set(gaps.map((g) => g.from));
  let chunkStart = new Date(first.timestamp).getTime();
  let longest = 0;
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1];
    const curr = events[i];
    if (prev === undefined || curr === undefined) continue;
    if (gapFroms.has(prev.timestamp)) {
      longest = Math.max(longest, new Date(prev.timestamp).getTime() - chunkStart);
      chunkStart = new Date(curr.timestamp).getTime();
    }
  }
  const last = events[events.length - 1];
  const lastTs = last?.timestamp ?? first.timestamp;
  return Math.max(longest, new Date(lastTs).getTime() - chunkStart);
}

// === Helpers: file reading ===

async function readJsonSafe<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const raw = await fs.readFile(path, 'utf8');
    const result = schema.safeParse(JSON.parse(raw) as unknown);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

async function readLastError(eventsPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(eventsPath, 'utf8');
    let lastError: string | undefined;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const result = shiftEventLineSchema.safeParse(JSON.parse(trimmed) as unknown);
        if (result.success && result.data.error !== undefined) {
          lastError = result.data.error;
        }
      } catch {
        // skip malformed events lines
      }
    }
    return lastError;
  } catch {
    return undefined;
  }
}

async function readFirstTimestamp(eventsPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(eventsPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const result = shiftEventLineSchema.safeParse(JSON.parse(trimmed) as unknown);
        if (result.success && result.data.timestamp !== undefined) {
          return result.data.timestamp;
        }
      } catch {
        // skip
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// === Helpers: shift building ===

function extractString(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined;
}

function extractStringArray(raw: unknown): string[] {
  return z.array(z.string()).safeParse(raw).data ?? [];
}

function processWatchEvent(
  event: WatchLine,
  metas: Map<string, ShiftMeta>,
  counter: { anonymous: number },
): void {
  const shiftId = extractString(event['shiftId']);
  if (event.event === 'watch.shift_finished' && shiftId !== undefined) {
    const m = metas.get(shiftId) ?? {};
    metas.set(shiftId, { ...m, finishedAtFromLog: event.timestamp });
  } else if (event.event === 'watch.recovered' && shiftId !== undefined) {
    const m = metas.get(shiftId) ?? {};
    metas.set(shiftId, {
      ...m,
      resumedFrom: {
        completedSteps: extractStringArray(event['completedSteps']),
        nextSteps: extractStringArray(event['nextSteps']),
      },
    });
  } else if (event.event === 'watch.gate' && shiftId !== undefined) {
    const m = metas.get(shiftId) ?? {};
    const verdict = extractString(event['verdict']);
    const reason = extractString(event['reason']);
    metas.set(shiftId, {
      ...m,
      ...(verdict !== undefined ? { gateEventVerdict: verdict } : {}),
      ...(reason !== undefined ? { gateEventReason: reason } : {}),
    });
  } else if (event.event === 'watch.shift_failed' && shiftId === undefined) {
    counter.anonymous += 1;
  } else if (event.event === 'watch.shift_failed' && shiftId !== undefined) {
    if (!metas.has(shiftId)) metas.set(shiftId, {});
  }
}

function collectShiftMeta(events: WatchLine[]): {
  metas: Map<string, ShiftMeta>;
  anonymousFailures: number;
} {
  const metas = new Map<string, ShiftMeta>();
  const counter = { anonymous: 0 };
  for (const event of events) {
    processWatchEvent(event, metas, counter);
  }
  return { metas, anonymousFailures: counter.anonymous };
}

function buildGate(
  gateSummary: z.infer<typeof gateSummarySchema> | null,
  meta: ShiftMeta,
): NightShift['gate'] {
  if (gateSummary !== null) {
    const pr = gateSummary.rounds?.[0]?.pullRequest;
    const reworked = gateSummary.rework !== undefined && gateSummary.rework.status !== 'skipped';
    return {
      verdict: gateSummary.verdict,
      reason: gateSummary.reason,
      ...(pr !== undefined ? { pullRequest: pr } : {}),
      ...(reworked ? { reworked: true } : {}),
    };
  }
  if (meta.gateEventVerdict !== undefined && meta.gateEventReason !== undefined) {
    const verdictResult = z.enum(['cleared', 'held']).safeParse(meta.gateEventVerdict);
    if (verdictResult.success) {
      return { verdict: verdictResult.data, reason: meta.gateEventReason };
    }
  }
  return undefined;
}

async function buildShift(shiftId: string, runsDir: string, meta: ShiftMeta): Promise<NightShift> {
  const shiftDir = join(runsDir, shiftId);
  const eventsPath = join(shiftDir, 'events.jsonl');
  const [summary, gateSummary, lastError, firstTs] = await Promise.all([
    readJsonSafe(join(shiftDir, 'summary.json'), nightshiftSummarySchema),
    readJsonSafe(join(runsDir, `${shiftId}_gate`, 'summary.json'), gateSummarySchema),
    readLastError(eventsPath),
    readFirstTimestamp(eventsPath),
  ]);

  const status = summary?.status ?? 'failed';
  const startedAt =
    summary?.startedAt ?? firstTs ?? meta.finishedAtFromLog ?? new Date(0).toISOString();
  const finishedAt = summary?.finishedAt ?? meta.finishedAtFromLog ?? startedAt;
  const gate = buildGate(gateSummary, meta);

  return {
    shiftId,
    startedAt,
    finishedAt,
    status,
    ...(summary?.workOrder !== undefined
      ? {
          issueKey: summary.workOrder.issueKey,
          path: summary.workOrder.path,
          summary: summary.workOrder.summary,
        }
      : {}),
    ...(summary?.verificationRunId !== undefined
      ? { verificationRunId: summary.verificationRunId }
      : {}),
    ...(summary?.verificationStatus !== undefined
      ? { verificationStatus: summary.verificationStatus }
      : {}),
    ...(status === 'failed' && lastError !== undefined ? { error: lastError } : {}),
    ...(meta.resumedFrom !== undefined ? { resumedFrom: meta.resumedFrom } : {}),
    ...(gate !== undefined ? { gate } : {}),
  };
}

function computeTotals(shifts: readonly NightShift[], anonymousFailures: number): NightTotals {
  let completed = 0;
  let noAction = 0;
  let failed = 0;
  let recovered = 0;
  let cleared = 0;
  let held = 0;
  for (const s of shifts) {
    if (s.status === 'completed') completed += 1;
    else if (s.status === 'no_action') noAction += 1;
    else failed += 1;
    if (s.resumedFrom !== undefined) recovered += 1;
    if (s.gate?.verdict === 'cleared') cleared += 1;
    else if (s.gate?.verdict === 'held') held += 1;
  }
  return {
    shifts: shifts.length + anonymousFailures,
    completed,
    noAction,
    failed: failed + anonymousFailures,
    recovered,
    cleared,
    held,
  };
}

function emptyNight(malformed = 0): Night {
  const now = new Date().toISOString();
  return {
    startedAt: now,
    lastEventAt: now,
    intervalMs: 1_800_000,
    spanMs: 0,
    longestGapMs: 0,
    gaps: [],
    unattendedMs: 0,
    stopped: false,
    malformedLines: malformed,
    shifts: [],
    totals: { shifts: 0, completed: 0, noAction: 0, failed: 0, recovered: 0, cleared: 0, held: 0 },
  };
}

// === Main export ===

export async function collectNight(options: {
  readonly runsDir: string;
  readonly logFile?: string;
}): Promise<Night> {
  const runsDir = resolve(options.runsDir);
  const logPath = options.logFile ?? join(runsDir, 'watch.jsonl');

  let content: string;
  try {
    content = await fs.readFile(logPath, 'utf8');
  } catch {
    return emptyNight();
  }

  const { lines, malformed } = parseLogLines(content);
  const startIdx = findNightStartIndex(lines);
  const nightLines = lines.slice(startIdx);

  if (nightLines.length === 0) return emptyNight(malformed);

  const startLine = nightLines[0];
  if (startLine === undefined) return emptyNight(malformed);

  const rawInterval = startLine['intervalMs'];
  const intervalMs =
    typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
      ? rawInterval
      : 1_800_000;

  const startedAt = startLine.timestamp;
  const lastLine = nightLines[nightLines.length - 1];
  const lastEventAt = lastLine?.timestamp ?? startedAt;
  const spanMs = Math.max(0, new Date(lastEventAt).getTime() - new Date(startedAt).getTime());

  const gaps = computeGaps(nightLines, intervalMs);
  const longestGapMs = gaps.reduce((m, g) => Math.max(m, g.ms), 0);
  const unattendedMs = computeUnattendedMs(nightLines, gaps);
  const stopped = nightLines.some((l) => l.event === 'watch.stopped');

  const { metas, anonymousFailures } = collectShiftMeta(nightLines);
  const shifts = await Promise.all(
    Array.from(metas.entries()).map(([shiftId, meta]) => buildShift(shiftId, runsDir, meta)),
  );

  const totals = computeTotals(shifts, anonymousFailures);

  return {
    startedAt,
    lastEventAt,
    intervalMs,
    spanMs,
    longestGapMs,
    gaps,
    unattendedMs,
    stopped,
    malformedLines: malformed,
    shifts,
    totals,
    logFile: logPath,
  };
}
