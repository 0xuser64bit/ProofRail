import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

function readRepositoryFile(relativePath: string): string {
  return readFileSync(join(projectRoot, relativePath), 'utf8');
}

describe('GitHub Actions verification workflow', () => {
  const workflow = readRepositoryFile('.github/workflows/ci.yml');

  it('installs chromium with system dependencies for browser tests', () => {
    expect(workflow).toContain('run: pnpm exec playwright install --with-deps chromium');
  });

  it('runs on pushes to main and pull requests without privileged triggers', () => {
    expect(workflow).toMatch(/^name: CI$/m);
    expect(workflow).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:$/m);
    expect(workflow).not.toContain('pull_request_target');
    expect(workflow).not.toContain('workflow_run');
    expect(workflow).not.toContain('self-hosted');
  });

  it('grants only read access to repository contents and uses no secrets', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).not.toMatch(/\bwrite\b/i);
    expect(workflow).not.toContain('secrets.');
    expect(workflow).not.toContain('pull-requests:');
    expect(workflow).not.toContain('id-token:');
  });

  it('pins every action to a verified full-length commit SHA with a version comment', () => {
    const usesLines = workflow
      .split('\n')
      .filter((line) => /^\s*-?\s*uses:/.test(line))
      .map((line) => line.trim());

    expect(usesLines).toHaveLength(2);
    for (const line of usesLines) {
      expect(line).toMatch(
        /^uses: [A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/,
      );
    }

    expect(workflow).toMatch(
      /uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/,
    );
    expect(workflow).toMatch(
      /uses: pnpm\/setup@731dfb6463bbd11c11fd0ee11fe00ed0e36d48a1 # v3\.2\.0/,
    );
  });

  it('checks out without persisted credentials and installs pnpm/Node from pinned project files', () => {
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).toContain('node-version-file: .nvmrc');
    expect(workflow).toContain('require-lockfile: true');
    expect(workflow).toContain('cache: true');
    expect(workflow).toContain(
      "save-cache: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
    );
    expect(workflow).toContain('runs-on: ubuntu-24.04');
    expect(workflow).toContain('timeout-minutes: 10');
  });

  it.each([
    'pnpm format:check',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm test',
    'pnpm build',
    'pnpm smoke:build',
    'pnpm test:e2e',
  ])('runs the verification command %s', (command) => {
    expect(workflow).toContain(`run: ${command}`);
  });
});

describe('SonarQube workflow', () => {
  const workflow = readRepositoryFile('.github/workflows/sonarqube.yml');

  it('waits for the unchanged quality gate with real coverage and full history', () => {
    expect(workflow).toContain('run: pnpm test:coverage');
    expect(workflow).toContain('run: pnpm sonar -Dsonar.qualitygate.wait=true');
    expect(workflow).toContain('fetch-depth: 0');
  });

  it('stays read-only, pins actions, and exposes the token to the scan step only', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).not.toContain('pull_request_target');
    expect(workflow.match(/\$\{\{ secrets\.SONAR_TOKEN \}\}/g)).toHaveLength(1);
    const uses = workflow.split('\n').filter((line) => line.trim().startsWith('uses:'));
    expect(uses).toHaveLength(2);
    for (const line of uses) {
      expect(line).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });
});

describe('Dependabot configuration', () => {
  const config = readRepositoryFile('.github/dependabot.yml');

  it('proposes weekly grouped updates for actions and npm dependencies', () => {
    expect(config).toMatch(/^version: 2$/m);
    expect(config).toMatch(/package-ecosystem: ['"]?github-actions['"]?/);
    expect(config).toMatch(/package-ecosystem: ['"]?npm['"]?/);
    expect(config.match(/interval: ['"]?weekly['"]?/g)).toHaveLength(2);
    expect(config.match(/open-pull-requests-limit: 5/g)).toHaveLength(2);
    expect(config).toContain('groups:');
  });

  it('does not configure auto-merge or auto-approval', () => {
    expect(config).not.toMatch(/auto[-_]?merge/i);
    expect(config).not.toMatch(/auto[-_]?approve/i);
  });
});
