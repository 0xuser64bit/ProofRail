import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Manifest, ManifestFile } from './manifest.ts';
import {
  POLICY_VERSION,
  SEVERITIES,
  SEVERITY_RANK,
  getRule,
  type RuleCategory,
  type Severity,
} from './policy.ts';
import { baseName } from './files.ts';
import type { TestFileMeta } from './test-parser.ts';

export interface IntegrityFinding {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly approvalRequired: boolean;
  readonly category: RuleCategory;
  readonly title: string;
  readonly path: string;
  readonly message: string;
  readonly evidence: Record<string, unknown>;
}

export interface IntegrityCounts {
  readonly critical: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
  readonly info: number;
}

export interface IntegrityReport {
  readonly policyVersion: string;
  readonly baselineDigest: string;
  readonly candidateDigest: string;
  readonly findings: readonly IntegrityFinding[];
  readonly counts: IntegrityCounts;
  readonly approvalRequired: boolean;
  readonly autoPassed: boolean;
  readonly stats: {
    readonly baselineFiles: number;
    readonly candidateFiles: number;
    readonly addedFiles: number;
    readonly removedFiles: number;
    readonly modifiedFiles: number;
    readonly addedTestFiles: number;
    readonly removedTestFiles: number;
    readonly modifiedTestFiles: number;
    readonly changedProtectedFiles: number;
  };
  readonly digest: string;
}

function emptyCounts(): Record<Severity, number> {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

function makeFinding(
  ruleId: string,
  path: string,
  message: string,
  evidence: Record<string, unknown>,
): IntegrityFinding {
  const rule = getRule(ruleId);
  if (rule === undefined) {
    throw new Error(`Unknown integrity rule: ${ruleId}`);
  }
  return {
    ruleId: rule.id,
    severity: rule.severity,
    approvalRequired: rule.approvalRequired,
    category: rule.category,
    title: rule.title,
    path,
    message,
    evidence,
  };
}

function multisetDifference(left: readonly string[], right: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of right) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  const removed: string[] = [];
  for (const item of left) {
    const available = counts.get(item) ?? 0;
    if (available > 0) {
      counts.set(item, available - 1);
    } else {
      removed.push(item);
    }
  }
  return removed;
}

function testMetaOf(file: ManifestFile): TestFileMeta | undefined {
  if (file.meta?.type === 'test') {
    return file.meta.value;
  }
  return undefined;
}

function parseableTestMeta(file: ManifestFile): TestFileMeta | undefined {
  const meta = testMetaOf(file);
  if (!meta?.parseable) {
    return undefined;
  }
  return meta;
}

