import { describe, expect, it, vi } from 'vitest';
import { createSonarClient, isNoActionResponse, parseWorkOrder } from './sonar.ts';

const issue = {
  key: 'issue-1',
  rule: 'typescript:S1234',
  component: 'example_project:src/example.ts',
  message: 'Remove this unused variable.',
  severity: 'MAJOR',
  type: 'CODE_SMELL',
  line: 12,
  effort: '5min',
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

describe('SonarQube client', () => {
  it('reads actionable source issues and the independent quality gate', async () => {
    const calls: {
      input: Parameters<typeof fetch>[0];
      init: Parameters<typeof fetch>[1];
    }[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      calls.push({ input, init });
      return Promise.resolve(
        calls.length === 1
          ? response({ issues: [issue] })
          : response({
              projectStatus: {
                status: 'OK',
                analysisId: 'analysis-1',
                conditions: [
                  { metricKey: 'new_reliability_rating', status: 'OK', actualValue: '1' },
                ],
              },
            }),
      );
    };
    const client = createSonarClient(
      { hostUrl: 'https://sonarcloud.io', projectKey: 'example_project', token: 'token' },
      fetchImpl,
    );

    await expect(client.getSnapshot()).resolves.toMatchObject({
      projectKey: 'example_project',
      issues: [{ key: 'issue-1', path: 'src/example.ts', line: 12 }],
      qualityGate: { status: 'OK', analysisId: 'analysis-1' },
    });
    expect(calls).toHaveLength(2);
    expect(requestUrl(calls[0]?.input ?? '')).toMatch(
      /api\/issues\/search\?.*componentKeys=example_project/,
    );
    expect(new Headers(calls[0]?.init?.headers).get('Authorization')).toMatch(/^Basic /);
    expect(requestUrl(calls[1]?.input ?? '')).toContain('api/qualitygates/project_status');
  });

  it('excludes protected, unsafe, and non-source paths', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({
          issues: [
            { ...issue, key: 'test', component: 'p:tests/example.test.ts' },
            { ...issue, key: 'ci', component: 'p:.github/workflows/ci.yml' },
            { ...issue, key: 'escape', component: 'p:../outside.ts' },
            { ...issue, key: 'docs', component: 'p:README.md' },
            issue,
          ],
        }),
      )
      .mockResolvedValueOnce(response({ projectStatus: { status: 'ERROR', conditions: [] } }));
    const client = createSonarClient(
      { hostUrl: 'https://sonarcloud.io', projectKey: 'p' },
      fetchImpl,
    );
    const snapshot = await client.getSnapshot();
    expect(snapshot.issues.map((item) => item.key)).toEqual(['issue-1']);
    expect(snapshot.qualityGate.status).toBe('ERROR');
  });

  it('fails closed on HTTP errors and malformed responses without echoing the token', async () => {
    const client = createSonarClient(
      { hostUrl: 'https://sonarcloud.io', projectKey: 'p', token: 'secret-sentinel' },
      vi.fn<typeof fetch>().mockResolvedValue(response({ error: 'secret-sentinel' }, 401)),
    );
    await expect(client.getSnapshot()).rejects.toThrow('SonarQube issues request failed (401)');
    await expect(client.getSnapshot()).rejects.not.toThrow('secret-sentinel');

    const malformed = createSonarClient(
      { hostUrl: 'https://sonarcloud.io', projectKey: 'p' },
      vi
        .fn<typeof fetch>()
        .mockImplementation(() => Promise.resolve(response({ issues: [{ key: 42 }] }))),
    );
    await expect(malformed.getSnapshot()).rejects.toThrow('invalid SonarQube issues response');
  });
});

describe('parseWorkOrder', () => {
  it('accepts only a schema-valid order for an issue in the fetched set', () => {
    const order = parseWorkOrder(
      JSON.stringify({
        issueKey: 'issue-1',
        summary: 'Remove the unused variable.',
        rationale: 'Small safe fix.',
      }),
      [issue].map((item) => ({ ...item, path: 'src/example.ts' })),
    );
    expect(order).toMatchObject({ issueKey: 'issue-1', path: 'src/example.ts' });
  });

  it('recognizes plain and JSON-encoded no-action responses', () => {
    expect(isNoActionResponse('NO_ACTION')).toBe(true);
    expect(isNoActionResponse('{"issueKey":"NO_ACTION","summary":"No issues"}')).toBe(true);
    expect(isNoActionResponse('```json\n{"issueKey":"NO_ACTION"}\n```')).toBe(true);
    expect(isNoActionResponse('not-json')).toBe(false);
    expect(isNoActionResponse('{"issueKey":"issue-1"}')).toBe(false);
  });

  it('accepts a fenced JSON work order and rejects invalid work-order shapes', () => {
    const issues = [{ ...issue, path: 'src/example.ts' }];
    const fenced = [
      '```json',
      JSON.stringify({ issueKey: 'issue-1', summary: 'Fix it', rationale: 'Small fix' }),
      '```',
    ].join('\n');
    expect(parseWorkOrder(fenced, issues)).toMatchObject({ issueKey: 'issue-1' });
    expect(() => parseWorkOrder('```json\n```', issues)).toThrow('valid JSON');
    expect(() => parseWorkOrder('{"issueKey":"issue-1"}', issues)).toThrow('invalid work order');
  });

  it('rejects unknown issues and malformed model output', () => {
    expect(() =>
      parseWorkOrder('{"issueKey":"other","summary":"x","rationale":"y"}', [
        { ...issue, path: 'src/example.ts' },
      ]),
    ).toThrow('unknown issue');
    expect(() => parseWorkOrder('not json', [{ ...issue, path: 'src/example.ts' }])).toThrow(
      'valid JSON',
    );
  });
});
