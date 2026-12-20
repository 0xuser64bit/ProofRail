import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): JsonObject {
  if (!isRecord(value)) {
    throw new Error(`Expected ${label} to be an object`);
  }
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an array`);
  }
  const items: unknown[] = [];
  for (const item of value) {
    items.push(item);
  }
  return items;
}

function expectStringArray(value: unknown, label: string): string[] {
  return expectArray(value, label).map((item, index) => {
    if (typeof item !== 'string') {
      throw new Error(`Expected ${label}[${String(index)}] to be a string`);
    }
    return item;
  });
}

function readText(relativePath: string): string {
  return readFileSync(join(projectRoot, relativePath), 'utf8');
}

function readJson(relativePath: string): JsonObject {
  const parsed: unknown = JSON.parse(readText(relativePath));
  return expectRecord(parsed, relativePath);
}

function frontmatter(markdown: string): string {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error('Expected YAML frontmatter');
  }
  return body;
}

function runFormatHook(filePath: string, cwd: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(projectRoot, '.claude/hooks/format-edited-file.mjs')], {
    cwd,
    encoding: 'utf8',
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      cwd,
      tool_input: { file_path: filePath },
    }),
    env: {
      PATH: process.env['PATH'] ?? '',
      CLAUDE_PROJECT_DIR: projectRoot,
    },
  });
}

describe('CLAUDE.md', () => {
  it('stays concise and names the implemented product scope', () => {
    const content = readText('CLAUDE.md');
    const lineCount = content.trimEnd().split('\n').length;

    expect(lineCount).toBeLessThan(200);
    expect(content).toContain('local control-plane slice');
    expect(content).toContain('fails closed');
    expect(content).toContain('Do not add co-author trailers.');
  });
});

describe('Claude Code settings', () => {
  const settings = readJson('.claude/settings.json');

  it('selects conservative permissions without blanket approvals', () => {
    expect(settings['$schema']).toBe('https://json.schemastore.org/claude-code-settings.json');

    const permissions = expectRecord(settings['permissions'], 'permissions');
    expect(permissions['defaultMode']).toBe('default');
    expect(permissions['disableBypassPermissionsMode']).toBe('disable');
    expect(permissions['blockReadsOutsideWorkingDirectories']).toBe(true);
    expect(permissions['blockWritesOutsideWorkingDirectories']).toBe(true);
    expect(permissions['allow']).toBeUndefined();

    const deny = expectStringArray(permissions['deny'], 'permissions.deny');
    expect(deny).toEqual(
      expect.arrayContaining([
        'Read(./.env)',
        'Read(./.env.*)',
        'Edit(./.env)',
        'Edit(./.env.*)',
        'Bash(git push --force *)',
        'Bash(git commit --no-verify *)',
      ]),
    );

    const ask = expectStringArray(permissions['ask'], 'permissions.ask');
    expect(ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(gh pr merge *)']));
  });

  it('contains no bypass configuration, credentials or MCP servers', () => {
    const raw = JSON.stringify(settings);

    expect(raw).not.toContain('"bypassPermissions"');
    expect(raw).not.toContain('"defaultMode":"auto"');
    expect(raw).not.toContain('"defaultMode":"bypassPermissions"');
    expect(raw).not.toContain('mcpServers');
    expect(raw).not.toMatch(/ANTHROPIC_API_KEY|apiKey|secret|token/i);
  });

  it('registers the deterministic Prettier formatting hook for Edit and Write', () => {
    const hooks = expectRecord(settings['hooks'], 'hooks');
    const postToolUse = expectArray(hooks['PostToolUse'], 'hooks.PostToolUse');

    let formatGroup: JsonObject | undefined;
    for (const candidate of postToolUse) {
      if (isRecord(candidate) && candidate['matcher'] === 'Edit|Write') {
        formatGroup = candidate;
        break;
      }
    }
    if (formatGroup === undefined) {
      throw new Error('Expected a PostToolUse matcher for Edit|Write');
    }

    const handlers = expectArray(formatGroup['hooks'], 'format hook handlers');
    expect(handlers).toHaveLength(1);
    const handler = expectRecord(handlers[0], 'format hook handler');

    expect(handler['type']).toBe('command');
    expect(handler['command']).toBe('node');
    expect(handler['args']).toEqual(['${CLAUDE_PROJECT_DIR}/.claude/hooks/format-edited-file.mjs']);
    expect(typeof handler['timeout']).toBe('number');
    expect(handler['timeout']).toBeLessThanOrEqual(30);
    expect(handler['async']).not.toBe(true);
  });
});

describe('Claude Code specialist subagents', () => {
  it.each(['architecture-reviewer', 'security-reviewer'])('%s is a read-only reviewer', (name) => {
    const content = readText(`.claude/agents/${name}.md`);
    const meta = frontmatter(content);
    const lines = meta.split('\n');

    expect(lines).toContain(`name: ${name}`);
    expect(lines).toContain('tools: Read, Grep, Glob');
    expect(lines).toContain('model: inherit');
    expect(meta).toMatch(/^description: \S/m);

    expect(meta).not.toMatch(
      /^(disallowedTools|permissionMode|hooks|mcpServers|memory|isolation):/m,
    );
    expect(meta).not.toMatch(/\b(Bash|Write|Edit|NotebookEdit|Agent|WebFetch|WebSearch)\b/);
    expect(content).toContain('not Proofrail runtime Omega agents');
  });
});

describe('Proofrail review skill', () => {
  it('defines the repeatable seven-area review process', () => {
    const content = readText('.claude/skills/proofrail-review/SKILL.md');
    const meta = frontmatter(content);

    expect(meta).toContain('name: proofrail-review');
    expect(meta).toContain('description:');
    expect(content).toContain('### 1. Test-integrity preservation');
    expect(content).toContain('### 2. Security and secrets');
    expect(content).toContain('### 3. Untrusted repository execution');
    expect(content).toContain('### 4. Omega persistence and idempotency');
    expect(content).toContain('### 5. SonarQube quality-gate integrity');
    expect(content).toContain('### 6. Human approval boundaries');
    expect(content).toContain('### 7. Verifiable execution evidence');
    expect(content).toContain('This skill reports findings only');
    expect(content).toContain('Verdict: BLOCK | CHANGES REQUESTED | APPROVE WITH NOTES | APPROVE');
  });
});

describe('Claude Code path rules', () => {
  it.each(['typescript', 'security', 'testing', 'architecture'])(
    '%s rule is scoped with paths frontmatter',
    (name) => {
      const meta = frontmatter(readText(`.claude/rules/${name}.md`));
      expect(meta).toMatch(/^paths:\n\s+- ['"]/m);
    },
  );
});

describe('Claude Code formatting hook', () => {
  it('formats an edited file inside the project', () => {
    const tempDir = mkdtempSync(join(projectRoot, 'format-hook-'));
    try {
      const filePath = join(tempDir, 'sample.ts');
      writeFileSync(filePath, 'export const value={a:1,b:[1,2]}\n', 'utf8');

      const result = runFormatHook(filePath, projectRoot);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(readFileSync(filePath, 'utf8')).toContain('export const value = { a: 1, b: [1, 2] };');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not format files outside the project', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'proofrail-format-hook-outside-'));
    try {
      const filePath = join(tempDir, 'outside.ts');
      const original = 'export const value={a:1}\n';
      writeFileSync(filePath, original, 'utf8');

      const result = runFormatHook(filePath, projectRoot);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(readFileSync(filePath, 'utf8')).toBe(original);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