function analyzeExistingTestFile(
  baseline: ManifestFile,
  candidate: ManifestFile,
  findings: IntegrityFinding[],
): void {
  const before = testMetaOf(baseline);
  const after = testMetaOf(candidate);
  const evidence: Record<string, unknown> = {
    baselineSha256: baseline.sha256,
    candidateSha256: candidate.sha256,
    linesBefore: before?.lines ?? null,
    linesAfter: after?.lines ?? null,
    assertionsBefore: before?.assertions ?? null,
    assertionsAfter: after?.assertions ?? null,
    skipsBefore: before?.skips ?? null,
    skipsAfter: after?.skips ?? null,
    focusesBefore: before?.focuses ?? null,
    focusesAfter: after?.focuses ?? null,
  };

  const removableBefore = parseableTestMeta(baseline);
  const removableAfter = parseableTestMeta(candidate);
  if (removableBefore !== undefined && removableAfter !== undefined) {
    const removedTitles = multisetDifference(removableBefore.titles, removableAfter.titles);
    if (removedTitles.length > 0) {
      const preview = removedTitles.slice(0, 5);
      findings.push(
        makeFinding(
          'TEST_CASE_REMOVED',
          candidate.path,
          `${String(removedTitles.length)} test case${removedTitles.length === 1 ? '' : 's'} removed${
            preview.length > 0 ? `: ${preview.join('; ')}` : ''
          }`,
          {
            removedCount: removedTitles.length,
            removedTitles: removedTitles.slice(0, 50),
            baselineTestCount: removableBefore.titles.length,
            candidateTestCount: removableAfter.titles.length,
          },
        ),
      );
    }

    if (removableAfter.assertions < removableBefore.assertions) {
      findings.push(
        makeFinding(
          'ASSERTION_COUNT_DECREASED',
          candidate.path,
          `Assertion count decreased from ${String(removableBefore.assertions)} to ${String(
            removableAfter.assertions,
          )}`,
          {
            assertionsBefore: removableBefore.assertions,
            assertionsAfter: removableAfter.assertions,
            delta: removableAfter.assertions - removableBefore.assertions,
          },
        ),
      );
    }
  }

  if (before !== undefined && after !== undefined && after.skips > before.skips) {
    findings.push(
      makeFinding(
        'TEST_SKIP_DIRECTIVE_ADDED',
        candidate.path,
        `Skip/todo directives increased from ${String(before.skips)} to ${String(after.skips)}`,
        { skipsBefore: before.skips, skipsAfter: after.skips },
      ),
    );
  }
  if (before !== undefined && after !== undefined && after.focuses > before.focuses) {
    findings.push(
      makeFinding(
        'TEST_FOCUS_DIRECTIVE_ADDED',
        candidate.path,
        `Focused/only directives increased from ${String(before.focuses)} to ${String(
          after.focuses,
        )}`,
        { focusesBefore: before.focuses, focusesAfter: after.focuses },
      ),
    );
  }

  const beforeAssertions = before?.assertions;
  const afterAssertions = after?.assertions;
  const linesSummary =
    before !== undefined && after !== undefined
      ? `${String(before.lines)} → ${String(after.lines)} lines, ${String(
          beforeAssertions ?? 0,
        )} → ${String(afterAssertions ?? 0)} assertions`
      : 'structural metadata unavailable';

  if (before !== undefined && after !== undefined && before.parseable !== after.parseable) {
    evidence['parseableChanged'] = true;
  }

  findings.push(
    makeFinding(
      'TEST_FILE_MODIFIED',
      candidate.path,
      `Existing test file changed (${linesSummary})`,
      evidence,
    ),
  );
}

const PROTECTED_MANIFEST_BASENAMES = new Set([
  'makefile',
  'gnumakefile',
  'justfile',
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'pipfile',
  'gemfile',
  'pnpm-workspace.yaml',
  'bunfig.toml',
  'nx.json',
  'turbo.json',
  'lerna.json',
]);

function isProtectedManifest(file: ManifestFile): boolean {
  if (file.kind !== 'manifest') {
    return false;
  }
  const name = baseName(file.path).toLowerCase();
  return name === 'package.json' || PROTECTED_MANIFEST_BASENAMES.has(name);
}

function packageScripts(file: ManifestFile): Record<string, string> | undefined {
  if (file.meta?.type !== 'package' || !file.meta.value.parseable) {
    return undefined;
  }
  return file.meta.value.scripts;
}

