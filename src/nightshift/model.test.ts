import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { ModelRequest } from '@future-agi/omega-core';
import { createClaudeCodeProvider, createNightshiftModel } from './model.ts';

function request(): ModelRequest {
  return {
    agent: {
      id: 'triage',
      name: 'Triage',
      instructions: 'Return JSON only.',
      model: 'claude-code:sonnet',
      tools: [],
    },
    messages: [
      { role: 'system', content: 'Return JSON only.' },
      { role: 'user', content: 'Select an issue.' },
    ],
    tools: [],
    modalities: ['text'],
  };
}

describe('Claude Code Omega model provider', () => {
  it('uses the local Claude CLI in plan mode without tools or inherited secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-claude-model-'));
    const script = join(root, 'fake-claude.mjs');
    await fs.writeFile(
      script,
      `let prompt=''; for await (const chunk of process.stdin) prompt += chunk; process.stdout.write(JSON.stringify({ is_error: false, subtype: 'success', result: JSON.stringify({ prompt, system: process.argv.slice(2).includes('--system-prompt'), secretVisible: Boolean(process.env.PROOFRAIL_TEST_SECRET_CANARY), tools: process.argv[process.argv.indexOf('--tools') + 1] }), usage: { input_tokens: 12, output_tokens: 3 } }));`,
    );
    process.env['PROOFRAIL_TEST_SECRET_CANARY'] = 'must-not-leak';
    try {
      const provider = createClaudeCodeProvider({
        id: 'claude-code:sonnet',
        model: 'sonnet',
        command: process.execPath,
        commandArgs: [script],
        timeoutMs: 10_000,
      });
      const response = await provider.generate(request());
      expect(provider.id).toBe('claude-code:sonnet');
      expect(response.content).toEqual(expect.any(String));
      const content = typeof response.content === 'string' ? response.content : '';
      expect(content).toContain('Select an issue.');
      const payload = JSON.parse(content) as Record<string, unknown>;
      expect(payload).toMatchObject({ system: true, secretVisible: false, tools: '' });
      expect(response.usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    } finally {
      delete process.env['PROOFRAIL_TEST_SECRET_CANARY'];
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('selects the Claude Code adapter for claude-code model specs', () => {
    const provider = createNightshiftModel('claude-code:sonnet');
    expect(provider.id).toBe('claude-code:sonnet');
  });

  it('covers malformed, missing, and non-success Claude responses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-claude-model-'));
    try {
      const cases = [
        {
          script: `process.stdout.write('not json');`,
          message: 'invalid JSON',
        },
        {
          script: `process.stdout.write(JSON.stringify({ is_error: 'yes' }));`,
          message: 'invalid result',
        },
        {
          script: `process.stdout.write(JSON.stringify({ subtype: 'success' }));`,
          message: 'no result',
        },
        {
          script: `process.stderr.write('provider unavailable'); process.exit(2);`,
          message: 'provider unavailable',
        },
      ];
      for (const [index, entry] of cases.entries()) {
        const script = join(root, `fake-claude-${String(index)}.mjs`);
        await fs.writeFile(script, entry.script);
        const provider = createClaudeCodeProvider({
          id: 'claude-code:sonnet',
          model: 'sonnet',
          command: process.execPath,
          commandArgs: [script],
          timeoutMs: 10_000,
        });
        await expect(provider.generate(request())).rejects.toThrow(entry.message);
      }
      expect(() => createNightshiftModel('claude-code:')).toThrow('requires a model name');
      expect(createNightshiftModel('ollama:model')).toBeDefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed when Claude reports an error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proofrail-claude-model-'));
    const script = join(root, 'fake-claude.mjs');
    await fs.writeFile(
      script,
      `process.stdout.write(JSON.stringify({ is_error: true, subtype: 'error', result: 'no access' }));`,
    );
    try {
      const provider = createClaudeCodeProvider({
        id: 'claude-code:sonnet',
        model: 'sonnet',
        command: process.execPath,
        commandArgs: [script],
        timeoutMs: 10_000,
      });
      await expect(provider.generate(request())).rejects.toThrow('Claude Code request failed');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
