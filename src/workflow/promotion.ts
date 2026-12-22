import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { APP_VERSION } from '../app-info.ts';
import { isLocalPrivateFile, isSafeRelativePath } from '../domain/files.ts';
import { listUntrackedPaths, runGit } from '../domain/git.ts';
import { listWorkingTreeCandidatePaths, scanWorkspaceManifest } from '../domain/manifest.ts';
import type {
  ArtifactKind,
  ProofrailStore,
  PromotionArtifactInput,
  RunDetail,
} from '../storage/store.ts';

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

// Keep local private/credential files out of draft patches even when a
// repository happens to track them. Excludes are derived from the same
// case-insensitive classifier used for snapshots so allowed templates such as
// .env.example are not dropped accidentally.
async function privateDiffExcludes(
  repoPath: string,
  diffArgs: readonly string[],
): Promise<string[]> {
  const listed = await runGit(repoPath, [
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    ...diffArgs,
    '--',
    '.',
  ]);
  const excludes: string[] = [];
  for (const path of listed.stdout.toString('utf8').split('\0')) {
    if (path.length === 0) {
      continue;
    }
    if (!isSafeRelativePath(path) || isLocalPrivateFile(path)) {
      excludes.push(`:(exclude,literal)${path}`);
    }
  }
  return excludes;
}

