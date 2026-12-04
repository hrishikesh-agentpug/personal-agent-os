// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
/**
 * Contract for the systemic-failure detectors (the 2026-09-28 systemic-failure spec).
 * Types, constant strings and one pure config resolver. No IO. Every family key,
 * majorRule and minor-signal name used anywhere is defined HERE, never inline.
 */
export type DetectorId = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7' | 'D8' | 'D9' | 'D10' | 'D11' | 'D12';

export const SUBSYSTEM_OWNERS = [
  'voice-inbox-fallback', 'voice-inbox-transcribe', 'voice-inbox-typed-route', 'model-router',
  'operator-output', 'voice-inbox-ledger', 'worker-exec', 'lane-watchdog', 'rate-limits',
] as const;
export type SubsystemOwner = (typeof SUBSYSTEM_OWNERS)[number];

export const SYSTEMIC_FAMILY = {
  routeUnpicked: 'sys-voice-route-unpicked',          // D1 new
  rerouteParked: 'voice-inbox-reroute-parked',        // D2 enrich
  routerFailOpen: 'sys-router-fail-open',             // D3 new
  typedRouteFailed: 'sys-typed-route-escalated',      // D4 new
  dlqChurn: 'sys-delivery-dlq-churn',                 // D5 new
  dlqQuarantined: 'pwa-dlq-quarantined',              // D5 enrich
  receiptClosed: 'sys-routing-receipt-closed',        // D6 new
  transcribeFailed: 'voice-inbox-transcribe-failed',  // D7 enrich
  laneStalled: 'topic-lane-stalled',                  // D8 enrich
  spawnAuth: 'sys-worker-spawn-auth',                 // D9 new
  complaintOpen: 'sys-complaint-open',                // D10 new
  quotaContractDrift: 'quota-contract-drift',         // D11 new (AI-413)
  queueWait: 'sys-voice-queue-wait',                  // D12 new (audit §4b-5)
  steerDegraded: 'sys-steer-degraded',                // D12 new (audit §4b-5)
} as const;
export type SystemicFamilyKey = (typeof SYSTEMIC_FAMILY)[keyof typeof SYSTEMIC_FAMILY];
export const SYSTEMIC_FAMILY_KEYS: ReadonlySet<string> = new Set<string>(Object.values(SYSTEMIC_FAMILY));

export const MAJOR_RULE = {
  rerouteWithoutWorker: 'reroute-without-worker',
  taskParked: 'task-parked',
  routerFailOpen: 'router-fail-open',
  typedRouteFailure: 'typed-route-timeout-or-failure',
  dlqQuarantine: 'dlq-quarantine',
  dlqSubjectChurn: 'dlq-subject-churn',
  dlqVolume: 'dlq-volume',
  receiptSelfClosed: 'receipt-self-closed',
  receiptSummary: 'receipt-summary',
  receiptReplaced: 'receipt-replaced',
  transcribeInfraTerminal: 'transcribe-infra-terminal',
  laneStall: 'lane-stall',
  spawnAuth: 'spawn-auth',
  complaintOpen: 'complaint-open',
  quotaContractDrift: 'quota-contract-drift',          // D11 (AI-413)
  queueWait: 'queue-wait',                             // D12 (audit §4b-5)
  steerDegraded: 'steer-degraded',                     // D12 (audit §4b-5)
} as const;

export const MINOR_SIGNAL = {
  rerouteOther: 'reroute-other',
  routerFallbackSpawn: 'router-fallback-spawn',
  routerFallbackSuppressed: 'router-fallback-suppressed',
  typedRouteBenign: 'typed-route-escalated-benign',
  dlqEntries: 'dlq-entries',
  transcribeInfraRetry: 'transcribe-infra-retry',
  complaintAnswered: 'complaint-answered',
} as const;
export function spawnFailedSignal(worker: string): string { return `spawn-failed:${worker}`; }

export type EvidenceKind = 'ledger-task' | 'ledger-event' | 'log-line' | 'shadow-line' | 'dlq-line' | 'file';
/** ref: task id | event_id | log refId or `<shard>:<line>` | shadow `at` | q_id/ref_id | repo/PA_HOME-relative path.
 *  excerpt ≤ 200 chars, redacted + chat-id scrubbed by the runner. Never a topic key or chat id. */
export interface Evidence { kind: EvidenceKind; ref: string; at: string; excerpt?: string; }

export interface ComplaintSample { taskId: string; state: string; createdAt: string; text: string; answer: string | null; }
export interface ComplaintCluster {
  key: string;                                  // target conversation id
  disposition: 'open' | 'answered';
  openReason?: 'stuck' | 'failed' | 'repeat';
  firstComplaintAt: string;                     // earliest complaint in the lookback
  lastComplaintAt: string;
  firstEverComplaintAt: string;                 // earliest complaint in FULL history (filing baseline)
  threads: number;                              // distinct complaint conversations
  complaintIds: string[];                       // ≤ 20, oldest first
  complaints: ComplaintSample[];                // ≤ 5, newest first; text/answer ≤ 300, redacted
}

