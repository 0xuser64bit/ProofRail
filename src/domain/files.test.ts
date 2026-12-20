import { describe, expect, it } from 'vitest';
import { classifyFile, isLocalPrivateFile, isSafeRelativePath } from './files.ts';

describe('classifyFile', () => {
  it.each([
    ['src/app.ts', 'source'],
    ['README.md', 'other'],
    ['tests/cli.test.ts', 'test'],
    ['src/components/Button.spec.tsx', 'test'],
    ['pkg/handler_test.go', 'test'],
    ['service/test_worker.py', 'test'],
    ['android/UserTest.java', 'test'],
    ['tests/extra/helpers.ts', 'test'],
    ['__tests__/math.ts', 'test'],
    ['src/__tests__/Button.tsx', 'test'],
    ['spec/foo.rb', 'test'],
    ['e2e/app.ts', 'test'],
    ['tests/README.md', 'other'],
    ['tests/fixtures/sample.json', 'fixture'],
    ['src/__tests__/__snapshots__/app.test.ts.snap', 'fixture'],
    ['src/__mocks__/api.ts', 'fixture'],
    ['vitest.config.ts', 'test-config'],
    ['jest.config.json', 'test-config'],
    ['vitest.workspace.json', 'test-config'],
    ['tsconfig.build.json', 'test-config'],
    ['pytest.ini', 'test-config'],
    ['deno.json', 'test-config'],
    ['deno.jsonc', 'test-config'],
    ['.github/workflows/ci.yml', 'ci'],
    ['.gitlab-ci.yml', 'ci'],
    ['sonar-project.properties', 'quality-gate'],
    ['eslint.config.mjs', 'quality-gate'],
    ['.eslintrc.json', 'quality-gate'],
    ['prettier.config.js', 'quality-gate'],
    ['.nycrc', 'quality-gate'],
    ['.c8rc.json', 'quality-gate'],
    ['package.json', 'manifest'],
    ['pnpm-lock.yaml', 'manifest'],
    ['pnpm-workspace.yaml', 'manifest'],
    ['bunfig.toml', 'manifest'],
    ['nx.json', 'manifest'],
    ['turbo.json', 'manifest'],
    ['lerna.json', 'manifest'],
    ['justfile', 'manifest'],
    ['pyproject.toml', 'manifest'],
    ['packages/api/package.json', 'manifest'],
  ] as const)('classifies %s as %s', (path, expected) => {
    expect(classifyFile(path)).toBe(expected);
  });
});

describe('repository path helpers', () => {
  it.each([
    '.env',
    'server/.env.local',
    'config/.env.production',
    '.envrc',
    '.npmrc',
    '.ssh/id_rsa',
    '.claude/settings.local.json',
    'CLAUDE.local.md',
    'nested/CLAUDE.local.md',
    '.ssh/.env.example',
    '.aws/.env.sample',
    '.proofrail/.env.example',
    '.gnupg/private-keys-v1.d/key',
    '.docker/config.json',
    '.pgpass',
  ])('treats %s as a local environment file', (path) => {
    expect(isLocalPrivateFile(path)).toBe(true);
  });

  it.each(['.env.example', '.env.sample', 'src/env.ts', '.claude/rules/testing.md', 'CLAUDE.md'])(
    'keeps %s outside the local-secret exclusion',
    (path) => {
      expect(isLocalPrivateFile(path)).toBe(false);
    },
  );

  it.each(['src/app.ts', 'tests/a.test.ts', 'nested/path/file.md'])(
    'accepts safe path %s',
    (path) => {
      expect(isSafeRelativePath(path)).toBe(true);
    },
  );

  it.each([
    '',
    '/etc/passwd',
    '../escape.ts',
    'a/../../b',
    'a//b',
    'a/./b',
    'a\\b',
    'a\0b',
    'a\nb',
  ])('rejects unsafe path %s', (path) => {
    expect(isSafeRelativePath(path)).toBe(false);
  });
});
