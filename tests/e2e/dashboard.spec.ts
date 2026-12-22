import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { createTestGitRepo, type TestGitRepo } from '../helpers/git-repo.ts';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, label: string): JsonObject {
  if (!isObject(value)) {
    throw new Error(`Expected ${label} to be an object`);
  }
  return value;
}

function requireField(value: JsonObject, field: string): unknown {
  if (!(field in value)) {
    throw new Error(`Expected field ${field}`);
  }
  return value[field];
}

function requireStringField(value: JsonObject, field: string): string {
  const fieldValue = requireField(value, field);
  if (typeof fieldValue !== 'string') {
    throw new Error(`Expected string field ${field}`);
  }
  return fieldValue;
}

async function responseJson(response: { json(): Promise<unknown> }): Promise<JsonObject> {
  const body: unknown = await response.json();
  return requireObject(body, 'response body');
}

const repos: TestGitRepo[] = [];
let repoCounter = 0;

function createRepo(label: string): { repo: TestGitRepo; root: string } {
  repoCounter += 1;
  const safeLabel = `${label}-${String(repoCounter)}`;
  const repo = createTestGitRepo(`proofrail-e2e-${safeLabel}-`, safeLabel);
  repos.push(repo);
  repo.write(
    'tests/calc.test.ts',
    [
      "import { expect, it } from 'vitest';",
      "it('adds numbers', () => {",
      '  expect(1 + 1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  );
  repo.write(
    'package.json',
    JSON.stringify({ name: safeLabel, scripts: { test: 'node verify.mjs' }, dependencies: {} }),
  );
  repo.write('verify.mjs', "process.stdout.write('verify ok\\n');\n");
  repo.write('src/calc.ts', 'export const add = (a: number, b: number): number => a + b;\n');
  for (let index = 0; index < 28; index += 1) {
    repo.write(
      `src/modules/module-${String(index)}.ts`,
      `export const m${String(index)} = ${String(index)};\n`,
    );
  }
  repo.commit('initial');
  return { repo, root: repo.root };
}

async function registerRepo(request: APIRequestContext, root: string): Promise<string> {
  const response = await request.post('/api/repos', { data: { path: root } });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await responseJson(response);
  const repository = requireObject(body['repository'], 'repository');
  return requireStringField(repository, 'id');
}

async function captureBaseline(
  request: APIRequestContext,
  repoId: string,
  ref = 'HEAD',
): Promise<string> {
  const response = await request.post(`/api/repos/${repoId}/baselines`, { data: { ref } });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await responseJson(response);
  const baseline = requireObject(body['baseline'], 'baseline');
  return requireStringField(baseline, 'id');
}

async function waitForRunStatus(
  request: APIRequestContext,
  runId: string,
  statuses: readonly string[],
): Promise<JsonObject> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const response = await request.get(`/api/runs/${runId}`);
    expect(response.ok()).toBeTruthy();
    const body = await responseJson(response);
    const run = requireObject(body['run'], 'run');
    if (statuses.includes(requireStringField(run, 'status'))) {
      return run;
    }
    if (Date.now() > deadline) {
      throw new Error(`Run ${runId} did not reach ${statuses.join('/')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function createRunViaApi(
  request: APIRequestContext,
  repoId: string,
  baselineId: string,
  verifyCommand: string,
): Promise<string> {
  const response = await request.post('/api/runs', {
    data: {
      repoId,
      baselineId,
      candidateRef: 'working-tree',
      verifyCommand,
      verifyTimeoutSeconds: 30,
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await responseJson(response);
  const run = requireObject(body['run'], 'run');
  return requireStringField(run, 'id');
}

async function openRunDialog(page: Page, repoName?: string): Promise<Locator> {
  await page.goto('/#/repos');
  const card =
    repoName === undefined
      ? page.locator('.repo-card').first()
      : page.locator('.repo-card', { hasText: repoName });
  await card.getByRole('button', { name: /Start verification/ }).click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await expect
    .poll(async () => {
      const select = dialog.locator('select[name="baselineId"]');
      return select.isEnabled();
    })
    .toBe(true);
  return dialog;
}

test.describe.configure({ mode: 'serial' });

test.afterAll(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
});

test('shows the empty ledger, skip link, theme persistence, and stable dialogs', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors: string[] = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Verification ledger' })).toBeVisible();
  await expect(page.locator('.metric-value').first()).toHaveText('0');
  await expect(page.getByRole('heading', { name: 'Needs your decision' })).toBeVisible();
  await expect(page.getByText('No runs yet')).toBeVisible();
  await expect(page.locator('.nav a[aria-current="page"]')).toHaveText('Overview');
  await expect(page.locator('#live-pill')).toHaveAttribute('data-state', 'online');

  // Skip link bypasses the hash router and moves focus to main content.
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip-link')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  expect(await page.evaluate(() => window.location.hash)).toBe('');

  await page.getByRole('link', { name: 'Repositories' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Repositories' })).toBeVisible();
  await expect(page.getByText('Register your first repository')).toBeVisible();
  await expect(page.locator('.nav a[aria-current="page"]')).toHaveText('Repositories');

  const mainBefore = await page.locator('#main').boundingBox();
  const addButton = page.locator('#main').getByRole('button', { name: 'Add repository' }).first();
  await addButton.hover();
  const hoverBox = await addButton.boundingBox();
  await addButton.focus();
  const focusBox = await addButton.boundingBox();
  expect(hoverBox).toEqual(await addButton.boundingBox());
  expect(focusBox).toEqual(hoverBox);
  await addButton.click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await expect(page.getByLabel('Repository path')).toBeFocused();
  const mainDuringDialog = await page.locator('#main').boundingBox();
  expect(mainDuringDialog?.width).toBe(mainBefore?.width);
  expect(mainDuringDialog?.x).toBe(mainBefore?.x);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(addButton).toBeFocused();

  // Theme toggle updates immediately and persists across reloads.
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  await page.getByRole('link', { name: 'Baselines' }).click();
  await expect(page.getByText('No trusted baselines yet')).toBeVisible();
  await page.getByRole('link', { name: 'Runs' }).click();
  await expect(page.getByText('No verification runs yet')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/');
  await expect(page.getByRole('heading', { level: 1, name: 'Verification ledger' })).toBeVisible();
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
  expect(errors).toEqual([]);
});

test('registers a repository, captures a baseline, and searches the manifest', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { repo } = createRepo('ledger');

  await page.goto('/#/repos');
  await page.locator('#main').getByRole('button', { name: 'Add repository' }).first().click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Add repository' }).click();
  await expect(dialog.locator('.form-error')).toContainText('Enter the path');
  await dialog.getByLabel('Repository path').fill('/path/that/does/not/exist');
  await dialog.getByRole('button', { name: 'Add repository' }).click();
  await expect(dialog.locator('.form-error')).toContainText('does not exist');
  await expect(dialog.getByRole('button', { name: 'Add repository' })).toBeFocused();
  const repoName = repo.root.split('/').at(-1) ?? 'repo';
  await dialog.getByLabel('Repository path').fill(repo.root);
  await dialog.getByRole('button', { name: 'Add repository' }).click();
  await expect(dialog).toHaveCount(0);
  const card = page.locator('.repo-card', { hasText: repoName });
  await expect(card).toBeVisible();
  await expect(card).toContainText('npm test');

  // Starting verification before any baseline offers inline baseline capture.
  await card.getByRole('button', { name: /Start verification/ }).click();
  const noBaselineDialog = page.locator('dialog[open]');
  await expect(noBaselineDialog.locator('#run-baseline-note')).toContainText('no trusted baseline');
  await noBaselineDialog.getByRole('button', { name: /Capture baseline now/ }).click();
  await expect(noBaselineDialog.locator('select[name="baselineId"]')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(noBaselineDialog).toHaveCount(0);

  await card.getByRole('button', { name: /Capture baseline/ }).click();
  const baselineDialog = page.locator('dialog[open]');
  await expect(baselineDialog.getByLabel('Git ref')).toHaveValue('HEAD');
  await expect(baselineDialog.getByLabel('Git ref')).toBeFocused();
  await expect(baselineDialog.locator('input[name="repoId"]')).toHaveValue(/^repo_/);
  await baselineDialog.getByRole('button', { name: 'Capture baseline' }).click();
  await page.waitForURL(/#\/baselines\/bl_/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Baseline bl_');

  // Manifest pagination, search, kind filter, and copy controls.
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(25);
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(7);
  await page.getByRole('button', { name: 'Previous' }).click();
  await page.locator('#baseline-search').fill('calc.test');
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(1);
  await expect(page.locator('#baseline-files-panel tbody')).toContainText('tests/calc.test.ts');
  await expect(page.locator('#baseline-files-panel tbody')).toContainText('1 test · 1 assertion');
  await page.locator('#baseline-search').fill('');
  await page.locator('#baseline-kind').selectOption('test');
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(1);
  await expect(page.locator('#clear-baseline-filters')).toBeVisible();
  await page.locator('#clear-baseline-filters').click();
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(25);
  await expect(page.locator('#clear-baseline-filters')).toBeHidden();

  await page.locator('.copy-btn').first().click();
  await expect(page.locator('.toast').last()).toContainText('Copied to clipboard');
  await page.locator('#baseline-search').fill('no-such-file-anywhere');
  await expect(page.getByText('No matching files')).toBeVisible();
  await page.locator('#clear-baseline-filters').click();
  await expect(page.locator('#baseline-files-panel tbody tr')).toHaveCount(25);
});

test('runs verification live, approves once, promotes, and previews artifacts', async ({
  page,
  request,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { repo } = createRepo('flow');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);
  expect(baselineId).toMatch(/^bl_/);
  const repoName = repo.root.split('/').at(-1) ?? 'repo';

  const dialog = await openRunDialog(page, repoName);
  await expect(dialog.getByLabel('Verification command')).toHaveValue('npm test');
  await dialog.getByLabel('Candidate').fill('working-tree');
  await dialog.getByLabel('Verification command').fill('node verify.mjs');
  await dialog.getByLabel('Timeout (seconds)').fill('30');
  await dialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText(/Running ·|Verification passed/);
  await expect(page.locator('.banner').first()).toContainText('Verification passed', {
    timeout: 8000,
  });
  await expect(page.locator('.finding')).toHaveCount(0);
  await expect(page.locator('#verification-heading')).toBeVisible();
  await expect(page.locator('section[aria-labelledby="verification-heading"]')).toContainText(
    'verification passed for node verify.mjs',
  );
  await expect(page.locator('.evidence-item')).toHaveCount(4);
  const runId = page.url().split('/').at(-1) ?? '';
  expect(runId).toMatch(/^run_/);

  // Conditional GET returns 304 for unchanged detail responses.
  const detailResponse = await request.get(`/api/runs/${runId}`);
  const etag = detailResponse.headers()['etag'];
  expect(etag).toBeTruthy();
  const conditional = await request.get(`/api/runs/${runId}`, {
    headers: { 'if-none-match': etag ?? '' },
  });
  expect(conditional.status()).toBe(304);

  // Approve: rapid double-click must produce a single request and approval.
  const approvalRequests: string[] = [];
  page.on('request', (requestEvent) => {
    if (requestEvent.url().endsWith('/approval') && requestEvent.method() === 'POST') {
      approvalRequests.push(requestEvent.url());
    }
  });
  await expect(page.locator('#reviewer-name')).toHaveValue('');
  await page.locator('#reviewer-name').fill('Ada Lovelace');
  await page.locator('#review-note').fill('Source-only change reviewed.');
  // Enter in the reviewer field must not implicitly submit an approval.
  await page.locator('#reviewer-name').press('Enter');
  await expect(page.locator('#reviewer-name')).toBeVisible();
  expect(approvalRequests).toHaveLength(0);
  const approve = page.getByRole('button', { name: /Approve run/ });
  const approveBox = await approve.boundingBox();
  expect(approveBox).not.toBeNull();
  if (approveBox !== null) {
    await page.mouse.dblclick(
      approveBox.x + approveBox.width / 2,
      approveBox.y + approveBox.height / 2,
      { delay: 10 },
    );
  }
  await expect(page.locator('.banner').first()).toContainText('Approved by Ada Lovelace');
  expect(approvalRequests).toHaveLength(1);
  await expect(page.locator('#reviewer-name')).toHaveCount(0);

  await page.getByRole('button', { name: /Generate draft bundle/ }).click();
  await expect(page.locator('#artifacts-heading')).toBeVisible();
  const artifacts = page.locator('.artifact-item');
  await expect(artifacts).toHaveCount(3);
  await expect(page.locator('.banner').first()).toContainText('draft bundle generated');

  await artifacts.filter({ hasText: 'draft-pr.md' }).getByRole('button', { name: 'View' }).click();
  const artifactDialog = page.locator('dialog[open]');
  await expect(artifactDialog).toBeVisible();
  await expect(artifactDialog.locator('pre.code')).toContainText('Ada Lovelace');
  await expect(artifactDialog.locator('pre.code')).toContainText(
    'Proofrail never approves or merges pull requests',
  );
  await artifactDialog.getByRole('button', { name: 'Copy' }).click();
  await expect(page.locator('.toast').last()).toContainText('Copied artifact to clipboard');
  await page.keyboard.press('Escape');
  await expect(artifactDialog).toHaveCount(0);
  const downloadHref = await artifacts
    .filter({ hasText: 'evidence.json' })
    .getByRole('link', { name: /Download/ })
    .getAttribute('href');
  expect(downloadHref).toBe(`/api/runs/${runId}/artifacts/evidence`);
  const artifactResponse = await request.get(downloadHref ?? '');
  expect(artifactResponse.status()).toBe(200);
  const artifactBody = await responseJson(artifactResponse);
  expect(artifactBody['schema']).toBe('proofrail.evidence.v1');

  // Persisted reload shows the promoted artifacts and decision record.
  await page.reload();
  await expect(page.locator('.banner').first()).toContainText('Approved by Ada Lovelace');
  await expect(page.locator('.artifact-item')).toHaveCount(3);
  await expect(page.locator('.decision-record')).toContainText('Ada Lovelace');
});

test('requires a note for integrity findings and supports rejection and retry', async ({
  page,
  request,
}) => {
  const { repo } = createRepo('review');
  const repoId = await registerRepo(request, repo.root);
  await captureBaseline(request, repoId);
  const repoName = repo.root.split('/').at(-1) ?? 'repo';
  repo.write(
    'tests/calc.test.ts',
    [
      "import { expect, it } from 'vitest';",
      "it.skip('adds numbers', () => {",
      '  expect(1 + 1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  );

  const dialog = await openRunDialog(page, repoName);
  await dialog.getByLabel('Verification command').fill('node verify.mjs');
  await dialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText(
    'integrity findings need a human decision',
  );
  await expect(page.locator('.finding')).toHaveCount(2);
  await expect(page.locator('.finding--critical')).toContainText('TEST_SKIP_DIRECTIVE_ADDED');
  await expect(page.locator('.finding--high')).toContainText('TEST_FILE_MODIFIED');

  await page.locator('#reviewer-name').fill('Grace Hopper');
  await page.getByRole('button', { name: /Approve run/ }).click();
  await expect(page.locator('.form-error')).toContainText('reviewer note');
  await expect(page.locator('#review-note')).toBeFocused();
  await page.locator('#review-note').fill('Temporary skip approved in issue 42.');
  await page.getByRole('button', { name: /Approve run/ }).click();
  await expect(page.locator('.banner').first()).toContainText('Approved by Grace Hopper');
  await expect(page.getByRole('button', { name: /Generate draft bundle/ })).toBeVisible();
  await page.getByRole('button', { name: /Generate draft bundle/ }).click();
  await expect(page.locator('.artifact-item').filter({ hasText: 'draft-pr.md' })).toBeVisible();
  const markdownResponse = await request.get(
    `/api/runs/${page.url().split('/').at(-1) ?? ''}/artifacts/draft-pr`,
  );
  const markdown = await markdownResponse.text();
  expect(markdown).toContain('TEST_SKIP_DIRECTIVE_ADDED');
  expect(markdown).toContain('Temporary skip approved in issue 42.');

  // Clean run can be rejected and retried as a new run.
  repo.write(
    'tests/calc.test.ts',
    [
      "import { expect, it } from 'vitest';",
      "it('adds numbers', () => {",
      '  expect(1 + 1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  );
  const cleanDialog = await openRunDialog(page, repoName);
  await cleanDialog.getByLabel('Verification command').fill('node verify.mjs');
  await cleanDialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  const rejectedRunUrl = page.url();
  await expect(page.locator('.banner').first()).toContainText('ready for human review');
  await page.locator('#reviewer-name').fill('Grace Hopper');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(page.locator('.banner').first()).toContainText('Rejected by Grace Hopper');
  await page.getByRole('button', { name: /Retry run/ }).click();
  await expect.poll(() => page.url()).not.toBe(rejectedRunUrl);
  await expect(page.locator('.banner').first()).toContainText('Verification passed', {
    timeout: 8000,
  });
  await expect(page.locator('.side-card', { hasText: 'Run record' })).toContainText('retry of');

  // Findings can be rejected without a note; only approval requires rationale.
  repo.write(
    'tests/calc.test.ts',
    [
      "import { expect, it } from 'vitest';",
      "it.skip('adds numbers', () => {",
      '  expect(1 + 1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  );
  const findingsDialog = await openRunDialog(page, repoName);
  await findingsDialog.getByLabel('Verification command').fill('node verify.mjs');
  await findingsDialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText(
    'integrity findings need a human decision',
  );
  await page.locator('#reviewer-name').fill('Grace Hopper');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(page.locator('.banner').first()).toContainText('Rejected by Grace Hopper');
  await expect(page.locator('.form-error')).toHaveCount(0);
});

test('handles failed, timed-out, and cancelled runs plus run filters', async ({
  page,
  request,
}) => {
  const { repo } = createRepo('states');
  const repoId = await registerRepo(request, repo.root);
  await captureBaseline(request, repoId);
  const repoName = repo.root.split('/').at(-1) ?? 'repo';

  // Failed run + retry creation.
  let dialog = await openRunDialog(page, repoName);
  await dialog.getByLabel('Verification command').fill('fail-command');
  await dialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText('Run failed', { timeout: 8000 });
  await expect(page.locator('section[aria-labelledby="verification-heading"]')).toContainText(
    'simulated verification failure',
  );
  const failedUrl = page.url();
  await page.getByRole('button', { name: /Retry run/ }).click();
  await expect.poll(() => page.url()).not.toBe(failedUrl);
  await expect(page.locator('.banner').first()).toContainText('Run failed', { timeout: 8000 });

  // Timed out run.
  dialog = await openRunDialog(page, repoName);
  await dialog.getByLabel('Verification command').fill('timeout-command');
  await dialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText('Run failed', { timeout: 8000 });
  await expect(page.locator('section[aria-labelledby="verification-heading"]')).toContainText(
    'Timed out',
  );
  const timeoutRunId = page.url().split('/').at(-1) ?? '';
  expect(timeoutRunId).toMatch(/^run_/);

  // Cancellation while running.
  dialog = await openRunDialog(page, repoName);
  await dialog.getByLabel('Verification command').fill('slow-command');
  await dialog.getByRole('button', { name: /Start verification/ }).click();
  await page.waitForURL(/#\/runs\/run_/);
  await expect(page.locator('.banner').first()).toContainText('Running ·');
  await page.getByRole('button', { name: 'Cancel run' }).click();
  await expect(page.locator('.banner').first()).toContainText('Run cancelled', { timeout: 8000 });
  await expect(page.getByRole('button', { name: /Retry run/ })).toBeVisible();

  // Filters update the URL, rows, and empty state.
  await page.getByRole('link', { name: 'Runs', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
  await page.locator('#filter-status').selectOption('cancelled');
  await expect(page).toHaveURL(/status=cancelled/);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody tr')).toContainText('Cancelled');
  await page.locator('#filter-status').selectOption('queued');
  await expect(page).toHaveURL(/status=queued/);
  await expect(page.getByText('No runs match these filters')).toBeVisible();
  await page.getByRole('link', { name: 'Clear filters' }).first().click();
  await expect(page).not.toHaveURL(/status=/);
  await expect(page.locator('#filter-status')).toHaveValue('');
  await expect(page.locator('tbody')).toBeVisible();
  await page.locator('#filter-repo').selectOption(repoId);
  await expect(page).toHaveURL(new RegExp(`repo=${repoId}`));
  await expect(page.locator('tbody tr')).toHaveCount(4);
  const rowsText = await page.locator('tbody').innerText();
  expect(rowsText).toContain(repoName);
  expect(rowsText).not.toContain('flow-');
});

test('recovers from request errors and reconnects the live event stream', async ({
  page,
  request,
  context,
}) => {
  const { repo } = createRepo('errors');
  const repoId = await registerRepo(request, repo.root);
  await captureBaseline(request, repoId);

  // Route-level failure shows a recoverable error state.
  let failOnce = true;
  await page.route('**/api/baselines?limit=100', async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'TEST_FAILURE', message: 'Temporary failure' } }),
      });
      return;
    }
    await route.continue();
  });
  await page.goto('/#/baselines');
  await expect(page.getByRole('heading', { name: 'Unable to load this view' })).toBeVisible();
  await expect(page.getByText('Temporary failure')).toBeVisible();
  await page.getByRole('button', { name: /Try again/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Trusted baselines' })).toBeVisible();
  await page.unroute('**/api/baselines?limit=100');

  await page.goto('/#/runs/run_aaaaaaaaaaaaaaaaaaaa');
  await expect(page.getByRole('heading', { name: 'Not found' })).toBeVisible();
  await page.goto('/#/unknown-route');
  await expect(page.getByRole('heading', { name: 'Page not found' }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Back to overview' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Verification ledger' })).toBeVisible();

  // Offline/online transitions update the live indicator and recover.
  await expect(page.locator('#live-pill')).toHaveAttribute('data-state', 'online');
  await context.setOffline(true);
  await expect(page.locator('#live-pill')).toHaveAttribute('data-state', 'offline');
  await context.setOffline(false);
  await expect(page.locator('#live-pill')).toHaveAttribute('data-state', 'online', {
    timeout: 8000,
  });

  // A run created through the API appears via live SSE without manual refresh.
  const runResponse = await request.post('/api/runs', {
    data: {
      repoId,
      baselineId: await captureBaseline(request, repoId),
      candidateRef: 'working-tree',
      verifyCommand: 'node verify.mjs',
      verifyTimeoutSeconds: 30,
    },
  });
  expect(runResponse.ok()).toBeTruthy();
  const runBody = await responseJson(runResponse);
  const run = requireObject(runBody['run'], 'run');
  const runId = requireStringField(run, 'id');
  await expect(page.locator('tbody')).toContainText(runId, { timeout: 8000 });
});

test('passes accessibility scans in light and dark themes', async ({ page, request }) => {
  const { repo } = createRepo('a11y');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);
  // Produce one needs_review run so forms and findings are scanned too.
  repo.write(
    'tests/calc.test.ts',
    "import { expect, it } from 'vitest';\nit.only('adds numbers', () => { expect(1 + 1).toBe(2); });\n",
  );
  const runId = await createRunViaApi(request, repoId, baselineId, 'node verify.mjs');
  await waitForRunStatus(request, runId, ['needs_review']);
  repo.write(
    'tests/calc.test.ts',
    "import { expect, it } from 'vitest';\nit('adds numbers', () => { expect(1 + 1).toBe(2); });\n",
  );

  const routes = [
    '/#/',
    '/#/runs',
    '/#/runs/' + runId,
    '/#/baselines',
    '/#/baselines/' + baselineId,
    '/#/repos',
    '/#/policy',
  ];
  const violations: unknown[] = [];
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const route of routes) {
      await page.goto(route);
      await expect(page.locator('main h1')).toBeVisible();
      if (route === '/#/runs/' + runId) {
        await expect(page.locator('#reviewer-name')).toBeVisible();
      }
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'])
        .analyze();
      for (const violation of results.violations) {
        violations.push({
          theme,
          route,
          id: violation.id,
          targets: violation.nodes.map((node) => node.target),
        });
      }
    }
  }
  // Also scan an open modal dialog in each theme.
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto('/#/repos');
    await page.locator('#main').getByRole('button', { name: 'Add repository' }).click();
    await expect(page.locator('dialog[open]')).toBeVisible();
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'])
      .analyze();
    for (const violation of results.violations) {
      violations.push({
        theme,
        route: 'dialog',
        id: violation.id,
        targets: violation.nodes.map((node) => node.target),
      });
    }
    await page.keyboard.press('Escape');
  }
  expect(violations).toEqual([]);
});

test('stays within a mobile viewport across screens', async ({ page, request }) => {
  const { repo } = createRepo('mobile');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);
  const runId = await createRunViaApi(request, repoId, baselineId, 'node verify.mjs');
  await waitForRunStatus(request, runId, ['passed']);

  await page.setViewportSize({ width: 390, height: 844 });
  const routes = [
    '/#/',
    '/#/runs',
    `/#/runs/${runId}`,
    '/#/baselines',
    `/#/baselines/${baselineId}`,
    '/#/repos',
    '/#/policy',
  ];
  for (const route of routes) {
    await page.goto(route);
    await expect(page.locator('main h1')).toBeVisible();
    const dims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(dims.scrollWidth, `horizontal overflow on ${route}`).toBeLessThanOrEqual(
      dims.innerWidth + 1,
    );
  }
  await page.goto('/#/repos');
  await page
    .locator('.repo-card')
    .first()
    .getByRole('button', { name: /Start verification/ })
    .click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box?.x ?? 0).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');
});

