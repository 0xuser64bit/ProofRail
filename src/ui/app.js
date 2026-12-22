import {
  ApiError,
  SEVERITY_META,
  STAGE_LABELS,
  STAGE_STEPS,
  VERIFICATION_META,
  KIND_META,
  api,
  apiCached,
  apiText,
  badge,
  copyText,
  formatBytes,
  formatDateTime,
  formatDuration,
  formValue,
  getStored,
  html,
  icons,
  invalidateApiCache,
  isAbortError,
  kindBadge,
  openDialog,
  pluralize,
  raw,
  renderHtml,
  runStatusLabel,
  setFormBusy,
  setFormError,
  setStored,
  severityBadge,
  shortHash,
  showToast,
  statusBadge,
  timeTag,
  verificationBadge,
} from './core.js';

const main = document.getElementById('main');
const livePill = document.getElementById('live-pill');
const liveLabel = document.getElementById('live-label');
const navLinks = [...document.querySelectorAll('[data-nav]')];

const state = {
  route: null,
  data: null,
  token: 0,
  controller: null,
  lastHtml: '',
  loadingTimer: null,
  refreshController: null,
  refreshToken: 0,
  eventSource: null,
  sseState: 'connecting',
  hadConnection: false,
  eventRefreshTimer: null,
  dialogOpening: false,
  baselineFiles: {
    baselineId: null,
    query: '',
    kind: '',
    offset: 0,
    limit: 25,
    data: null,
    controller: null,
    error: null,
    loadingTimer: null,
  },
  approval: {
    reviewer: getStored('proofrail.reviewer', ''),
    notes: new Map(),
  },
};

let baselineLoadController = null;
let baselineLoadSequence = 0;

function invalidateLedgerCaches() {
  invalidateApiCache('/api/repos');
  invalidateApiCache('/api/baselines');
}

const FILE_KIND_OPTIONS = [
  'test',
  'test-config',
  'ci',
  'quality-gate',
  'fixture',
  'manifest',
  'source',
  'other',
];

function parseHash() {
  const rawHash = window.location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart = ''] = rawHash.split('?');
  let segments;
  try {
    segments = pathPart
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    segments = [];
  }
  return {
    path: `/${segments.join('/')}`,
    segments,
    query: new URLSearchParams(queryPart),
  };
}

function resolveRoute(route) {
  const [first, second] = route.segments;
  if (first === undefined) {
    return { id: 'overview', nav: 'overview', title: 'Overview' };
  }
  if (first === 'runs' && second === undefined) {
    return { id: 'runs', nav: 'runs', title: 'Runs' };
  }
  if (first === 'runs' && second !== undefined && route.segments.length === 2) {
    return { id: 'run-detail', nav: 'runs', title: 'Run detail', params: { runId: second } };
  }
  if (first === 'baselines' && second === undefined) {
    return { id: 'baselines', nav: 'baselines', title: 'Trusted baselines' };
  }
  if (first === 'baselines' && second !== undefined && route.segments.length === 2) {
    return {
      id: 'baseline-detail',
      nav: 'baselines',
      title: 'Baseline manifest',
      params: { baselineId: second },
    };
  }
  if (first === 'repos' && second === undefined) {
    return { id: 'repos', nav: 'repos', title: 'Repositories' };
  }
  if (first === 'policy' && second === undefined) {
    return { id: 'policy', nav: 'policy', title: 'Policy & system' };
  }
  return { id: 'not-found', nav: null, title: 'Not found' };
}

function navigate(hash) {
  if (window.location.hash === hash) {
    void renderRoute({ focusMain: false });
  } else {
    window.location.hash = hash;
  }
}

function updateNav(nav) {
  for (const link of navLinks) {
    if (link.dataset.nav === nav) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }
}

function setLiveState(next) {
  state.sseState = next;
  if (livePill !== null) {
    livePill.dataset.state = next;
  }
  if (liveLabel !== null) {
    liveLabel.textContent =
      next === 'online'
        ? 'Live'
        : next === 'connecting'
          ? 'Connecting'
          : next === 'reconnecting'
            ? 'Reconnecting'
            : 'Offline';
  }
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  setStored('proofrail.theme', theme);
  const toggle = document.getElementById('theme-toggle');
  const label = document.getElementById('theme-toggle-label');
  if (toggle !== null) {
    toggle.setAttribute(
      'aria-label',
      theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
    );
  }
  if (label !== null) {
    label.textContent = theme === 'dark' ? 'Light' : 'Dark';
  }
}

function initThemeToggle() {
  const toggle = document.getElementById('theme-toggle');
  const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  setTheme(current);
  toggle?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
  });
}

