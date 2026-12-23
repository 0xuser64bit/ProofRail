import { mkdtempSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runReportAction } from './report-cli.ts';
import { runNightshiftCommand } from './cli.ts';
import type { AppConfig } from '../config/env.ts';

function tmpDir(): string {
  return mkdtempSync(join(process.cwd(), '.proofrail-test-report-cli-'));
}

function baseConfig(storeDir: string): AppConfig {
  return { environment: 'test', logLevel: 'silent', storeDir, host: '127.0.0.1', port: 4319 };
}

describe('runReportAction', () => {
  it('writes night-report.html and night-report.md to runsDir', async () => {
    const root = tmpDir();
    try {
      const result = await runReportAction({ runsDir: root, send: false });
      expect(result.code).toBe(0);
      expect(result.htmlPath).toContain('night-report.html');
      expect(result.mdPath).toContain('night-report.md');
      const html = await fs.readFile(result.htmlPath, 'utf8');
      const md = await fs.readFile(result.mdPath, 'utf8');
      expect(html).toContain('<!DOCTYPE html>');
      expect(md).toContain('# Night Report');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns usage error when --send is true but no webhookUrl', async () => {
    const root = tmpDir();
    try {
      const result = await runReportAction({ runsDir: root, send: true });
      expect(result.code).toBe(2);
      expect(result.message).toContain('PROOFRAIL_REPORT_WEBHOOK');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('calls deliverNightReport when --send with webhook', async () => {
    const root = tmpDir();
    const captured: { body: string } = { body: '' };
    const fakeFetch: typeof fetch = (_url, init) => {
      captured.body = typeof init?.body === 'string' ? init.body : '';
      return Promise.resolve(new Response(null, { status: 200 }));
    };
    try {
      const result = await runReportAction({
        runsDir: root,
        send: true,
        webhookUrl: 'https://hooks.example.com/test',
        fetchImpl: fakeFetch,
      });
      expect(result.code).toBe(0);
      expect(captured.body).toContain('Night Report');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('writes files atomically (temp files cleaned up)', async () => {
    const root = tmpDir();
    try {
      await runReportAction({ runsDir: root, send: false });
      const files = await fs.readdir(root);
      const tmpFiles = files.filter((f) => f.endsWith('.tmp'));
      expect(tmpFiles).toHaveLength(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses custom log file when logFile is set', async () => {
    const root = tmpDir();
    try {
      const customLog = join(root, 'custom.jsonl');
      await fs.writeFile(
        customLog,
        JSON.stringify({
          timestamp: '2026-12-22T20:00:00.000Z',
          event: 'watch.started',
          intervalMs: 1_800_000,
        }) +
          '\n' +
          JSON.stringify({ timestamp: '2026-12-22T23:00:00.000Z', event: 'watch.stopped' }) +
          '\n',
      );
      const result = await runReportAction({ runsDir: root, logFile: customLog, send: false });
      expect(result.code).toBe(0);
      const md = await fs.readFile(result.mdPath, 'utf8');
      expect(md).toContain('# Night Report');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('runReportAction --voice', () => {
  it('calls speakFn and returns m4aPath on success', async () => {
    const root = tmpDir();
    try {
      let capturedText = '';
      let capturedFile = '';
      const fakeSpeakFn = (
        text: string,
        file: string,
      ): Promise<{ code: number; message: string }> => {
        capturedText = text;
        capturedFile = file;
        return Promise.resolve({ code: 0, message: file });
      };
      const result = await runReportAction({
        runsDir: root,
        send: false,
        voice: true,
        speakFn: fakeSpeakFn,
      });
      expect(result.code).toBe(0);
      expect(result.m4aPath).toContain('night-report.m4a');
      expect(capturedFile).toContain('night-report.m4a');
      expect(capturedText).toMatch(/Good morning/);
      expect(result.message).toContain('Voice:');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns non-zero code when speakFn fails', async () => {
    const root = tmpDir();
    try {
      const result = await runReportAction({
        runsDir: root,
        send: false,
        voice: true,
        speakFn: () => Promise.resolve({ code: 1, message: 'say is not available' }),
      });
      expect(result.code).toBe(1);
      expect(result.message).toContain('say is not available');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('runNightshiftCommand report action', () => {
  it('runs report action via CLI', async () => {
    const root = tmpDir();
    try {
      const runsDir = join(root, 'runs');
      await fs.mkdir(runsDir);
      const result = await runNightshiftCommand(
        ['report', '--runs', runsDir],
        {},
        baseConfig(join(root, 'store')),
      );
      expect(result.code).toBe(0);
      expect(result.message).toContain('night-report.html');
      expect(result.message).toContain('night-report.md');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns usage error for --send without PROOFRAIL_REPORT_WEBHOOK', async () => {
    const root = tmpDir();
    try {
      const result = await runNightshiftCommand(
        ['report', '--runs', root, '--send'],
        {},
        baseConfig(join(root, 'store')),
      );
      expect(result.code).toBe(2);
      expect(result.message).toContain('PROOFRAIL_REPORT_WEBHOOK');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses injected runReport override', async () => {
    const root = tmpDir();
    try {
      const result = await runNightshiftCommand(
        ['report', '--runs', root],
        {},
        baseConfig(join(root, 'store')),
        {
          runReport: () =>
            Promise.resolve({
              code: 0,
              message: 'Fake report\n\nHTML: /x/y.html\nMarkdown: /x/y.md',
              htmlPath: '/x/y.html',
              mdPath: '/x/y.md',
            }),
        },
      );
      expect(result.code).toBe(0);
      expect(result.message).toContain('Fake report');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('--log flag is passed through to runReport override', async () => {
    const root = tmpDir();
    let capturedLog: string | undefined;
    try {
      await runNightshiftCommand(
        ['report', '--runs', root, '--log', '/custom/log.jsonl'],
        {},
        baseConfig(join(root, 'store')),
        {
          runReport: (opts) => {
            capturedLog = opts.logFile;
            return Promise.resolve({
              code: 0,
              message: 'ok',
              htmlPath: '',
              mdPath: '',
            });
          },
        },
      );
      expect(capturedLog).toBe('/custom/log.jsonl');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
