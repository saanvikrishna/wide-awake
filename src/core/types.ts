/** Shared domain types and constants. */

export const PRACTICE_LABEL = 'wide-awake-practice';
export const FICTIONAL_LABEL = 'fictional';
export const PROBE_LABEL = 'wide-awake-probe';
export const DECOY_LABEL = 'decoy';

export const MIN_TEAM_APPROVERS = 5;
export const MIN_TEAM_DECOYS = 20;

export const DEFAULT_RATE_N = 20;
export const MIN_RATE_N = 2;
export const MAX_RATE_N = 100;
export const MAX_DECOYS_PER_RUN = 5;
export const WORKER_LEASE_MS = 4 * 60 * 1000;
export const REVEAL_LOCK_MS = 45 * 1000;

export const SETUP_VERSION = 1 as const;
export const DECOY_VERSION = 1 as const;
export const EVENT_VERSION = 1 as const;
export const WIRING_VERSION = 1 as const;

export type DecoyRule = 'amount_mismatch' | 'duplicate_invoice' | 'date_order';
export type Outcome = 'caught' | 'missed';
export type RevealVia = 'rejected' | 'validator_block' | 'escape';
export type ActorKind = 'worker' | 'practice' | 'wiring' | 'manual';

export const RULE_ORDER: DecoyRule[] = ['amount_mismatch', 'duplicate_invoice', 'date_order'];

export const RULE_LABELS: Record<DecoyRule, string> = {
  amount_mismatch: 'Amount did not match the text',
  duplicate_invoice: 'Same supplier and invoice as an approved request',
  date_order: 'End date was before the start date',
};

export interface StatusRef {
  id: string;
  name: string;
  categoryKey?: string;
}

export interface TransitionRef {
  id: string;
  name: string;
  toStatus: StatusRef;
}