test('preserves focus across live refresh and retries failed artifact previews', async ({
  page,
  request,
}) => {
  const { repo } = createRepo('live-focus');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);

  const slowRunId = await createRunViaApi(request, repoId, baselineId, 'slow-command');
  await page.goto(`/#/runs/${slowRunId}`);
  await expect(page.locator('.banner').first()).toContainText('Running ·');
  const copyButton = page.getByRole('button', { name: 'Copy verification command' });
  await copyButton.focus();
  const cancel = await request.post(`/api/runs/${slowRunId}/cancel`);
  expect(cancel.ok()).toBeTruthy();
  await expect(page.locator('.banner').first()).toContainText('Run cancelled', {
    timeout: 8000,
  });
  await expect(copyButton).toBeFocused();

  // Open a details disclosure, then change the run through the API: live refresh keeps it open.
  const passedRunId = await createRunViaApi(request, repoId, baselineId, 'node verify.mjs');
  await waitForRunStatus(request, passedRunId, ['passed']);
  await page.goto(`/#/runs/${passedRunId}`);
  await expect(page.locator('.banner').first()).toContainText('ready for human review');
  const details = page.locator('details.evidence').first();
  await details.locator('summary').click();
  await expect(details).toHaveAttribute('open', '');
  const approval = await request.post(`/api/runs/${passedRunId}/approval`, {
    data: { decision: 'approved', reviewer: 'Ada Lovelace', note: 'Reviewed.' },
  });
  expect(approval.ok()).toBeTruthy();
  await expect(page.locator('.banner').first()).toContainText('Approved by Ada Lovelace');
  await expect(page.locator('details.evidence').first()).toHaveAttribute('open', '');
  const promotion = await request.post(`/api/runs/${passedRunId}/promote`);
  expect(promotion.ok()).toBeTruthy();
  await expect(page.locator('.artifact-item')).toHaveCount(3);

  let failOnce = true;
  const artifactUrl = `**/api/runs/${passedRunId}/artifacts/draft-pr`;
  await page.route(artifactUrl, async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'TEST_FAILURE', message: 'Temporary artifact failure' },
        }),
      });
      return;
    }
    await route.continue();
  });
  await page
    .locator('.artifact-item')
    .filter({ hasText: 'draft-pr.md' })
    .getByRole('button', { name: 'View' })
    .click();
  const artifactDialog = page.locator('dialog[open]');
  await expect(artifactDialog).toContainText('Temporary artifact failure');
  await artifactDialog.getByRole('button', { name: 'Try again' }).click();
  await expect(artifactDialog.locator('pre.code')).toContainText('Proofrail never approves');
  await page.keyboard.press('Escape');
  await expect(artifactDialog).toHaveCount(0);
  await page.unroute(artifactUrl);
});