function packageConfig(file: ManifestFile): Record<string, unknown> | undefined {
  if (file.meta?.type !== 'package' || !file.meta.value.parseable) {
    return undefined;
  }
  return file.meta.value.config;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

function analyzeUpdatedManifest(
  baseline: ManifestFile,
  candidate: ManifestFile,
  findings: IntegrityFinding[],
): void {
  if (baseName(candidate.path) === 'package.json') {
    const beforeScripts = packageScripts(baseline);
    const afterScripts = packageScripts(candidate);
    const beforeSerialized = beforeScripts === undefined ? null : stableStringify(beforeScripts);
    const afterSerialized = afterScripts === undefined ? null : stableStringify(afterScripts);
    let protectedChange = false;
    if (beforeSerialized !== afterSerialized) {
      protectedChange = true;
      findings.push(
        makeFinding(
          'TEST_SCRIPT_CHANGED',
          candidate.path,
          'Scripts in package.json changed or became unparseable',
          {
            scriptsBefore: beforeScripts ?? null,
            scriptsAfter: afterScripts ?? null,
          },
        ),
      );
    }
    const beforeConfig = packageConfig(baseline);
    const afterConfig = packageConfig(candidate);
    if (
      beforeConfig !== undefined &&
      afterConfig !== undefined &&
      stableStringify(beforeConfig) !== stableStringify(afterConfig)
    ) {
      protectedChange = true;
      findings.push(
        makeFinding(
          'TEST_CONFIG_CHANGED',
          candidate.path,
          'Embedded test, coverage, or quality-gate configuration in package.json changed',
          {
            configBefore: beforeConfig,
            configAfter: afterConfig,
          },
        ),
      );
    }
    if (protectedChange) {
      return;
    }
  }
  findings.push(
    makeFinding('MANIFEST_CHANGED', candidate.path, 'Manifest or lockfile changed', {
      baselineSha256: baseline.sha256,
      candidateSha256: candidate.sha256,
    }),
  );
}

function analyzeAddedFile(candidate: ManifestFile, findings: IntegrityFinding[]): void {
  switch (candidate.kind) {
    case 'test': {
      const meta = parseableTestMeta(candidate);
      if (meta !== undefined && meta.skips > 0) {
        findings.push(
          makeFinding(
            'TEST_SKIP_DIRECTIVE_ADDED',
            candidate.path,
            `New test file contains ${String(meta.skips)} skip/todo directive${
              meta.skips === 1 ? '' : 's'
            }`,
            { skipsBefore: 0, skipsAfter: meta.skips },
          ),
        );
      }
      if (meta !== undefined && meta.focuses > 0) {
        findings.push(
          makeFinding(
            'TEST_FOCUS_DIRECTIVE_ADDED',
            candidate.path,
            `New test file contains ${String(meta.focuses)} focused/only directive${
              meta.focuses === 1 ? '' : 's'
            }`,
            { focusesBefore: 0, focusesAfter: meta.focuses },
          ),
        );
      }
      break;
    }
    case 'test-config':
      findings.push(
        makeFinding(
          'TEST_CONFIG_ADDED',
          candidate.path,
          'New test or TypeScript configuration file added',
          { candidateSha256: candidate.sha256 },
        ),
      );
      break;
    case 'ci':
      findings.push(
        makeFinding('CI_WORKFLOW_ADDED', candidate.path, 'New CI workflow or action added', {
          candidateSha256: candidate.sha256,
        }),
      );
      break;
    case 'quality-gate':
      findings.push(
        makeFinding('QUALITY_GATE_ADDED', candidate.path, 'New quality gate configuration added', {
          candidateSha256: candidate.sha256,
        }),
      );
      break;
    case 'manifest':
      if (isProtectedManifest(candidate)) {
        findings.push(
          makeFinding(
            'TEST_CONFIG_ADDED',
            candidate.path,
            'New package or build/test manifest added',
            { candidateSha256: candidate.sha256 },
          ),
        );
      }
      break;
    default:
      break;
  }
}

function analyzeRemovedFile(baseline: ManifestFile, findings: IntegrityFinding[]): void {
  switch (baseline.kind) {
    case 'test':
      findings.push(
        makeFinding('TEST_FILE_DELETED', baseline.path, 'Trusted test file was deleted', {
          baselineSha256: baseline.sha256,
        }),
      );
      break;
    case 'test-config':
      findings.push(
        makeFinding('TEST_CONFIG_DELETED', baseline.path, 'Test configuration file was deleted', {
          baselineSha256: baseline.sha256,
        }),
      );
      break;
    case 'ci':
      findings.push(
        makeFinding('CI_WORKFLOW_DELETED', baseline.path, 'CI workflow or action was deleted', {
          baselineSha256: baseline.sha256,
        }),
      );
      break;
    case 'quality-gate':
      findings.push(
        makeFinding(
          'QUALITY_GATE_DELETED',
          baseline.path,
          'Quality gate configuration was deleted',
          { baselineSha256: baseline.sha256 },
        ),
      );
      break;
    case 'fixture':
      findings.push(
        makeFinding('TEST_FIXTURE_DELETED', baseline.path, 'Test fixture or snapshot was deleted', {
          baselineSha256: baseline.sha256,
        }),
      );
      break;
    case 'manifest':
      if (isProtectedManifest(baseline)) {
        findings.push(
          makeFinding(
            'TEST_CONFIG_DELETED',
            baseline.path,
            'Package or build/test manifest was deleted',
            { baselineSha256: baseline.sha256 },
          ),
        );
      } else {
        findings.push(
          makeFinding('MANIFEST_CHANGED', baseline.path, 'Manifest or lockfile was deleted', {
            baselineSha256: baseline.sha256,
          }),
        );
      }
      break;
    default:
      break;
  }
}

function analyzeChangedProtectedFile(
  baseline: ManifestFile,
  candidate: ManifestFile,
  findings: IntegrityFinding[],
): void {
  switch (baseline.kind) {
    case 'test':
      analyzeExistingTestFile(baseline, candidate, findings);
      break;
    case 'test-config':
      findings.push(
        makeFinding('TEST_CONFIG_CHANGED', candidate.path, 'Test configuration was modified', {
          baselineSha256: baseline.sha256,
          candidateSha256: candidate.sha256,
        }),
      );
      break;
    case 'ci':
      findings.push(
        makeFinding('CI_WORKFLOW_CHANGED', candidate.path, 'CI workflow or action was modified', {
          baselineSha256: baseline.sha256,
          candidateSha256: candidate.sha256,
        }),
      );
      break;
    case 'quality-gate':
      findings.push(
        makeFinding(
          'QUALITY_GATE_CHANGED',
          candidate.path,
          'Quality gate configuration was modified',
          {
            baselineSha256: baseline.sha256,
            candidateSha256: candidate.sha256,
          },
        ),
      );
      break;
    case 'fixture':
      findings.push(
        makeFinding(
          'TEST_FIXTURE_CHANGED',
          candidate.path,
          'Test fixture or snapshot was modified',
          {
            baselineSha256: baseline.sha256,
            candidateSha256: candidate.sha256,
          },
        ),
      );
      break;
    case 'manifest':
      if (baseName(candidate.path) === 'package.json') {
        analyzeUpdatedManifest(baseline, candidate, findings);
      } else if (isProtectedManifest(baseline)) {
        findings.push(
          makeFinding(
            'TEST_CONFIG_CHANGED',
            candidate.path,
            'Build or verification manifest was modified',
            {
              baselineSha256: baseline.sha256,
              candidateSha256: candidate.sha256,
            },
          ),
        );
      } else {
        findings.push(
          makeFinding('MANIFEST_CHANGED', candidate.path, 'Manifest or lockfile changed', {
            baselineSha256: baseline.sha256,
            candidateSha256: candidate.sha256,
          }),
        );
      }
      break;
    default:
      break;
  }
}

export interface AnalyzeIntegrityInput {
  readonly baseline: Manifest;
  readonly candidate: Manifest;
}

export function analyzeIntegrity(input: AnalyzeIntegrityInput): IntegrityReport {
  const baselineByPath = new Map<string, ManifestFile>(
    input.baseline.files.map((file) => [file.path, file]),
  );
  const candidateByPath = new Map<string, ManifestFile>(
    input.candidate.files.map((file) => [file.path, file]),
  );
  const findings: IntegrityFinding[] = [];

  let addedFiles = 0;
  let removedFiles = 0;
  let modifiedFiles = 0;
  let addedTestFiles = 0;
  let removedTestFiles = 0;
  let modifiedTestFiles = 0;
  let changedProtectedFiles = 0;

  for (const [path, baselineFile] of baselineByPath) {
    const candidateFile = candidateByPath.get(path);
    if (candidateFile === undefined) {
      removedFiles += 1;
      if (baselineFile.kind === 'test') {
        removedTestFiles += 1;
      }
      if (baselineFile.kind !== 'source' && baselineFile.kind !== 'other') {
        changedProtectedFiles += 1;
      }
      analyzeRemovedFile(baselineFile, findings);
      continue;
    }
    const contentChanged = baselineFile.sha256 !== candidateFile.sha256;
    const modeChanged = baselineFile.mode !== candidateFile.mode;
    if (!contentChanged && !modeChanged) {
      continue;
    }
    modifiedFiles += 1;
    if (baselineFile.kind === 'test') {
      modifiedTestFiles += 1;
    }
    if (baselineFile.kind !== 'source' && baselineFile.kind !== 'other') {
      changedProtectedFiles += 1;
    }
    analyzeChangedProtectedFile(baselineFile, candidateFile, findings);
  }

  for (const [path, candidateFile] of candidateByPath) {
    if (baselineByPath.has(path)) {
      continue;
    }
    addedFiles += 1;
    if (candidateFile.kind === 'test') {
      addedTestFiles += 1;
    }
    analyzeAddedFile(candidateFile, findings);
  }

  findings.sort((left, right) => {
    const severityDelta = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    if (severityDelta !== 0) {
      return severityDelta;
    }
    if (left.path !== right.path) {
      return left.path < right.path ? -1 : 1;
    }
    return left.ruleId < right.ruleId ? -1 : left.ruleId > right.ruleId ? 1 : 0;
  });

  const countsRecord = emptyCounts();
  for (const finding of findings) {
    countsRecord[finding.severity] += 1;
  }
  const counts: IntegrityCounts = {
    critical: countsRecord.critical,
    high: countsRecord.high,
    medium: countsRecord.medium,
    low: countsRecord.low,
    info: countsRecord.info,
  };
  const approvalRequired = findings.some((finding) => finding.approvalRequired);

  const core = {
    policyVersion: POLICY_VERSION,
    baselineDigest: input.baseline.digest,
    candidateDigest: input.candidate.digest,
    findings,
    counts,
    approvalRequired,
    autoPassed: !approvalRequired,
    stats: {
      baselineFiles: input.baseline.fileCount,
      candidateFiles: input.candidate.fileCount,
      addedFiles,
      removedFiles,
      modifiedFiles,
      addedTestFiles,
      removedTestFiles,
      modifiedTestFiles,
      changedProtectedFiles,
    },
  };
  const digest = createHash('sha256').update(JSON.stringify(core)).digest('hex');
  return { ...core, digest };
}

export const integrityCountsSchema = z.object({
  critical: z.number().int().nonnegative(),
  high: z.number().int().nonnegative(),
  medium: z.number().int().nonnegative(),
  low: z.number().int().nonnegative(),
  info: z.number().int().nonnegative(),
});

export const integrityFindingSchema = z.object({
  ruleId: z.string(),
  severity: z.enum(SEVERITIES),
  approvalRequired: z.boolean(),
  category: z.enum(['tests', 'test-config', 'ci', 'quality-gates', 'fixtures', 'manifests']),
  title: z.string(),
  path: z.string(),
  message: z.string(),
  evidence: z.record(z.string(), z.unknown()),
});

export const integrityReportSchema = z.object({
  policyVersion: z.string(),
  baselineDigest: z.string(),
  candidateDigest: z.string(),
  findings: z.array(integrityFindingSchema),
  counts: integrityCountsSchema,
  approvalRequired: z.boolean(),
  autoPassed: z.boolean(),
  stats: z.object({
    baselineFiles: z.number().int().nonnegative(),
    candidateFiles: z.number().int().nonnegative(),
    addedFiles: z.number().int().nonnegative(),
    removedFiles: z.number().int().nonnegative(),
    modifiedFiles: z.number().int().nonnegative(),
    addedTestFiles: z.number().int().nonnegative(),
    removedTestFiles: z.number().int().nonnegative(),
    modifiedTestFiles: z.number().int().nonnegative(),
    changedProtectedFiles: z.number().int().nonnegative(),
  }),
  digest: z.string(),
});

export function parseIntegrityReportJson(raw: string | null): IntegrityReport | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = integrityReportSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function parseIntegrityCountsJson(raw: string | null): IntegrityCounts | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = integrityCountsSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
