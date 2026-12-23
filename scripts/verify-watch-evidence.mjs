import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
let filePath = 'runs/watch.jsonl';
let minHours = 6;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--min-hours' && args[i + 1] !== undefined) {
    const parsed = Number(args[++i]);
    if (!Number.isFinite(parsed) || parsed < 0) {
      process.stderr.write(`--min-hours must be a non-negative number\n`);
      process.exit(1);
    }
    minHours = parsed;
  } else if (!args[i].startsWith('-')) {
    filePath = args[i];
  }
}

let stream;
try {
  stream = createReadStream(filePath, { encoding: 'utf8' });
} catch (err) {
  process.stderr.write(
    `Cannot open file: ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
}

stream.on('error', (err) => {
  process.stderr.write(
    `Cannot read file: ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

const rl = createInterface({ input: stream, crlfDelay: Infinity });

let lineNum = 0;
const allEvents = [];

for await (const line of rl) {
  lineNum++;
  const trimmed = line.trim();
  if (trimmed === '') continue;

  let record;
  try {
    record = JSON.parse(trimmed);
  } catch {
    process.stderr.write(`Malformed JSON on line ${lineNum}: ${trimmed}\n`);
    process.exit(1);
  }

  const ts = new Date(record.timestamp ?? record.ts ?? record.time);
  if (!Number.isFinite(ts.getTime())) {
    process.stderr.write(`Invalid or missing timestamp on line ${lineNum}\n`);
    process.exit(1);
  }

  allEvents.push({ ts, type: record.type ?? record.event, record });
}

if (allEvents.length === 0) {
  process.stderr.write(`No events found in ${filePath}\n`);
  process.exit(1);
}

// Find the last watch.started index and its intervalMs
let lastStartIdx = -1;
let intervalMs = 1_800_000; // 30 min default

for (let i = 0; i < allEvents.length; i++) {
  if (allEvents[i].type === 'watch.started') {
    lastStartIdx = i;
    const raw = allEvents[i].record.intervalMs;
    if (typeof raw === 'number' && raw > 0) {
      intervalMs = raw;
    }
  }
}

if (lastStartIdx === -1) {
  process.stderr.write(`No watch.started event found in ${filePath}\n`);
  process.exit(1);
}

const events = allEvents.slice(lastStartIdx);
const watchStartedAt = events[0].ts;
const lastEventAt = events[events.length - 1].ts;

const heartbeatCount = events.filter((e) => e.type === 'watch.heartbeat').length;
const shiftFinishedCount = events.filter((e) => e.type === 'watch.shift_finished').length;

if (heartbeatCount + shiftFinishedCount === 0) {
  process.stderr.write(
    `No watch.heartbeat or watch.shift_finished events found after watch.started\n`,
  );
  process.exit(1);
}

// Compute gaps between consecutive events
const gapThresholdMs = intervalMs + 15 * 60 * 1000;
let maxGapMs = 0;
let gapCount = 0;

for (let i = 1; i < events.length; i++) {
  const prev = events[i - 1].ts.getTime();
  const curr = events[i].ts.getTime();
  const delta = curr - prev;
  maxGapMs = Math.max(maxGapMs, delta);
  if (delta > gapThresholdMs) gapCount++;
}

const maxGapMinutes = Math.round((maxGapMs / 60_000) * 100) / 100;

const spanMs = lastEventAt.getTime() - watchStartedAt.getTime();
const spanHours = spanMs / (1000 * 60 * 60);
const eventCount = events.length;
const ok = spanHours >= minHours && gapCount === 0;

const summary = {
  ok,
  startedAt: watchStartedAt.toISOString(),
  lastEventAt: lastEventAt.toISOString(),
  spanHours: Math.round(spanHours * 1000) / 1000,
  minHours,
  eventCount,
  heartbeatCount,
  shiftFinishedCount,
  intervalMs,
  maxGapMinutes,
  gapCount,
};

process.stdout.write(JSON.stringify(summary, null, 2) + '\n');

if (gapCount > 0) {
  process.stderr.write(
    `Found ${gapCount} gap${gapCount === 1 ? '' : 's'} exceeding interval (${intervalMs / 60_000} min) + 15 min. Longest gap: ${maxGapMinutes} min.\n`,
  );
  process.exit(1);
}

if (!ok) {
  process.stderr.write(`Span of ${summary.spanHours}h is less than the required ${minHours}h\n`);
  process.exit(1);
}
