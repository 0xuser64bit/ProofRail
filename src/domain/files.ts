import { posix } from 'node:path';

export const FILE_KINDS = [
  'test',
  'test-config',
  'ci',
  'quality-gate',
  'fixture',
  'manifest',
  'source',
  'other',
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const PROTECTED_FILE_KINDS: readonly FileKind[] = [
  'test',
  'test-config',
  'ci',
  'quality-gate',
  'fixture',
  'manifest',
];

const FIXTURE_SEGMENTS = new Set([
  '__snapshots__',
  'snapshot',
  'snapshots',
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
  'test-data',
  '__mocks__',
  'mocks',
]);

const TEST_DIRECTORIES = new Set(['test', 'tests', 'spec', 'specs', 'e2e', '__tests__']);

const TEST_FILE_PATTERN =
  /\.(?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)[^/]+_test\.(?:py|go|rb|rs)$|(?:^|\/)[^/]*Tests?\.(?:java|kt|scala)$|(?:^|\/)[^/]+_spec\.rb$|\.feature$/;

const TEST_CONFIG_PATTERN =
  /^(?:vitest|jest|playwright|cypress|karma|mocha|ava|nyc|c8|babel)\.(?:config|workspace|setup)\.(?:[cm]?[jt]s|json|ya?ml)$|^\.mocharc(?:\.[cm]?[jt]s|\.json|\.ya?ml)?$|^pytest\.ini$|^conftest\.py$|^tox\.ini$|^phpunit\.xml(?:\.dist)?$|^setupTests\.[cm]?[jt]sx?$|^tsconfig(?:\.[A-Za-z0-9_-]+)?\.json$|^\.babelrc(?:\.[A-Za-z0-9]+)?$|^babel\.config\.[cm]?[jt]s$|^deno\.jsonc?$/;

const QUALITY_GATE_PATTERN =
  /^sonar-project\.properties$|^sonar.*\.json$|^\.sonar.*$|^\.?codecov\.ya?ml$|^\.coveralls\.ya?ml$|^eslint\.config\.[cm]?[jt]s$|^\.eslintrc(?:\.[A-Za-z0-9]+)?$|^\.eslintignore$|^\.prettierrc(?:\.[A-Za-z0-9]+)?$|^prettier\.config\.[cm]?[jt]s$|^biome\.json[c]?$|^ruff\.toml$|^\.flake8$|^mypy\.ini$|^\.(?:nycrc|c8rc)(?:\.[A-Za-z0-9]+)?$|^nyc\.config\.[cm]?[jt]s$|^stylelint\.config\.[cm]?[jt]s$|^\.stylelintrc(?:\.[A-Za-z0-9]+)?$|^checkstyle.*\.xml$|^spotbugs.*\.xml$|^\.golangci\.ya?ml$/;

const CI_PATTERN =
  /^(?:\.github\/workflows\/.+|\.github\/actions\/.+|\.gitlab-ci\.ya?ml|\.circleci\/.+|azure-pipelines\.ya?ml|Jenkinsfile.*|\.drone\.ya?ml|\.buildkite\/.+|bitbucket-pipelines\.ya?ml|\.travis\.ya?ml|appveyor\.ya?ml)$/;

const MANIFEST_PATTERN =
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|bunfig\.toml|pyproject\.toml|requirements[^/]*\.txt|Pipfile(?:\.lock)?|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|composer\.lock|Makefile|GNUmakefile|justfile|setup\.py|setup\.cfg|nx\.json|turbo\.json|lerna\.json)$/i;

/** Return the POSIX-style basename of a repository-relative path. */
export function baseName(relativePath: string): string {
  const index = relativePath.lastIndexOf('/');
  return index === -1 ? relativePath : relativePath.slice(index + 1);
}

/** Classify a repository-relative POSIX path into the verification input role it plays. */
export function classifyFile(relativePath: string): FileKind {
  const normalized = relativePath.replaceAll('\\', '/');
  const base = baseName(normalized);
  const segments = normalized.split('/');
  const directorySegments = segments.slice(0, -1);

  if (CI_PATTERN.test(normalized)) {
    return 'ci';
  }
  if (QUALITY_GATE_PATTERN.test(base)) {
    return 'quality-gate';
  }
  if (TEST_CONFIG_PATTERN.test(base)) {
    return 'test-config';
  }
  if (
    directorySegments.some((segment) => FIXTURE_SEGMENTS.has(segment)) ||
    base.endsWith('.snap')
  ) {
    return 'fixture';
  }
  if (TEST_FILE_PATTERN.test(normalized)) {
    return 'test';
  }
  if (
    directorySegments.some((segment) => TEST_DIRECTORIES.has(segment)) &&
    classifyCodeExtension(base) !== undefined
  ) {
    return 'test';
  }
  if (MANIFEST_PATTERN.test(base)) {
    return 'manifest';
  }
  const codeKind = classifyCodeExtension(base);
  if (codeKind === 'source') {
    return 'source';
  }
  return 'other';
}

function classifyCodeExtension(base: string): FileKind | undefined {
  if (/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|rb|php|cs|swift|scala|sh|bash|zsh|ps1)$/.test(base)) {
    return 'source';
  }
  return undefined;
}

const ENV_FILE_PATTERN = /^\.env(?:\..+)?$/;
const PRIVATE_DIRECTORIES = new Set([
  '.direnv',
  '.aws',
  '.ssh',
  '.kube',
  '.gnupg',
  '.docker',
  '.omega',
  '.proofrail',
]);
const PRIVATE_BASENAMES = new Set([
  '.envrc',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pgpass',
  '.git-credentials',
  'claude.local.md',
]);

/**
 * Local environment and credential files are never verification inputs and
 * must not be copied into sandboxes. Symmetric exclusion from baseline and
 * candidate manifests keeps integrity comparisons consistent.
 */
export function isLocalPrivateFile(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const base = baseName(normalized).toLowerCase();
  const segments = normalized.toLowerCase().split('/');
  if (segments.some((segment) => PRIVATE_DIRECTORIES.has(segment))) {
    return true;
  }
  if (base === '.env.example' || base === '.env.sample') {
    return false;
  }
  if (ENV_FILE_PATTERN.test(base) || PRIVATE_BASENAMES.has(base)) {
    return true;
  }
  if (
    base === 'settings.local.json' &&
    segments.length >= 2 &&
    segments[segments.length - 2] === '.claude'
  ) {
    return true;
  }
  return false;
}

/** Reject paths that could escape a workspace or confuse storage. */
export function isSafeRelativePath(relativePath: string): boolean {
  if (relativePath.length === 0 || relativePath.length > 4096) {
    return false;
  }
  if (relativePath.includes('\0') || relativePath.includes('\\')) {
    return false;
  }
  for (let index = 0; index < relativePath.length; index += 1) {
    const code = relativePath.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (relativePath.startsWith('/') || posix.isAbsolute(relativePath)) {
    return false;
  }
  const segments = relativePath.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}
