import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectNight } from './night.ts';
import { renderNightHtml, renderNightMarkdown } from './night-report.ts';
import { deliverNightReport } from './deliver.ts';
import { renderNightSpeech, speak, type SpeakResult } from './voice.ts';

export interface ReportOptions {
  readonly runsDir: string;
  readonly logFile?: string;
  readonly send: boolean;
  readonly webhookUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly voice?: boolean;
  /** Override for testing; defaults to the real speak() */
  readonly speakFn?: (text: string, file: string) => Promise<SpeakResult>;
}

export interface ReportResult {
  readonly code: number;
  readonly message: string;
  readonly htmlPath: string;
  readonly mdPath: string;
  readonly m4aPath?: string;
}

async function atomicWriteFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.${Date.now().toString(36)}.tmp`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, path);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

export async function runReportAction(options: ReportOptions): Promise<ReportResult> {
  if (options.send && options.webhookUrl === undefined) {
    return {
      code: 2,
      message:
        'PROOFRAIL_REPORT_WEBHOOK must be set when using --send\n\nUsage: proofrail nightshift report [--runs <dir>] [--log <file>] [--send]',
      htmlPath: '',
      mdPath: '',
    };
  }

  const runsDir = resolve(options.runsDir);
  await fs.mkdir(runsDir, { recursive: true });

  const night = await collectNight({
    runsDir,
    ...(options.logFile !== undefined ? { logFile: options.logFile } : {}),
  });
  const markdown = renderNightMarkdown(night, undefined, runsDir);
  const html = renderNightHtml(night, undefined, runsDir);

  const mdPath = join(runsDir, 'night-report.md');
  const htmlPath = join(runsDir, 'night-report.html');

  await atomicWriteFile(mdPath, markdown);
  await atomicWriteFile(htmlPath, html);

  const headline = markdown.split('\n').find((l) => l.trim().length > 0 && !l.startsWith('#'));
  const summary = headline?.trim() ?? 'Night complete.';

  if (options.send) {
    await deliverNightReport(options.webhookUrl ?? '', markdown, options.fetchImpl ?? fetch);
  }

  if (options.voice === true) {
    const m4aPath = join(runsDir, 'night-report.m4a');
    const speechText = renderNightSpeech(night);
    const speakImpl = options.speakFn ?? speak;
    const sr = await speakImpl(speechText, m4aPath);
    if (sr.code !== 0) {
      return {
        code: sr.code,
        message: `Voice synthesis failed: ${sr.message}`,
        htmlPath,
        mdPath,
        m4aPath: '',
      };
    }
    return {
      code: 0,
      message: `${summary}\n\nHTML:     ${htmlPath}\nMarkdown: ${mdPath}\nVoice:    ${m4aPath}`,
      htmlPath,
      mdPath,
      m4aPath,
    };
  }

  return {
    code: 0,
    message: `${summary}\n\nHTML:     ${htmlPath}\nMarkdown: ${mdPath}`,
    htmlPath,
    mdPath,
  };
}

/** Regenerates report files in runsDir. Never throws: a report failure must not stop the watcher. Returns whether it was written. */
export async function regenerateReport(runsDir: string): Promise<boolean> {
  try {
    const resolvedDir = resolve(runsDir);
    const night = await collectNight({ runsDir: resolvedDir });
    const markdown = renderNightMarkdown(night, undefined, resolvedDir);
    const html = renderNightHtml(night, undefined, resolvedDir);
    const mdPath = join(resolvedDir, 'night-report.md');
    const htmlPath = join(resolvedDir, 'night-report.html');
    await atomicWriteFile(mdPath, markdown);
    await atomicWriteFile(htmlPath, html);
    return true;
  } catch {
    return false;
  }
}
