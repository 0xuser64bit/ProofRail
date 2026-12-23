import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { SonarSnapshot } from './types.ts';

const summarySchema = z.object({
  status: z.string(),
  workOrder: z
    .object({
      issueKey: z.string(),
    })
    .optional(),
});

async function computeHandledKeys(runsDir: string): Promise<Set<string>> {
  let entries: string[];
  try {
    entries = await fs.readdir(runsDir);
  } catch {
    return new Set<string>();
  }

  const failedCounts = new Map<string, number>();
  const handled = new Set<string>();

  for (const entry of entries) {
    if (!entry.startsWith('shift_') || entry.endsWith('_gate')) {
      continue;
    }
    let raw: string;
    try {
      raw = await fs.readFile(join(runsDir, entry, 'summary.json'), 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      continue;
    }
    const result = summarySchema.safeParse(parsed);
    if (!result.success) {
      continue;
    }
    const issueKey = result.data.workOrder?.issueKey;
    if (issueKey === undefined) {
      continue;
    }
    if (result.data.status === 'completed') {
      handled.add(issueKey);
    } else if (result.data.status === 'failed') {
      failedCounts.set(issueKey, (failedCounts.get(issueKey) ?? 0) + 1);
    }
  }

  for (const [key, count] of failedCounts) {
    if (count >= 2) {
      handled.add(key);
    }
  }

  return handled;
}

export function withoutHandledIssues(
  client: { getSnapshot(): Promise<SonarSnapshot> },
  runsDir: string,
): { getSnapshot(): Promise<SonarSnapshot> } {
  return {
    async getSnapshot(): Promise<SonarSnapshot> {
      const handled = await computeHandledKeys(runsDir);
      const snapshot = await client.getSnapshot();
      if (handled.size === 0) {
        return snapshot;
      }
      return {
        ...snapshot,
        issues: snapshot.issues.filter((issue) => !handled.has(issue.key)),
      };
    },
  };
}
