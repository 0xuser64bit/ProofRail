import { describe, expect, it } from 'vitest';
import { parsePackageJson, parseTestFile, verificationScripts } from './test-parser.ts';

describe('parseTestFile', () => {
  it('extracts JavaScript test titles, assertions, skip and focus directives', () => {
    const content = [
      "import { describe, expect, it, test } from 'vitest';",
      "describe('ledger', () => {",
      "  it('records a hash', () => {",
      '    expect(1).toBe(1);',
      '    expect(2).toBe(2);',
      '  });',
      "  test.skip('is skipped for now', () => {",
      '    expect(3).toBe(3);',
      '  });',
      "  it.only('runs alone', () => {",
      "    // expect('comment').toBe(1);",
      '    assert.equal(1, 1);',
      '  });',
      "  xit('legacy', () => {});",
      '});',
    ].join('\n');

    const meta = parseTestFile(content, 'tests/ledger.test.ts');

    expect(meta.parseable).toBe(true);
    expect(meta.titles).toEqual(['is skipped for now', 'legacy', 'records a hash', 'runs alone']);
    expect(meta.assertions).toBe(4);
    expect(meta.skips).toBe(2);
    expect(meta.focuses).toBe(1);
    expect(meta.lines).toBe(content.split('\n').length);
  });

  it('does not double-count chained modifiers or helper prefixes', () => {
    const content = [
      "it.only.each([1, 2])('case %i', (n) => { expect(n).toBeGreaterThan(0); });",
      "test.skip('skip once', () => {});",
      "describe.skip('suite', () => { test('ignored', () => {}); });",
    ].join('\n');

    const meta = parseTestFile(content, 'tests/chain.spec.js');

    expect(meta.titles).toEqual(['ignored', 'skip once']);
    expect(meta.skips).toBe(2);
    expect(meta.focuses).toBe(1);
    expect(meta.assertions).toBe(1);
  });

  it('detects chained and conditional JavaScript skip/focus directives', () => {
    const content = [
      "it.skipIf(true)('conditional', () => { expect(1).toBe(1); });",
      "test.concurrent.skip('chained', () => {});",
      "it.each([1])('each skip', () => {}).skip;",
      "test.skip('normal', () => {});",
      "describe.only('focused suite', () => { test('inner', () => {}); });",
    ].join('\n');

    const meta = parseTestFile(content, 'tests/directives.test.ts');

    expect(meta.skips).toBe(4);
    expect(meta.focuses).toBe(1);
  });

  it('extracts Python tests, assertions, and skip markers', () => {
    const content = [
      'import pytest',
      'def test_alpha():',
      '    assert 1 == 1',
      '    self.assertEqual(2, 2)',
      '@pytest.mark.skip',
      'def test_beta():',
      '    pass',
      'pytestmark = pytest.mark.skip(reason="module")',
      'def test_gamma():',
      '    assert True',
    ].join('\n');

    const meta = parseTestFile(content, 'service/tests/test_alpha.py');

    expect(meta.titles).toEqual(['test_alpha', 'test_beta', 'test_gamma']);
    expect(meta.assertions).toBe(3);
    expect(meta.skips).toBe(2);
  });

  it('extracts Go tests and failure assertions', () => {
    const content = [
      'func TestAlpha(t *testing.T) {',
      '  if false { t.Errorf("bad") }',
      '  t.Skip("later")',
      '  assert.Equal(t, 1, 1)',
      '}',
    ].join('\n');

    const meta = parseTestFile(content, 'service/alpha_test.go');

    expect(meta.titles).toEqual(['TestAlpha']);
    expect(meta.assertions).toBe(2);
    expect(meta.skips).toBe(1);
  });

  it('returns empty metadata for empty files', () => {
    expect(parseTestFile('', 'tests/empty.test.ts')).toEqual({
      parseable: true,
      titles: [],
      assertions: 0,
      skips: 0,
      focuses: 0,
      lines: 1,
    });
  });
});

describe('parsePackageJson', () => {
  it('extracts string scripts and marks malformed json unparseable', () => {
    expect(parsePackageJson('{"scripts":{"test":"vitest run","count":3}}')).toEqual({
      parseable: true,
      scripts: { test: 'vitest run' },
      config: {},
    });
    expect(parsePackageJson('{not json')).toEqual({ parseable: false, scripts: {}, config: {} });
    expect(parsePackageJson('[]')).toEqual({ parseable: false, scripts: {}, config: {} });
  });

  it('extracts protected embedded test and quality-gate configuration', () => {
    expect(
      parsePackageJson(
        JSON.stringify({
          scripts: { test: 'jest' },
          jest: { testMatch: ['**/*.test.js'] },
          nyc: { 'check-coverage': true },
          dependencies: { a: '1' },
          name: 'fixture',
        }),
      ),
    ).toEqual({
      parseable: true,
      scripts: { test: 'jest' },
      config: {
        jest: { testMatch: ['**/*.test.js'] },
        nyc: { 'check-coverage': true },
      },
    });
  });

  it('selects only verification-relevant scripts in sorted order', () => {
    expect(
      verificationScripts({
        start: 'node app.js',
        test: 'vitest run',
        'test:watch': 'vitest',
        lint: 'eslint .',
        build: 'tsc',
        format: 'prettier --write .',
      }),
    ).toEqual({
      build: 'tsc',
      lint: 'eslint .',
      test: 'vitest run',
      'test:watch': 'vitest',
    });
  });
});