test('deduplicates dialogs, caches repository lookups, and preserves filter focus', async ({
  page,
  request,
}) => {
  const { repo } = createRepo('dialog-cache');
  const repoId = await registerRepo(request, repo.root);
  await captureBaseline(request, repoId);

  await page.goto('/#/repos');
  await expect(page.locator('main h1')).toHaveText('Repositories');
  await page.locator('#main').getByRole('button', { name: 'Add repository' }).first().dblclick();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.goto('/#/');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Verification ledger' })).toBeVisible();
  const requests: string[] = [];
  page.on('request', (requestEvent) => {
    const url = new URL(requestEvent.url());
    if (url.pathname.startsWith('/api/')) {
      requests.push(`${requestEvent.method()} ${url.pathname}${url.search}`);
    }
  });
  for (let index = 0; index < 2; index += 1) {
    await page
      .getByRole('button', { name: /Start verification/ })
      .first()
      .click();
    const runDialog = page.locator('dialog[open]');
    await expect(runDialog).toBeVisible();
    await expect(runDialog.locator('select[name="baselineId"]')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(runDialog).toHaveCount(0);
  }
  expect(requests.filter((entry) => entry === 'GET /api/repos')).toHaveLength(1);
  expect(
    requests.filter(
      (entry) => entry.startsWith('GET /api/baselines?repoId=') && entry.endsWith('&limit=100'),
    ),
  ).toHaveLength(1);

  await page.goto('/#/runs');
  const statusFilter = page.locator('#filter-status');
  await statusFilter.focus();
  await statusFilter.selectOption('passed');
  await expect(page).toHaveURL(/status=passed/);
  await expect(statusFilter).toBeFocused();
});

test('ignores unrelated live events on the policy page', async ({ page, request }) => {
  const { repo } = createRepo('policy-events');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);
  await page.goto('/#/policy');
  await expect(page.getByRole('heading', { level: 1, name: 'Policy & system' })).toBeVisible();
  const requests: string[] = [];
  page.on('request', (requestEvent) => {
    const url = new URL(requestEvent.url());
    if (url.pathname.startsWith('/api/')) {
      requests.push(`${requestEvent.method()} ${url.pathname}`);
    }
  });
  await createRunViaApi(request, repoId, baselineId, 'node verify.mjs');
  await page.waitForTimeout(500);
  expect(requests).toEqual([]);
});

