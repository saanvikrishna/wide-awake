/** Private My Results and threshold-gated Team Results. */

import { isCountableApprover } from './events';
import { KEY, normalizeProjectKey } from './keys';
import type { KvStore } from './store';
import {
  EVENT_VERSION,
  MIN_TEAM_APPROVERS,
  MIN_TEAM_DECOYS,
  RULE_LABELS,
  type DecoyEvent,
  type DecoyRule,
  type Outcome,
  type RevealVia,
} from './types';

export interface MyResultItem {
  issueKey: string;
  outcome: Outcome;
  via: RevealVia;
  at: string;
  rule: DecoyRule;
  ruleLabel: string;
  practice: boolean;
  explanation: string;
}

export interface MyResults {
  total: number;
  caught: number;
  missed: number;
  /** caught / total, or null when total is 0. */
  catchRate: number | null;
  decoys: MyResultItem[];
}

export interface TeamProgress {
  approvers: number;
  decoys: number;
  minApprovers: number;
  minDecoys: number;
}

export interface TeamCounts {
  approvers: number;
  decoys: number;
  caught: number;
  missed: number;
  catchRate: number | null;
}

export type TeamResults =
  | { locked: true; progress: TeamProgress }
  | { locked: false; team: TeamCounts; progress: TeamProgress };

function isDecoyEvent(value: unknown): value is DecoyEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<DecoyEvent>;
  return (
    event.version === EVENT_VERSION &&
    (event.outcome === 'caught' || event.outcome === 'missed') &&
    typeof event.issueKey === 'string' &&
    typeof event.at === 'string' &&
    (event.rule === 'amount_mismatch' || event.rule === 'duplicate_invoice' || event.rule === 'date_order')
  );
}

function catchRate(caught: number, total: number): number | null {
  return total > 0 ? caught / total : null;
}

/**
 * Private to the signed-in approver. Reads only the hex-encoded key prefix for that account;
 * the account ID always comes from the authenticated context, never from caller input.
 */
export async function getMyResults(store: KvStore, projectKeyInput: string, accountId: string): Promise<MyResults> {
  const project = normalizeProjectKey(projectKeyInput);
  const account = String(accountId ?? '').trim();
  if (!account || account === 'unknown') {
    return { total: 0, caught: 0, missed: 0, catchRate: null, decoys: [] };
  }
  const entries = await store.list<DecoyEvent>(KEY.myEventPrefix(project, account));
  const events = entries.map((entry) => entry.value).filter(isDecoyEvent);
  const seen = new Set<string>();
  const unique = events.filter((event) => {
    if (seen.has(event.issueKey)) return false;
    seen.add(event.issueKey);
    return true;
  });
  unique.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.issueKey.localeCompare(b.issueKey)));
  const caught = unique.filter((event) => event.outcome === 'caught').length;
  const missed = unique.filter((event) => event.outcome === 'missed').length;
  return {
    total: unique.length,
    caught,
    missed,
    catchRate: catchRate(caught, unique.length),
    decoys: unique.map((event) => ({
      issueKey: event.issueKey,
      outcome: event.outcome,
      via: event.via,
      at: event.at,
      rule: event.rule,
      ruleLabel: RULE_LABELS[event.rule],
      practice: event.practice === true,
      explanation: event.explanation,
    })),
  };
}

/**
 * Team view: counts only. When locked, caught/missed/catch rate are not even read into the
 * response; when unlocked, no account IDs or issue keys are returned.
 */
export async function getTeamResults(store: KvStore, projectKeyInput: string): Promise<TeamResults> {
  const project = normalizeProjectKey(projectKeyInput);
  const entries = await store.list<DecoyEvent>(KEY.teamEventPrefix(project));
  const events: DecoyEvent[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isDecoyEvent(entry.value)) continue;
    const dedupeKey = entry.value.issueKey;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    events.push(entry.value);
  }

  const approvers = new Set<string>();
  let caught = 0;
  let missed = 0;
  for (const event of events) {
    if (isCountableApprover(event.actorAccountId)) approvers.add(event.actorAccountId);
    if (event.outcome === 'caught') caught += 1;
    else if (event.outcome === 'missed') missed += 1;
  }
  const decoys = caught + missed;
  const progress: TeamProgress = {
    approvers: approvers.size,
    decoys,
    minApprovers: MIN_TEAM_APPROVERS,
    minDecoys: MIN_TEAM_DECOYS,
  };

  if (progress.approvers < MIN_TEAM_APPROVERS || decoys < MIN_TEAM_DECOYS) {
    return { locked: true, progress };
  }
  return {
    locked: false,
    team: {
      approvers: progress.approvers,
      decoys,
      caught,
      missed,
      catchRate: catchRate(caught, decoys),
    },
    progress,
  };
}
