class RawString {
  constructor(value) {
    this.value = value;
  }
}

export function raw(value) {
  return new RawString(value);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function interpolate(value) {
  if (value instanceof RawString) {
    return value.value;
  }
  if (Array.isArray(value)) {
    return value.map(interpolate).join('');
  }
  if (value === null || value === undefined || value === false) {
    return '';
  }
  return escapeHtml(value);
}

export function html(strings, ...values) {
  let output = '';
  for (let index = 0; index < strings.length; index += 1) {
    output += strings[index];
    if (index < values.length) {
      output += interpolate(values[index]);
    }
  }
  return raw(output);
}

export function renderHtml(target, fragment) {
  target.innerHTML = fragment instanceof RawString ? fragment.value : String(fragment);
}

function icon(paths) {
  return raw(
    `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`,
  );
}

export const icons = {
  runs: icon('<path d="M3 10h3l2-5 3.5 10L14 8l1.2 2H17"/>'),
  baselines: icon(
    '<path d="M4 5.5 10 3l6 2.5-6 2.5-6-2.5Z"/><path d="m4 10 6 2.5 6-2.5"/><path d="m4 14.5 6 2.5 6-2.5"/>',
  ),
  plus: icon('<path d="M10 4v12M4 10h12"/>'),
  refresh: icon('<path d="M16 10a6 6 0 1 1-1.8-4.3"/><path d="M16 4v3.5h-3.5"/>'),
  arrowLeft: icon('<path d="M11.5 4.5 6 10l5.5 5.5"/>'),
  arrowRight: icon('<path d="M8.5 4.5 14 10l-5.5 5.5"/>'),
  copy: icon(
    '<rect x="7" y="7" width="9" height="9" rx="1.5"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7"/>',
  ),
  check: icon('<path d="m4.5 10.5 3.5 3.5 7.5-8"/>'),
  x: icon('<path d="m5 5 10 10M15 5 5 15"/>'),
  play: icon('<path d="M6.5 4.5 15 10l-8.5 5.5v-11Z"/>'),
  download: icon('<path d="M10 3v9M6.5 8.5 10 12l3.5-3.5M4 15.5h12"/>'),
  flag: icon('<path d="M5 17V3.5M5 4h9.5l-1.8 3.2 1.8 3.3H5"/>'),
  file: icon('<path d="M6 3h5l3.5 3.5V17H6V3Z"/><path d="M11 3v3.5h3.5"/>'),
  alert: icon('<path d="M10 3.2 17 16H3L10 3.2Z"/><path d="M10 8v3.5M10 13.8v.2"/>'),
};

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request(path, options, responseMode) {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? (method === 'GET' ? 15000 : 120000);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const headers = { Accept: 'application/json', ...(options.headers ?? {}) };
    let body;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const response = await fetch(path, {
      method,
      headers,
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    if (responseMode === 'json' && text.length > 0) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      let errorPayload = null;
      if (text.length > 0) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && 'error' in parsed) {
            errorPayload = parsed.error;
          }
        } catch {
          errorPayload = null;
        }
      }
      const error = errorPayload && typeof errorPayload === 'object' ? errorPayload : null;
      const code = error && typeof error.code === 'string' ? error.code : 'REQUEST_FAILED';
      const message =
        error && typeof error.message === 'string'
          ? error.message
          : `Request failed with status ${String(response.status)}`;
      const details = error && typeof error === 'object' ? error.details : undefined;
      throw new ApiError(response.status, code, message, details);
    }
    return responseMode === 'text' ? text : payload;
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (timedOut) {
      throw new ApiError(0, 'TIMEOUT', 'Proofrail did not respond in time. Try again.');
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      'Unable to reach Proofrail. Check that the server is running and try again.',
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function api(path, options = {}) {
  return await request(path, options, 'json');
}

export async function apiText(path, options = {}) {
  return await request(path, { timeoutMs: 30000, ...options }, 'text');
}

const responseCache = new Map();
const MAX_RESPONSE_CACHE_ENTRIES = 100;

export function invalidateApiCache(prefix = '') {
  if (prefix.length === 0) {
    responseCache.clear();
    return;
  }
  for (const key of [...responseCache.keys()]) {
    if (key.startsWith(prefix)) {
      responseCache.delete(key);
    }
  }
}

export async function apiCached(path, options = {}) {
  const method = options.method ?? 'GET';
  if (method !== 'GET') {
    return await api(path, options);
  }
  const cacheMs = options.cacheMs ?? 5000;
  const cached = responseCache.get(path);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) {
      if (options.signal?.aborted === true) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return cached.value;
    }
    responseCache.delete(path);
  }
  const value = await api(path, options);
  const now = Date.now();
  for (const [key, entry] of responseCache) {
    if (entry.expiresAt <= now) {
      responseCache.delete(key);
    }
  }
  while (responseCache.size >= MAX_RESPONSE_CACHE_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    responseCache.delete(oldest);
  }
  responseCache.set(path, { value, expiresAt: now + cacheMs });
  return value;
}

