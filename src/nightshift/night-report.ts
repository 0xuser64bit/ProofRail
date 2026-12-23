import type { Night, NightShift, NightTotals } from './night.ts';

// === HTML escaping ===

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// === Time formatting ===

function makeFormatter(tz: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function makeHourMinFormatter(tz: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
}

function resolveTimezone(tz?: string): string {
  return tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Short time for sentences, such as "Tue 23:10". The headline carries the full date. */
function formatClock(dt: Intl.DateTimeFormat, iso: string): string {
  const { timeZone } = dt.resolvedOptions();
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso));
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function withPeriod(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function fixName(shift: NightShift): string {
  return shift.path !== undefined ? `The fix in ${shift.path}` : 'The fix';
}

function formatTs(dt: Intl.DateTimeFormat, iso: string): string {
  return dt.format(new Date(iso));
}

function formatMs(ms: number): string {
  const totalSec = Math.floor(Math.abs(ms) / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${totalSec}s`;
}

// === Headline ===

function buildHeadline(night: Night, dt: Intl.DateTimeFormat): string {
  const { totals } = night;
  const watched =
    night.gaps.length > 0
      ? `${formatMs(night.spanMs)} on the clock, ${formatMs(night.unattendedMs)} of them without a gap`
      : `${formatMs(night.spanMs)} on watch without a gap`;
  const since = `${watched}, from ${formatTs(dt, night.startedAt)}.`;
  if (totals.shifts === 0) return `No rounds ran. ${since}`;
  if (totals.completed === 0 && totals.failed === 0) {
    const quiet = `${plural(totals.noAction, 'round')}, nothing to fix. ${since}`;
    return night.gaps.length > 0 ? quiet : `${quiet} The code behaved; we checked anyway.`;
  }
  const parts: string[] = [];
  if (totals.completed > 0) parts.push(plural(totals.completed, 'repair'));
  if (totals.failed > 0) parts.push(`${totals.failed} failed`);
  if (totals.noAction > 0) parts.push(`${totals.noAction} quiet`);
  return `${plural(totals.shifts, 'round')}: ${parts.join(', ')}. ${since}`;
}

// === Needs you ===

interface NeedsYouItem {
  readonly text: string;
  readonly commands: string[];
}

function completedShiftNeedsItem(shift: NightShift): NeedsYouItem | null {
  if (shift.status !== 'completed') return null;
  const gate = shift.gate;
  const runId = shift.verificationRunId;

  if (gate?.verdict === 'held') {
    const cmds = runId !== undefined ? [`proofrail runs show ${runId}`] : [];
    return {
      text: `${fixName(shift)} is held back. ${withPeriod(gate.reason)}`,
      commands: cmds,
    };
  }

  if (runId === undefined) return null;
  const reviewCmds = [
    `proofrail runs show ${runId}`,
    `proofrail review ${runId} --decision approve --reviewer "you"`,
  ];
  if (gate?.verdict === 'cleared') {
    return {
      text: `${fixName(shift)} is verified and passed SonarQube. It needs your review.`,
      commands: reviewCmds,
    };
  }
  return {
    text: `${fixName(shift)} is verified and needs your review. SonarQube has not analysed it yet.`,
    commands: reviewCmds,
  };
}

function buildNeedsYouItems(night: Night): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  for (const shift of night.shifts) {
    const item = completedShiftNeedsItem(shift);
    if (item !== null) items.push(item);
  }
  const failCount = night.totals.failed;
  if (failCount > 0) {
    items.push({
      text: `${plural(failCount, 'round')} failed. See what went wrong.`,
      commands: [],
    });
  }
  if (night.gaps.length > 0) {
    const firstGap = night.gaps[0];
    if (firstGap === undefined) return items;
    const longest = night.gaps.reduce((m, g) => (g.ms > m.ms ? g : m), firstGap);
    items.push({
      text: `The log has a ${formatMs(longest.ms)} gap. Check the computer's sleep settings.`,
      commands: [],
    });
  }
  return items;
}

// === What went wrong ===