export interface WiringStep {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface WiringResult {
  version: typeof WIRING_VERSION;
  ok: boolean;
  checkedAt: string;
  checkedBy: string;
  configHash: string;
  probeIssueKey?: string;
  openStatus?: StatusRef;
  approve?: TransitionRef;
  reject?: TransitionRef;
  steps: WiringStep[];
  error?: string;
  cleanupWarning?: string;
}

export interface SetupConfig {
  version: typeof SETUP_VERSION;
  projectId: string;
  projectKey: string;
  projectName: string;
  approveTransitionName: string;
  rejectTransitionName: string;
  reopenTransitionName: string;
  amountFieldId: string;
  supplierFieldId?: string;
  invoiceFieldId?: string;
  startDateFieldId?: string;
  endDateFieldId?: string;
  rateN: number;
  intakeAccountId?: string;
  configuredBy: string;
  configuredAt: string;
  updatedAt: string;
  teamNoticeConfirmedAt?: string;
  teamNoticeConfirmedBy?: string;
  wiring?: WiringResult;
}

export interface SetupDraft {
  approveTransitionName?: unknown;
  rejectTransitionName?: unknown;
  reopenTransitionName?: unknown;
  amountFieldId?: unknown;
  supplierFieldId?: unknown;
  invoiceFieldId?: unknown;
  startDateFieldId?: unknown;
  endDateFieldId?: unknown;
  rateN?: unknown;
  intakeAccountId?: unknown;
  confirmTeamNotice?: unknown;
}

export interface NormalizedSetupInput {
  approveTransitionName: string;
  rejectTransitionName: string;
  reopenTransitionName: string;
  amountFieldId: string;
  supplierFieldId?: string;
  invoiceFieldId?: string;
  startDateFieldId?: string;
  endDateFieldId?: string;
  rateN: number;
  intakeAccountId?: string;
  confirmTeamNotice: boolean;
}

/** Workflow snapshot stored on every decoy so reconciliation still works if settings change later. */
export interface WorkflowSnapshot {
  openStatusName?: string;
  approveStatusName: string;
  rejectStatusName: string;
  approveTransitionName: string;
  rejectTransitionName: string;
  reopenTransitionName: string;
}

export interface SideEffectFlags {
  labelApplied: boolean;
  commentPosted: boolean;
  closed: boolean;
  reopened: boolean;
  alertRaised: boolean;
}

export interface DecoyRecord {
  version: typeof DECOY_VERSION;
  issueKey: string;
  issueId?: string;
  projectKey: string;
  createdAt: string;
  createdBy: ActorKind;
  isProbe?: boolean;
  practice?: boolean;
  /** For practice decoys: the person whose private practice queue this is. */
  practiceOwner?: string;
  rule: DecoyRule;
  sourceIssueKey?: string;
  duplicateOfKey?: string;
  explanation: string;
  blockMessage: string;
  workflow: WorkflowSnapshot;
  status: 'pending' | 'revealed';
  outcome?: Outcome;
  via?: RevealVia;
  actorAccountId?: string;
  revealedAt?: string;
  sideEffects: SideEffectFlags;
  claim?: OutcomeClaim;
  lastError?: string;
}

export interface OutcomeClaim {
  version: 1;
  projectKey: string;
  issueKey: string;
  outcome: Outcome;
  via: RevealVia;
  actorAccountId: string;
  at: string;
}

export interface DecoyEvent {
  version: typeof EVENT_VERSION;
  projectKey: string;
  issueKey: string;
  outcome: Outcome;
  via: RevealVia;
  actorAccountId: string;
  at: string;
  rule: DecoyRule;
  practice: boolean;
  explanation: string;
}

export interface AdminAlert {
  version: 1;
  projectKey: string;
  dedupeKey: string;
  issueKey: string;
  kind: 'escape' | 'reveal_failed' | 'orphan_decoy' | 'worker_error';
  message: string;
  createdAt: string;
  createdBy: string;
}

export interface ProjectLease {
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface RevealLock {
  owner: string;
  expiresAt: number;
}

export interface WorkerStatus {
  version: 1;
  projectKey: string;
  lastRunAt: string;
  lastRunBy: 'worker' | 'resolver';
  runId: string;
  openRequests: number;
  pendingDecoys: number;
  targetDecoys: number;
  created: number;
  reconciled: number;
  errors: string[];
  notes: string[];
  summary: string;
}

export interface PracticeItemData {
  id: string;
  title: string;
  context: string;
  supplier: string;
  invoice: string;
  startDate: string;
  endDate: string;
  amount: number;
  currency: string;
}

export interface RuleFieldIds {
  amountFieldId: string;
  supplierFieldId?: string;
  invoiceFieldId?: string;
  startDateFieldId?: string;
  endDateFieldId?: string;
}

export interface RequestDetails {
  summary: string;
  text: string;
  descriptionText: string;
  amountField: number | null;
  textAmount: { amount: number; currency: string; formatted: string; raw: string } | null;
  supplier?: string;
  invoice?: string;
  startDate?: string;
  endDate?: string;
}

export interface RuleEvaluation {
  rule: DecoyRule;
  violated: boolean;
  explanation: string;
  detail?: Record<string, unknown>;
}

export function emptySideEffects(): SideEffectFlags {
  return {
    labelApplied: false,
    commentPosted: false,
    closed: false,
    reopened: false,
    alertRaised: false,
  };
}

export function ruleFieldsFromSetup(setup: RuleFieldIds): RuleFieldIds {
  return {
    amountFieldId: setup.amountFieldId,
    ...(setup.supplierFieldId ? { supplierFieldId: setup.supplierFieldId } : {}),
    ...(setup.invoiceFieldId ? { invoiceFieldId: setup.invoiceFieldId } : {}),
    ...(setup.startDateFieldId ? { startDateFieldId: setup.startDateFieldId } : {}),
    ...(setup.endDateFieldId ? { endDateFieldId: setup.endDateFieldId } : {}),
  };
}

/** One person's private practice queue. */
export interface PracticeBatch {
  version: 1;
  projectKey: string;
  owner: string;
  issueKeys: string[];
  createdAt: string;
}