export function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError';
}

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const dateTimeWithYearFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const fullTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'full',
  timeStyle: 'medium',
});

export function formatDateTime(iso, { withYear = false } = {}) {
  if (iso === null || iso === undefined) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return String(iso);
  }
  const now = new Date();
  const useYear = withYear || date.getFullYear() !== now.getFullYear();
  return (useYear ? dateTimeWithYearFormatter : dateTimeFormatter).format(date);
}

export function formatFullTime(iso) {
  if (iso === null || iso === undefined) {
    return '';
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : fullTimeFormatter.format(date);
}

export function timeTag(iso) {
  if (iso === null || iso === undefined) {
    return raw('—');
  }
  return html`<time datetime="${iso}" title="${formatFullTime(iso)}">${formatDateTime(iso)}</time>`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) {
    return '—';
  }
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  return `${String(minutes)}m ${String(seconds)}s`;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) {
    return '—';
  }
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortHash(value, length = 12) {
  if (typeof value !== 'string' || value.length <= length) {
    return value ?? '—';
  }
  return `${value.slice(0, length)}…`;
}

export function pluralize(count, singular, plural = `${singular}s`) {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

export const STATUS_META = {
  queued: { label: 'Queued', tone: 'info' },
  running: { label: 'Running', tone: 'info' },
  passed: { label: 'Passed', tone: 'success' },
  needs_review: { label: 'Needs review', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
};

export const VERIFICATION_META = {
  pending: { label: 'Pending', tone: 'neutral' },
  passed: { label: 'Passed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  timed_out: { label: 'Timed out', tone: 'danger' },
  error: { label: 'Error', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export const SEVERITY_META = {
  critical: { label: 'Critical', tone: 'danger' },
  high: { label: 'High', tone: 'warning' },
  medium: { label: 'Medium', tone: 'info' },
  low: { label: 'Low', tone: 'neutral' },
  info: { label: 'Info', tone: 'neutral' },
};

export const KIND_META = {
  test: { label: 'Test', tone: 'accent' },
  'test-config': { label: 'Test config', tone: 'warning' },
  ci: { label: 'CI', tone: 'info' },
  'quality-gate': { label: 'Quality gate', tone: 'warning' },
  fixture: { label: 'Fixture', tone: 'neutral' },
  manifest: { label: 'Manifest', tone: 'neutral' },
  source: { label: 'Source', tone: 'neutral' },
  other: { label: 'Other', tone: 'neutral' },
};

export const STAGE_LABELS = {
  queued: 'Queued',
  prepare: 'Snapshot',
  integrity: 'Integrity',
  verify: 'Verify',
  finalize: 'Review gate',
  done: 'Done',
};

export const STAGE_STEPS = [
  { key: 'prepare', label: 'Snapshot', description: 'Candidate workspace and baseline manifest' },
  {
    key: 'integrity',
    label: 'Integrity',
    description: 'Deterministic comparison with trusted tests',
  },
  { key: 'verify', label: 'Verify', description: 'Independent command in sandbox confinement' },
  { key: 'finalize', label: 'Review gate', description: 'Evidence assembly and human decision' },
];

export function badge(label, tone) {
  return html`<span class="badge tone-${tone}">${label}</span>`;
}

export function runStatusLabel(status) {
  return STATUS_META[status]?.label ?? status;
}

export function statusBadge(status) {
  const meta = STATUS_META[status] ?? { label: status, tone: 'neutral' };
  return badge(meta.label, meta.tone);
}

export function verificationBadge(status) {
  const meta = VERIFICATION_META[status] ?? { label: status, tone: 'neutral' };
  return badge(meta.label, meta.tone);
}

export function severityBadge(severity) {
  const meta = SEVERITY_META[severity] ?? { label: severity, tone: 'neutral' };
  return badge(meta.label, meta.tone);
}

export function kindBadge(kind) {
  const meta = KIND_META[kind] ?? { label: kind, tone: 'neutral' };
  return badge(meta.label, meta.tone);
}

export function getStored(key, fallback = null) {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function setStored(key, value) {
  try {
    if (value === null || value === undefined) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Storage may be disabled; the UI remains fully functional without it.
  }
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based fallback.
  }
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let area = null;
  try {
    area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'clipboard-helper';
    document.body.append(area);
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area?.remove();
    if (previousFocus !== null && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

const toastTimers = new WeakMap();

function dismissToast(element) {
  const timer = toastTimers.get(element);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    toastTimers.delete(element);
  }
  element.remove();
}

export function showToast(message, tone = 'info') {
  const region = document.getElementById('toasts');
  if (region === null) {
    return;
  }
  for (const existing of [...region.children]) {
    const existingText = existing.querySelector('span')?.textContent;
    if (existingText === message) {
      dismissToast(existing);
    }
  }
  while (region.children.length >= 3) {
    const oldest = region.firstElementChild;
    if (oldest === null) {
      break;
    }
    dismissToast(oldest);
  }
  const element = document.createElement('div');
  element.className = `toast toast--${tone}`;
  element.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = message;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss notification');
  close.textContent = '×';
  close.addEventListener('click', () => {
    dismissToast(element);
  });
  element.append(text, close);
  region.append(element);
  const timer = window.setTimeout(
    () => {
      toastTimers.delete(element);
      element.remove();
    },
    tone === 'error' ? 6000 : 3800,
  );
  toastTimers.set(element, timer);
}

let activeDialogCleanup = null;

export function openDialog({ title, description, body }) {
  if (activeDialogCleanup !== null) {
    activeDialogCleanup();
  }
  const root = document.getElementById('dialog-root');
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = document.createElement('dialog');
  dialog.className = 'modal';
  dialog.setAttribute('aria-labelledby', 'modal-title');
  if (description) {
    dialog.setAttribute('aria-describedby', 'modal-desc');
  }
  dialog.innerHTML = html`
    <div class="modal-head">
      <div>
        <h2 class="modal-title" id="modal-title">${title}</h2>
        ${description ? html`<p class="modal-desc" id="modal-desc">${description}</p>` : ''}
      </div>
      <button type="button" class="icon-btn" data-dialog-close aria-label="Close dialog">
        ${icons.x}
      </button>
    </div>
    <div class="modal-body">${body}</div>
  `.value;
  if (root !== null) {
    root.replaceChildren(dialog);
  } else {
    document.body.append(dialog);
  }
  document.documentElement.classList.add('dialog-open');
  let closed = false;
  const cleanup = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (activeDialogCleanup === cleanup) {
      activeDialogCleanup = null;
    }
    dialog.remove();
    if (document.querySelector('#dialog-root dialog[open], body > dialog[open]') === null) {
      document.documentElement.classList.remove('dialog-open');
    }
    if (previousFocus !== null && document.contains(previousFocus)) {
      previousFocus.focus();
    }
  };
  const close = () => {
    if (closed) {
      return;
    }
    cleanup();
    if (dialog.open) {
      dialog.close();
    }
  };
  activeDialogCleanup = cleanup;
  const openedAt = performance.now();
  dialog.addEventListener('close', cleanup);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && performance.now() - openedAt > 250) {
      close();
    }
  });
  for (const closeButton of dialog.querySelectorAll('[data-dialog-close]')) {
    closeButton.addEventListener('click', close);
  }
  dialog.showModal();
  const firstField = dialog.querySelector(
    'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])',
  );
  if (firstField instanceof HTMLElement) {
    firstField.focus();
  }
  return {
    dialog,
    body: dialog.querySelector('.modal-body'),
    close,
  };
}

export function formValue(form, name) {
  const element = form.elements.namedItem(name);
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
  ) {
    return element.value;
  }
  return '';
}

export function setFormError(form, message) {
  const existing = form.querySelector('.form-error');
  if (existing !== null) {
    existing.remove();
  }
  if (!message) {
    return;
  }
  const error = document.createElement('p');
  error.className = 'form-error';
  error.setAttribute('role', 'alert');
  error.textContent = message;
  const actions = form.querySelector('.form-actions');
  if (actions !== null) {
    form.insertBefore(error, actions);
  } else {
    form.prepend(error);
  }
}

const busyButtonState = new WeakMap();
const busyReturnFocus = new WeakMap();

export function setFormBusy(form, busy, busyLabel = 'Working…') {
  const submit = form.querySelector('button[type="submit"]');
  const buttons = form.querySelectorAll('button');
  if (busy) {
    const active = document.activeElement;
    busyReturnFocus.set(form, {
      element: active instanceof HTMLElement && form.contains(active) ? active : submit,
    });
    for (const button of buttons) {
      if (!busyButtonState.has(button)) {
        busyButtonState.set(button, { html: button.innerHTML, disabled: button.disabled });
      }
      button.disabled = true;
    }
    if (submit !== null) {
      submit.textContent = busyLabel;
    }
    return;
  }
  for (const button of buttons) {
    const saved = busyButtonState.get(button);
    if (saved !== undefined) {
      button.disabled = saved.disabled;
      button.innerHTML = saved.html;
      busyButtonState.delete(button);
    }
  }
  const returnFocus = busyReturnFocus.get(form);
  busyReturnFocus.delete(form);
  if (
    returnFocus?.element instanceof HTMLElement &&
    returnFocus.element.isConnected &&
    !returnFocus.element.hasAttribute('disabled') &&
    (document.activeElement === document.body || document.activeElement === null)
  ) {
    returnFocus.element.focus({ preventScroll: true });
  }
}