function recoveryDetail(rf: {
  readonly completedSteps: readonly string[];
  readonly nextSteps: readonly string[];
}): string {
  const next = rf.nextSteps.length > 0 ? rf.nextSteps.join(', ') : 'the next step';
  const kept =
    rf.completedSteps.length > 0 ? ` and did not repeat ${rf.completedSteps.join(', ')}` : '';
  return `The process died in the middle of this one. It resumed at ${next}${kept}.`;
}

interface FailGroup {
  readonly list: NightShift[];
  readonly error: string | undefined;
  readonly recovered: boolean;
}

function groupConsecutiveFailures(shifts: readonly NightShift[]): FailGroup[] {
  const groups: FailGroup[] = [];
  for (const s of shifts) {
    if (s.status !== 'failed') continue;
    if (s.resumedFrom !== undefined) {
      groups.push({ list: [s], error: s.error, recovered: true });
      continue;
    }
    const last = groups[groups.length - 1];
    if (last !== undefined && !last.recovered && last.error === s.error) {
      last.list.push(s);
    } else {
      groups.push({ list: [s], error: s.error, recovered: false });
    }
  }
  return groups;
}

function failGroupFirstLine(group: FailGroup, dt: Intl.DateTimeFormat): string {
  const times = group.list.map((shift) => formatClock(dt, shift.finishedAt));
  const first = times[0] ?? '';
  const last = times.at(-1) ?? '';
  const reason = group.error ?? 'no error was recorded';
  if (times.length === 1) return withPeriod(`The ${first} round failed: ${reason}`);
  return withPeriod(`${times.length} rounds failed between ${first} and ${last}: ${reason}`);
}

function failGroupLine(group: FailGroup, dt: Intl.DateTimeFormat): string {
  const recoveries = group.list.flatMap((shift) =>
    shift.resumedFrom === undefined ? [] : [recoveryDetail(shift.resumedFrom)],
  );
  return [failGroupFirstLine(group, dt), ...recoveries].join(' ');
}

function buildCrashLines(totals: NightTotals): string[] {
  if (totals.recovered === 0) return [];
  const died =
    totals.recovered === 1
      ? 'The process died once.'
      : `The process died ${totals.recovered} times.`;
  const carried =
    totals.recovered === 1
      ? 'It carried on from the last saved step.'
      : 'It carried on from the last saved step each time.';
  return [`${died} ${carried}`];
}

function buildWhatWentWrongLines(night: Night, dt: Intl.DateTimeFormat): string[] {
  const hasIssues = night.gaps.length > 0 || night.totals.failed > 0 || night.totals.recovered > 0;
  if (!hasIssues) {
    return ['Nothing went wrong.'];
  }
  const lines: string[] = [];
  for (const g of night.gaps) {
    lines.push(
      `There is a ${formatMs(g.ms)} hole in this log, from ${formatClock(dt, g.from)} to ${formatClock(dt, g.to)}. Most likely the computer slept on the job. Those hours do not count.`,
    );
  }
  for (const group of groupConsecutiveFailures(night.shifts)) {
    lines.push(failGroupLine(group, dt));
  }
  const anonCount = night.totals.failed - night.shifts.filter((s) => s.status === 'failed').length;
  if (anonCount > 0) {
    lines.push(`${plural(anonCount, 'round')} failed before getting started.`);
  }
  for (const crashLine of buildCrashLines(night.totals)) {
    lines.push(crashLine);
  }
  return lines;
}

// === SVG Timeline ===

const SVG_W = 720;
const SVG_H = 90;
const SVG_ML = 55;
const SVG_MR = 20;
const SVG_IW = SVG_W - SVG_ML - SVG_MR;
const SVG_LY = 50;

function toX(ts: number, start: number, span: number): number {
  if (span === 0) return SVG_ML + SVG_IW / 2;
  return SVG_ML + ((ts - start) / span) * SVG_IW;
}

function computeTickIntervalMs(spanMs: number): number {
  const candidates = [
    15 * 60_000,
    30 * 60_000,
    60 * 60_000,
    2 * 3_600_000,
    3 * 3_600_000,
    4 * 3_600_000,
    6 * 3_600_000,
    12 * 3_600_000,
    24 * 3_600_000,
  ];
  for (const iv of candidates) {
    if (spanMs / iv <= 10) return iv;
  }
  return 24 * 3_600_000;
}