export interface Finding {
  detector: DetectorId;
  family: SystemicFamilyKey;
  mode: 'new' | 'enrich';
  owner: SubsystemOwner;
  majorRule: string;               // a MAJOR_RULE value
  count: number;                   // ≥ 1, unit fixed per detector in §4
  firstSeen: string;               // ISO
  lastSeen: string;                // ISO
  severity: 'warn' | 'error';
  evidence: Evidence[];            // runner caps at 10
  stats?: Record<string, number>;
  partial?: boolean;
  complaintClusters?: ComplaintCluster[];   // D10 only, ≤ 10
}
export interface MinorSignal { signal: string; owner: SubsystemOwner; count: number; }

export interface SystemicConfig {
  enabled: boolean;
  windowHours: number;
  maxCatchupHours: number;
  autoApplyFamilies: string[];
  reportOnlyPaths: string[];
  complaints: { fileAfterHours: number; baselineAfter?: string; lookbackDays: number };
  backlogMaxPerNight: number;
  dlqTailBytes: number;
  detectorBudgetMs: number;
}
export type SystemicConfigInput = Partial<Omit<SystemicConfig, 'complaints'>> & { complaints?: Partial<SystemicConfig['complaints']>; openBuiltinZones?: boolean };

export const DEFAULT_SYSTEMIC_CONFIG: SystemicConfig = {
  enabled: true,
  windowHours: 24,
  maxCatchupHours: 72,
  autoApplyFamilies: [],
  reportOnlyPaths: [],
  complaints: { fileAfterHours: 24, lookbackDays: 7 },
  backlogMaxPerNight: 5,
  dlqTailBytes: 8 * 1024 * 1024,
  detectorBudgetMs: 2000,
};

export function resolveSystemicConfig(p?: SystemicConfigInput): SystemicConfig {
  const d = DEFAULT_SYSTEMIC_CONFIG;
  const windowHours = p?.windowHours ?? d.windowHours;
  return {
    enabled: p?.enabled ?? d.enabled,
    windowHours,
    maxCatchupHours: Math.max(windowHours, p?.maxCatchupHours ?? d.maxCatchupHours),
    autoApplyFamilies: [...(p?.autoApplyFamilies ?? d.autoApplyFamilies)],
    reportOnlyPaths: [...(p?.reportOnlyPaths ?? d.reportOnlyPaths)],
    complaints: {
      fileAfterHours: p?.complaints?.fileAfterHours ?? d.complaints.fileAfterHours,
      lookbackDays: p?.complaints?.lookbackDays ?? d.complaints.lookbackDays,
      ...(p?.complaints?.baselineAfter !== undefined ? { baselineAfter: p.complaints.baselineAfter } : {}),
    },
    backlogMaxPerNight: p?.backlogMaxPerNight ?? d.backlogMaxPerNight,
    dlqTailBytes: p?.dlqTailBytes ?? d.dlqTailBytes,
    detectorBudgetMs: p?.detectorBudgetMs ?? d.detectorBudgetMs,
  };
}

export interface DetectorContext {
  paHome: string;            // NEVER fall back to paHome() inside a detector
  sinceMs: number;
  untilMs: number;           // detectors use this as "now"; never Date.now() (budget excepted)
  config: SystemicConfig;
  shadowPath: string;        // resolved by the caller (model_router.shadow_path ?? <paHome>/model-router-shadow.jsonl)
  overBudget(): boolean;     // true once this detector's finish() has run detectorBudgetMs
}
export type LogRow = Record<string, unknown>;
export interface LineWhere { shard: string; line: number; }
export interface DetectorOutput { findings: Finding[]; minor: MinorSignal[]; partial?: boolean; }
export interface DetectorInstance {
  id: DetectorId;
  /** O(1) per row, no IO. Called only for parsed app.log rows whose timestamp is inside [sinceMs, untilMs]. */
  onLine?(row: LogRow, tsMs: number, where: LineWhere): void;
  finish(): Promise<DetectorOutput>;
}
export type DetectorFactory = (ctx: DetectorContext) => DetectorInstance;

// --- RCA (WP-D produces, WP-F consumes)
export type RcaFixClass = 'code' | 'config' | 'operator' | 'unknown';
export interface RcaRow { family: string; diagnosis: string; confidence: number; fix_class: RcaFixClass; code_target: string | null; }
export interface SystemicRcaResult {
  status: 'ok' | 'skipped-nothing-systemic' | 'failed' | 'disabled';
  rows: Map<string, RcaRow>;
  error?: string;            // ≤ 200, redacted
  capped: string[];          // families left out of the prompt by the 12-family cap
}
export interface SystemicProposalInput {
  rcaByFamily: Map<string, RcaRow>;
  autoApplyFamilies: string[];
  reportOnlyExtra: string[];
  recentSubsystemTargets: Set<string>;
}

// --- Report section (WP-F builds, buildReport renders)
export interface SystemicReportItem {
  family: string; owner: string; count: number; firstSeen: string; lastSeen: string;
  disposition: string; diagnosis?: string; fixClass?: RcaFixClass; rcaNote?: string;
  evidenceRefs: string[]; regressedAfterFix?: boolean; fixedAt?: string;
}
export interface SystemicReportSection {
  windowSince: string; windowUntil: string;
  items: SystemicReportItem[];
  minor: MinorSignal[];
  unsent: Array<{ family: string; other: number; reasons: Record<string, number> }>;
  detectorIssues: string[];
  filed: Array<{ stem: string; title: string }>;
}
