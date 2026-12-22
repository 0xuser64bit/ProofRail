export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly path: string;
  readonly message: string;
  readonly severity: string;
  readonly type: string;
  readonly line?: number | undefined;
  readonly effort?: string | undefined;
}

export interface SonarQualityGate {
  readonly status: 'OK' | 'ERROR' | 'WARN' | 'NONE';
  readonly analysisId?: string;
  readonly conditions: readonly {
    readonly metric: string;
    readonly status: string;
    readonly actual?: string;
    readonly threshold?: string;
  }[];
}

export interface SonarSnapshot {
  readonly projectKey: string;
  readonly fetchedAt: string;
  readonly issues: readonly SonarIssue[];
  readonly qualityGate: SonarQualityGate;
}

export interface RepairWorkOrder {
  readonly issueKey: string;
  readonly path: string;
  readonly summary: string;
  readonly rationale: string;
}

export interface NightshiftOutcome {
  readonly schema: 'proofrail.nightshift.v1';
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
  readonly status: 'completed' | 'no_action' | 'failed';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly workOrder?: RepairWorkOrder;
  readonly verificationRunId?: string;
  readonly verificationStatus?: string;
  readonly reportPath: string;
}