function renderSvgTicks(start: number, span: number, tz: string): string {
  const hm = makeHourMinFormatter(tz);
  const intervalMs = computeTickIntervalMs(span);
  const end = start + span;
  const firstTick = Math.ceil(start / intervalMs) * intervalMs;
  const parts: string[] = [];
  const edgeGuard = 20;
  for (let t = firstTick; t <= end; t += intervalMs) {
    const x = toX(t, start, span);
    if (x < SVG_ML + edgeGuard || x > SVG_ML + SVG_IW - edgeGuard) continue;
    const label = esc(hm.format(new Date(t)));
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${SVG_LY - 5}" x2="${x.toFixed(1)}" y2="${SVG_LY + 5}" class="svg-tick"/>`,
    );
    parts.push(
      `<text x="${x.toFixed(1)}" y="${SVG_LY - 10}" text-anchor="middle" class="svg-label">${label}</text>`,
    );
  }
  const startLabel = esc(hm.format(new Date(start)));
  const endLabel = esc(hm.format(new Date(end)));
  parts.push(
    `<text x="${SVG_ML}" y="${SVG_LY + 20}" text-anchor="start" class="svg-label">${startLabel}</text>`,
  );
  parts.push(
    `<text x="${SVG_ML + SVG_IW}" y="${SVG_LY + 20}" text-anchor="end" class="svg-label">${endLabel}</text>`,
  );
  return parts.join('\n  ');
}

function markType(shift: NightShift): 'completed' | 'failed' | 'recovered' | 'quiet' {
  if (shift.status === 'failed') return 'failed';
  if (shift.resumedFrom !== undefined) return 'recovered';
  if (shift.status === 'completed') return 'completed';
  return 'quiet';
}

function renderSvgMark(
  x: number,
  y: number,
  kind: 'completed' | 'failed' | 'recovered' | 'quiet',
): string {
  const xf = x.toFixed(1);
  const yf = y.toFixed(1);
  if (kind === 'completed') {
    return `<circle cx="${xf}" cy="${yf}" r="6" class="svg-mark-completed" aria-hidden="true"/>`;
  }
  if (kind === 'failed') {
    return [
      `<line x1="${(x - 5).toFixed(1)}" y1="${(y - 5).toFixed(1)}" x2="${(x + 5).toFixed(1)}" y2="${(y + 5).toFixed(1)}" class="svg-mark-failed"/>`,
      `<line x1="${(x + 5).toFixed(1)}" y1="${(y - 5).toFixed(1)}" x2="${(x - 5).toFixed(1)}" y2="${(y + 5).toFixed(1)}" class="svg-mark-failed"/>`,
    ].join('\n  ');
  }
  if (kind === 'recovered') {
    return `<polygon points="${xf},${(y - 7).toFixed(1)} ${(x + 7).toFixed(1)},${yf} ${xf},${(y + 7).toFixed(1)} ${(x - 7).toFixed(1)},${yf}" class="svg-mark-recovered" aria-hidden="true"/>`;
  }
  return `<circle cx="${xf}" cy="${yf}" r="5" class="svg-mark-quiet" aria-hidden="true"/>`;
}

function buildAriaLabel(night: Night): string {
  const { totals } = night;
  const dur = formatMs(night.spanMs);
  const base = `Shift activity timeline, ${dur} watched, ${totals.shifts} shifts total`;
  const parts = [];
  if (totals.completed > 0) parts.push(`${totals.completed} completed`);
  if (totals.failed > 0) parts.push(`${totals.failed} failed`);
  if (totals.noAction > 0) parts.push(`${totals.noAction} quiet`);
  if (night.gaps.length > 0)
    parts.push(`${night.gaps.length} log gap${night.gaps.length > 1 ? 's' : ''}`);
  return parts.length > 0 ? `${base}: ${parts.join(', ')}.` : `${base}.`;
}

function buildLegendItems(night: Night): string[] {
  const kinds = new Set<string>();
  for (const s of night.shifts) kinds.add(markType(s));
  const hasGaps = night.gaps.length > 0;
  const items: string[] = [];
  if (kinds.has('completed')) items.push('filled circle = completed');
  if (kinds.has('failed')) items.push('× = failed');
  if (kinds.has('recovered')) items.push('diamond = recovered (resumed)');
  if (kinds.has('quiet')) items.push('open circle = no changes found');
  if (hasGaps) items.push('dashed line = log gap');
  return items;
}

