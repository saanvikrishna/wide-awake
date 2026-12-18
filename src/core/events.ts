/** Outcome claims, idempotent result events and admin alerts. */

import { KEY, normalizeProjectKey } from './keys';
import type { KvStore, Logger } from './store';
import {
  EVENT_VERSION,
  type AdminAlert,
  type DecoyEvent,
  type DecoyRecord,
  type Outcome,
  type OutcomeClaim,
  type RevealVia,
} from './types';

export function extractEventPayload(payload: unknown): Record<string, any> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return payload as Record<string, any>;
}

export function sanitizeAccountId(value: unknown): string {
  const accountId = typeof value === 'string' ? value.trim() : '';
  return accountId || 'unknown';
}

export function isCountableApprover(accountId: string | undefined | null): boolean {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : '';
  return Boolean(trimmed && trimmed !== 'unknown');
}

/**
 * First writer wins. A decoy has exactly one outcome: the first meaningful act
 * (reject -> caught, validator block -> missed, escape -> missed).
 */
export async function claimOutcome(
  store: KvStore,
  projectKey: string,
  issueKey: string,
  outcome: Outcome,
  via: RevealVia,
  actorAccountId: string,
  at: string,
): Promise<{ won: boolean; claim: OutcomeClaim }> {
  const project = normalizeProjectKey(projectKey);
  const claim: OutcomeClaim = {
    version: 1,
    projectKey: project,
    issueKey,
    outcome,
    via,
    actorAccountId: sanitizeAccountId(actorAccountId),
    at,
  };
  const key = KEY.claim(project, issueKey);
  const won = await store.setIfAbsent(key, claim);
  if (won) return { won: true, claim };
  const existing = await store.get<OutcomeClaim>(key);
  return { won: false, claim: existing && existing.version === 1 ? existing : claim };
}

export function buildDecoyEvent(decoy: DecoyRecord, claim: OutcomeClaim): DecoyEvent {
  return {
    version: EVENT_VERSION,
    projectKey: normalizeProjectKey(decoy.projectKey),
    issueKey: decoy.issueKey,
    outcome: claim.outcome,
    via: claim.via,
    actorAccountId: sanitizeAccountId(claim.actorAccountId),
    at: claim.at,
    rule: decoy.rule,
    practice: decoy.practice === true,
    explanation: decoy.explanation,
  };
}

/**
 * Materialises the team event and the approver's private event for a claim.
 * Keys are deterministic per decoy, so retries and duplicate triggers cannot double count.
 */
export async function ensureOutcomeEvents(
  store: KvStore,
  decoy: DecoyRecord,
  claim: OutcomeClaim,
  logger?: Logger,
): Promise<{ teamEvent?: DecoyEvent; myEvent?: DecoyEvent }> {
  const project = normalizeProjectKey(decoy.projectKey);
  const teamKey = KEY.teamEvent(project, decoy.issueKey);
  const desired = buildDecoyEvent(decoy, claim);
  let teamEvent: DecoyEvent | undefined;

  try {
    const existing = await store.get<DecoyEvent>(teamKey);
    if (existing && existing.version === EVENT_VERSION) {
      teamEvent = existing;
    } else {
      await store.setIfAbsent(teamKey, desired);
      teamEvent = (await store.get<DecoyEvent>(teamKey)) ?? desired;
    }
  } catch (error) {
    logger?.warn('Could not write team event', { issueKey: decoy.issueKey, error: String(error) });
  }

  const actor = sanitizeAccountId(teamEvent?.actorAccountId ?? claim.actorAccountId);
  let myEvent: DecoyEvent | undefined;
  if (isCountableApprover(actor)) {
    try {
      const myKey = KEY.myEvent(project, actor, decoy.issueKey);
      const existingMine = await store.get<DecoyEvent>(myKey);
      if (existingMine && existingMine.version === EVENT_VERSION) {
        myEvent = existingMine;
      } else {
        const eventToStore = teamEvent ?? desired;
        await store.setIfAbsent(myKey, eventToStore);
        myEvent = eventToStore;
      }
    } catch (error) {
      logger?.warn('Could not write private event', { issueKey: decoy.issueKey, error: String(error) });
    }
  }

  return {
    ...(teamEvent ? { teamEvent } : {}),
    ...(myEvent ? { myEvent } : {}),
  };
}

export function makeAlertDedupeKey(kind: AdminAlert['kind'], issueKey: string, salt?: string): string {
  const base = `${kind}-${issueKey}${salt ? `-${salt}` : ''}`;
  return base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}

export async function raiseAlert(
  store: KvStore,
  projectKey: string,
  dedupeKey: string,
  issueKey: string,
  kind: AdminAlert['kind'],
  message: string,
  createdAt: string,
  createdBy = 'wide-awake',
): Promise<boolean> {
  const project = normalizeProjectKey(projectKey);
  const key = KEY.alert(project, dedupeKey);
  const alert: AdminAlert = {
    version: 1,
    projectKey: project,
    dedupeKey,
    issueKey,
    kind,
    message,
    createdAt,
    createdBy,
  };
  try {
    const existing = await store.get<AdminAlert>(key);
    if (existing) return true;
    await store.setIfAbsent(key, alert);
    return true;
  } catch {
    // Alerts are best effort; the caller still records lastError and worker status.
    return false;
  }
}

export async function listAlerts(store: KvStore, projectKey: string): Promise<AdminAlert[]> {
  const entries = await store.list<AdminAlert>(KEY.alertPrefix(projectKey));
  return entries
    .map((entry) => entry.value)
    .filter((alert): alert is AdminAlert => Boolean(alert && alert.version === 1 && alert.dedupeKey))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

export async function dismissAlert(store: KvStore, projectKey: string, dedupeKey: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(dedupeKey)) return false;
  await store.delete(KEY.alert(projectKey, dedupeKey));
  return true;
}
