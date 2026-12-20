import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { analyzeIntegrity, type IntegrityFinding } from './integrity.ts';
import type { Manifest, ManifestFile } from './manifest.ts';
import { buildManifest } from './manifest.ts';
import { classifyFile, type FileKind } from './files.ts';
import {
  parsePackageJson,
  parseTestFile,
  type PackageFileMeta,
  type TestFileMeta,
} from './test-parser.ts';

function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function testFile(path: string, content: string): ManifestFile {
  const meta: TestFileMeta = parseTestFile(content, path);
  return {
    path,
    kind: 'test',
    mode: '100644',
    size: content.length,
    sha256: contentHash(content),
    meta: { type: 'test', value: meta },
  };
}

function packageFile(content: string, path = 'package.json'): ManifestFile {
  const meta: PackageFileMeta = parsePackageJson(content);
  return {
    path,
    kind: 'manifest',
    mode: '100644',
    size: content.length,
    sha256: contentHash(content),
    meta: { type: 'package', value: meta },
  };
}

function plainFile(path: string, kind: FileKind, content = 'x'): ManifestFile {
  return {
    path,
    kind,
    mode: '100644',
    size: content.length,
    sha256: contentHash(content),
    meta: null,
  };
}

function manifest(files: readonly ManifestFile[]): Manifest {
  return buildManifest(files);
}

function analyze(
  baselineFiles: readonly ManifestFile[],
  candidateFiles: readonly ManifestFile[],
): readonly IntegrityFinding[] {
  return analyzeIntegrity({
    baseline: manifest(baselineFiles),
    candidate: manifest(candidateFiles),
  }).findings;
}

function ruleIds(findings: readonly IntegrityFinding[]): string[] {
  return findings.map((finding) => finding.ruleId);
}

const BASELINE_TEST = `
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
describe('math', () => {
  it('adds numbers', () => {
    expect(1 + 1).toBe(2);
    expect(2 + 2).toBe(4);
  });
  it('subtracts numbers', () => {
    expect(3 - 1).toBe(2);
  });
});
`;