function renderSvgTimeline(night: Night, tz: string): string {
  const start = new Date(night.startedAt).getTime();
  const span = Math.max(night.spanMs, 1);
  const ariaLabel = buildAriaLabel(night);
  const parts: string[] = [];

  parts.push(
    `<line x1="${SVG_ML}" y1="${SVG_LY}" x2="${SVG_ML + SVG_IW}" y2="${SVG_LY}" class="svg-timeline-line"/>`,
  );
  for (const gap of night.gaps) {
    const x1 = toX(new Date(gap.from).getTime(), start, span).toFixed(1);
    const x2 = toX(new Date(gap.to).getTime(), start, span).toFixed(1);
    parts.push(`<line x1="${x1}" y1="${SVG_LY}" x2="${x2}" y2="${SVG_LY}" class="svg-gap"/>`);
  }
  parts.push(renderSvgTicks(start, span, tz));
  for (const shift of night.shifts) {
    const ts = new Date(shift.finishedAt).getTime();
    const x = toX(ts, start, span);
    parts.push(renderSvgMark(x, SVG_LY, markType(shift)));
  }

  return [
    `<svg role="img" aria-label="${esc(ariaLabel)}" viewBox="0 0 ${SVG_W} ${SVG_H}" width="100%" style="min-width:560px;max-width:${SVG_W}px;display:block">`,
    `  ${parts.join('\n  ')}`,
    `</svg>`,
  ].join('\n');
}

// === What got done ===

function completedShiftGateLine(shift: NightShift): string {
  const gate = shift.gate;
  if (gate === undefined) return 'SonarQube has not analysed this change yet.';
  if (gate.verdict === 'held') return `Held back: ${withPeriod(gate.reason)}`;
  return gate.reworked === true
    ? 'SonarQube sent the first version back. Tirion fixed it, and the second version passed.'
    : 'SonarQube passed it.';
}

function completedShiftLine(shift: NightShift, dt: Intl.DateTimeFormat): string {
  const where = shift.path !== undefined ? ` in ${shift.path}` : '';
  const what = shift.summary !== undefined ? `: ${shift.summary}` : '';
  return [
    withPeriod(`${formatClock(dt, shift.finishedAt)}, a repair${where}${what}`),
    completedShiftGateLine(shift),
    ...(shift.resumedFrom !== undefined ? [recoveryDetail(shift.resumedFrom)] : []),
  ].join(' ');
}

function buildWhatGotDoneLines(night: Night, dt: Intl.DateTimeFormat): string[] {
  const completed = night.shifts.filter((s) => s.status === 'completed');
  if (completed.length === 0) return ['No fixes tonight.'];
  return completed.map((shift) => completedShiftLine(shift, dt));
}

// === Quiet rounds ===

function buildQuietRoundsLine(night: Night): string {
  const n = night.totals.noAction;
  if (n === 0) return 'No quiet rounds.';
  const word = n === 1 ? 'round' : 'rounds';
  return `${n} quiet ${word}: no issues found, nothing to fix.`;
}

// === How to check this ===

function baseName(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() ?? p;
}

function buildHowToCheckLines(night: Night, runsDir?: string): string[] {
  const dirBase = runsDir !== undefined ? baseName(runsDir) : 'runs';
  const logBase = night.logFile !== undefined ? baseName(night.logFile) : 'watch.jsonl';
  const logPath = `${dirBase}/${logBase}`;
  const lines: string[] = [`Log: ${logPath}`];
  for (const shift of night.shifts) {
    lines.push(`${dirBase}/${shift.shiftId}/summary.json`);
  }
  lines.push(`Evidence: node scripts/verify-watch-evidence.mjs ${logPath}`);
  return lines;
}

// === Markdown renderer ===

