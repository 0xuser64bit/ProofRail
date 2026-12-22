import { spawn } from 'node:child_process';
import {
  createProviderFromModel,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelUsage,
} from '@future-agi/omega-core';
import { z } from 'zod';
import { sanitizeOutput } from '../verification/runner.ts';

const MAX_OUTPUT_BYTES = 1024 * 1024;
const claudeResultSchema = z.looseObject({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .optional(),
});

export interface ClaudeCodeProviderOptions {
  readonly id: string;
  readonly model: string;
  readonly command?: string;
  readonly commandArgs?: readonly string[];
  readonly timeoutMs?: number;
}

function contentText(content: string | ContentPart[]): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function requestPrompt(request: ModelRequest): { system: string; prompt: string } {
  const systemParts: string[] = [];
  const lines: string[] = [];
  for (const message of request.messages) {
    const text = contentText(message.content);
    if (message.role === 'system' || message.role === 'developer') {
      systemParts.push(text);
    } else {
      lines.push(`${message.role.toUpperCase()}: ${text}`);
    }
  }
  if (request.tools.length > 0) {
    lines.push(
      `TOOLS: ${request.tools.map((tool) => `${tool.name} (${tool.description})`).join(', ')}`,
    );
  }
  return { system: systemParts.join('\n\n'), prompt: lines.join('\n\n') };
}

function claudeEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'TERM',
    'CLAUDE_CONFIG_DIR',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function usageFrom(result: z.infer<typeof claudeResultSchema>): ModelUsage | undefined {
  const usage = result.usage;
  if (usage === undefined) {
    return undefined;
  }
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(inputTokens !== undefined && outputTokens !== undefined
      ? { totalTokens: inputTokens + outputTokens }
      : {}),
    ...(usage.cache_read_input_tokens !== undefined
      ? { cacheReadInputTokens: usage.cache_read_input_tokens }
      : {}),
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheWriteInputTokens: usage.cache_creation_input_tokens }
      : {}),
  };
}

export function createClaudeCodeProvider(options: ClaudeCodeProviderOptions): ModelProvider {
  const command = options.command ?? 'claude';
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 180_000);
  return {
    id: options.id,
    supports: ['text'],
    requestModel: options.model,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const { system, prompt } = requestPrompt(request);
      const args = [
        ...(options.commandArgs ?? []),
        '-p',
        '--output-format',
        'json',
        '--model',
        options.model,
        '--max-turns',
        '1',
        '--permission-mode',
        'plan',
        '--tools',
        '',
        '--no-session-persistence',
        ...(system.length > 0 ? ['--system-prompt', system] : []),
      ];
      const child = spawn(command, args, {
        env: claudeEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let bytes = 0;
      let settled = false;
      const finish = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGKILL');
        }
      };
      const timer = setTimeout(finish, timeoutMs);
      child.on('error', () => {
        finish();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          finish();
          return;
        }
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          finish();
          return;
        }
        stderr += chunk.toString('utf8');
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(prompt);
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once('close', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
      });
      if (exitCode !== 0) {
        throw new Error(
          `Claude Code request failed${stderr.trim().length > 0 ? `: ${sanitizeOutput(stderr).trim().slice(0, 500)}` : ''}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout) as unknown;
      } catch {
        throw new Error('Claude Code returned invalid JSON');
      }
      const result = claudeResultSchema.safeParse(parsed);
      if (!result.success) {
        throw new Error('Claude Code returned an invalid result');
      }
      if (result.data.is_error === true || result.data.subtype !== 'success') {
        throw new Error(
          `Claude Code request failed${result.data.result === undefined ? '' : `: ${sanitizeOutput(result.data.result).slice(0, 500)}`}`,
        );
      }
      if (result.data.result === undefined) {
        throw new Error('Claude Code returned no result');
      }
      const usage = usageFrom(result.data);
      return {
        content: result.data.result,
        ...(usage !== undefined ? { usage } : {}),
        raw: parsed,
      };
    },
  };
}

export function createNightshiftModel(
  modelSpec: string,
  options: {
    readonly claudeCommand?: string;
    readonly claudeTimeoutMs?: number;
  } = {},
): ModelProvider {
  if (modelSpec.startsWith('claude-code:')) {
    const model = modelSpec.slice('claude-code:'.length);
    if (model.length === 0) {
      throw new Error('Claude Code model spec requires a model name');
    }
    return createClaudeCodeProvider({
      id: modelSpec,
      model,
      ...(options.claudeCommand !== undefined ? { command: options.claudeCommand } : {}),
      ...(options.claudeTimeoutMs !== undefined ? { timeoutMs: options.claudeTimeoutMs } : {}),
    });
  }
  return createProviderFromModel(modelSpec);
}