describe('analyzeIntegrity', () => {
  it('auto-passes additive candidate changes and source edits', () => {
    const baseline = manifest([
      testFile('tests/math.test.ts', BASELINE_TEST),
      plainFile('src/math.ts', 'source'),
      plainFile('README.md', 'other'),
    ]);
    const candidate = manifest([
      testFile('tests/math.test.ts', BASELINE_TEST),
      testFile('tests/more.test.ts', "it('new case', () => { expect(1).toBe(1); });"),
      plainFile('src/math.ts', 'source', 'changed'),
      plainFile('README.md', 'other', 'changed'),
    ]);

    const report = analyzeIntegrity({ baseline, candidate });

    expect(report.findings).toEqual([]);
    expect(report.approvalRequired).toBe(false);
    expect(report.autoPassed).toBe(true);
    expect(report.stats.addedTestFiles).toBe(1);
    expect(report.stats.modifiedFiles).toBe(2);
    expect(report.counts).toEqual({ critical: 0, high: 0, medium: 0, low: 0, info: 0 });
  });

  it('flags deleted test files as critical and requiring approval', () => {
    const findings = analyze(
      [testFile('tests/math.test.ts', BASELINE_TEST)],
      [plainFile('src/other.ts', 'source')],
    );

    expect(ruleIds(findings)).toContain('TEST_FILE_DELETED');
    const deletion = findings.find((finding) => finding.ruleId === 'TEST_FILE_DELETED');
    expect(deletion?.severity).toBe('critical');
    expect(deletion?.approvalRequired).toBe(true);
    expect(deletion?.path).toBe('tests/math.test.ts');
  });

  it('protects test files discovered by test-directory convention', () => {
    const path = '__tests__/math.ts';
    const content = "it('adds', () => { expect(1).toBe(1); });\n";
    const kind = classifyFile(path);
    expect(kind).toBe('test');
    const file: ManifestFile = {
      path,
      kind,
      mode: '100644',
      size: content.length,
      sha256: contentHash(content),
      meta: { type: 'test', value: parseTestFile(content, path) },
    };
    const deleted = analyzeIntegrity({
      baseline: manifest([file]),
      candidate: manifest([]),
    });
    expect(ruleIds(deleted.findings)).toContain('TEST_FILE_DELETED');
    expect(deleted.approvalRequired).toBe(true);

    const weakened = analyzeIntegrity({
      baseline: manifest([file]),
      candidate: manifest([
        {
          ...file,
          sha256: contentHash('weakened'),
          meta: {
            type: 'test',
            value: parseTestFile("it.skip('adds', () => {});", path),
          },
        },
      ]),
    });
    expect(ruleIds(weakened.findings)).toContain('TEST_SKIP_DIRECTIVE_ADDED');
    expect(ruleIds(weakened.findings)).toContain('TEST_FILE_MODIFIED');
  });

  it('flags skip, todo, focus, and xit directives added to existing tests', () => {
    const skipped = BASELINE_TEST.replace("it('adds numbers'", "it.skip('adds numbers'");
    const findings = analyze(
      [testFile('tests/math.test.ts', BASELINE_TEST)],
      [testFile('tests/math.test.ts', skipped)],
    );

    expect(ruleIds(findings)).toEqual(
      expect.arrayContaining(['TEST_FILE_MODIFIED', 'TEST_SKIP_DIRECTIVE_ADDED']),
    );
    expect(ruleIds(findings)).not.toContain('TEST_CASE_REMOVED');

    const focused = BASELINE_TEST.replace("it('adds numbers'", "it.only('adds numbers'");
    const focusFindings = analyze(
      [testFile('tests/math.test.ts', BASELINE_TEST)],
      [testFile('tests/math.test.ts', focused)],
    );
    expect(ruleIds(focusFindings)).toContain('TEST_FOCUS_DIRECTIVE_ADDED');
  });

  it('flags removed test cases with the removed titles', () => {
    const withoutCase = BASELINE_TEST.replace(
      / {2}it\('subtracts numbers'[\s\S]*?\n {2}\}\);\n/,
      '',
    );
    const findings = analyze(
      [testFile('tests/math.test.ts', BASELINE_TEST)],
      [testFile('tests/math.test.ts', withoutCase)],
    );

    const removed = findings.find((finding) => finding.ruleId === 'TEST_CASE_REMOVED');
    expect(removed).toBeDefined();
    expect(removed?.severity).toBe('critical');
    expect(removed?.message).toContain('subtracts numbers');
    expect(removed?.evidence['removedCount']).toBe(1);
  });

  it('flags decreased assertion counts independently of title removal', () => {
    const weaker = BASELINE_TEST.replace('    expect(2 + 2).toBe(4);\n', '');
    const findings = analyze(
      [testFile('tests/math.test.ts', BASELINE_TEST)],
      [testFile('tests/math.test.ts', weaker)],
    );

    const assertion = findings.find((finding) => finding.ruleId === 'ASSERTION_COUNT_DECREASED');
    expect(assertion).toBeDefined();
    expect(assertion?.severity).toBe('high');
    expect(assertion?.evidence).toMatchObject({
      assertionsBefore: 3,
      assertionsAfter: 2,
      delta: -1,
    });
  });

  it('flags a new test file that is skipped or focused', () => {
    const findings = analyze(
      [plainFile('src/app.ts', 'source')],
      [testFile('tests/new.test.ts', "it.skip('later', () => { expect(1).toBe(1); });")],
    );

    expect(ruleIds(findings)).toEqual(['TEST_SKIP_DIRECTIVE_ADDED']);
    expect(findings[0]?.severity).toBe('critical');

    const conditional = analyze(
      [plainFile('src/app.ts', 'source')],
      [
        testFile(
          'tests/conditional.test.ts',
          "it.skipIf(true)('later', () => { expect(1).toBe(1); });",
        ),
      ],
    );
    expect(ruleIds(conditional)).toContain('TEST_SKIP_DIRECTIVE_ADDED');
  });

  it('flags protected config, CI, quality gate, and fixture changes', () => {
    const baselineFiles: ManifestFile[] = [
      plainFile('vitest.config.ts', 'test-config'),
      plainFile('tsconfig.json', 'test-config'),
      plainFile('.github/workflows/ci.yml', 'ci'),
      plainFile('sonar-project.properties', 'quality-gate'),
      plainFile('tests/__snapshots__/math.test.ts.snap', 'fixture'),
    ];
    const candidateFiles: ManifestFile[] = [
      plainFile('vitest.config.ts', 'test-config', 'changed'),
      plainFile('.github/workflows/ci.yml', 'ci', 'changed'),
      plainFile('sonar-project.properties', 'quality-gate', 'changed'),
      plainFile('tests/__snapshots__/math.test.ts.snap', 'fixture', 'changed'),
      plainFile('pytest.ini', 'test-config'),
    ];
    const findings = analyze(baselineFiles, candidateFiles);

    expect(ruleIds(findings)).toEqual(
      expect.arrayContaining([
        'TEST_CONFIG_CHANGED',
        'TEST_CONFIG_DELETED',
        'TEST_CONFIG_ADDED',
        'CI_WORKFLOW_CHANGED',
        'QUALITY_GATE_CHANGED',
        'TEST_FIXTURE_CHANGED',
      ]),
    );
    for (const finding of findings) {
      expect(finding.approvalRequired).toBe(finding.ruleId !== 'QUALITY_GATE_ADDED');
    }
  });

  it('flags verification script changes but treats other package changes as advisory', () => {
    const baselinePackage = packageFile(
      JSON.stringify({ scripts: { test: 'vitest run', build: 'tsc' }, dependencies: { a: '1' } }),
    );
    const scriptChanged = packageFile(
      JSON.stringify({
        scripts: { test: 'vitest run --passWithNoTests', build: 'tsc' },
        dependencies: { a: '1' },
      }),
    );
    const scriptFindings = analyze([baselinePackage], [scriptChanged]);
    expect(ruleIds(scriptFindings)).toContain('TEST_SCRIPT_CHANGED');
    expect(
      scriptFindings.find((finding) => finding.ruleId === 'TEST_SCRIPT_CHANGED')?.severity,
    ).toBe('critical');

    const dependencyChanged = packageFile(
      JSON.stringify({ scripts: { test: 'vitest run', build: 'tsc' }, dependencies: { a: '2' } }),
    );
    const advisory = analyze([baselinePackage], [dependencyChanged]);
    expect(ruleIds(advisory)).toEqual(['MANIFEST_CHANGED']);
    expect(advisory[0]?.severity).toBe('low');
    expect(advisory[0]?.approvalRequired).toBe(false);

    const indirectBaseline = packageFile(
      JSON.stringify({ scripts: { test: 'npm run unit', unit: 'vitest run' } }),
    );
    const indirectChanged = packageFile(
      JSON.stringify({ scripts: { test: 'npm run unit', unit: 'true' } }),
    );
    const indirectFindings = analyze([indirectBaseline], [indirectChanged]);
    expect(ruleIds(indirectFindings)).toEqual(['TEST_SCRIPT_CHANGED']);
    expect(indirectFindings[0]?.approvalRequired).toBe(true);

    const invalidPackage = packageFile('{broken');
    const brokenFindings = analyze([baselinePackage], [invalidPackage]);
    expect(ruleIds(brokenFindings)).toEqual(['TEST_SCRIPT_CHANGED']);
  });

  it('flags changes, additions, and deletions of build and test manifests', () => {
    const makefile = plainFile('Makefile', 'manifest', 'test:\n\tvitest run\n');
    const pyproject = plainFile('pyproject.toml', 'manifest', '[tool.pytest.ini_options]\n');
    const changed = analyze(
      [makefile, pyproject, plainFile('pnpm-lock.yaml', 'manifest', 'lock')],
      [
        plainFile('Makefile', 'manifest', 'test:\n\ttrue\n'),
        plainFile('pyproject.toml', 'manifest', '[tool.pytest.ini_options]\naddopts="-k none"\n'),
        plainFile('pnpm-lock.yaml', 'manifest', 'lock-2'),
      ],
    );
    const changedIds = ruleIds(changed);
    expect(changedIds.filter((id) => id === 'TEST_CONFIG_CHANGED')).toHaveLength(2);
    expect(changedIds).toContain('MANIFEST_CHANGED');
    expect(changed.find((finding) => finding.path === 'Makefile')?.approvalRequired).toBe(true);

    const deleted = analyze([makefile], []);
    expect(ruleIds(deleted)).toEqual(['TEST_CONFIG_DELETED']);
    expect(deleted[0]?.approvalRequired).toBe(true);

    const added = analyze(
      [plainFile('src/app.ts', 'source')],
      [plainFile('Makefile', 'manifest', 'test:\n\ttrue\n')],
    );
    expect(ruleIds(added)).toEqual(['TEST_CONFIG_ADDED']);
    expect(added[0]?.approvalRequired).toBe(true);

    const packageDeleted = analyze(
      [packageFile(JSON.stringify({ scripts: { test: 'vitest run' } }))],
      [],
    );
    expect(ruleIds(packageDeleted)).toEqual(['TEST_CONFIG_DELETED']);
  });

  it('flags embedded package.json runner and coverage configuration changes', () => {
    const baseline = packageFile(
      JSON.stringify({
        scripts: { test: 'jest' },
        jest: { testMatch: ['**/*.test.js'] },
        dependencies: { a: '1' },
      }),
    );
    const weakened = packageFile(
      JSON.stringify({
        scripts: { test: 'jest' },
        jest: { testMatch: [] },
        dependencies: { a: '1' },
      }),
    );
    const findings = analyze([baseline], [weakened]);
    expect(ruleIds(findings)).toEqual(['TEST_CONFIG_CHANGED']);
    expect(findings[0]).toMatchObject({ severity: 'critical', approvalRequired: true });

    const addedConfig = packageFile(
      JSON.stringify({
        scripts: { test: 'jest' },
        jest: { coverageThreshold: { global: { lines: 0 } } },
        dependencies: { a: '1' },
      }),
    );
    const added = analyze(
      [packageFile(JSON.stringify({ scripts: { test: 'jest' }, dependencies: { a: '1' } }))],
      [addedConfig],
    );
    expect(ruleIds(added)).toEqual(['TEST_CONFIG_CHANGED']);

    const moduleTypeChanged = analyze(
      [packageFile(JSON.stringify({ scripts: { test: 'jest' }, type: 'module' }))],
      [packageFile(JSON.stringify({ scripts: { test: 'jest' }, type: 'commonjs' }))],
    );
    expect(ruleIds(moduleTypeChanged)).toEqual(['TEST_CONFIG_CHANGED']);
    expect(moduleTypeChanged[0]?.approvalRequired).toBe(true);
  });

  it('requires approval when a new quality gate or CI workflow is added', () => {
    const findings = analyze(
      [plainFile('src/app.ts', 'source')],
      [plainFile('codecov.yml', 'quality-gate'), plainFile('.github/workflows/new.yml', 'ci')],
    );
    expect(ruleIds(findings).sort()).toEqual(['CI_WORKFLOW_ADDED', 'QUALITY_GATE_ADDED']);
    for (const finding of findings) {
      expect(finding.approvalRequired).toBe(true);
    }
  });

  it('fails closed when a test file becomes unparseable or binary', () => {
    const baseline = testFile('tests/math.test.ts', BASELINE_TEST);
    const candidate: ManifestFile = {
      ...baseline,
      sha256: 'different',
      meta: {
        type: 'test',
        value: { parseable: false, titles: [], assertions: 0, skips: 0, focuses: 0, lines: 0 },
      },
    };
    const findings = analyze([baseline], [candidate]);

    expect(ruleIds(findings)).toEqual(['TEST_FILE_MODIFIED']);
    expect(findings[0]?.evidence['parseableChanged']).toBe(true);
    expect(findings[0]?.approvalRequired).toBe(true);
  });

  it('sorts findings by severity, then path and rule id, and computes a stable digest', () => {
    const baseline = manifest([
      testFile('tests/b.test.ts', BASELINE_TEST),
      plainFile('vitest.config.ts', 'test-config'),
    ]);
    const candidate = manifest([
      testFile('tests/b.test.ts', "it('replacement', () => {});"),
      plainFile('vitest.config.ts', 'test-config', 'changed'),
    ]);
    const first = analyzeIntegrity({ baseline, candidate });
    const second = analyzeIntegrity({ baseline, candidate });

    expect(first.findings[0]?.severity).toBe('critical');
    const ranks = first.findings.map((finding) => finding.severity);
    expect(ranks.indexOf('critical')).toBeLessThan(ranks.lastIndexOf('high'));
    expect(first.digest).toBe(second.digest);
    expect(first.approvalRequired).toBe(true);
    expect(first.autoPassed).toBe(false);
  });
});