export function renderNightMarkdown(night: Night, tz?: string, runsDir?: string): string {
  const resolvedTz = resolveTimezone(tz);
  const dt = makeFormatter(resolvedTz);
  const headline = buildHeadline(night, dt);
  const needsYou = buildNeedsYouItems(night);
  const wrongLines = buildWhatWentWrongLines(night, dt);
  const doneLines = buildWhatGotDoneLines(night, dt);
  const quietLine = buildQuietRoundsLine(night);
  const checkLines = buildHowToCheckLines(night, runsDir);

  const lines: string[] = [];
  lines.push(`# Night Report\n`);
  lines.push(headline);
  lines.push('');

  lines.push('## Needs you\n');
  if (needsYou.length === 0) {
    lines.push('Nothing. Go make coffee.');
  } else {
    for (const item of needsYou) {
      lines.push(`- ${item.text}`);
      for (const cmd of item.commands) {
        lines.push(`  \`${cmd}\``);
      }
    }
  }
  lines.push('');

  lines.push('## What went wrong\n');
  for (const l of wrongLines) lines.push(`- ${l}`);
  lines.push('');

  lines.push('## Timeline\n');
  const timelineStart = `Start: ${formatTs(dt, night.startedAt)}`;
  const timelineEnd = `End: ${formatTs(dt, night.lastEventAt)}`;
  const timelineSpan = `Span: ${formatMs(night.spanMs)}`;
  lines.push(`${timelineStart}  ${timelineEnd}  ${timelineSpan}`);
  if (night.gaps.length > 0) {
    lines.push(`Longest uninterrupted stretch: ${formatMs(night.unattendedMs)}.`);
  }
  lines.push('');

  lines.push('## What got done\n');
  for (const l of doneLines) lines.push(`- ${l}`);
  lines.push('');

  lines.push('## Quiet rounds\n');
  lines.push(quietLine);
  lines.push('');

  lines.push('## How to check this\n');
  for (const l of checkLines) lines.push(`- ${l}`);
  lines.push('');

  return lines.join('\n');
}

// === CSS ===

const CSS = `
*,::before,::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#eee9df;--surface:#f8f4ea;--ink:#17211f;--muted:#58635d;
  --line-color:#d2cab9;--accent:#0d5c56;--amber:#8a530c;--red:#9c382e;--green:#246243;
}
@media(prefers-color-scheme:dark){:root{
  --bg:#0c1413;--surface:#121c1b;--ink:#ede7da;--muted:#889691;
  --line-color:#233431;--accent:#5cc4b5;--amber:#e2a35b;--red:#f08a7e;--green:#76c99f;
}}
body{background:var(--bg);color:var(--ink);
  font-family:'Avenir Next','Segoe UI',system-ui,sans-serif;
  line-height:1.6;padding:1.5rem 1rem}
main{max-width:760px;margin:0 auto}
h1{font-family:'Iowan Old Style',Palatino,Georgia,serif;font-size:1.75rem;
  font-weight:700;margin-bottom:0.75rem;line-height:1.2}
h2{font-family:'Iowan Old Style',Palatino,Georgia,serif;font-size:1.15rem;
  font-weight:600;margin:1.75rem 0 0.5rem;color:var(--ink);border-bottom:1px solid var(--line-color);
  padding-bottom:0.25rem}
p{margin-bottom:0.5rem}
ul{padding-left:1.25rem;list-style-type:disc}
li{margin-bottom:0.35rem}
code,pre{font-family:monospace;background:var(--surface);border-radius:3px;
  font-size:0.88em}
code{padding:0.1em 0.4em;word-break:break-all}
pre{padding:0.75rem;overflow-x:auto;white-space:pre-wrap;word-break:break-all;
  border:1px solid var(--line-color);margin:0.5rem 0}
.muted{color:var(--muted)}
.timeline-wrap{margin:0.75rem 0;overflow-x:auto}
.legend{font-size:0.85rem;color:var(--muted);margin-top:0.4rem}
.svg-timeline-line{stroke:var(--line-color);stroke-width:1.5;fill:none}
.svg-gap{stroke:var(--amber);stroke-width:2;stroke-dasharray:5 3;fill:none}
.svg-tick{stroke:var(--muted);stroke-width:1;fill:none}
.svg-label{fill:var(--muted);font-family:'Avenir Next','Segoe UI',system-ui,sans-serif;font-size:11px}
.svg-mark-completed{fill:var(--green);stroke:none}
.svg-mark-failed{stroke:var(--red);stroke-width:2.5;fill:none}
.svg-mark-quiet{stroke:var(--muted);stroke-width:1.5;fill:none}
.svg-mark-recovered{fill:var(--amber);stroke:none}
`.trim();

