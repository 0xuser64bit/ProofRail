import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { Night } from './night.ts';

const SAY = '/usr/bin/say';

function needsYouSentence(night: Night): string {
  const { totals } = night;
  const sentences: string[] = [];

  if (totals.cleared > 0) {
    sentences.push(
      totals.cleared === 1
        ? 'One fix is ready for your review, and SonarQube passed it.'
        : `${totals.cleared} fixes are ready for your review, and SonarQube passed them.`,
    );
  }
  if (totals.held > 0) {
    sentences.push(
      totals.held === 1
        ? 'SonarQube held back one fix.'
        : `SonarQube held back ${totals.held} fixes.`,
    );
  }
  const unanalysed = totals.completed - totals.cleared - totals.held;
  if (unanalysed > 0) {
    sentences.push(
      unanalysed === 1
        ? 'One fix is not yet analysed by SonarQube.'
        : `${unanalysed} fixes are not yet analysed by SonarQube.`,
    );
  }
  if (totals.failed > 0) {
    sentences.push(
      totals.failed === 1
        ? 'One round failed and needs your attention.'
        : `${totals.failed} rounds failed and need your attention.`,
    );
  }

  if (sentences.length === 0) return 'Nothing needs you.';
  return sentences.join(' ');
}

/** Gaps only; failures are already stated in needsYouSentence. */
function wentWrongSentence(night: Night): string {
  const hadIssues = night.totals.failed > 0 || night.totals.recovered > 0 || night.gaps.length > 0;
  const nothingElse = hadIssues ? 'Nothing else went wrong.' : 'Nothing went wrong.';

  if (night.gaps.length === 0) return nothingElse;
  const gapPart =
    night.gaps.length === 1
      ? 'There was a gap in the log.'
      : `There were ${night.gaps.length} gaps in the log.`;
  return `${gapPart} Nothing else went wrong.`;
}

function recoveredSentence(totals: Night['totals']): string | null {
  if (totals.recovered === 0) return null;
  return totals.recovered === 1
    ? 'The process died once, and I carried on from the last saved step.'
    : `The process died ${totals.recovered} times, and I carried on from the last saved step each time.`;
}

function noFixesSentence(totals: Night['totals']): string | null {
  return totals.completed === 0 ? 'No fixes tonight.' : null;
}

/** Pure: build a spoken-English summary. No ids, no paths, never hides a failure. */
export function renderNightSpeech(night: Night): string {
  const sentences: string[] = ['Good morning.'];
  sentences.push(needsYouSentence(night));
  const recovered = recoveredSentence(night.totals);
  if (recovered !== null) sentences.push(recovered);
  sentences.push(wentWrongSentence(night));
  const noFixes = noFixesSentence(night.totals);
  if (noFixes !== null) sentences.push(noFixes);
  return sentences.join(' ');
}

export interface SpeakResult {
  readonly code: number;
  readonly message: string;
}

/** Run the speech binary with text on stdin, writing to file. No shell.
 *  binaryPath defaults to /usr/bin/say; override for testing. */
export async function speak(
  text: string,
  file: string,
  binaryPath: string = SAY,
): Promise<SpeakResult> {
  try {
    await fs.access(binaryPath);
  } catch {
    return { code: 1, message: `say is not available at ${binaryPath}` };
  }

  return new Promise((resolve) => {
    const proc = spawn(binaryPath, ['--data-format=aac', `--output-file=${file}`], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });

    const stderrChunks: Buffer[] = [];
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    // A program that quits early breaks this pipe. Wait for 'close', which has
    // the real exit code and stderr.
    let stdinError: Error | undefined;
    proc.stdin.on('error', (err) => {
      stdinError = err;
    });

    proc.stdin.end(text, 'utf8');

    proc.on('close', (code) => {
      const exitCode = code ?? 1;
      if (exitCode === 0 && stdinError) {
        resolve({ code: 1, message: `stdin write error: ${stdinError.message}` });
      } else if (exitCode === 0) {
        resolve({ code: 0, message: file });
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        resolve({ code: exitCode, message: stderr || `say exited with code ${exitCode}` });
      }
    });

    proc.on('error', (err) => {
      resolve({ code: 1, message: `Failed to run say: ${err.message}` });
    });
  });
}