export interface PromotionSuccess {
  readonly ok: true;
  readonly runId: string;
  readonly alreadyPromoted: boolean;
  readonly artifacts: readonly {
    readonly kind: ArtifactKind;
    readonly filename: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

export interface PromotionFailure {
  readonly ok: false;
  readonly code: 'NOT_FOUND' | 'NOT_APPROVED' | 'VERIFICATION_NOT_PASSED' | 'PROMOTION_FAILED';
  readonly message: string;
}

export type PromotionResult = PromotionSuccess | PromotionFailure;

interface BuiltArtifact {
  readonly kind: ArtifactKind;
  readonly filename: string;
  readonly content: Buffer;
  readonly sha256: string;
  readonly bytes: number;
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

interface PatchResult {
  readonly content: string;
  readonly available: boolean;
  readonly truncated: boolean;
}

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length <= maxBytes) {
    return { text: content, truncated: false };
  }
  return {
    text: `${buffer.subarray(0, maxBytes).toString('utf8')}\n# [patch truncated by Proofrail at ${String(
      maxBytes,
    )} bytes]\n`,
    truncated: true,
  };
}

async function workingTreeDrift(run: RunDetail): Promise<string | null> {
  if (run.candidateKind !== 'working-tree') {
    return null;
  }
  if (run.candidateDigest === null) {
    return 'Candidate digest is missing; re-run verification before promotion';
  }
  const paths = await listWorkingTreeCandidatePaths(run.repoPath);
  const current = await scanWorkspaceManifest(run.repoPath, paths);
  if (current.digest !== run.candidateDigest) {
    return 'Working tree changed since verification; re-run verification before promotion';
  }
  return null;
}

async function buildCandidatePatch(run: RunDetail): Promise<PatchResult> {
  try {
    const baseline = run.baselineCommitSha;
    let patch = '';
    if (run.candidateKind === 'ref') {
      const candidateCommit = run.candidateCommitSha;
      if (candidateCommit === null) {
        return {
          content: '# Proofrail could not resolve the candidate commit for this run.\n',
          available: false,
          truncated: false,
        };
      }
      const excludes = await privateDiffExcludes(run.repoPath, [baseline, candidateCommit]);
      const diff = await runGit(run.repoPath, [
        'diff',
        '--binary',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        baseline,
        candidateCommit,
        '--',
        '.',
        ...excludes,
      ]);
      patch = diff.stdout.toString('utf8');
    } else {
      const excludes = await privateDiffExcludes(run.repoPath, [baseline]);
      const diff = await runGit(run.repoPath, [
        'diff',
        '--binary',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        baseline,
        '--',
        '.',
        ...excludes,
      ]);
      patch = diff.stdout.toString('utf8');
      const untracked = await listUntrackedPaths(run.repoPath);
      for (const relativePath of untracked) {
        if (!isSafeRelativePath(relativePath) || isLocalPrivateFile(relativePath)) {
          continue;
        }
        const fileDiff = await runGit(
          run.repoPath,
          [
            'diff',
            '--no-index',
            '--binary',
            '--no-color',
            '--no-ext-diff',
            '--no-textconv',
            '--',
            '/dev/null',
            relativePath,
          ],
          { allowFailure: true },
        );
        if (fileDiff.exitCode === 1 && fileDiff.stdout.length > 0) {
          patch += fileDiff.stdout.toString('utf8');
        }
      }
    }
    const bounded = truncateUtf8(patch, MAX_PATCH_BYTES);
    return { content: bounded.text, available: true, truncated: bounded.truncated };
  } catch {
    return {
      content: '# Proofrail could not compute a candidate patch for this run.\n',
      available: false,
      truncated: false,
    };
  }
}

function quoteMarkdown(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

function codeBlock(content: string): string {
  const longestFence = Math.max(
    3,
    ...[...content.matchAll(/`+/g)].map((match) => match[0].length + 1),
  );
  const fence = '`'.repeat(longestFence);
  const body = content.endsWith('\n') ? content.slice(0, -1) : content;
  return `${fence}text\n${body}\n${fence}`;
}

function formatTimestamp(iso: string | null): string {
  return iso ?? '—';
}

function buildDraftMarkdown(run: RunDetail, patch: BuiltArtifact, evidence: BuiltArtifact): string {
  const lines: string[] = [];
  const decision = run.approvals.at(-1);
  lines.push(`# Proofrail verification: ${run.repoName}`);
  lines.push('');
  lines.push(
    '> Draft evidence bundle for human review. Proofrail never approves or merges pull requests; a reviewer must inspect the findings and make the merge decision.',
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Run | \`${run.id}\` |`);
  lines.push(`| Outcome | ${run.status} |`);
  lines.push(
    `| Verification | ${run.verificationStatus}${run.verificationExitCode === null ? '' : ` (exit ${String(run.verificationExitCode)})`} |`,
  );
  lines.push(
    `| Candidate | ${run.candidateKind === 'ref' ? `ref \`${run.candidateRef}\`` : 'working-tree snapshot'} |`,
  );
  lines.push(
    `| Candidate commit | ${run.candidateCommitSha === null ? '—' : `\`${run.candidateCommitSha}\``} |`,
  );
  lines.push(`| Baseline commit | \`${run.baselineCommitSha}\` |`);
  lines.push(`| Integrity policy | ${run.integrityReport?.policyVersion ?? '—'} |`);
  lines.push(`| Human decision | ${decision === undefined ? 'not decided' : decision.decision} |`);
  lines.push('');

  lines.push('## Test-integrity findings');
  lines.push('');
  if (run.integrityReport === null) {
    lines.push('No integrity report was produced for this run.');
  } else if (run.integrityReport.findings.length === 0) {
    lines.push('No integrity findings were detected against the trusted baseline.');
  } else {
    lines.push('| Severity | Rule | Path | Detail |');
    lines.push('| --- | --- | --- | --- |');
    for (const finding of run.integrityReport.findings) {
      const safePath = finding.path.replaceAll('|', '\\|');
      const safeMessage = finding.message.replaceAll('|', '\\|').replaceAll('\n', ' ');
      lines.push(
        `| ${finding.severity} | \`${finding.ruleId}\` | \`${safePath}\` | ${safeMessage} |`,
      );
    }
  }
  lines.push('');

  lines.push('## Independent verification');
  lines.push('');
  lines.push(`- Command: \`${run.verifyCommand.replaceAll('`', "'")}\``);
  lines.push(`- Timeout: ${String(run.verifyTimeoutSeconds)}s`);
  lines.push(
    `- Duration: ${run.verificationDurationMs === null ? '—' : `${String(run.verificationDurationMs)}ms`}`,
  );
  lines.push(`- Timed out: ${run.verificationTimedOut ? 'yes' : 'no'}`);
  lines.push(`- Stdout truncated: ${run.verificationStdoutTruncated ? 'yes' : 'no'}`);
  lines.push(`- Stderr truncated: ${run.verificationStderrTruncated ? 'yes' : 'no'}`);
  lines.push('');
  if (run.verificationStdout !== null && run.verificationStdout.length > 0) {
    lines.push('### Captured stdout');
    lines.push('');
    lines.push(codeBlock(run.verificationStdout));
    lines.push('');
  }
  if (run.verificationStderr !== null && run.verificationStderr.length > 0) {
    lines.push('### Captured stderr');
    lines.push('');
    lines.push(codeBlock(run.verificationStderr));
    lines.push('');
  }

  lines.push('## Human decision');
  lines.push('');
  if (decision === undefined) {
    lines.push('No human decision is recorded.');
  } else {
    lines.push(`- Decision: ${decision.decision}`);
    lines.push(`- Reviewer: ${decision.reviewer}`);
    lines.push(`- Recorded at: ${decision.createdAt}`);
    lines.push('');
    lines.push('Reviewer note:');
    lines.push('');
    lines.push(quoteMarkdown(decision.note.length === 0 ? '(no note)' : decision.note));
  }
  lines.push('');

  lines.push('## Bundle contents');
  lines.push('');
  lines.push(
    `- \`${evidence.filename}\` — ${String(evidence.bytes)} bytes, SHA-256 \`${evidence.sha256}\``,
  );
  lines.push(`- \`${patch.filename}\` — ${String(patch.bytes)} bytes, SHA-256 \`${patch.sha256}\``);
  lines.push(`- Package version: \`${APP_VERSION}\``);
  lines.push(`- Run created: ${formatTimestamp(run.createdAt)}`);
  lines.push(`- Run finished: ${formatTimestamp(run.finishedAt)}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function buildEvidenceJson(run: RunDetail): Buffer {
  const payload = {
    schema: 'proofrail.evidence.v1',
    generator: { name: 'proofrail', version: APP_VERSION },
    notice:
      'Draft handoff only. Proofrail never approves or merges pull requests; human review is required.',
    run: {
      id: run.id,
      repo: { name: run.repoName },
      baseline: {
        id: run.baselineId,
        ref: run.baselineRef,
        commitSha: run.baselineCommitSha,
        manifestDigest: run.baselineDigest,
        createdAt: run.baselineCreatedAt,
      },
      candidate: {
        kind: run.candidateKind,
        ref: run.candidateRef,
        commitSha: run.candidateCommitSha,
        manifestDigest: run.candidateDigest,
      },
      verifyCommand: run.verifyCommand,
      verifyTimeoutSeconds: run.verifyTimeoutSeconds,
      status: run.status,
      stage: run.stage,
      verificationStatus: run.verificationStatus,
      verificationExitCode: run.verificationExitCode,
      verificationDurationMs: run.verificationDurationMs,
      verificationTimedOut: run.verificationTimedOut,
      verificationStdout: run.verificationStdout,
      verificationStderr: run.verificationStderr,
      verificationStdoutTruncated: run.verificationStdoutTruncated,
      verificationStderrTruncated: run.verificationStderrTruncated,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      attempt: run.attempt,
      retryOf: run.retryOf,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      approvedAt: run.approvedAt,
      rejectedAt: run.rejectedAt,
    },
    integrityReport: run.integrityReport,
    approvals: run.approvals,
    evidence: run.evidence,
    steps: run.steps,
  };
  return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function writeArtifactFile(
  directory: string,
  filename: string,
  content: Buffer,
): Promise<string> {
  const target = join(directory, filename);
  const temporary = join(
    directory,
    `.${filename}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`,
  );
  await fs.writeFile(temporary, content, { mode: 0o600 });
  await fs.rename(temporary, target);
  return target;
}

async function buildAndWriteArtifacts(
  run: RunDetail,
  artifactsDir: string,
): Promise<readonly BuiltArtifact[]> {
  const directory = join(artifactsDir, run.id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(directory, 0o700);
  } catch {
    // Best-effort permission hardening.
  }

  const patchResult = await buildCandidatePatch(run);
  const patchBuffer = Buffer.from(patchResult.content, 'utf8');
  const patch: BuiltArtifact = {
    kind: 'patch',
    filename: 'candidate.patch',
    content: patchBuffer,
    sha256: sha256(patchBuffer),
    bytes: patchBuffer.length,
  };

  const evidenceBuffer = buildEvidenceJson(run);
  const evidence: BuiltArtifact = {
    kind: 'evidence',
    filename: 'evidence.json',
    content: evidenceBuffer,
    sha256: sha256(evidenceBuffer),
    bytes: evidenceBuffer.length,
  };

  const draftBuffer = Buffer.from(buildDraftMarkdown(run, patch, evidence), 'utf8');
  const draft: BuiltArtifact = {
    kind: 'draft-pr',
    filename: 'draft-pr.md',
    content: draftBuffer,
    sha256: sha256(draftBuffer),
    bytes: draftBuffer.length,
  };

  const built = [draft, evidence, patch];
  for (const artifact of built) {
    await writeArtifactFile(directory, artifact.filename, artifact.content);
  }
  return built;
}

const PROMOTION_LEASE_TTL_MS = 60_000;
const PROMOTION_HEARTBEAT_MS = 15_000;
const PROMOTION_WAIT_TIMEOUT_MS = 15_000;
const PROMOTION_WAIT_POLL_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function parsePromotionOwnerPid(owner: string | null): number | null {
  if (owner === null) {
    return null;
  }
  const match = /^promotion:(\d+):[0-9a-f]+$/.exec(owner);
  if (match === null) {
    return null;
  }
  const pid = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM';
  }
}

function isStalePromotion(
  outbox: { readonly leaseOwner: string | null; readonly leaseExpiresAt: string | null },
  nowIso: string,
): boolean {
  if (outbox.leaseExpiresAt === null || outbox.leaseExpiresAt <= nowIso) {
    return true;
  }
  const pid = parsePromotionOwnerPid(outbox.leaseOwner);
  if (pid === null) {
    return true;
  }
  return pid !== process.pid && !isProcessAlive(pid);
}

function existingPromotionResult(
  store: ProofrailStore,
  runId: string,
  alreadyPromoted: boolean,
): PromotionResult {
  const run = store.getRun(runId);
  if (run === null) {
    return { ok: false, code: 'NOT_FOUND', message: 'Run not found' };
  }
  return {
    ok: true,
    runId,
    alreadyPromoted,
    artifacts: run.artifacts.map((artifact) => ({
      kind: artifact.kind,
      filename: artifact.filename,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    })),
  };
}

export async function promoteRun(options: {
  readonly store: ProofrailStore;
  readonly runId: string;
  readonly artifactsDir: string;
  readonly waitTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
}): Promise<PromotionResult> {
  const { store, runId, artifactsDir } = options;
  const begun = store.beginPromotion(runId);
  if (!begun.ok) {
    const messages: Record<typeof begun.code, string> = {
      NOT_FOUND: 'Run not found',
      NOT_APPROVED:
        'Run must be approved by a human reviewer before a draft bundle can be generated',
      VERIFICATION_NOT_PASSED: 'Independent verification must pass before promotion',
    };
    return { ok: false, code: begun.code, message: messages[begun.code] };
  }
  if (begun.alreadyPromoted) {
    return existingPromotionResult(store, runId, true);
  }
  if (begun.outbox === null) {
    return {
      ok: false,
      code: 'PROMOTION_FAILED',
      message: 'Promotion outbox record was not created',
    };
  }
  const outbox = begun.outbox;
  if (outbox.status === 'applied') {
    return existingPromotionResult(store, runId, true);
  }

  const owner = `promotion:${String(process.pid)}:${randomBytes(6).toString('hex')}`;
  if (outbox.status === 'processing' && isStalePromotion(outbox, new Date().toISOString())) {
    store.releasePromotionLease(outbox.id, outbox.leaseOwner, outbox.leaseExpiresAt);
  }
  let claim = store.claimPromotion(outbox.id, owner, PROMOTION_LEASE_TTL_MS);
  if (!claim.claimed) {
    if (claim.status === 'applied') {
      return existingPromotionResult(store, runId, true);
    }
    if (claim.status === 'missing') {
      return { ok: false, code: 'NOT_FOUND', message: 'Run not found' };
    }
    const deadline = Date.now() + (options.waitTimeoutMs ?? PROMOTION_WAIT_TIMEOUT_MS);
    while (!claim.claimed && Date.now() < deadline) {
      await delay(PROMOTION_WAIT_POLL_MS);
      const current = store.getRunSummary(runId);
      if (current === null) {
        return { ok: false, code: 'NOT_FOUND', message: 'Run not found' };
      }
      if (current.promotedAt !== null) {
        return existingPromotionResult(store, runId, true);
      }
      claim = store.claimPromotion(outbox.id, owner, PROMOTION_LEASE_TTL_MS);
      if (claim.status === 'applied') {
        return existingPromotionResult(store, runId, true);
      }
      if (claim.status === 'missing') {
        return { ok: false, code: 'NOT_FOUND', message: 'Run not found' };
      }
    }
    if (!claim.claimed) {
      return {
        ok: false,
        code: 'PROMOTION_FAILED',
        message: 'Draft bundle promotion is already in progress',
      };
    }
  }

  let leaseLost = false;
  const heartbeat = setInterval(
    () => {
      try {
        const renewed = store.renewPromotionLease(
          outbox.id,
          owner,
          new Date(Date.now() + PROMOTION_LEASE_TTL_MS).toISOString(),
        );
        if (!renewed) {
          leaseLost = true;
        }
      } catch {
        leaseLost = true;
      }
    },
    Math.max(10, options.heartbeatIntervalMs ?? PROMOTION_HEARTBEAT_MS),
  );
  heartbeat.unref();
  const assertLeaseHeld = (): void => {
    if (leaseLost) {
      throw new Error('Promotion lease was lost while generating the draft bundle');
    }
  };

  try {
    assertLeaseHeld();
    const run = store.getRun(runId);
    if (run === null) {
      store.failPromotion(outbox.id, 'Run not found', Date.now(), owner);
      return { ok: false, code: 'NOT_FOUND', message: 'Run not found' };
    }
    const driftBefore = await workingTreeDrift(run);
    if (driftBefore !== null) {
      store.failPromotion(outbox.id, driftBefore, Date.now(), owner);
      return { ok: false, code: 'PROMOTION_FAILED', message: driftBefore };
    }
    const built = await buildAndWriteArtifacts(run, artifactsDir);
    assertLeaseHeld();
    const driftAfter = await workingTreeDrift(run);
    if (driftAfter !== null) {
      store.failPromotion(outbox.id, driftAfter, Date.now(), owner);
      return { ok: false, code: 'PROMOTION_FAILED', message: driftAfter };
    }
    const artifactInputs: PromotionArtifactInput[] = built.map((artifact) => ({
      kind: artifact.kind,
      filename: artifact.filename,
      path: join(artifactsDir, runId, artifact.filename),
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    }));
    const resultPayload = {
      schema: 'proofrail.draft-bundle.v1',
      runId,
      files: built.map((artifact) => ({
        kind: artifact.kind,
        filename: artifact.filename,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      })),
    };
    assertLeaseHeld();
    const completed = store.completePromotion(
      runId,
      outbox.id,
      artifactInputs,
      resultPayload,
      undefined,
      owner,
    );
    if (completed === null) {
      const current = store.getRunSummary(runId);
      if (current?.promotedAt !== null && current?.promotedAt !== undefined) {
        return existingPromotionResult(store, runId, true);
      }
      const message = 'Run state changed while generating the draft bundle';
      store.failPromotion(outbox.id, message, Date.now(), owner);
      return { ok: false, code: 'PROMOTION_FAILED', message };
    }
    return {
      ok: true,
      runId,
      alreadyPromoted: false,
      artifacts: built.map((artifact) => ({
        kind: artifact.kind,
        filename: artifact.filename,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      })),
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 300) : 'Unable to generate draft bundle';
    store.failPromotion(outbox.id, message, Date.now(), owner);
    return { ok: false, code: 'PROMOTION_FAILED', message };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function processPendingPromotions(options: {
  readonly store: ProofrailStore;
  readonly artifactsDir: string;
}): Promise<number> {
  let processed = 0;
  const nowIso = new Date().toISOString();
  for (const outbox of options.store.listOutbox()) {
    let ready = outbox.status === 'pending';
    if (outbox.status === 'processing' && isStalePromotion(outbox, nowIso)) {
      ready = options.store.releasePromotionLease(
        outbox.id,
        outbox.leaseOwner,
        outbox.leaseExpiresAt,
      );
    }
    if (!ready) {
      continue;
    }
    const result = await promoteRun({
      store: options.store,
      runId: outbox.runId,
      artifactsDir: options.artifactsDir,
      waitTimeoutMs: 0,
    });
    if (result.ok) {
      processed += 1;
    }
  }
  return processed;
}
