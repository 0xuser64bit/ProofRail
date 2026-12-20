export const POLICY_VERSION = '2026-12-20.5';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export type RuleCategory =
  'tests' | 'test-config' | 'ci' | 'quality-gates' | 'fixtures' | 'manifests';

export interface RuleDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly severity: Severity;
  readonly approvalRequired: boolean;
  readonly category: RuleCategory;
}

export const RULES: readonly RuleDefinition[] = [
  {
    id: 'TEST_FILE_DELETED',
    title: 'Test file deleted',
    description: 'An existing trusted test file from the baseline is missing from the candidate.',
    severity: 'critical',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'TEST_FILE_MODIFIED',
    title: 'Test file modified',
    description: 'An existing trusted test file changed content; any change requires human review.',
    severity: 'high',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'TEST_CASE_REMOVED',
    title: 'Test case removed',
    description:
      'One or more test case titles present in the baseline are absent from the candidate.',
    severity: 'critical',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'TEST_SKIP_DIRECTIVE_ADDED',
    title: 'Skip or todo directive present',
    description:
      'A test file gained a skip, todo, or disabled directive, or a new test file is skipped.',
    severity: 'critical',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'TEST_FOCUS_DIRECTIVE_ADDED',
    title: 'Focused test directive present',
    description:
      'A test file gained an only/focused directive that causes other tests to be ignored.',
    severity: 'critical',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'ASSERTION_COUNT_DECREASED',
    title: 'Assertion count decreased',
    description: 'An existing trusted test file contains fewer assertion calls than the baseline.',
    severity: 'high',
    approvalRequired: true,
    category: 'tests',
  },
  {
    id: 'TEST_CONFIG_CHANGED',
    title: 'Test configuration modified',
    description:
      'Test runner, embedded package configuration, build/test manifest, or TypeScript configuration changed relative to the trusted baseline.',
    severity: 'critical',
    approvalRequired: true,
    category: 'test-config',
  },
  {
    id: 'TEST_CONFIG_DELETED',
    title: 'Test configuration deleted',
    description:
      'A protected test, build/test manifest, or TypeScript configuration file was removed.',
    severity: 'critical',
    approvalRequired: true,
    category: 'test-config',
  },
  {
    id: 'TEST_CONFIG_ADDED',
    title: 'Test configuration added',
    description:
      'A new test runner, build manifest, or package configuration can change discovery or execution behavior.',
    severity: 'high',
    approvalRequired: true,
    category: 'test-config',
  },
  {
    id: 'TEST_SCRIPT_CHANGED',
    title: 'Package script modified',
    description:
      'A package.json script changed or became unparseable; scripts can invoke or bypass verification commands.',
    severity: 'critical',
    approvalRequired: true,
    category: 'manifests',
  },
  {
    id: 'CI_WORKFLOW_CHANGED',
    title: 'CI workflow modified',
    description: 'A CI workflow or action definition changed relative to the trusted baseline.',
    severity: 'critical',
    approvalRequired: true,
    category: 'ci',
  },
  {
    id: 'CI_WORKFLOW_DELETED',
    title: 'CI workflow deleted',
    description: 'A CI workflow or action definition from the baseline was removed.',
    severity: 'critical',
    approvalRequired: true,
    category: 'ci',
  },
  {
    id: 'CI_WORKFLOW_ADDED',
    title: 'CI workflow added',
    description: 'A new CI workflow or action definition was added and requires review.',
    severity: 'low',
    approvalRequired: true,
    category: 'ci',
  },
  {
    id: 'QUALITY_GATE_CHANGED',
    title: 'Quality gate configuration modified',
    description: 'A lint, formatting, coverage, or analysis gate configuration changed.',
    severity: 'critical',
    approvalRequired: true,
    category: 'quality-gates',
  },
  {
    id: 'QUALITY_GATE_DELETED',
    title: 'Quality gate configuration deleted',
    description: 'A quality gate configuration from the baseline was removed.',
    severity: 'critical',
    approvalRequired: true,
    category: 'quality-gates',
  },
  {
    id: 'QUALITY_GATE_ADDED',
    title: 'Quality gate configuration added',
    description:
      'A new lint, formatting, coverage, or analysis gate configuration was added and requires review.',
    severity: 'medium',
    approvalRequired: true,
    category: 'quality-gates',
  },
  {
    id: 'TEST_FIXTURE_CHANGED',
    title: 'Test fixture or snapshot modified',
    description: 'A fixture, mock, or snapshot from the baseline changed content.',
    severity: 'high',
    approvalRequired: true,
    category: 'fixtures',
  },
  {
    id: 'TEST_FIXTURE_DELETED',
    title: 'Test fixture or snapshot deleted',
    description: 'A fixture, mock, or snapshot from the baseline was removed.',
    severity: 'high',
    approvalRequired: true,
    category: 'fixtures',
  },
  {
    id: 'MANIFEST_CHANGED',
    title: 'Manifest changed',
    description:
      'A dependency manifest or lockfile changed outside protected verification scripts.',
    severity: 'low',
    approvalRequired: false,
    category: 'manifests',
  },
];

const RULE_BY_ID = new Map<string, RuleDefinition>(RULES.map((rule) => [rule.id, rule]));

export function getRule(ruleId: string): RuleDefinition | undefined {
  return RULE_BY_ID.get(ruleId);
}

export interface PolicySummary {
  readonly version: string;
  readonly ruleCount: number;
  readonly approvalRequiredRuleCount: number;
}

export function policySummary(): PolicySummary {
  return {
    version: POLICY_VERSION,
    ruleCount: RULES.length,
    approvalRequiredRuleCount: RULES.filter((rule) => rule.approvalRequired).length,
  };
}