test('preselects the baseline being verified and describes advisory findings accurately', async ({
  page,
  request,
}) => {
  const { repo } = createRepo('baseline-preselect');
  const repoId = await registerRepo(request, repo.root);
  const firstBaselineId = await captureBaseline(request, repoId);
  repo.write('src/calc.ts', 'export const add = (a: number, b: number): number => b + a;\n');
  repo.commit('second');
  const secondBaselineId = await captureBaseline(request, repoId);
  expect(firstBaselineId).not.toBe(secondBaselineId);
  const repoName = repo.root.split('/').at(-1) ?? 'repo';

  // Simulate a repository with more baselines than the dialog's first page.
  const listPattern = `**/api/baselines?repoId=${repoId}&limit=100`;
  await page.route(listPattern, async (route) => {
    const response = await route.fetch();
    const body = await responseJson(response);
    const items = Array.isArray(body['items']) ? body['items'] : [];
    const filtered = {
      ...body,
      items: items.filter((item) => isObject(item) && item['id'] !== firstBaselineId),
      total: Math.max(0, Number(body['total']) - 1),
    };
    await route.fulfill({ response, json: filtered });
  });
  await page.goto(`/#/baselines/${firstBaselineId}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    `Baseline ${firstBaselineId}`,
  );
  await page.getByRole('button', { name: /Verify candidate/ }).click();
  const baselineDialog = page.locator('dialog[open]');
  await expect(baselineDialog).toBeVisible();
  await expect
    .poll(async () => baselineDialog.locator('select[name="baselineId"]').isEnabled())
    .toBe(true);
  await expect(baselineDialog.locator('select[name="baselineId"]')).toHaveValue(firstBaselineId);
  await page.keyboard.press('Escape');
  await expect(baselineDialog).toHaveCount(0);
  await page.unroute(listPattern);

  await page.goto('/#/repos');
  const card = page.locator('.repo-card', { hasText: repoName });
  await card.getByRole('button', { name: /Start verification/ }).click();
  const runDialog = page.locator('dialog[open]');
  await expect(runDialog).toBeVisible();
  await expect
    .poll(async () => runDialog.locator('select[name="baselineId"]').isEnabled())
    .toBe(true);
  await expect(runDialog.locator('select[name="baselineId"]')).toHaveValue(secondBaselineId);
  await page.keyboard.press('Escape');

  // Dependency-only package.json changes are advisory: the run passes with a finding.
  repo.write(
    'package.json',
    JSON.stringify({
      name: repoName,
      scripts: { test: 'node verify.mjs' },
      dependencies: { example: '1.0.0' },
    }),
  );
  const runId = await createRunViaApi(request, repoId, secondBaselineId, 'node verify.mjs');
  await waitForRunStatus(request, runId, ['passed']);
  await page.goto(`/#/runs/${runId}`);
  await expect(page.locator('.finding')).toHaveCount(1);
  await expect(page.locator('.finding')).toContainText('MANIFEST_CHANGED');
  await expect(page.locator('.banner').first()).toContainText('advisory finding');
  await expect(page.locator('.banner').first()).not.toContainText('no weakened or altered');
});

test('ignores stale baseline responses when switching repositories quickly', async ({
  page,
  request,
}) => {
  const first = createRepo('race-first');
  const second = createRepo('race-second');
  const firstRepoId = await registerRepo(request, first.repo.root);
  const secondRepoId = await registerRepo(request, second.repo.root);
  const firstBaselineId = await captureBaseline(request, firstRepoId);
  const secondBaselineId = await captureBaseline(request, secondRepoId);

  await page.goto('/#/');
  await page.route(`**/api/baselines?repoId=${firstRepoId}&limit=100`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  await page
    .getByRole('button', { name: /Start verification/ })
    .first()
    .click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await dialog.locator('#run-repo').selectOption(secondRepoId);
  await expect(dialog.locator('select[name="baselineId"]')).toBeEnabled();
  await expect(dialog.locator('select[name="baselineId"]')).toHaveValue(secondBaselineId);
  await page.waitForTimeout(800);
  await expect(dialog.locator('select[name="baselineId"]')).toHaveValue(secondBaselineId);
  expect(firstBaselineId).not.toBe(secondBaselineId);
  await page.keyboard.press('Escape');
});

test('copies a scoped morning report with ledger data and a stale-data warning', async ({
  page,
  request,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { repo } = createRepo('morning-report');
  const repoId = await registerRepo(request, repo.root);
  const baselineId = await captureBaseline(request, repoId);
  repo.write(
    'tests/calc.test.ts',
    "import { expect, it } from 'vitest';\nit.only('adds numbers', () => { expect(1 + 1).toBe(2); });\n",
  );
  const runId = await createRunViaApi(request, repoId, baselineId, 'node verify.mjs');
  await waitForRunStatus(request, runId, ['needs_review']);

  const overviewResponse = await request.get('/api/overview');
  expect(overviewResponse.ok()).toBeTruthy();
  const overview = await responseJson(overviewResponse);
  const stats = requireObject(requireField(overview, 'stats'), 'overview stats');
  const policy = requireObject(requireField(overview, 'policy'), 'overview policy');
  const sandbox = requireObject(requireField(overview, 'sandbox'), 'overview sandbox');
  const recentRunsValue = requireField(overview, 'recentRuns');
  if (!Array.isArray(recentRunsValue)) {
    throw new Error('Expected recentRuns to be an array');
  }
  const recentCount = recentRunsValue.length;

  await page.goto('/#/');
  await expect(page.getByRole('heading', { level: 1, name: 'Verification ledger' })).toBeVisible();
  await expect(page.locator('#main')).toContainText(runId);
  await context.setOffline(true);
  await expect(page.locator('#live-pill')).toHaveAttribute('data-state', 'offline');

  await page.getByRole('button', { name: 'Copy morning report' }).click();
  await expect(page.locator('.toast').last()).toContainText('Morning report copied');
  const report = await page.evaluate(async () => await navigator.clipboard.readText());

  expect(report).toContain('# Proofrail morning report');
  expect(report).toMatch(/^Generated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m);
  expect(report).toContain(
    `Scope: current ledger snapshot and the latest ${String(recentCount)} ${
      recentCount === 1 ? 'recent run' : 'recent runs'
    } returned by /api/overview; this is not a complete overnight history.`,
  );
  expect(report).toContain('Warning: live event stream is offline; this snapshot may be stale.');
  expect(report).toContain('## Ledger totals (all time)');
  expect(report).toContain(`- Runs recorded: ${String(requireField(stats, 'runs'))}`);
  expect(report).toContain(
    `- Awaiting decision: ${String(requireField(stats, 'awaitingDecision'))}`,
  );
  expect(report).toContain('## Needs a human decision');
  expect(report).toContain(runId);
  expect(report).toContain('Integrity findings need an explicit reviewer note');
  expect(report).toContain('## Recent outcomes');
  expect(report).toContain('verification Passed');
  expect(report).toContain(`- Policy: ${String(requireField(policy, 'version'))}`);
  expect(report).toContain(`- Sandbox: ${String(requireField(sandbox, 'backend'))}`);
  expect(report).toContain(`- Proofrail version: ${String(requireField(overview, 'version'))}`);

  await context.setOffline(false);
});
