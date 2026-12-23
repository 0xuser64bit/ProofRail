import { z } from 'zod';
import { classifyFile, isSafeRelativePath, PROTECTED_FILE_KINDS } from '../domain/files.ts';
import type { RepairWorkOrder, SonarIssue, SonarSnapshot } from './types.ts';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const issueSchema = z.object({
  key: z.string().min(1).max(512),
  rule: z.string().min(1).max(512),
  component: z.string().min(1).max(4096),
  message: z.string().min(1).max(4000),
  severity: z.string().min(1).max(32),
  type: z.string().min(1).max(32),
  line: z.number().int().positive().optional(),
  effort: z.string().max(100).optional(),
});
export const issuesResponseSchema = z.object({ issues: z.array(issueSchema).max(50) });
export const qualityGateSchema = z.object({
  projectStatus: z.object({
    status: z.enum(['OK', 'ERROR', 'WARN', 'NONE']),
    analysisId: z.string().max(512).optional(),
    conditions: z
      .array(
        z.object({
          metricKey: z.string().max(255),
          status: z.string().max(32),
          actualValue: z.string().max(255).optional(),
          errorThreshold: z.string().max(255).optional(),
        }),
      )
      .max(100)
      .default([]),
  }),
});
const workOrderSchema = z.object({
  issueKey: z.string().min(1).max(512),
  summary: z.string().trim().min(1).max(1000),
  rationale: z.string().trim().min(1).max(2000),
});

export interface SonarClientConfig {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly token?: string;
}

export interface SonarClient {
  getSnapshot(): Promise<SonarSnapshot>;
}

export async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new Error(`SonarQube ${label} response is too large`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`SonarQube ${label} returned invalid JSON`);
  }
}

export function issuePath(component: string): string {
  const separator = component.indexOf(':');
  return separator === -1 ? component : component.slice(separator + 1);
}

export function isActionable(issue: SonarIssue): boolean {
  return (
    isSafeRelativePath(issue.path) &&
    classifyFile(issue.path) === 'source' &&
    !PROTECTED_FILE_KINDS.includes(classifyFile(issue.path))
  );
}

export function createSonarClient(
  config: SonarClientConfig,
  fetchImpl: typeof fetch = fetch,
): SonarClient {
  const request = async (path: string, label: string): Promise<unknown> => {
    const url = new URL(path, `${config.hostUrl}/`);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Accept: 'application/json',
          ...(config.token !== undefined
            ? { Authorization: `Basic ${Buffer.from(`${config.token}:`).toString('base64')}` }
            : {}),
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(`SonarQube ${label} request failed`);
    }
    if (!response.ok) {
      throw new Error(`SonarQube ${label} request failed (${String(response.status)})`);
    }
    return await readJson(response, label);
  };

  return {
    async getSnapshot(): Promise<SonarSnapshot> {
      const issueQuery = new URLSearchParams({
        componentKeys: config.projectKey,
        resolved: 'false',
        statuses: 'OPEN,CONFIRMED,REOPENED',
        types: 'BUG,CODE_SMELL,VULNERABILITY',
        ps: '50',
      });
      const gateQuery = new URLSearchParams({ projectKey: config.projectKey });
      const [issuesBody, gateBody] = await Promise.all([
        request(`api/issues/search?${issueQuery.toString()}`, 'issues'),
        request(`api/qualitygates/project_status?${gateQuery.toString()}`, 'quality gate'),
      ]);
      const issuesResult = issuesResponseSchema.safeParse(issuesBody);
      if (!issuesResult.success) {
        throw new Error('SonarQube returned an invalid SonarQube issues response');
      }
      const gateResult = qualityGateSchema.safeParse(gateBody);
      if (!gateResult.success) {
        throw new Error('SonarQube returned an invalid quality gate response');
      }
      const issues = issuesResult.data.issues
        .map((item) => ({
          key: item.key,
          rule: item.rule,
          path: issuePath(item.component),
          message: item.message,
          severity: item.severity,
          type: item.type,
          ...(item.line !== undefined ? { line: item.line } : {}),
          ...(item.effort !== undefined ? { effort: item.effort } : {}),
        }))
        .filter(isActionable);
      return {
        projectKey: config.projectKey,
        fetchedAt: new Date().toISOString(),
        issues,
        qualityGate: {
          status: gateResult.data.projectStatus.status,
          ...(gateResult.data.projectStatus.analysisId !== undefined
            ? { analysisId: gateResult.data.projectStatus.analysisId }
            : {}),
          conditions: gateResult.data.projectStatus.conditions.map((condition) => ({
            metric: condition.metricKey,
            status: condition.status,
            ...(condition.actualValue !== undefined ? { actual: condition.actualValue } : {}),
            ...(condition.errorThreshold !== undefined
              ? { threshold: condition.errorThreshold }
              : {}),
          })),
        },
      };
    },
  };
}

export function isNoActionResponse(raw: string): boolean {
  const text = stripJsonFence(raw);
  if (text === 'NO_ACTION') {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>)['issueKey'] === 'NO_ACTION'
    );
  } catch {
    return false;
  }
}

function stripJsonFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const newline = text.indexOf('\n');
    text = newline === -1 ? text.slice(3) : text.slice(newline + 1);
  }
  if (text.endsWith('```')) {
    text = text.slice(0, -3);
  }
  return text.trim();
}

export function parseWorkOrder(raw: string, issues: readonly SonarIssue[]): RepairWorkOrder {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(raw)) as unknown;
  } catch {
    throw new Error('Triage agent did not return valid JSON');
  }
  const result = workOrderSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('Triage agent returned an invalid work order');
  }
  const issue = issues.find((candidate) => candidate.key === result.data.issueKey);
  if (issue === undefined || !isActionable(issue)) {
    throw new Error('Triage agent selected an unknown issue or ineligible path');
  }
  return { ...result.data, path: issue.path };
}