function formatUptime(seconds) {
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60)}s`;
  return `${String(Math.floor(minutes / 60))}h ${String(minutes % 60)}m`;
}

function pageHeader({ title, description, actions, back, kicker }) {
  return html`
    <header class="page-header">
      <div class="page-header-main">
        ${
          back
            ? html`<a class="back-link" href="${back.href}">${icons.arrowLeft}${back.label}</a>`
            : ''
        }
        ${kicker ? html`<p class="page-kicker">${kicker}</p>` : ''}
        <h1 class="page-title">${title}</h1>
        ${description ? html`<p class="page-desc">${description}</p>` : ''}
      </div>
      ${actions ? html`<div class="page-actions">${actions}</div>` : ''}
    </header>
  `;
}

function emptyState(title, description, action) {
  return html`
    <div class="empty-state">
      <h2>${title}</h2>
      <p>${description}</p>
      ${action ?? ''}
    </div>
  `;
}

function errorPanel(title, description) {
  return html`
    <div class="error-state" role="alert">
      <h2>${title}</h2>
      <p>${description}</p>
      <div class="form-actions">
        <button
          type="button"
          class="btn btn-primary"
          data-action="retry-view"
          data-focus-key="retry-view"
        >
          ${icons.refresh}Try again
        </button>
        <a class="btn" href="#/">Back to overview</a>
      </div>
    </div>
  `;
}

function skeletonPanel() {
  return html`
    <div class="panel" role="status" aria-label="Loading">
      <div class="skeleton-lines">
        <div class="skeleton-line"></div>
        <div class="skeleton-line"></div>
        <div class="skeleton-line"></div>
      </div>
    </div>
  `;
}

function totalFindings(run) {
  const counts = run.findingCounts;
  if (counts === null || counts === undefined) {
    return 0;
  }
  return counts.critical + counts.high + counts.medium + counts.low + counts.info;
}

function reviewReason(run) {
  if (run.approvalRequired) {
    return 'Integrity findings need an explicit reviewer note';
  }
  if (totalFindings(run) > 0) {
    return 'Verification passed with advisory findings';
  }
  return 'Clean verification ready for approval';
}

function findingSummary(run) {
  const counts = run.findingCounts;
  if (counts === null || counts === undefined) {
    return html`<span class="muted">—</span>`;
  }
  const entries = [
    ['critical', counts.critical],
    ['high', counts.high],
    ['medium', counts.medium],
    ['low', counts.low],
    ['info', counts.info],
  ].filter(([, count]) => count > 0);
  if (entries.length === 0) {
    return html`<span class="muted">None</span>`;
  }
  return html`<span class="inline-controls"
    >${entries.map(([severity, count]) =>
      badge(
        severity === 'critical' ? `${String(count)} critical` : `${String(count)} ${severity}`,
        SEVERITY_META[severity].tone,
      ),
    )}</span
  >`;
}

function copyControl(value, label, display) {
  return html`
    <span class="copy-row">
      <code>${display ?? value}</code>
      <button
        type="button"
        class="copy-btn"
        data-action="copy"
        data-copy="${value}"
        data-focus-key="copy:${label}"
        aria-label="Copy ${label}"
        title="Copy ${label}"
      >
        ${icons.copy}
      </button>
    </span>
  `;
}

function runTable(
  runs,
  { emptyTitle = 'No verification runs yet', emptyText = '', action = '', compact = false } = {},
) {
  if (runs.length === 0) {
    return emptyState(emptyTitle, emptyText, action);
  }
  if (compact) {
    return html`
      <div class="table-wrap">
        <table class="ledger ledger--compact">
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Status</th>
              <th scope="col">Findings</th>
              <th scope="col">Candidate</th>
            </tr>
          </thead>
          <tbody>
            ${runs.map(
              (run) => html`
                <tr>
                  <td>
                    <a class="run-link" href="#/runs/${encodeURIComponent(run.id)}">${run.id}</a>
                    <span class="cell-sub">${run.repoName} · ${formatDateTime(run.createdAt)}</span>
                  </td>
                  <td>
                    ${statusBadge(run.status)}
                    <span class="cell-sub"
                      >${VERIFICATION_META[run.verificationStatus]?.label ?? run.verificationStatus}${run.verificationDurationMs !== null ? ` · ${formatDuration(run.verificationDurationMs)}` : ''}</span
                    >
                  </td>
                  <td>${findingSummary(run)}</td>
                  <td class="mono truncate-cell" title="${run.candidateRef}">
                    ${run.candidateRef}
                  </td>
                </tr>
              `,
            )}
          </tbody>
        </table>
      </div>
    `;
  }
  return html`
    <div class="table-wrap">
      <table class="ledger">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Repository</th>
            <th scope="col">Status</th>
            <th scope="col">Verification</th>
            <th scope="col">Findings</th>
            <th scope="col">Candidate</th>
            <th scope="col">Created</th>
          </tr>
        </thead>
        <tbody>
          ${runs.map(
            (run) => html`
              <tr>
                <td>
                  <a class="run-link" href="#/runs/${encodeURIComponent(run.id)}">${run.id}</a>
                </td>
                <td>
                  <span class="cell-main">${run.repoName}</span>
                  ${run.attempt > 1 ? html`<span class="cell-sub">attempt ${String(run.attempt)}</span>` : ''}
                </td>
                <td>${statusBadge(run.status)}</td>
                <td>
                  ${verificationBadge(run.verificationStatus)}
                  ${
                    run.verificationDurationMs !== null
                      ? html`<span class="cell-sub"
                          >${formatDuration(run.verificationDurationMs)}</span
                        >`
                      : ''
                  }
                </td>
                <td>${findingSummary(run)}</td>
                <td class="mono truncate-cell" title="${run.candidateRef}">${run.candidateRef}</td>
                <td class="nowrap">${timeTag(run.createdAt)}</td>
              </tr>
            `,
          )}
        </tbody>
      </table>
    </div>
  `;
}

/* ------------------------------------------------------------------ */
/* Views: load + render                                                */
/* ------------------------------------------------------------------ */

async function loadOverview({ signal }) {
  return await api('/api/overview', { signal });
}

function formatMorningReport(data) {
  const { stats, recentRuns, reviewQueue, policy, sandbox, version } = data;
  const freshness =
    state.sseState === 'online'
      ? 'Live event stream: online.'
      : `Warning: live event stream is ${state.sseState}; this snapshot may be stale.`;
  const queueLines =
    reviewQueue.length === 0
      ? ['- None. No runs currently await a human decision.']
      : reviewQueue.map(
          (run) =>
            `- ${run.id} — ${run.repoName} — ${runStatusLabel(run.status)} — ${reviewReason(run)} — candidate ${run.candidateRef} — created ${run.createdAt}`,
        );
  const recentLines =
    recentRuns.length === 0
      ? ['- No recent runs were returned.']
      : recentRuns.map((run) => {
          const findings =
            run.findingCounts === null || run.findingCounts === undefined
              ? 'finding counts unavailable'
              : pluralize(totalFindings(run), 'finding');
          const verification =
            VERIFICATION_META[run.verificationStatus]?.label ?? run.verificationStatus;
          return `- ${run.id} — ${run.repoName} — run ${runStatusLabel(run.status)}; verification ${verification}; duration ${formatDuration(run.verificationDurationMs)}; ${findings}; candidate ${run.candidateRef}; created ${run.createdAt}`;
        });

  return `${[
    '# Proofrail morning report',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Scope: current ledger snapshot and the latest ${pluralize(recentRuns.length, 'recent run')} returned by /api/overview; this is not a complete overnight history.`,
    freshness,
    '',
    '## Ledger totals (all time)',
    `- Repositories: ${String(stats.repositories)}`,
    `- Trusted baselines: ${String(stats.baselines)}`,
    `- Runs recorded: ${String(stats.runs)}`,
    `- Active now: ${String(stats.activeRuns)}`,
    `- Awaiting decision: ${String(stats.awaitingDecision)}`,
    `- Approved runs: ${String(stats.approvedRuns)}`,
    `- Failed runs: ${String(stats.failedRuns)}`,
    '',
    '## Needs a human decision',
    ...queueLines,
    '',
    '## Recent outcomes',
    ...recentLines,
    '',
    '## Policy and runtime',
    `- Policy: ${policy.version} — ${pluralize(policy.ruleCount, 'rule')}, ${String(policy.approvalRequiredRuleCount)} approval-required`,
    `- Sandbox: ${sandbox.backend} — ${sandbox.detail}`,
    `- Proofrail version: ${version}`,
  ].join('\n')}\n`;
}

function renderOverview(data) {
  const { stats, recentRuns, reviewQueue, policy, sandbox, version } = data;
  const degraded = sandbox.backend === 'none';
  return html`
    ${pageHeader({
      title: 'Verification ledger',
      description:
        'Every repair is checked deterministically against a trusted baseline, independently executed in confinement, and handed to a person for the final decision.',
      actions: html`
        <button
          type="button"
          class="btn"
          data-action="copy-morning-report"
          data-focus-key="copy-morning-report"
        >
          ${icons.copy}Copy morning report
        </button>
        <button type="button" class="btn btn-primary" data-action="open-run-dialog">
          ${icons.play}Start verification
        </button>
      `,
    })}
    ${
      degraded
        ? html`
            <div class="banner banner--warning" role="status">
              ${icons.alert}
              <div>
                <p class="banner-title">Sandbox confinement is unavailable</p>
                <p class="banner-text">
                  Verification runs fail closed: ${sandbox.detail}. Baselines and evidence review
                  still work.
                </p>
              </div>
            </div>
          `
        : ''
    }
    <section class="metric-strip" aria-label="Ledger summary">
      <div class="metric">
        <div class="metric-label">Repositories</div>
        <div class="metric-value">${String(stats.repositories)}</div>
        <div class="metric-note">${pluralize(stats.baselines, 'trusted baseline')}</div>
      </div>
      <div class="metric">
        <div class="metric-label">Runs recorded</div>
        <div class="metric-value">${String(stats.runs)}</div>
        <div class="metric-note">${String(stats.activeRuns)} active now</div>
      </div>
      <div class="metric">
        <div class="metric-label">Awaiting decision</div>
        <div class="metric-value">${String(stats.awaitingDecision)}</div>
        <div class="metric-note">${pluralize(stats.approvedRuns, 'approved run')}</div>
      </div>
      <div class="metric">
        <div class="metric-label">Failed runs</div>
        <div class="metric-value">${String(stats.failedRuns)}</div>
        <div class="metric-note">Policy ${policy.version}</div>
      </div>
    </section>
    <div class="overview-grid">
      <div class="stack">
        <section class="panel" aria-labelledby="review-queue-heading">
          <div class="panel-head">
            <h2 id="review-queue-heading">Needs your decision</h2>
            <span class="panel-meta">${pluralize(reviewQueue.length, 'run')}</span>
          </div>
          ${
            reviewQueue.length === 0
              ? html`
                  <div class="panel-body">
                    <p class="panel-note">
                      Nothing is waiting for review. Completed clean runs and runs with integrity
                      findings appear here until a person decides.
                    </p>
                  </div>
                `
              : html`
                  <ul class="review-queue">
                    ${reviewQueue.map(
                      (run) => html`
                        <li class="review-item">
                          <div class="review-item-main">
                            <div class="review-item-title">
                              ${statusBadge(run.status)}
                              <a class="run-link" href="#/runs/${encodeURIComponent(run.id)}"
                                >${run.id}</a
                              >
                              <span class="muted">${run.repoName}</span>
                            </div>
                            <div class="review-item-meta">
                              ${reviewReason(run)} · ${run.candidateRef} ·
                              ${formatDateTime(run.createdAt)}
                            </div>
                          </div>
                          <a class="btn btn-sm" href="#/runs/${encodeURIComponent(run.id)}"
                            >Review run</a
                          >
                        </li>
                      `,
                    )}
                  </ul>
                `
          }
        </section>
        <section class="panel" aria-labelledby="recent-runs-heading">
          <div class="panel-head">
            <h2 id="recent-runs-heading">Recent runs</h2>
            <a class="link-button" href="#/runs">All runs ${icons.arrowRight}</a>
          </div>
          <div class="panel-body flush">
            ${runTable(recentRuns, {
              compact: true,
              emptyTitle: 'No runs yet',
              emptyText:
                'Register a repository and capture a trusted baseline, then start a verification to see live evidence here.',
              action: html`<button
                type="button"
                class="btn btn-primary"
                data-action="open-run-dialog"
              >
                Start verification
              </button>`,
            })}
          </div>
        </section>
      </div>
      <div class="stack">
        <div class="side-card">
          <h2>Integrity policy</h2>
          <p>
            Deterministic rules compare candidate test files, configs, CI workflows and gates with
            the immutable baseline.
          </p>
          <ul class="side-list">
            <li>
              <span class="label">Version</span><span class="value mono">${policy.version}</span>
            </li>
            <li>
              <span class="label">Rules</span><span class="value">${String(policy.ruleCount)}</span>
            </li>
            <li>
              <span class="label">Need approval</span>
              <span class="value">${String(policy.approvalRequiredRuleCount)}</span>
            </li>
          </ul>
          <a class="link-button" href="#/policy">Read the rulebook ${icons.arrowRight}</a>
        </div>
        <div class="side-card">
          <h2>Runtime</h2>
          <ul class="side-list">
            <li>
              <span class="label">Version</span>
              <span class="value mono">${version}</span>
            </li>
            <li>
              <span class="label">Confinement</span>
              <span class="value mono">${sandbox.backend}</span>
            </li>
            <li>
              <span class="label">Evidence</span>
              <span class="value">Local SQLite</span>
            </li>
          </ul>
          <p class="panel-note">
            Proofrail never merges or approves pull requests. Draft bundles are handoffs for human
            review.
          </p>
        </div>
      </div>
    </div>
  `;
}

async function loadRuns({ query, signal }) {
  const status = query.get('status') ?? '';
  const repoId = query.get('repo') ?? '';
  const offset = Math.min(
    1_000_000,
    Math.max(0, Number.parseInt(query.get('offset') ?? '0', 10) || 0),
  );
  const params = new URLSearchParams();
  params.set('limit', '50');
  if (status) params.set('status', status);
  if (repoId) params.set('repoId', repoId);
  params.set('offset', String(offset));
  const [page, repos] = await Promise.all([
    api(`/api/runs?${params.toString()}`, { signal }),
    apiCached('/api/repos', { signal, cacheMs: 5000 }),
  ]);
  return { page, repos: repos.items, status, repoId, offset };
}

function renderRuns({ page, repos, status, repoId, offset }) {
  const statusOptions = [
    ['', 'All statuses'],
    ['queued', 'Queued'],
    ['running', 'Running'],
    ['passed', 'Passed'],
    ['needs_review', 'Needs review'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
    ['approved', 'Approved'],
    ['rejected', 'Rejected'],
  ];
  const outOfRange = page.items.length === 0 && page.total > 0 && offset > 0;
  const start = page.items.length === 0 ? 0 : offset + 1;
  const end = offset + page.items.length;
  const filtered = status !== '' || repoId !== '';
  return html`
    ${pageHeader({
      title: 'Runs',
      description:
        'Every verification attempt with its candidate snapshot, integrity findings, sandboxed result, and human decision.',
      actions: html`
        <button type="button" class="btn btn-primary" data-action="open-run-dialog">
          ${icons.play}Start verification
        </button>
      `,
    })}
    <form class="filters" data-form="run-filters" aria-label="Filter runs">
      <div class="field">
        <label for="filter-status">Status</label>
        <select id="filter-status" name="status" data-change="run-filter">
          ${statusOptions.map(
            ([value, label]) =>
              html`<option value="${value}" ${value === status ? raw('selected') : ''}>
                ${label}
              </option>`,
          )}
        </select>
      </div>
      <div class="field">
        <label for="filter-repo">Repository</label>
        <select id="filter-repo" name="repoId" data-change="run-filter">
          <option value="">All repositories</option>
          ${repos.map(
            (repo) =>
              html`<option value="${repo.id}" ${repo.id === repoId ? raw('selected') : ''}>
                ${repo.name}
              </option>`,
          )}
        </select>
      </div>
      ${
        filtered
          ? html`<a class="btn btn-ghost" href="#/runs" data-focus-key="clear-run-filters">
              Clear filters
            </a>`
          : ''
      }
      <span class="filters-count">
        ${
          page.total === 0
            ? 'No matching runs'
            : outOfRange
              ? `Page ${String(Math.floor(offset / page.limit) + 1)} is empty`
              : `Showing ${String(start)}–${String(end)} of ${String(page.total)}`
        }
      </span>
    </form>
    <section class="panel" aria-label="Verification runs">
      <div class="panel-body flush">
        ${runTable(page.items, {
          emptyTitle: outOfRange
            ? 'No runs on this page'
            : filtered
              ? 'No runs match these filters'
              : 'No verification runs yet',
          emptyText: outOfRange
            ? 'The requested page is past the end of the ledger.'
            : filtered
              ? 'Try clearing the filters or start a new verification.'
              : 'Start a verification to snapshot a candidate, check test integrity, and run the command in confinement.',
          action: outOfRange
            ? html`<button type="button" class="btn" data-action="runs-page" data-offset="0">
                First page
              </button>`
            : filtered
              ? html`<a class="btn" href="#/runs">Clear filters</a>`
              : html`<button type="button" class="btn btn-primary" data-action="open-run-dialog">
                  Start verification
                </button>`,
        })}
      </div>
      ${
        page.total > page.limit || offset > 0
          ? html`
              <div class="pagination">
                <span class="pagination-info">
                  Page ${String(Math.floor(offset / page.limit) + 1)} · ${String(page.total)} total
                </span>
                <div class="pagination-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-action="runs-page"
                    data-focus-key="runs-prev"
                    data-offset="${String(Math.max(0, offset - page.limit))}"
                    ${offset <= 0 ? raw('disabled') : ''}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-action="runs-page"
                    data-focus-key="runs-next"
                    data-offset="${String(offset + page.limit)}"
                    ${!page.hasMore ? raw('disabled') : ''}
                  >
                    Next
                  </button>
                </div>
              </div>
            `
          : ''
      }
    </section>
  `;
}

async function loadRunDetail({ params, signal }) {
  const run = await api(`/api/runs/${encodeURIComponent(params.runId)}`, { signal });
  return run.run;
}

function traceStepState(run, stepKey) {
  if (run.status === 'queued') {
    return { state: 'pending', detail: 'Waiting in queue' };
  }
  const step = run.steps.find((entry) => entry.step === stepKey);
  if (step?.status === 'failed') {
    if (step.detail?.cancelled) {
      return { state: 'failed', detail: 'Cancelled' };
    }
    return {
      state: 'failed',
      detail:
        typeof step.detail?.errorCode === 'string' ? `Failed (${step.detail.errorCode})` : 'Failed',
    };
  }
  if (step?.status === 'completed') {
    if (stepKey === 'prepare') {
      return {
        state: 'done',
        detail: run.candidateDigest ? shortHash(run.candidateDigest, 12) : 'Snapshot taken',
      };
    }
    if (stepKey === 'integrity') {
      return {
        state: 'done',
        detail: run.findingCounts ? pluralize(totalFindings(run), 'finding') : 'Analyzed',
      };
    }
    if (stepKey === 'verify') {
      return {
        state: 'done',
        detail: `${VERIFICATION_META[run.verificationStatus]?.label ?? run.verificationStatus}${
          run.verificationDurationMs !== null
            ? ` · ${formatDuration(run.verificationDurationMs)}`
            : ''
        }`,
      };
    }
    return { state: 'done', detail: 'Recorded' };
  }
  if (step?.status === 'started') {
    return {
      state: run.status === 'running' ? 'active' : 'waiting',
      detail: STAGE_LABELS[stepKey] ?? 'Running',
    };
  }
  if (run.status === 'running' && run.stage === stepKey) {
    return { state: 'active', detail: 'Running' };
  }
  if (run.status === 'cancelled' || run.status === 'failed' || run.status === 'rejected') {
    return { state: 'skipped', detail: 'Not run' };
  }
  return { state: 'pending', detail: 'Waiting' };
}

function renderSignalTrace(run) {
  return html`
    <ol class="trace" aria-label="Verification stages">
      ${STAGE_STEPS.map((step, index) => {
        const { state: stepState, detail } = traceStepState(run, step.key);
        const label =
          stepState === 'done'
            ? 'Done'
            : stepState === 'active'
              ? 'In progress'
              : stepState === 'failed'
                ? 'Failed'
                : stepState === 'waiting'
                  ? 'Needs decision'
                  : stepState === 'skipped'
                    ? 'Not run'
                    : 'Waiting';
        return html`
          <li class="trace-step is-${stepState}">
            <div class="trace-label">
              <span>${index + 1}. ${step.label}</span>
              <span class="sr-only">— ${label}</span>
            </div>
            <div class="trace-detail">${detail}</div>
          </li>
        `;
      })}
    </ol>
  `;
}

function runStatusBanner(run) {
  const decision = run.approvals.at(-1);
  if (run.status === 'queued') {
    return html`
      <div class="banner banner--info" role="status">
        ${icons.runs}
        <div>
          <p class="banner-title">Queued for verification</p>
          <p class="banner-text">
            This run will snapshot the candidate, compare it to the trusted baseline, and execute
            the verification command inside sandbox confinement.
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'running') {
    return html`
      <div class="banner banner--info" role="status" aria-live="polite">
        ${icons.runs}
        <div>
          <p class="banner-title">Running · ${STAGE_LABELS[run.stage] ?? run.stage}</p>
          <p class="banner-text">
            ${
              run.stage === 'prepare'
                ? 'Copying the candidate into an isolated workspace and hashing every verification input.'
                : run.stage === 'integrity'
                  ? 'Comparing tests, assertions, configuration, CI and quality gates with the trusted baseline.'
                  : run.stage === 'verify'
                    ? 'Executing the verification command inside the sandbox. Output is captured and redacted.'
                    : 'Assembling evidence and applying the review policy.'
            }
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'passed') {
    const advisoryFindings = totalFindings(run);
    return html`
      <div class="banner banner--success">
        ${icons.check}
        <div>
          <p class="banner-title">Verification passed · ready for human review</p>
          <p class="banner-text">
            ${
              advisoryFindings > 0
                ? `The command exited 0 and deterministic analysis found ${pluralize(advisoryFindings, 'advisory finding')} but no approval-required changes. Review the findings and approve below to generate the draft PR bundle.`
                : 'The command exited 0 and deterministic analysis found no weakened or altered verification inputs. Approve below to generate the draft PR bundle.'
            }
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'needs_review') {
    return html`
      <div class="banner banner--warning">
        ${icons.alert}
        <div>
          <p class="banner-title">Verification passed · integrity findings need a human decision</p>
          <p class="banner-text">
            Existing tests or protected verification inputs changed. Review every finding and record
            a note before approving this run.
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'failed') {
    return html`
      <div class="banner banner--danger" role="alert">
        ${icons.x}
        <div>
          <p class="banner-title">Run failed</p>
          <p class="banner-text">
            ${run.errorMessage ?? 'The verification command did not complete successfully.'}
            ${run.errorCode ? html` <span class="mono">(${run.errorCode})</span>` : ''}
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'cancelled') {
    return html`
      <div class="banner">
        ${icons.x}
        <div>
          <p class="banner-title">Run cancelled</p>
          <p class="banner-text">
            ${run.errorMessage ?? 'The run was cancelled before completion.'} Retry to start a fresh
            verification.
          </p>
        </div>
      </div>
    `;
  }
  if (run.status === 'approved') {
    return html`
      <div class="banner banner--success">
        ${icons.check}
        <div>
          <p class="banner-title">
            Approved by ${decision?.reviewer ?? 'a reviewer'}
            ${run.promotedAt ? '· draft bundle generated' : '· ready for draft bundle'}
          </p>
          <p class="banner-text">
            ${
              run.promotedAt
                ? 'The idempotent draft bundle is stored with the run. Proofrail never merges or approves a pull request.'
                : 'Generate the draft bundle to hand the patch, evidence and test-integrity findings to a reviewer.'
            }
          </p>
        </div>
      </div>
    `;
  }
  return html`
    <div class="banner banner--danger">
      ${icons.x}
      <div>
        <p class="banner-title">Rejected by ${decision?.reviewer ?? 'a reviewer'}</p>
        <p class="banner-text">This run is closed. Retry to verify a new candidate snapshot.</p>
      </div>
    </div>
  `;
}

function renderFindings(run) {
  const report = run.integrityReport;
  if (report === null || report === undefined) {
    return html`
      <section class="panel" aria-labelledby="findings-heading">
        <div class="panel-head">
          <h2 id="findings-heading">Test-integrity findings</h2>
        </div>
        <div class="panel-body">
          <p class="panel-note">
            ${
              run.status === 'queued' || (run.status === 'running' && run.stage === 'prepare')
                ? 'Findings appear after the candidate snapshot is compared with the trusted baseline.'
                : 'No integrity report is available because the run stopped before analysis.'
            }
          </p>
        </div>
      </section>
    `;
  }
  if (report.findings.length === 0) {
    return html`
      <section class="panel" aria-labelledby="findings-heading">
        <div class="panel-head">
          <h2 id="findings-heading">Test-integrity findings</h2>
          <span class="panel-meta">${report.policyVersion}</span>
        </div>
        <div class="panel-body">
          <p class="panel-note">
            No weakened, removed, skipped, or altered verification inputs were detected against the
            trusted baseline.
          </p>
        </div>
      </section>
    `;
  }
  return html`
    <section class="panel" aria-labelledby="findings-heading">
      <div class="panel-head">
        <h2 id="findings-heading">Test-integrity findings</h2>
        <span class="panel-meta">
          ${pluralize(report.findings.length, 'finding')} · policy ${report.policyVersion}
        </span>
      </div>
      <div class="panel-body">
        <div class="findings-list">
          ${report.findings.map(
            (finding) => html`
              <article class="finding finding--${finding.severity}">
                <div class="finding-head">
                  ${severityBadge(finding.severity)}
                  <span class="finding-title">${finding.title}</span>
                  <span class="finding-rule">${finding.ruleId}</span>
                  ${
                    finding.approvalRequired
                      ? badge('Needs approval', 'warning')
                      : badge('Advisory', 'neutral')
                  }
                </div>
                <div class="finding-path">${finding.path}</div>
                <p class="finding-msg">${finding.message}</p>
                <details
                  class="evidence"
                  data-detail-key="finding:${finding.ruleId}:${finding.path}"
                >
                  <summary>Rule evidence</summary>
                  <pre class="code">${JSON.stringify(finding.evidence, null, 2)}</pre>
                </details>
              </article>
            `,
          )}
        </div>
      </div>
    </section>
  `;
}

function renderVerification(run) {
  const hasRun =
    run.verificationStatus !== 'pending' ||
    run.verificationStdout !== null ||
    run.verificationStderr !== null;
  return html`
    <section class="panel" aria-labelledby="verification-heading">
      <div class="panel-head">
        <h2 id="verification-heading">Independent verification</h2>
        <span class="panel-meta"
          >${VERIFICATION_META[run.verificationStatus]?.label ?? run.verificationStatus}</span
        >
      </div>
      <div class="panel-body">
        <dl class="meta-list">
          <div>
            <dt>Command</dt>
            <dd>${copyControl(run.verifyCommand, 'verification command')}</dd>
          </div>
        </dl>
        <div class="detail-grid mt-14">
          <dl class="meta-list">
            <div>
              <dt>Exit code</dt>
              <dd class="mono">
                ${run.verificationExitCode === null ? '—' : String(run.verificationExitCode)}
              </dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd class="mono">${formatDuration(run.verificationDurationMs)}</dd>
            </div>
          </dl>
          <dl class="meta-list">
            <div>
              <dt>Timeout</dt>
              <dd>
                ${String(run.verifyTimeoutSeconds)}s
                ${run.verificationTimedOut ? badge('Timed out', 'danger') : ''}
              </dd>
            </div>
            <div>
              <dt>Output capture</dt>
              <dd>
                ${
                  run.verificationStdoutTruncated || run.verificationStderrTruncated
                    ? 'Truncated at 32 KB per stream'
                    : 'Bounded and redacted'
                }
              </dd>
            </div>
          </dl>
        </div>
        ${
          !hasRun
            ? html`<p class="panel-note mt-14">
                Verification output appears here once the sandboxed command runs.
              </p>`
            : html`
                ${
                  run.verificationStdout !== null && run.verificationStdout.length > 0
                    ? html`
                        <div class="code-head">
                          <span class="code-label"
                            >stdout${run.verificationStdoutTruncated ? ' (truncated)' : ''}</span
                          >
                          <button
                            type="button"
                            class="link-button"
                            data-action="copy"
                            data-copy="${run.verificationStdout}"
                          >
                            ${icons.copy}Copy
                          </button>
                        </div>
                        <pre class="code">${run.verificationStdout}</pre>
                      `
                    : html`<p class="panel-note mt-14">No stdout was captured.</p>`
                }
                ${
                  run.verificationStderr !== null && run.verificationStderr.length > 0
                    ? html`
                        <div class="code-head">
                          <span class="code-label"
                            >stderr${run.verificationStderrTruncated ? ' (truncated)' : ''}</span
                          >
                          <button
                            type="button"
                            class="link-button"
                            data-action="copy"
                            data-copy="${run.verificationStderr}"
                          >
                            ${icons.copy}Copy
                          </button>
                        </div>
                        <pre class="code">${run.verificationStderr}</pre>
                      `
                    : ''
                }
              `
        }
      </div>
    </section>
  `;
}

function renderEvidence(run) {
  return html`
    <section class="panel" aria-labelledby="evidence-heading">
      <div class="panel-head">
        <h2 id="evidence-heading">Evidence record</h2>
        <span class="panel-meta">${pluralize(run.evidence.length, 'entry', 'entries')}</span>
      </div>
      <div class="panel-body">
        ${
          run.evidence.length === 0
            ? html`<p class="panel-note">Evidence entries are written when the run finishes.</p>`
            : html`
                <ul class="evidence-list">
                  ${run.evidence.map(
                    (item) => html`
                      <li class="evidence-item">
                        <div class="evidence-head">
                          <span class="evidence-label">${item.label}</span>
                          <span class="evidence-digest" title="${item.digest}">
                            sha256 ${shortHash(item.digest, 16)} · ${formatDateTime(item.createdAt)}
                          </span>
                        </div>
                        <details class="evidence" data-detail-key="evidence:${item.id}">
                          <summary>Recorded payload</summary>
                          <pre class="code">${JSON.stringify(item.payload, null, 2)}</pre>
                        </details>
                      </li>
                    `,
                  )}
                </ul>
              `
        }
      </div>
    </section>
  `;
}

function renderArtifacts(run) {
  if (run.artifacts.length === 0) {
    return '';
  }
  return html`
    <section class="panel" aria-labelledby="artifacts-heading">
      <div class="panel-head">
        <h2 id="artifacts-heading">Draft bundle artifacts</h2>
        <span class="panel-meta">${formatDateTime(run.promotedAt)}</span>
      </div>
      <div class="panel-body">
        <ul class="artifact-list">
          ${run.artifacts.map(
            (artifact) => html`
              <li class="artifact-item">
                <div class="artifact-info">
                  <div class="artifact-name">${artifact.filename}</div>
                  <div class="artifact-meta">
                    ${artifact.kind} · ${formatBytes(artifact.bytes)} · sha256
                    ${shortHash(artifact.sha256, 16)}
                  </div>
                </div>
                <div class="artifact-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-action="view-artifact"
                    data-focus-key="view-artifact:${artifact.kind}"
                    data-run-id="${run.id}"
                    data-kind="${artifact.kind}"
                    data-filename="${artifact.filename}"
                  >
                    View
                  </button>
                  <a
                    class="btn btn-sm"
                    data-focus-key="download-artifact:${artifact.kind}"
                    href="/api/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(artifact.kind)}"
                    download="${artifact.filename}"
                  >
                    ${icons.download}Download
                  </a>
                </div>
              </li>
            `,
          )}
        </ul>
      </div>
    </section>
  `;
}

function renderRunAside(run) {
  const decision = run.approvals.at(-1);
  const reviewable = run.status === 'passed' || run.status === 'needs_review';
  const noteRequired =
    run.status === 'needs_review' || run.approvalRequired === true || totalFindings(run) > 0;
  const noteValue = state.approval.notes.get(run.id) ?? '';
  const canRetry =
    run.status === 'failed' || run.status === 'cancelled' || run.status === 'rejected';
  const canCancel = run.status === 'queued' || run.status === 'running';

  let decisionBody;
  if (reviewable) {
    decisionBody = html`
      <form data-form="run-approval" data-run-id="${run.id}" novalidate>
        <div class="field">
          <label for="reviewer-name">Reviewer</label>
          <input
            id="reviewer-name"
            name="reviewer"
            type="text"
            maxlength="100"
            autocomplete="name"
            placeholder="Your name"
            value="${state.approval.reviewer}"
            data-input="reviewer-input"
            required
          />
        </div>
        <div class="field">
          <label for="review-note">
            Note
            <span class="optional">${noteRequired ? 'required for approval' : 'optional'}</span>
          </label>
          <textarea
            id="review-note"
            name="note"
            maxlength="2000"
            placeholder="${
              noteRequired
                ? 'Explain why these integrity findings are acceptable for approval.'
                : 'Optional context for the draft bundle.'
            }"
            data-input="approval-note"
            data-run-id="${run.id}"
          >
${noteValue}</textarea>
          <p class="field-hint">
            ${
              noteRequired
                ? 'A visible rationale is required before approving integrity exceptions.'
                : 'Recorded with the decision evidence.'
            }
          </p>
        </div>
        <div class="form-actions">
          <button
            type="submit"
            class="btn btn-primary"
            name="decision"
            value="approved"
            data-focus-key="approve-run"
          >
            ${icons.check}Approve run
          </button>
          <button
            type="submit"
            class="btn btn-danger"
            name="decision"
            value="rejected"
            data-focus-key="reject-run"
          >
            Reject
          </button>
        </div>
      </form>
    `;
  } else if (decision !== undefined) {
    decisionBody = html`
      <dl class="decision-record">
        <div>
          <dt>Decision</dt>
          <dd>
            <span class="inline-controls"
              >${decision.decision === 'approved' ? badge('Approved', 'success') : badge('Rejected', 'danger')}</span
            >
          </dd>
        </div>
        <div>
          <dt>Reviewer</dt>
          <dd>${decision.reviewer}</dd>
        </div>
        <div>
          <dt>Recorded</dt>
          <dd>${timeTag(decision.createdAt)}</dd>
        </div>
        <div>
          <dt>Note</dt>
          <dd>
            ${decision.note.length > 0 ? decision.note : html`<span class="muted">No note recorded.</span>`}
          </dd>
        </div>
      </dl>
    `;
  } else if (canCancel) {
    decisionBody = html`
      <p class="panel-note">
        A review decision becomes available after verification completes. You can cancel this run
        while it is queued or running.
      </p>
    `;
  } else {
    decisionBody = html`
      <p class="panel-note">
        This run cannot be approved. Retry to verify a fresh candidate snapshot.
      </p>
    `;
  }

  return html`
    <div class="side-card">
      <h2>Decision</h2>
      ${decisionBody}
      ${
        run.status === 'approved'
          ? html`
              <div class="form-actions mt-14">
                ${
                  run.promotedAt === null
                    ? html`<button
                        type="button"
                        class="btn btn-primary"
                        data-action="promote-run"
                        data-focus-key="promote-run"
                        data-run-id="${run.id}"
                      >
                        ${icons.flag}Generate draft bundle
                      </button>`
                    : html`<button
                        type="button"
                        class="btn btn-primary"
                        data-action="view-artifact"
                        data-focus-key="view-draft-package"
                        data-run-id="${run.id}"
                        data-kind="draft-pr"
                        data-filename="draft-pr.md"
                      >
                        ${icons.file}View draft PR package
                      </button>`
                }
              </div>
            `
          : ''
      }
      ${
        canRetry
          ? html`
              <div class="form-actions mt-14">
                <button
                  type="button"
                  class="btn"
                  data-action="retry-run"
                  data-focus-key="retry-run"
                  data-run-id="${run.id}"
                >
                  ${icons.refresh}Retry run
                </button>
              </div>
            `
          : ''
      }
      ${
        canCancel
          ? html`
              <div class="form-actions mt-14">
                <button
                  type="button"
                  class="btn btn-danger"
                  data-action="cancel-run"
                  data-focus-key="cancel-run"
                  data-run-id="${run.id}"
                >
                  Cancel run
                </button>
              </div>
            `
          : ''
      }
    </div>
    <div class="side-card">
      <h2>Run record</h2>
      <dl class="meta-list">
        <div>
          <dt>baseline</dt>
          <dd>
            <a class="link-button" href="#/baselines/${encodeURIComponent(run.baselineId)}"
              >${run.baselineId}</a
            >
            <div class="muted mono mt-2">
              ${run.baselineRef} @ ${shortHash(run.baselineCommitSha, 12)}
            </div>
          </dd>
        </div>
        <div>
          <dt>candidate</dt>
          <dd>
            <span class="mono">${run.candidateRef}</span>
            ${
              run.candidateCommitSha !== null
                ? html`<div class="muted mono mt-2">
                    commit ${shortHash(run.candidateCommitSha, 12)}
                  </div>`
                : ''
            }
            ${
              run.candidateDigest !== null
                ? html`<div class="muted mono mt-2">
                    digest ${shortHash(run.candidateDigest, 16)}
                  </div>`
                : ''
            }
          </dd>
        </div>
        <div>
          <dt>created</dt>
          <dd>${timeTag(run.createdAt)}</dd>
        </div>
        <div>
          <dt>started</dt>
          <dd>${timeTag(run.startedAt)}</dd>
        </div>
        <div>
          <dt>finished</dt>
          <dd>${timeTag(run.finishedAt)}</dd>
        </div>
        ${
          run.retryOf
            ? html`
                <div>
                  <dt>retry of</dt>
                  <dd>
                    <a class="link-button" href="#/runs/${encodeURIComponent(run.retryOf)}"
                      >${run.retryOf}</a
                    >
                  </dd>
                </div>
              `
            : ''
        }
        <div>
          <dt>attempt</dt>
          <dd class="mono">${String(run.attempt)}</dd>
        </div>
      </dl>
    </div>
  `;
}

function renderRunDetail(run) {
  return html`
    ${pageHeader({
      back: { href: '#/runs', label: 'All runs' },
      kicker: `Run ${run.id}`,
      title: `${run.repoName} verification`,
      description: `Candidate ${run.candidateRef} verified against baseline ${run.baselineId}.`,
      actions: html` ${statusBadge(run.status)} ${verificationBadge(run.verificationStatus)} `,
    })}
    ${runStatusBanner(run)}
    <div class="run-layout">
      <div class="stack">
        <section class="panel" aria-labelledby="trace-heading">
          <div class="panel-head">
            <h2 id="trace-heading">Run trace</h2>
            <span class="panel-meta">${run.verifyCommand}</span>
          </div>
          <div class="panel-body">${renderSignalTrace(run)}</div>
        </section>
        ${renderFindings(run)} ${renderVerification(run)} ${renderArtifacts(run)}
        ${renderEvidence(run)}
      </div>
      <div class="run-aside">${renderRunAside(run)}</div>
    </div>
  `;
}

async function loadBaselines({ query, signal }) {
  const offset = Math.min(
    1_000_000,
    Math.max(0, Number.parseInt(query.get('offset') ?? '0', 10) || 0),
  );
  const params = new URLSearchParams();
  params.set('limit', '100');
  if (offset > 0) {
    params.set('offset', String(offset));
  }
  const page = await apiCached(`/api/baselines?${params.toString()}`, {
    signal,
    cacheMs: 3000,
  });
  return { page, offset };
}

function renderBaselines({ page, offset }) {
  const items = page.items;
  const outOfRange = items.length === 0 && page.total > 0 && offset > 0;
  const start = items.length === 0 ? 0 : offset + 1;
  const end = offset + items.length;
  return html`
    ${pageHeader({
      title: 'Trusted baselines',
      description:
        'Immutable manifests of tests, configuration, CI and quality gates captured from a git commit before repair begins.',
      actions: html`
        <button type="button" class="btn btn-primary" data-action="open-baseline-dialog">
          ${icons.plus}Capture baseline
        </button>
      `,
    })}
    <section class="panel" aria-label="Trusted baselines">
      <div class="panel-body flush">
        ${
          items.length === 0
            ? outOfRange
              ? emptyState(
                  'No baselines on this page',
                  'The requested page is past the end of the baseline ledger.',
                  html`<button
                    type="button"
                    class="btn"
                    data-action="baselines-page"
                    data-offset="0"
                  >
                    First page
                  </button>`,
                )
              : emptyState(
                  'No trusted baselines yet',
                  'Capture a baseline from a git ref before repair begins. The manifest becomes the immutable reference for every integrity check.',
                  html`<button
                    type="button"
                    class="btn btn-primary"
                    data-action="open-baseline-dialog"
                  >
                    Capture baseline
                  </button>`,
                )
            : html`
                <div class="table-wrap">
                  <table class="ledger">
                    <thead>
                      <tr>
                        <th scope="col">Baseline</th>
                        <th scope="col">Repository</th>
                        <th scope="col">Ref</th>
                        <th scope="col">Commit</th>
                        <th scope="col" class="num">Files</th>
                        <th scope="col" class="num">Tests</th>
                        <th scope="col" class="num">Protected</th>
                        <th scope="col">Captured</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${items.map(
                        (baseline) => html`
                          <tr>
                            <td>
                              <a
                                class="run-link"
                                href="#/baselines/${encodeURIComponent(baseline.id)}"
                                >${baseline.id}</a
                              >
                            </td>
                            <td>${baseline.repoName}</td>
                            <td class="mono">${baseline.ref}</td>
                            <td class="mono">${shortHash(baseline.commitSha, 12)}</td>
                            <td class="num">${String(baseline.fileCount)}</td>
                            <td class="num">${String(baseline.testFileCount)}</td>
                            <td class="num">${String(baseline.protectedFileCount)}</td>
                            <td class="nowrap">${timeTag(baseline.createdAt)}</td>
                          </tr>
                        `,
                      )}
                    </tbody>
                  </table>
                </div>
              `
        }
      </div>
      ${
        page.total > page.limit || offset > 0
          ? html`
              <div class="pagination">
                <span class="pagination-info">
                  ${
                    items.length === 0
                      ? `Page ${String(Math.floor(offset / page.limit) + 1)} is empty`
                      : `Showing ${String(start)}–${String(end)} of ${String(page.total)}`
                  }
                </span>
                <div class="pagination-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-action="baselines-page"
                    data-focus-key="baselines-prev"
                    data-offset="${String(Math.max(0, offset - page.limit))}"
                    ${offset <= 0 ? raw('disabled') : ''}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-action="baselines-page"
                    data-focus-key="baselines-next"
                    data-offset="${String(offset + page.limit)}"
                    ${offset + items.length >= page.total ? raw('disabled') : ''}
                  >
                    Next
                  </button>
                </div>
              </div>
            `
          : ''
      }
    </section>
  `;
}

async function fetchBaselineFiles(baselineId, { signal } = {}) {
  const files = state.baselineFiles;
  const params = new URLSearchParams();
  params.set('limit', String(files.limit));
  params.set('offset', String(files.offset));
  const query = files.query.trim();
  if (query.length > 0) params.set('q', query);
  if (files.kind.length > 0) params.set('kind', files.kind);
  return await apiCached(
    `/api/baselines/${encodeURIComponent(baselineId)}/files?${params.toString()}`,
    { signal, cacheMs: 10000 },
  );
}

async function loadBaselineDetail({ params, signal }) {
  const baselineId = params.baselineId;
  const filesState = state.baselineFiles;
  if (filesState.baselineId !== baselineId) {
    if (filesState.controller !== null) {
      filesState.controller.abort();
      filesState.controller = null;
    }
    filesState.baselineId = baselineId;
    filesState.query = '';
    filesState.kind = '';
    filesState.offset = 0;
    filesState.data = null;
    filesState.error = null;
  }
  const [baseline, files] = await Promise.all([
    apiCached(`/api/baselines/${encodeURIComponent(baselineId)}`, {
      signal,
      cacheMs: 60000,
    }),
    fetchBaselineFiles(baselineId, { signal }),
  ]);
  filesState.data = files;
  filesState.error = null;
  return { baseline: baseline.baseline, files };
}

function renderBaselineFilesPanel() {
  const filesState = state.baselineFiles;
  if (filesState.error !== null) {
    return html`
      <div class="error-state" role="alert">
        <h2>Could not load manifest files</h2>
        <p>${filesState.error}</p>
        <button
          type="button"
          class="btn"
          data-action="retry-baseline-files"
          data-focus-key="retry-baseline-files"
        >
          ${icons.refresh}Try again
        </button>
      </div>
    `;
  }
  const page = filesState.data;
  if (page === null) {
    return html`<div class="inline-loading" role="status">Loading manifest…</div>`;
  }
  const hasFilters = filesState.query.trim().length > 0 || filesState.kind.length > 0;
  const outOfRange = page.items.length === 0 && page.total > 0 && filesState.offset > 0;
  if (page.items.length === 0) {
    if (outOfRange) {
      return emptyState(
        'No files on this page',
        'The requested page is past the end of this manifest.',
        html`<button type="button" class="btn" data-action="baseline-files-page" data-offset="0">
          First page
        </button>`,
      );
    }
    if (!hasFilters) {
      return emptyState(
        'No files in this manifest',
        'The captured commit contains no tracked files.',
        '',
      );
    }
    return emptyState(
      'No matching files',
      'No files in this baseline match the current search and kind filters.',
      html`<button type="button" class="btn" data-action="clear-baseline-filters">
        Clear filters
      </button>`,
    );
  }
  const start = page.offset + 1;
  const end = page.offset + page.items.length;
  return html`
    <div class="table-wrap">
      <table class="ledger">
        <thead>
          <tr>
            <th scope="col">Path</th>
            <th scope="col">Kind</th>
            <th scope="col">Details</th>
            <th scope="col" class="num">Size</th>
            <th scope="col">SHA-256</th>
          </tr>
        </thead>
        <tbody>
          ${page.items.map((file) => {
            let details = '—';
            if (file.meta?.type === 'test') {
              const meta = file.meta.value;
              details = meta.parseable
                ? `${pluralize(meta.titles.length, 'test')} · ${pluralize(meta.assertions, 'assertion')}${meta.skips > 0 ? ` · ${String(meta.skips)} skipped` : ''}`
                : 'Not parseable';
            } else if (file.meta?.type === 'package') {
              const scripts = file.meta.value.scripts;
              const count = Object.keys(scripts).length;
              details = file.meta.value.parseable
                ? `${pluralize(count, 'script')}`
                : 'Invalid package.json';
            }
            return html`
              <tr>
                <td class="mono break">${file.path}</td>
                <td>${kindBadge(file.kind)}</td>
                <td class="muted">${details}</td>
                <td class="num mono">${formatBytes(file.size)}</td>
                <td class="mono" title="${file.sha256}">${shortHash(file.sha256, 12)}</td>
              </tr>
            `;
          })}
        </tbody>
      </table>
    </div>
    <div class="pagination">
      <span class="pagination-info">
        Showing ${String(start)}–${String(end)} of ${String(page.total)} files
      </span>
      <div class="pagination-actions">
        <button
          type="button"
          class="btn btn-sm"
          data-action="baseline-files-page"
          data-focus-key="baseline-files-prev"
          data-offset="${String(Math.max(0, filesState.offset - filesState.limit))}"
          ${filesState.offset <= 0 ? raw('disabled') : ''}
        >
          Previous
        </button>
        <button
          type="button"
          class="btn btn-sm"
          data-action="baseline-files-page"
          data-focus-key="baseline-files-next"
          data-offset="${String(filesState.offset + filesState.limit)}"
          ${!page.hasMore ? raw('disabled') : ''}
        >
          Next
        </button>
      </div>
    </div>
  `;
}

function renderBaselineDetail({ baseline }) {
  const filesState = state.baselineFiles;
  return html`
    ${pageHeader({
      back: { href: '#/baselines', label: 'All baselines' },
      kicker: `${baseline.repoName} · immutable snapshot`,
      title: `Baseline ${baseline.id}`,
      description: `Trusted verification inputs captured from ${baseline.ref} at ${formatDateTime(baseline.createdAt, { withYear: true })}.`,
      actions: html`
        <button
          type="button"
          class="btn btn-primary"
          data-action="open-run-dialog"
          data-repo-id="${baseline.repoId}"
          data-baseline-id="${baseline.id}"
        >
          ${icons.play}Verify candidate
        </button>
      `,
    })}
    <section class="metric-strip" aria-label="Baseline summary">
      <div class="metric">
        <div class="metric-label">Files</div>
        <div class="metric-value">${String(baseline.fileCount)}</div>
        <div class="metric-note">${String(baseline.protectedFileCount)} protected inputs</div>
      </div>
      <div class="metric">
        <div class="metric-label">Test files</div>
        <div class="metric-value">${String(baseline.testFileCount)}</div>
        <div class="metric-note">parsed for cases and assertions</div>
      </div>
      <div class="metric metric-wide">
        <div class="metric-label">Manifest digest</div>
        <div class="mt-8">
          ${copyControl(baseline.manifestDigest, 'manifest digest', shortHash(baseline.manifestDigest, 20))}
        </div>
        <div class="metric-note mt-8">
          commit ${copyControl(baseline.commitSha, 'commit SHA', shortHash(baseline.commitSha, 20))}
        </div>
      </div>
    </section>
    <section class="panel" aria-labelledby="manifest-heading">
      <div class="panel-head">
        <h2 id="manifest-heading">Manifest files</h2>
        <span class="panel-meta">${pluralize(baseline.fileCount, 'file')}</span>
      </div>
      <div class="panel-body">
        <div class="filters">
          <div class="field grow">
            <label for="baseline-search">Search paths</label>
            <input
              id="baseline-search"
              name="q"
              type="search"
              maxlength="200"
              placeholder="tests/, package.json, config…"
              value="${filesState.query}"
              autocomplete="off"
              spellcheck="false"
              data-input="baseline-search"
            />
          </div>
          <div class="field">
            <label for="baseline-kind">Kind</label>
            <select id="baseline-kind" name="kind" data-change="baseline-kind">
              <option value="">All kinds</option>
              ${FILE_KIND_OPTIONS.map(
                (kind) =>
                  html`<option value="${kind}" ${kind === filesState.kind ? raw('selected') : ''}>
                    ${KIND_META[kind]?.label ?? kind}
                  </option>`,
              )}
            </select>
          </div>
          <button
            type="button"
            class="btn btn-ghost"
            id="clear-baseline-filters"
            data-action="clear-baseline-filters"
            ${filesState.query.length === 0 && filesState.kind.length === 0 ? raw('hidden') : ''}
          >
            Clear filters
          </button>
        </div>
      </div>
      <div id="baseline-files-panel">${renderBaselineFilesPanel()}</div>
    </section>
  `;
}

async function loadRepositories({ signal }) {
  return await apiCached('/api/repos', { signal, cacheMs: 5000 });
}

function renderRepositories(data) {
  const repos = data.items;
  return html`
    ${pageHeader({
      title: 'Repositories',
      description:
        'Local git repositories registered with this Proofrail store. Baselines and runs never leave this machine.',
      actions: html`
        <button type="button" class="btn btn-primary" data-action="open-add-repo-dialog">
          ${icons.plus}Add repository
        </button>
      `,
    })}
    ${
      repos.length === 0
        ? html`
            <section class="panel">
              ${emptyState(
                'Register your first repository',
                'Point Proofrail at a local git repository. You can capture a trusted baseline at HEAD and start verifying candidate repairs right away.',
                html`<button
                  type="button"
                  class="btn btn-primary"
                  data-action="open-add-repo-dialog"
                >
                  Add repository
                </button>`,
              )}
            </section>
          `
        : html`
            <div class="repo-grid">
              ${repos.map(
                (repo) => html`
                  <article class="repo-card">
                    <div class="repo-main">
                      <h2 class="repo-name">${repo.name}</h2>
                      <p class="repo-path">${repo.path}</p>
                      <ul class="repo-stats">
                        <li><strong>${String(repo.baselineCount)}</strong> baselines</li>
                        <li><strong>${String(repo.runCount)}</strong> runs</li>
                        <li>
                          latest baseline:
                          ${
                            repo.latestBaseline
                              ? html`<a
                                  class="link-button"
                                  href="#/baselines/${encodeURIComponent(repo.latestBaseline.id)}"
                                  >${shortHash(repo.latestBaseline.commitSha, 10)}</a
                                >`
                              : html`<span class="muted">none</span>`
                          }
                        </li>
                        <li>
                          latest run:
                          ${
                            repo.latestRun
                              ? html`<a
                                  class="link-button"
                                  href="#/runs/${encodeURIComponent(repo.latestRun.id)}"
                                  >${runStatusLabel(repo.latestRun.status)}</a
                                >`
                              : html`<span class="muted">none</span>`
                          }
                        </li>
                      </ul>
                      <p class="repo-command">
                        Suggested verification:
                        ${
                          repo.suggestedVerifyCommand
                            ? html`<code>${repo.suggestedVerifyCommand}</code>`
                            : html`<span class="muted">no test command detected</span>`
                        }
                      </p>
                    </div>
                    <div class="repo-actions">
                      <button
                        type="button"
                        class="btn btn-sm"
                        data-action="open-baseline-dialog"
                        data-repo-id="${repo.id}"
                      >
                        ${icons.baselines}Capture baseline
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        data-action="open-run-dialog"
                        data-repo-id="${repo.id}"
                      >
                        ${icons.play}Start verification
                      </button>
                      <a
                        class="btn btn-sm btn-ghost"
                        href="#/runs?repo=${encodeURIComponent(repo.id)}"
                        >View runs</a
                      >
                    </div>
                  </article>
                `,
              )}
            </div>
          `
    }
  `;
}

async function loadPolicy({ signal }) {
  const [policy, health] = await Promise.all([
    apiCached('/api/policy', { signal, cacheMs: 60000 }),
    api('/api/health', { signal }),
  ]);
  return { policy, health };
}

function renderPolicy({ policy, health }) {
  const degraded = health.status !== 'ok';
  return html`
    ${pageHeader({
      title: 'Policy & system',
      description:
        'The deterministic rulebook applied to every candidate, plus the runtime and confinement state of this Proofrail instance.',
    })}
    ${
      degraded
        ? html`
            <div class="banner banner--warning" role="status">
              ${icons.alert}
              <div>
                <p class="banner-title">Runtime is degraded</p>
                <p class="banner-text">
                  ${
                    health.verificationReady
                      ? 'The store is not responding normally. Restart Proofrail and check the store directory.'
                      : `Independent verification is unavailable: ${health.sandbox.detail}. Runs fail closed.`
                  }
                </p>
              </div>
            </div>
          `
        : ''
    }
    <div class="overview-grid">
      <section class="panel" aria-labelledby="policy-heading">
        <div class="panel-head">
          <h2 id="policy-heading">Integrity rulebook</h2>
          <span class="panel-meta"
            >policy ${policy.policy.version} · ${pluralize(policy.rules.length, 'rule')}</span
          >
        </div>
        <div class="panel-body flush">
          <div class="table-wrap">
            <table class="ledger">
              <thead>
                <tr>
                  <th scope="col">Severity</th>
                  <th scope="col">Rule</th>
                  <th scope="col">Description</th>
                  <th scope="col">Approval</th>
                </tr>
              </thead>
              <tbody>
                ${policy.rules.map(
                  (rule) => html`
                    <tr>
                      <td>${severityBadge(rule.severity)}</td>
                      <td>
                        <span class="cell-main">${rule.title}</span>
                        <span class="cell-sub mono">${rule.id}</span>
                      </td>
                      <td class="soft">${rule.description}</td>
                      <td>
                        ${
                          rule.approvalRequired
                            ? badge('Required', 'warning')
                            : badge('Advisory', 'neutral')
                        }
                      </td>
                    </tr>
                  `,
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
      <div class="stack">
        <div class="side-card">
          <h2>Runtime health</h2>
          <ul class="side-list">
            <li><span class="label">Status</span><span class="value">${health.status}</span></li>
            <li>
              <span class="label">Version</span><span class="value mono">${health.version}</span>
            </li>
            <li><span class="label">Node</span><span class="value mono">${health.node}</span></li>
            <li>
              <span class="label">Platform</span><span class="value mono">${health.platform}</span>
            </li>
            <li>
              <span class="label">Database</span><span class="value">${health.database}</span>
            </li>
            <li>
              <span class="label">Uptime</span
              ><span class="value">${formatUptime(health.uptimeSeconds)}</span>
            </li>
          </ul>
        </div>
        <div class="side-card">
          <h2>Sandbox confinement</h2>
          <p class="panel-note mb-12">
            Verification commands execute inside required confinement with no inherited secrets,
            deny-by-default network, and write access limited to the run workspace.
          </p>
          <ul class="side-list">
            <li>
              <span class="label">Backend</span>
              <span class="value mono">${health.sandbox.backend}</span>
            </li>
            <li>
              <span class="label">Verification ready</span>
              <span class="value"
                >${health.verificationReady ? badge('Ready', 'success') : badge('Unavailable', 'danger')}</span
              >
            </li>
          </ul>
          <p class="panel-note">${health.sandbox.detail}</p>
        </div>
      </div>
    </div>
  `;
}

function renderNotFound() {
  return html`
    ${pageHeader({
      title: 'Page not found',
      description: 'That route does not exist in this Proofrail workspace.',
      actions: html`<a class="btn btn-primary" href="#/">Back to overview</a>`,
    })}
  `;
}

const VIEWS = {
  overview: { load: loadOverview, render: renderOverview },
  runs: { load: loadRuns, render: renderRuns },
  'run-detail': { load: loadRunDetail, render: renderRunDetail },
  baselines: { load: loadBaselines, render: renderBaselines },
  'baseline-detail': { load: loadBaselineDetail, render: renderBaselineDetail },
  repos: { load: loadRepositories, render: renderRepositories },
  policy: { load: loadPolicy, render: renderPolicy },
  'not-found': { load: null, render: renderNotFound },
};

/* ------------------------------------------------------------------ */
/* Rendering lifecycle                                                 */
/* ------------------------------------------------------------------ */

function buildFocusPath(element) {
  const parts = [];
  let current = element;
  while (current !== null && current !== main && current.parentElement !== null) {
    const index = [...current.parentElement.children].indexOf(current);
    parts.unshift(`${current.tagName.toLowerCase()}:nth-child(${String(index + 1)})`);
    current = current.parentElement;
  }
  return parts.join(' > ');
}

function captureFocus() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !main.contains(active)) {
    return null;
  }
  const info = {
    id: active.id,
    tag: active.tagName,
    focusKey: active.dataset.focusKey ?? null,
    path: buildFocusPath(active),
    selectionStart: null,
    selectionEnd: null,
  };
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    info.selectionStart = active.selectionStart;
    info.selectionEnd = active.selectionEnd;
  }
  return info;
}

function restoreFocus(info) {
  if (info === null) {
    return false;
  }
  let target = info.id ? document.getElementById(info.id) : null;
  if ((target === null || !main.contains(target)) && info.focusKey !== null) {
    try {
      target = main.querySelector(`[data-focus-key="${CSS.escape(info.focusKey)}"]`);
    } catch {
      target = null;
    }
  }
  if (
    (target === null || !main.contains(target)) &&
    info.id.length === 0 &&
    info.focusKey === null &&
    info.path.length > 0
  ) {
    try {
      const candidate = main.querySelector(info.path);
      if (candidate instanceof HTMLElement && candidate.tagName === info.tag) {
        target = candidate;
      }
    } catch {
      target = null;
    }
  }
  if (!(target instanceof HTMLElement) || !main.contains(target)) {
    return false;
  }
  target.focus({ preventScroll: true });
  if (document.activeElement !== target) {
    return false;
  }
  if (
    typeof info.selectionStart === 'number' &&
    typeof info.selectionEnd === 'number' &&
    (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
  ) {
    try {
      target.setSelectionRange(info.selectionStart, info.selectionEnd);
    } catch {
      // Some input types do not support selection ranges.
    }
  }
  return true;
}

function captureOpenDetails() {
  const keys = new Set();
  for (const detail of main.querySelectorAll('details[data-detail-key]')) {
    if (detail instanceof HTMLDetailsElement && detail.open && detail.dataset.detailKey) {
      keys.add(detail.dataset.detailKey);
    }
  }
  return keys;
}

function restoreOpenDetails(keys) {
  for (const detail of main.querySelectorAll('details[data-detail-key]')) {
    if (
      detail instanceof HTMLDetailsElement &&
      detail.dataset.detailKey &&
      keys.has(detail.dataset.detailKey)
    ) {
      detail.open = true;
    }
  }
}

function applyViewHtml(
  fragment,
  { focusInfo = null, scrollTop = false, focusMain = false, detailsKeys = null } = {},
) {
  const value =
    fragment instanceof Object && 'value' in fragment ? fragment.value : String(fragment);
  if (value !== state.lastHtml) {
    renderHtml(main, fragment);
    state.lastHtml = value;
    if (detailsKeys !== null) {
      restoreOpenDetails(detailsKeys);
    }
  }
  const hadFocus = focusInfo !== null;
  const restored = hadFocus ? restoreFocus(focusInfo) : false;
  if (!restored && (focusMain || hadFocus)) {
    main.focus({ preventScroll: true });
  }
  if (scrollTop) {
    window.scrollTo(0, 0);
  }
}

function clearLoadingTimer() {
  if (state.loadingTimer !== null) {
    window.clearTimeout(state.loadingTimer);
    state.loadingTimer = null;
  }
}

async function renderRoute({ focusMain = false, focusInfo = null } = {}) {
  clearLoadingTimer();
  clearBaselinePanelLoading();
  if (baselineSearchTimer !== null) {
    window.clearTimeout(baselineSearchTimer);
    baselineSearchTimer = null;
  }
  if (state.eventRefreshTimer !== null) {
    window.clearTimeout(state.eventRefreshTimer);
    state.eventRefreshTimer = null;
  }
  if (state.refreshController !== null) {
    state.refreshController.abort();
    state.refreshController = null;
  }
  if (state.baselineFiles.controller !== null) {
    state.baselineFiles.controller.abort();
    state.baselineFiles.controller = null;
  }
  if (baselineLoadController !== null) {
    baselineLoadController.abort();
    baselineLoadController = null;
  }
  state.refreshToken += 1;
  const route = parseHash();
  const previousPath = state.route?.path;
  const samePath = previousPath === route.path;
  const focusAtStart = focusInfo;
  const definition = resolveRoute(route);
  state.route = { ...route, ...definition };
  updateNav(definition.nav);
  document.title = `${definition.title} · Proofrail`;

  if (state.controller !== null) {
    state.controller.abort();
  }
  const controller = new AbortController();
  state.controller = controller;
  const token = ++state.token;

  // Close any open dialog when navigating via browser history.
  const openDialogElement = document.querySelector('#dialog-root dialog[open]');
  if (openDialogElement !== null) {
    openDialogElement.close();
  }

  if (definition.id === 'not-found') {
    state.data = null;
    main.removeAttribute('aria-busy');
    const appliedFocus = samePath ? focusAtStart : null;
    applyViewHtml(VIEWS['not-found'].render(), {
      scrollTop: previousPath !== route.path,
      focusMain,
      focusInfo: appliedFocus,
    });
    return;
  }

  const viewDef = VIEWS[definition.id];
  main.setAttribute('aria-busy', 'true');
  state.loadingTimer = window.setTimeout(() => {
    if (
      Object.is(state.token, token) &&
      Object.is(state.controller, controller) &&
      !controller.signal.aborted
    ) {
      // Only show a skeleton for genuinely slow loads to avoid flashing on local requests.
      renderHtml(main, skeletonPanel());
      state.lastHtml = main.innerHTML;
    }
  }, 180);

  try {
    const data = await viewDef.load({
      signal: controller.signal,
      params: definition.params ?? {},
      query: route.query,
      route,
    });
    if (!Object.is(state.token, token) || controller.signal.aborted) {
      return;
    }
    clearLoadingTimer();
    main.removeAttribute('aria-busy');
    state.data = data;
    const fragment = viewDef.render(data);
    const appliedFocus = samePath ? focusAtStart : null;
    state.lastHtml = '';
    applyViewHtml(fragment, {
      scrollTop: previousPath !== route.path,
      focusMain,
      focusInfo: appliedFocus,
    });
  } catch (error) {
    if (isAbortError(error) || !Object.is(state.token, token)) {
      return;
    }
    clearLoadingTimer();
    main.removeAttribute('aria-busy');
    const title =
      error instanceof ApiError && error.status === 404 ? 'Not found' : 'Unable to load this view';
    const description =
      error instanceof ApiError
        ? error.status === 404
          ? 'The requested run or baseline does not exist in this store.'
          : error.message
        : 'Something went wrong while loading Proofrail.';
    state.lastHtml = '';
    renderHtml(main, errorPanel(title, description));
    state.lastHtml = main.innerHTML;
    if (previousPath !== route.path) {
      window.scrollTo(0, 0);
    }
    if (focusMain) {
      main.focus({ preventScroll: true });
    }
  }
}

async function refreshRoute({ silent = true, focusMain = false } = {}) {
  if (state.route === null) {
    return;
  }
  const route = parseHash();
  const definition = resolveRoute(route);
  const viewDef = VIEWS[definition.id];
  if (definition.id === 'not-found' || viewDef === undefined || viewDef.load === null) {
    return;
  }
  if (!silent) {
    await renderRoute({ focusMain });
    return;
  }
  const token = state.token;
  const refreshToken = ++state.refreshToken;
  if (state.refreshController !== null) {
    state.refreshController.abort();
  }
  const controller = new AbortController();
  state.refreshController = controller;
  const routeHash = window.location.hash;
  try {
    const data = await viewDef.load({
      signal: controller.signal,
      params: definition.params ?? {},
      query: route.query,
      route,
    });
    if (
      !Object.is(state.token, token) ||
      !Object.is(state.refreshToken, refreshToken) ||
      controller.signal.aborted ||
      window.location.hash !== routeHash
    ) {
      return;
    }
    state.data = data;
    const fragment = viewDef.render(data);
    const focusInfo = captureFocus();
    const detailsKeys = captureOpenDetails();
    applyViewHtml(fragment, { focusInfo, detailsKeys });
  } catch (error) {
    if (isAbortError(error) || !Object.is(state.refreshToken, refreshToken)) {
      return;
    }
    if (error instanceof ApiError && error.status === 404 && Object.is(state.token, token)) {
      // Resource disappeared; re-render to show the not-found state.
      await renderRoute({ focusMain: false });
    }
  } finally {
    if (Object.is(state.refreshController, controller)) {
      state.refreshController = null;
    }
  }
}

function scheduleRefresh() {
  if (state.eventRefreshTimer !== null) {
    return;
  }
  state.eventRefreshTimer = window.setTimeout(() => {
    state.eventRefreshTimer = null;
    void refreshRoute({ silent: true });
  }, 90);
}

function scheduleRefreshDelayed(delay = 90) {
  if (state.eventRefreshTimer !== null) {
    window.clearTimeout(state.eventRefreshTimer);
  }
  state.eventRefreshTimer = window.setTimeout(() => {
    state.eventRefreshTimer = null;
    void refreshRoute({ silent: true });
  }, delay);
}

/* ------------------------------------------------------------------ */
/* Event stream                                                        */
/* ------------------------------------------------------------------ */

function connectEvents() {
  if (state.eventSource !== null) {
    state.eventSource.onopen = null;
    state.eventSource.onerror = null;
    state.eventSource.onmessage = null;
    state.eventSource.close();
  }
  setLiveState('connecting');
  const source = new EventSource('/api/events');
  state.eventSource = source;

  source.onopen = () => {
    if (!Object.is(state.eventSource, source)) {
      return;
    }
    const reconnected = state.hadConnection;
    state.hadConnection = true;
    setLiveState('online');
    if (reconnected) {
      invalidateLedgerCaches();
      scheduleRefreshDelayed(10);
    }
  };

  source.onerror = () => {
    if (!Object.is(state.eventSource, source)) {
      return;
    }
    if (navigator.onLine === false) {
      setLiveState('offline');
    } else {
      setLiveState('reconnecting');
    }
  };

  source.onmessage = (message) => {
    if (!Object.is(state.eventSource, source)) {
      return;
    }
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (event === null || typeof event !== 'object') {
      return;
    }
    handleServerEvent(event);
  };
}

const RUN_EVENT_TYPES = new Set([
  'run.created',
  'run.updated',
  'run.finished',
  'run.decided',
  'run.cancel_requested',
  'run.promoted',
  'run.promotion_queued',
  'run.promotion_failed',
]);

function routeNeedsRefresh(type, payload) {
  const route = state.route;
  if (route === null) {
    return false;
  }
  if (type === 'repository.created') {
    return route.id === 'overview' || route.id === 'repos' || route.id === 'runs';
  }
  if (type === 'baseline.created') {
    return route.id === 'overview' || route.id === 'repos' || route.id === 'baselines';
  }
  if (RUN_EVENT_TYPES.has(type)) {
    if (route.id === 'run-detail') {
      return route.params?.runId === payload.runId;
    }
    return route.id === 'overview' || route.id === 'runs' || route.id === 'repos';
  }
  return false;
}

function handleServerEvent(event) {
  const type = typeof event.type === 'string' ? event.type : '';
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  if (type === 'run.finished') {
    const status = String(payload.status ?? '');
    const onThisRun =
      state.route?.id === 'run-detail' && state.route.params?.runId === payload.runId;
    if (!onThisRun && (status === 'passed' || status === 'needs_review' || status === 'failed')) {
      const tone = status === 'failed' ? 'error' : 'info';
      showToast(
        `Run ${String(payload.runId).slice(-8)} ${runStatusLabel(status).toLowerCase()}.`,
        tone,
      );
    }
  }
  if (type === 'repository.created') {
    invalidateApiCache('/api/repos');
  } else if (type === 'baseline.created') {
    invalidateApiCache('/api/repos');
    invalidateApiCache('/api/baselines');
  } else if (RUN_EVENT_TYPES.has(type)) {
    invalidateApiCache('/api/repos');
  }
  if (routeNeedsRefresh(type, payload)) {
    scheduleRefresh();
  }
}

/* ------------------------------------------------------------------ */
/* Dialogs and mutations                                               */
/* ------------------------------------------------------------------ */

function closeTopDialog() {
  const dialog = document.querySelector('#dialog-root dialog[open]');
  if (dialog !== null) {
    dialog.close();
  }
}

function openAddRepoDialog() {
  openDialog({
    title: 'Add repository',
    description:
      'Register a local git repository. Proofrail reads repository files locally and never uploads them.',
    body: html`
      <form data-form="add-repo" novalidate>
        <div class="field">
          <label for="repo-path">Repository path</label>
          <input
            id="repo-path"
            name="path"
            type="text"
            maxlength="4096"
            required
            autocomplete="off"
            spellcheck="false"
            placeholder="/path/to/your/repo"
          />
          <p class="field-hint">Accepts a repository root or any directory inside it.</p>
        </div>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary">Add repository</button>
          <button type="button" class="btn btn-ghost" data-dialog-close>Cancel</button>
        </div>
      </form>
    `,
  });
}

async function openBaselineDialog(presetRepoId) {
  if (state.dialogOpening) {
    return;
  }
  state.dialogOpening = true;
  try {
    let repos;
    try {
      repos = (await apiCached('/api/repos', { cacheMs: 5000 })).items;
    } catch (error) {
      showToast(
        error instanceof ApiError ? error.message : 'Unable to load repositories.',
        'error',
      );
      return;
    }
    if (repos.length === 0) {
      showToast('Register a repository before capturing a baseline.', 'info');
      navigate('#/repos');
      return;
    }
    const selectedRepoId = presetRepoId ?? repos[0].id;
    const presetRepo = repos.find((repo) => repo.id === selectedRepoId);
    if (presetRepoId !== undefined && presetRepo === undefined) {
      showToast('Repository not found.', 'error');
      return;
    }
    openDialog({
      title: 'Capture trusted baseline',
      description:
        'Snapshot tests, configuration, CI and quality gates from a git commit. Local .env files are never included.',
      body: html`
        <form data-form="capture-baseline" novalidate>
          <div class="field">
            <label for="baseline-repo">Repository</label>
            ${
              presetRepo !== undefined
                ? html`
                    <input type="hidden" name="repoId" value="${presetRepo.id}" />
                    <input id="baseline-repo" type="text" value="${presetRepo.name}" disabled />
                  `
                : html`
                    <select id="baseline-repo" name="repoId">
                      ${repos.map(
                        (repo) =>
                          html`<option
                            value="${repo.id}"
                            ${repo.id === selectedRepoId ? raw('selected') : ''}
                          >
                            ${repo.name}
                          </option>`,
                      )}
                    </select>
                  `
            }
          </div>
          <div class="field">
            <label for="baseline-ref">Git ref</label>
            <input
              id="baseline-ref"
              name="ref"
              type="text"
              maxlength="255"
              value="HEAD"
              required
              autocomplete="off"
              spellcheck="false"
            />
            <p class="field-hint">Commit, branch, or tag. Resolves to an immutable commit SHA.</p>
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">Capture baseline</button>
            <button type="button" class="btn btn-ghost" data-dialog-close>Cancel</button>
          </div>
        </form>
      `,
    });
  } finally {
    state.dialogOpening = false;
  }
}

function repositoryOptionsHtml(repos, selectedId) {
  return repos.map(
    (repo) =>
      html`<option value="${repo.id}" ${repo.id === selectedId ? raw('selected') : ''}>
        ${repo.name}
      </option>`,
  );
}

async function populateRunDialogBaselines(dialog, repoId, selectBaselineId = null) {
  const form = dialog.querySelector('form[data-form="start-run"]');
  if (form === null) return;
  const select = form.querySelector('select[name="baselineId"]');
  const note = form.querySelector('#run-baseline-note');
  if (!(select instanceof HTMLSelectElement) || note === null) return;
  if (baselineLoadController !== null) {
    baselineLoadController.abort();
  }
  const sequence = ++baselineLoadSequence;
  const controller = new AbortController();
  baselineLoadController = controller;
  select.disabled = true;
  select.innerHTML = '<option value="">Loading baselines…</option>';
  note.textContent = 'Loading baselines…';
  try {
    const page = await apiCached(`/api/baselines?repoId=${encodeURIComponent(repoId)}&limit=100`, {
      signal: controller.signal,
      cacheMs: 5000,
    });
    if (sequence !== baselineLoadSequence || controller.signal.aborted || !dialog.isConnected) {
      return;
    }
    let items = page.items;
    if (selectBaselineId !== null && !items.some((item) => item.id === selectBaselineId)) {
      try {
        const detail = await apiCached(`/api/baselines/${encodeURIComponent(selectBaselineId)}`, {
          signal: controller.signal,
          cacheMs: 60000,
        });
        if (detail.baseline?.repoId === repoId) {
          items = [detail.baseline, ...items];
        }
      } catch (error) {
        if (
          isAbortError(error) ||
          sequence !== baselineLoadSequence ||
          controller.signal.aborted ||
          !dialog.isConnected
        ) {
          return;
        }
      }
      if (sequence !== baselineLoadSequence || controller.signal.aborted || !dialog.isConnected) {
        return;
      }
    }
    if (items.length === 0) {
      select.innerHTML = '<option value="">No trusted baseline yet</option>';
      note.innerHTML = html`
        This repository has no trusted baseline. Capture one at HEAD before verifying.
        <button
          type="button"
          class="link-button"
          data-action="dialog-capture-baseline"
          data-repo-id="${repoId}"
        >
          Capture baseline now
        </button>
      `.value;
      select.disabled = true;
      return;
    }
    const targetId =
      selectBaselineId !== null && items.some((item) => item.id === selectBaselineId)
        ? selectBaselineId
        : items[0].id;
    select.innerHTML = items
      .map(
        (baseline) =>
          html`<option value="${baseline.id}" ${baseline.id === targetId ? raw('selected') : ''}>
            ${shortHash(baseline.commitSha, 10)} · ${baseline.ref} ·
            ${formatDateTime(baseline.createdAt)}
          </option>`.value,
      )
      .join('');
    select.disabled = false;
    note.textContent = `${pluralize(items.length, 'baseline')} available for this repository.`;
  } catch (error) {
    if (isAbortError(error) || sequence !== baselineLoadSequence || !dialog.isConnected) {
      return;
    }
    select.innerHTML = '<option value="">Unable to load baselines</option>';
    select.disabled = true;
    note.textContent = error instanceof ApiError ? error.message : 'Unable to load baselines.';
  } finally {
    if (baselineLoadController === controller) {
      baselineLoadController = null;
    }
  }
}

async function openRunDialog(presetRepoId, presetBaselineId = null) {
  if (state.dialogOpening) {
    return;
  }
  state.dialogOpening = true;
  try {
    let repos;
    try {
      repos = (await apiCached('/api/repos', { cacheMs: 5000 })).items;
    } catch (error) {
      showToast(
        error instanceof ApiError ? error.message : 'Unable to load repositories.',
        'error',
      );
      return;
    }
    if (repos.length === 0) {
      showToast('Register a repository before starting verification.', 'info');
      navigate('#/repos');
      return;
    }
    if (presetRepoId !== undefined && !repos.some((repo) => repo.id === presetRepoId)) {
      showToast('Repository not found.', 'error');
      return;
    }
    const selectedRepoId = presetRepoId ?? repos[0].id;
    const selectedRepo = repos.find((repo) => repo.id === selectedRepoId) ?? repos[0];
    const dialogRef = openDialog({
      title: 'Start verification',
      description:
        'Snapshot a candidate, compare it to a trusted baseline, and run the verification command in required sandbox confinement.',
      body: html`
        <form data-form="start-run" novalidate>
          <div class="field">
            <label for="run-repo">Repository</label>
            <select id="run-repo" name="repoId">
              ${repositoryOptionsHtml(repos, selectedRepoId)}
            </select>
          </div>
          <div class="field">
            <label for="run-baseline">Trusted baseline</label>
            <select id="run-baseline" name="baselineId" disabled>
              <option value="">Loading baselines…</option>
            </select>
            <p class="field-hint" id="run-baseline-note">Loading baselines…</p>
          </div>
          <div class="field">
            <label for="run-candidate">Candidate</label>
            <input
              id="run-candidate"
              name="candidateRef"
              type="text"
              maxlength="255"
              value="working-tree"
              required
              autocomplete="off"
              spellcheck="false"
            />
            <p class="field-hint">
              Use <code>working-tree</code> for uncommitted local changes, or a commit, branch, or
              tag for an immutable checkout. Git-ref checkouts run without local dependencies.
            </p>
          </div>
          <div class="field">
            <label for="run-command">Verification command</label>
            <input
              id="run-command"
              name="verifyCommand"
              type="text"
              maxlength="1000"
              value="${selectedRepo.suggestedVerifyCommand}"
              required
              autocomplete="off"
              spellcheck="false"
              placeholder="npm test"
            />
            <p class="field-hint">
              Runs in the isolated workspace with a sanitized environment and no network.
            </p>
          </div>
          <div class="field">
            <label for="run-timeout">Timeout (seconds)</label>
            <input
              id="run-timeout"
              name="verifyTimeoutSeconds"
              type="number"
              min="1"
              max="600"
              step="1"
              value="120"
              required
            />
          </div>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">${icons.play}Start verification</button>
            <button type="button" class="btn btn-ghost" data-dialog-close>Cancel</button>
          </div>
        </form>
      `,
    });
    const form = dialogRef.dialog.querySelector('form[data-form="start-run"]');
    if (form === null) return;
    const repoSelect = form.querySelector('select[name="repoId"]');
    const commandInput = form.querySelector('input[name="verifyCommand"]');
    let lastSuggestion = selectedRepo.suggestedVerifyCommand;
    let commandTouched = false;

    void populateRunDialogBaselines(dialogRef.dialog, selectedRepoId, presetBaselineId);

    repoSelect?.addEventListener('change', () => {
      const repoId = repoSelect.value;
      const repo = repos.find((entry) => entry.id === repoId);
      if (repo !== undefined && commandInput instanceof HTMLInputElement) {
        if (!commandTouched || commandInput.value === lastSuggestion) {
          commandInput.value = repo.suggestedVerifyCommand;
          lastSuggestion = repo.suggestedVerifyCommand;
        }
      }
      setFormError(form, '');
      void populateRunDialogBaselines(dialogRef.dialog, repoId);
    });
    commandInput?.addEventListener('input', () => {
      commandTouched = true;
    });
  } finally {
    state.dialogOpening = false;
  }
}

async function openArtifactDialog({ runId, kind, filename }) {
  const dialogRef = openDialog({
    title: filename,
    description:
      'Draft bundle artifact generated by Proofrail. Proofrail never merges or approves pull requests.',
    body: html`
      <p class="panel-note" id="artifact-status" role="status">Loading artifact…</p>
      <div class="form-actions">
        <a
          class="btn btn-sm"
          href="/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(kind)}"
          download="${filename}"
        >
          ${icons.download}Download
        </a>
        <button type="button" class="btn btn-sm btn-ghost" data-dialog-close>Close</button>
      </div>
    `,
  });
  dialogRef.dialog.classList.add('modal--wide');
  const body = dialogRef.body;
  if (body === null) return;
  const url = `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(kind)}`;
  let activeController = new AbortController();
  let loading = false;
  dialogRef.dialog.addEventListener(
    'close',
    () => {
      activeController.abort();
    },
    { once: true },
  );
  const showError = (message) => {
    const status = body.querySelector('#artifact-status');
    if (!(status instanceof HTMLElement)) {
      return;
    }
    status.className = 'form-error';
    status.setAttribute('role', 'alert');
    status.replaceChildren();
    status.append(document.createTextNode(`${message} `));
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'link-button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      void load();
    });
    status.append(retry);
  };
  const load = async () => {
    if (loading || !dialogRef.dialog.isConnected) {
      return;
    }
    loading = true;
    activeController.abort();
    const controller = new AbortController();
    activeController = controller;
    const status = body.querySelector('#artifact-status');
    if (status instanceof HTMLElement) {
      status.className = 'panel-note';
      status.setAttribute('role', 'status');
      status.textContent = 'Loading artifact…';
    }
    for (const previous of body.querySelectorAll('[data-artifact-content]')) {
      previous.remove();
    }
    try {
      const text = await apiText(url, {
        headers: { Accept: 'text/plain' },
        signal: controller.signal,
        timeoutMs: 30000,
      });
      if (!dialogRef.dialog.isConnected || controller.signal.aborted) {
        return;
      }
      const currentStatus = body.querySelector('#artifact-status');
      if (currentStatus !== null) {
        currentStatus.remove();
      }
      const head = document.createElement('div');
      head.className = 'code-head';
      head.dataset.artifactContent = 'true';
      const label = document.createElement('span');
      label.className = 'code-label';
      label.textContent = `${formatBytes(new Blob([text]).size)} · sanitized evidence`;
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'link-button';
      copyButton.innerHTML = `${icons.copy.value}Copy`;
      copyButton.addEventListener('click', async () => {
        const copied = await copyText(text);
        showToast(
          copied ? 'Copied artifact to clipboard.' : 'Unable to copy artifact.',
          copied ? 'info' : 'error',
        );
      });
      head.append(label, copyButton);
      const pre = document.createElement('pre');
      pre.className = 'code';
      pre.dataset.artifactContent = 'true';
      pre.textContent = text;
      const actions = body.querySelector('.form-actions');
      body.insertBefore(head, actions);
      body.insertBefore(pre, actions);
    } catch (error) {
      if (isAbortError(error) || !dialogRef.dialog.isConnected) {
        return;
      }
      showError(
        error instanceof ApiError
          ? error.message
          : 'Unable to reach Proofrail while loading the artifact.',
      );
    } finally {
      loading = false;
    }
  };
  await load();
}

function showBaselinePanelLoading() {
  const filesState = state.baselineFiles;
  if (filesState.loadingTimer !== null) {
    window.clearTimeout(filesState.loadingTimer);
  }
  filesState.loadingTimer = window.setTimeout(() => {
    filesState.loadingTimer = null;
    const panel = document.getElementById('baseline-files-panel');
    if (panel !== null && state.route?.id === 'baseline-detail') {
      panel.setAttribute('aria-busy', 'true');
      renderHtml(panel, html`<div class="inline-loading" role="status">Loading manifest…</div>`);
    }
  }, 140);
}

function clearBaselinePanelLoading() {
  const filesState = state.baselineFiles;
  if (filesState.loadingTimer !== null) {
    window.clearTimeout(filesState.loadingTimer);
    filesState.loadingTimer = null;
  }
  const panel = document.getElementById('baseline-files-panel');
  if (panel !== null) {
    panel.removeAttribute('aria-busy');
  }
}

function updateBaselineFilterClear() {
  const button = document.getElementById('clear-baseline-filters');
  if (button === null) return;
  const filesState = state.baselineFiles;
  const search = document.getElementById('baseline-search');
  const kind = document.getElementById('baseline-kind');
  const hasQuery =
    (search instanceof HTMLInputElement ? search.value : filesState.query).trim().length > 0;
  const hasKind = (kind instanceof HTMLSelectElement ? kind.value : filesState.kind).length > 0;
  button.hidden = !hasQuery && !hasKind;
  button.disabled = !hasQuery && !hasKind;
}

async function loadBaselineFilesPanel({ focusInfo = null } = {}) {
  const filesState = state.baselineFiles;
  if (filesState.baselineId === null) return;
  if (filesState.controller !== null) {
    filesState.controller.abort();
  }
  const controller = new AbortController();
  filesState.controller = controller;
  const baselineId = filesState.baselineId;
  try {
    const data = await fetchBaselineFiles(baselineId, { signal: controller.signal });
    if (controller.signal.aborted || filesState.baselineId !== baselineId) {
      return;
    }
    filesState.data = data;
    filesState.error = null;
  } catch (error) {
    if (isAbortError(error)) {
      return;
    }
    filesState.error = error instanceof ApiError ? error.message : 'Unable to load manifest files.';
  }
  clearBaselinePanelLoading();
  const panel = document.getElementById('baseline-files-panel');
  if (panel !== null && state.route?.id === 'baseline-detail') {
    renderHtml(panel, renderBaselineFilesPanel());
    restoreFocus(focusInfo);
  }
}

let baselineSearchTimer = null;

const actionHandlers = {
  'skip-to-main'() {
    main.focus({ preventScroll: true });
    main.scrollIntoView({ block: 'start' });
  },
  async 'retry-view'() {
    await renderRoute({ focusMain: true });
  },
  'open-add-repo-dialog'() {
    void openAddRepoDialog();
  },
  'open-baseline-dialog'(element) {
    void openBaselineDialog(element.dataset.repoId ?? undefined);
  },
  'open-run-dialog'(element) {
    void openRunDialog(element.dataset.repoId ?? undefined, element.dataset.baselineId ?? null);
  },
  async 'dialog-capture-baseline'(element) {
    const dialog = element.closest('dialog');
    const form = dialog?.querySelector('form[data-form="start-run"]');
    if (!(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;
    const repoId = element.dataset.repoId;
    if (repoId === undefined) return;
    const button = element;
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Capturing…';
    try {
      const result = await api(`/api/repos/${encodeURIComponent(repoId)}/baselines`, {
        method: 'POST',
        body: { ref: 'HEAD' },
      });
      const baseline = result.baseline;
      invalidateLedgerCaches();
      showToast(`Captured trusted baseline ${baseline.id}.`, 'info');
      await populateRunDialogBaselines(dialog, repoId, baseline.id);
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'Unable to capture baseline.';
      showToast(message, 'error');
      button.disabled = false;
      button.textContent = original;
      button.focus({ preventScroll: true });
    }
  },
  async 'runs-page'(element) {
    const rawOffset = Number.parseInt(element.dataset.offset ?? '0', 10);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const route = parseHash();
    const query = new URLSearchParams(route.query);
    if (offset > 0) {
      query.set('offset', String(offset));
    } else {
      query.delete('offset');
    }
    const suffix = query.toString();
    navigate(suffix.length > 0 ? `#/runs?${suffix}` : '#/runs');
  },
  async 'baselines-page'(element) {
    const rawOffset = Number.parseInt(element.dataset.offset ?? '0', 10);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    navigate(offset > 0 ? `#/baselines?offset=${String(offset)}` : '#/baselines');
  },
  async 'cancel-run'(element) {
    const runId = element.dataset.runId;
    if (runId === undefined) return;
    const originalHtml = element.innerHTML;
    element.disabled = true;
    element.textContent = 'Cancelling…';
    try {
      await api(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
      invalidateLedgerCaches();
      showToast('Cancellation requested. The worker will stop at the next safe point.', 'info');
      await refreshRoute({ silent: false, focusMain: true });
    } catch (error) {
      element.disabled = false;
      element.innerHTML = originalHtml;
      element.focus({ preventScroll: true });
      showToast(error instanceof ApiError ? error.message : 'Unable to cancel run.', 'error');
    }
  },
  async 'retry-run'(element) {
    const runId = element.dataset.runId;
    if (runId === undefined) return;
    const originalHtml = element.innerHTML;
    element.disabled = true;
    element.textContent = 'Queueing retry…';
    try {
      const result = await api(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' });
      invalidateLedgerCaches();
      showToast('Retry queued as a fresh verification run.', 'info');
      navigate(`#/runs/${encodeURIComponent(result.run.id)}`);
    } catch (error) {
      element.disabled = false;
      element.innerHTML = originalHtml;
      element.focus({ preventScroll: true });
      showToast(error instanceof ApiError ? error.message : 'Unable to retry run.', 'error');
    }
  },
  async 'promote-run'(element) {
    const runId = element.dataset.runId;
    if (runId === undefined) return;
    const originalHtml = element.innerHTML;
    element.disabled = true;
    element.textContent = 'Generating draft bundle…';
    try {
      const result = await api(`/api/runs/${encodeURIComponent(runId)}/promote`, {
        method: 'POST',
      });
      invalidateLedgerCaches();
      showToast(
        result.alreadyPromoted
          ? 'Draft bundle already existed for this approved run.'
          : 'Draft bundle generated idempotently.',
        'info',
      );
      await refreshRoute({ silent: false, focusMain: true });
    } catch (error) {
      element.disabled = false;
      element.innerHTML = originalHtml;
      element.focus({ preventScroll: true });
      showToast(
        error instanceof ApiError ? error.message : 'Unable to generate draft bundle.',
        'error',
      );
    }
  },
  async 'view-artifact'(element) {
    const runId = element.dataset.runId;
    const kind = element.dataset.kind;
    const filename = element.dataset.filename;
    if (runId === undefined || kind === undefined || filename === undefined) return;
    await openArtifactDialog({ runId, kind, filename });
  },
  async copy(element) {
    const value = element.dataset.copy ?? '';
    const ok = await copyText(value);
    showToast(ok ? 'Copied to clipboard.' : 'Unable to copy to clipboard.', ok ? 'info' : 'error');
  },
  async 'copy-morning-report'() {
    if (state.route?.id !== 'overview' || state.data === null || state.data === undefined) {
      return;
    }
    const copied = await copyText(formatMorningReport(state.data));
    showToast(
      copied ? 'Morning report copied.' : 'Unable to copy morning report.',
      copied ? 'info' : 'error',
    );
  },
  async 'baseline-files-page'(element) {
    const filesState = state.baselineFiles;
    const rawOffset = Number.parseInt(element.dataset.offset ?? '0', 10);
    filesState.offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const focusInfo = captureFocus();
    showBaselinePanelLoading();
    await loadBaselineFilesPanel({ focusInfo });
  },
  async 'retry-baseline-files'() {
    const filesState = state.baselineFiles;
    filesState.error = null;
    const focusInfo = captureFocus();
    showBaselinePanelLoading();
    await loadBaselineFilesPanel({ focusInfo });
  },
  async 'clear-baseline-filters'() {
    const filesState = state.baselineFiles;
    if (baselineSearchTimer !== null) {
      window.clearTimeout(baselineSearchTimer);
      baselineSearchTimer = null;
    }
    filesState.query = '';
    filesState.kind = '';
    filesState.offset = 0;
    const search = document.getElementById('baseline-search');
    if (search instanceof HTMLInputElement) search.value = '';
    const kind = document.getElementById('baseline-kind');
    if (kind instanceof HTMLSelectElement) kind.value = '';
    updateBaselineFilterClear();
    showBaselinePanelLoading();
    await loadBaselineFilesPanel();
    if (search instanceof HTMLInputElement) {
      search.focus({ preventScroll: true });
    }
  },
};

const submitHandlers = {
  async 'add-repo'(form) {
    setFormError(form, '');
    const path = formValue(form, 'path').trim();
    if (path.length === 0) {
      setFormError(form, 'Enter the path to a local git repository.');
      const input = form.querySelector('input[name="path"]');
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    setFormBusy(form, true, 'Adding…');
    try {
      const result = await api('/api/repos', { method: 'POST', body: { path } });
      invalidateLedgerCaches();
      closeTopDialog();
      showToast(
        result.created
          ? `Registered repository ${result.repository.name}.`
          : `Repository ${result.repository.name} was already registered.`,
        'info',
      );
      if (state.route?.id === 'repos') {
        await refreshRoute({ silent: false, focusMain: true });
      } else {
        navigate('#/repos');
      }
    } catch (error) {
      setFormBusy(form, false);
      setFormError(form, error instanceof ApiError ? error.message : 'Unable to add repository.');
    }
  },
  async 'capture-baseline'(form) {
    setFormError(form, '');
    const repoId = formValue(form, 'repoId');
    const ref = formValue(form, 'ref').trim() || 'HEAD';
    if (repoId.length === 0) {
      setFormError(form, 'Select a repository.');
      return;
    }
    setFormBusy(form, true, 'Capturing…');
    try {
      const result = await api(`/api/repos/${encodeURIComponent(repoId)}/baselines`, {
        method: 'POST',
        body: { ref },
      });
      invalidateLedgerCaches();
      closeTopDialog();
      showToast(`Captured trusted baseline ${result.baseline.id}.`, 'info');
      navigate(`#/baselines/${encodeURIComponent(result.baseline.id)}`);
    } catch (error) {
      setFormBusy(form, false);
      setFormError(form, error instanceof ApiError ? error.message : 'Unable to capture baseline.');
    }
  },
  async 'start-run'(form) {
    setFormError(form, '');
    const repoId = formValue(form, 'repoId');
    const baselineId = formValue(form, 'baselineId');
    const candidateRef = formValue(form, 'candidateRef').trim() || 'working-tree';
    const verifyCommand = formValue(form, 'verifyCommand').trim();
    const timeoutRaw = formValue(form, 'verifyTimeoutSeconds').trim();
    const timeout = /^\d+$/.test(timeoutRaw) ? Number.parseInt(timeoutRaw, 10) : Number.NaN;
    if (repoId.length === 0) {
      setFormError(form, 'Select a repository.');
      return;
    }
    if (baselineId.length === 0) {
      setFormError(form, 'Capture a trusted baseline for this repository first.');
      return;
    }
    if (verifyCommand.length === 0) {
      setFormError(form, 'Enter the verification command to run.');
      const input = form.querySelector('input[name="verifyCommand"]');
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
      setFormError(form, 'Timeout must be a whole number between 1 and 600 seconds.');
      const input = form.querySelector('input[name="verifyTimeoutSeconds"]');
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    setFormBusy(form, true, 'Queueing…');
    try {
      const result = await api('/api/runs', {
        method: 'POST',
        body: {
          repoId,
          baselineId,
          candidateRef,
          verifyCommand,
          verifyTimeoutSeconds: timeout,
        },
      });
      invalidateLedgerCaches();
      closeTopDialog();
      showToast('Verification queued.', 'info');
      navigate(`#/runs/${encodeURIComponent(result.run.id)}`);
    } catch (error) {
      setFormBusy(form, false);
      setFormError(
        form,
        error instanceof ApiError ? error.message : 'Unable to start verification.',
      );
    }
  },
  async 'run-approval'(form, submitter) {
    if (form.dataset.submitting === 'true') {
      return;
    }
    setFormError(form, '');
    const runId = form.dataset.runId;
    const run = state.data;
    if (runId === undefined || run === null || run === undefined) return;
    const decision = submitter?.value === 'rejected' ? 'rejected' : 'approved';
    const reviewer = formValue(form, 'reviewer').trim();
    const note = formValue(form, 'note').trim();
    if (reviewer.length === 0) {
      setFormError(form, 'Enter your name as the reviewer.');
      const input = form.querySelector('input[name="reviewer"]');
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    if (
      decision === 'approved' &&
      (run.status === 'needs_review' || run.approvalRequired === true || totalFindings(run) > 0) &&
      note.length === 0
    ) {
      setFormError(
        form,
        'Add a reviewer note explaining why these integrity findings are acceptable.',
      );
      const textarea = form.querySelector('textarea[name="note"]');
      if (textarea instanceof HTMLTextAreaElement) textarea.focus();
      return;
    }
    form.dataset.submitting = 'true';
    const buttons = [...form.querySelectorAll('button')].map((button) => ({
      button,
      html: button.innerHTML,
      disabled: button.disabled,
    }));
    const busyLabel = decision === 'approved' ? 'Approving…' : 'Rejecting…';
    for (const entry of buttons) {
      entry.button.disabled = true;
    }
    if (submitter !== null) {
      submitter.textContent = busyLabel;
    }
    try {
      await api(`/api/runs/${encodeURIComponent(runId)}/approval`, {
        method: 'POST',
        body: { decision, reviewer, note },
      });
      delete form.dataset.submitting;
      invalidateLedgerCaches();
      setStored('proofrail.reviewer', reviewer);
      state.approval.reviewer = reviewer;
      state.approval.notes.delete(runId);
      showToast(
        decision === 'approved' ? 'Approval recorded in the run evidence.' : 'Rejection recorded.',
        'info',
      );
      await renderRoute({ focusMain: true });
    } catch (error) {
      delete form.dataset.submitting;
      for (const entry of buttons) {
        entry.button.disabled = entry.disabled;
        entry.button.innerHTML = entry.html;
      }
      if (submitter !== null && submitter.isConnected) {
        submitter.focus();
      }
      setFormError(form, error instanceof ApiError ? error.message : 'Unable to record decision.');
    }
  },
};

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (target === null) {
    return;
  }
  if (target instanceof HTMLButtonElement && target.disabled) {
    return;
  }
  const action = target.dataset.action;
  const handler = action ? actionHandlers[action] : undefined;
  if (handler === undefined) {
    return;
  }
  event.preventDefault();
  void Promise.resolve(handler(target, event)).catch((error) => {
    showToast(error instanceof Error ? error.message : 'Action failed.', 'error');
  });
});

document.addEventListener('submit', (event) => {
  const form = event.target instanceof HTMLFormElement ? event.target : null;
  if (form === null) return;
  if (form.dataset.form === 'run-filters') {
    event.preventDefault();
    return;
  }
  const handler = form.dataset.form ? submitHandlers[form.dataset.form] : undefined;
  if (handler === undefined) {
    return;
  }
  event.preventDefault();
  const submitter = event.submitter instanceof HTMLButtonElement ? event.submitter : null;
  void Promise.resolve(handler(form, submitter)).catch((error) => {
    const message = error instanceof ApiError ? error.message : 'Action failed.';
    setFormError(form, message);
    setFormBusy(form, false);
  });
});

document.addEventListener('change', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.dataset.change === 'run-filter' && target instanceof HTMLSelectElement) {
    const form = target.closest('form');
    if (form === null) return;
    const status = formValue(form, 'status');
    const repoId = formValue(form, 'repoId');
    const query = new URLSearchParams();
    if (status) query.set('status', status);
    if (repoId) query.set('repo', repoId);
    const suffix = query.toString();
    navigate(suffix.length > 0 ? `#/runs?${suffix}` : '#/runs');
    return;
  }
  if (target.dataset.change === 'baseline-kind' && target instanceof HTMLSelectElement) {
    const filesState = state.baselineFiles;
    if (baselineSearchTimer !== null) {
      window.clearTimeout(baselineSearchTimer);
      baselineSearchTimer = null;
    }
    filesState.kind = target.value;
    filesState.offset = 0;
    updateBaselineFilterClear();
    showBaselinePanelLoading();
    void loadBaselineFilesPanel();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing) {
    return;
  }
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }
  if (target.closest('form[data-form="run-approval"]') === null) {
    return;
  }
  // Approve and reject are distinct human decisions; require an explicit button
  // activation instead of implicit form submission from the reviewer input.
  event.preventDefault();
});

document.addEventListener('input', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.dataset.input === 'reviewer-input' && target instanceof HTMLInputElement) {
    state.approval.reviewer = target.value;
    setStored('proofrail.reviewer', target.value);
    return;
  }
  if (target.dataset.input === 'approval-note' && target instanceof HTMLTextAreaElement) {
    const runId = target.dataset.runId;
    if (runId !== undefined) {
      state.approval.notes.set(runId, target.value);
    }
    return;
  }
  if (target.dataset.input === 'baseline-search' && target instanceof HTMLInputElement) {
    const filesState = state.baselineFiles;
    filesState.query = target.value;
    filesState.offset = 0;
    updateBaselineFilterClear();
    if (baselineSearchTimer !== null) {
      window.clearTimeout(baselineSearchTimer);
    }
    baselineSearchTimer = window.setTimeout(() => {
      baselineSearchTimer = null;
      if (state.route?.id !== 'baseline-detail' || !target.isConnected) {
        return;
      }
      filesState.query = target.value;
      filesState.offset = 0;
      showBaselinePanelLoading();
      void loadBaselineFilesPanel();
    }, 180);
  }
});

window.addEventListener('hashchange', () => {
  const route = parseHash();
  const previousPath = state.route?.path;
  const focusInfo = previousPath === route.path ? captureFocus() : null;
  void renderRoute({ focusMain: true, focusInfo });
});

window.addEventListener('online', () => {
  // Always recreate the stream: some browsers leave EventSource in CONNECTING
  // after a network outage until it is replaced.
  invalidateLedgerCaches();
  connectEvents();
  scheduleRefreshDelayed(50);
});

window.addEventListener('offline', () => {
  setLiveState('offline');
});

async function boot() {
  initThemeToggle();
  connectEvents();
  await renderRoute({ focusMain: false });
}

void boot();