// === HTML renderer ===

function htmlSection(title: string, content: string): string {
  return `<section>\n<h2>${esc(title)}</h2>\n${content}\n</section>`;
}

function htmlList(items: string[]): string {
  return `<ul>\n${items.map((i) => `<li>${i}</li>`).join('\n')}\n</ul>`;
}

function renderNeedsYouHtml(items: NeedsYouItem[]): string {
  if (items.length === 0) return '<p>Nothing. Go make coffee.</p>';
  const listItems = items.map((item) => {
    const cmds = item.commands.map((c) => `<pre><code>${esc(c)}</code></pre>`).join('\n');
    return `${esc(item.text)}${item.commands.length > 0 ? '\n' + cmds : ''}`;
  });
  return htmlList(listItems);
}

function renderHowToCheckHtml(lines: string[]): string {
  if (lines.length === 0) return '';
  const logLine = lines[0] ?? '';
  const evidenceLine = lines[lines.length - 1] ?? '';
  const shiftLines = lines.slice(1, -1);
  const parts: string[] = [`<p><code>${esc(logLine)}</code></p>`];
  if (shiftLines.length > 0) {
    const count = shiftLines.length;
    const shiftItems = htmlList(shiftLines.map((l) => `<code>${esc(l)}</code>`));
    parts.push(`<details>\n<summary>Shift records (${count})</summary>\n${shiftItems}\n</details>`);
  }
  parts.push(`<p><code>${esc(evidenceLine)}</code></p>`);
  return parts.join('\n');
}

export function renderNightHtml(night: Night, tz?: string, runsDir?: string): string {
  const resolvedTz = resolveTimezone(tz);
  const dt = makeFormatter(resolvedTz);
  const headline = buildHeadline(night, dt);
  const needsYou = buildNeedsYouItems(night);
  const wrongLines = buildWhatWentWrongLines(night, dt);
  const doneLines = buildWhatGotDoneLines(night, dt);
  const quietLine = buildQuietRoundsLine(night);
  const checkLines = buildHowToCheckLines(night, runsDir);
  const legendItems = buildLegendItems(night);

  const needsYouSection = htmlSection('Needs you', renderNeedsYouHtml(needsYou));

  const wrongContent =
    wrongLines.length === 1
      ? `<p>${esc(wrongLines[0] ?? '')}</p>`
      : htmlList(wrongLines.map((l) => esc(l)));
  const wrongSection = htmlSection('What went wrong', wrongContent);

  const timelineInner = renderSvgTimeline(night, resolvedTz);
  const legendHtml =
    legendItems.length > 0 ? `<p class="legend">${esc(legendItems.join(' · '))}</p>` : '';
  const timelineContent = ['<div class="timeline-wrap">', timelineInner, '</div>', legendHtml]
    .filter(Boolean)
    .join('\n');
  const timelineSection = htmlSection('Timeline', timelineContent);

  const doneContent =
    doneLines.length === 1
      ? `<p>${esc(doneLines[0] ?? '')}</p>`
      : htmlList(doneLines.map((l) => esc(l)));
  const doneSection = htmlSection('What got done', doneContent);

  const quietSection = htmlSection('Quiet rounds', `<p>${esc(quietLine)}</p>`);
  const checkSection = htmlSection('How to check this', renderHowToCheckHtml(checkLines));

  const title = `Night Report — ${new Date(night.startedAt).toDateString()}`;

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    `<title>${esc(title)}</title>`,
    '<style>',
    CSS,
    '</style>',
    '</head>',
    '<body>',
    '<main>',
    `<h1>Night Report</h1>`,
    `<p>${esc(headline)}</p>`,
    `<p class="muted">Times in ${esc(resolvedTz)}.</p>`,
    needsYouSection,
    wrongSection,
    timelineSection,
    doneSection,
    quietSection,
    checkSection,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}
