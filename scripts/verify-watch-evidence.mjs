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
let watchStartedAt = null;
let lastEventAt = null;
let eventCount = 0;
const heartbeatTimes = [];
const shiftFinishedTimes = [];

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

  eventCount++;
  if (lastEventAt === null || ts > lastEventAt) lastEventAt = ts;

  const type = record.type ?? record.event;
  if (type === 'watch.started') {
    if (watchStartedAt === null) watchStartedAt = ts;
  } else if (type === 'watch.heartbeat') {
    heartbeatTimes.push(ts);
  } else if (type === 'watch.shift_finished') {
    shiftFinishedTimes.push(ts);
  }
}

if (eventCount === 0) {
  process.stderr.write(`No events found in ${filePath}\n`);
  process.exit(1);
}

if (watchStartedAt === null) {
  process.stderr.write(`No watch.started event found in ${filePath}\n`);
  process.exit(1);
}

const heartbeatCount = heartbeatTimes.filter((t) => t > watchStartedAt).length;
const shiftFinishedCount = shiftFinishedTimes.filter((t) => t > watchStartedAt).length;

if (heartbeatCount + shiftFinishedCount === 0) {
  process.stderr.write(
    `No watch.heartbeat or watch.shift_finished events found after watch.started\n`,
  );
  process.exit(1);
}

const spanMs = lastEventAt.getTime() - watchStartedAt.getTime();
const spanHours = spanMs / (1000 * 60 * 60);
const ok = spanHours >= minHours;

const summary = {
  ok,
  startedAt: watchStartedAt.toISOString(),
  lastEventAt: lastEventAt.toISOString(),
  spanHours: Math.round(spanHours * 1000) / 1000,
  minHours,
  eventCount,
  heartbeatCount,
  shiftFinishedCount,
};

process.stdout.write(JSON.stringify(summary, null, 2) + '\n');

if (!ok) {
  process.stderr.write(`Span of ${summary.spanHours}h is less than the required ${minHours}h\n`);
  process.exit(1);
}
