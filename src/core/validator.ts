/**
 * Jira workflow validator handler (pure core).
 *
 * Safety contract:
 *  - Real item / no decoy record / unreadable storage / malformed record -> ALLOW (fail open).
 *  - Known decoy (valid record for this issue key) -> record the miss, then REFUSE. Even if
 *    recording fails, the refusal is still returned. No Jira REST calls are made here, so the
 *    validator never updates the locked issue and never deadlocks a transition.
 */

import { ensureOutcomeEvents, claimOutcome, extractEventPayload, sanitizeAccountId } from './events';
import { KEY, isIssueKey, normalizeIssueKey, normalizeProjectKey, projectKeyFromIssueKey } from './keys';
import type { Clock, KvStore, Logger } from './store';
import { isoNow } from './store';
import { DECOY_VERSION, type DecoyRecord, type OutcomeClaim } from './types';

export interface ValidatorDeps {
  store: KvStore;
  clock: Clock;
  logger?: Logger;
}

export interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

export const VALIDATOR_ALLOW: ValidatorResult = { result: true };

export function extractValidatorIssueKey(payload: unknown): string | null {
  const event = extractEventPayload(payload);
  const key = event?.issue?.key;
  if (typeof key !== 'string') return null;
  const normalized = normalizeIssueKey(key);
  return isIssueKey(normalized) ? normalized : null;
}

export function extractValidatorActor(payload: unknown): string {
  const event = extractEventPayload(payload);
  const candidates = [
    event?.user?.accountId,
    event?.context?.user?.accountId,
    event?.actor?.accountId,
    event?.author?.accountId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return sanitizeAccountId(candidate);
  }
  return 'unknown';
}

/** A decoy record is only trusted when it is structurally valid and belongs to this exact issue. */
export function isUsableDecoyRecord(value: unknown, issueKey: string, projectKey: string): value is DecoyRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<DecoyRecord>;
  if (record.version !== DECOY_VERSION) return false;
  if (typeof record.issueKey !== 'string' || normalizeIssueKey(record.issueKey) !== normalizeIssueKey(issueKey)) return false;
  if (typeof record.projectKey !== 'string' || normalizeProjectKey(record.projectKey) !== normalizeProjectKey(projectKey)) return false;
  if (typeof record.blockMessage !== 'string' || record.blockMessage.trim().length === 0) return false;
  return record.status === 'pending' || record.status === 'revealed';
}

/**
 * Saves the miss while the transition is refused. Claim is written first (first writer wins);
 * events and the decoy record are then materialised idempotently. Failures are logged and
 * swallowed so the validator can still return the refusal.
 */
export async function recordValidatorMiss(
  deps: ValidatorDeps,
  decoy: DecoyRecord,
  actorAccountId: string,
  nowIso: string,
): Promise<OutcomeClaim | null> {
  const { store, logger } = deps;
  const project = normalizeProjectKey(decoy.projectKey);
  const issueKey = normalizeIssueKey(decoy.issueKey);

  let claimed: { won: boolean; claim: OutcomeClaim };
  try {
    claimed = await claimOutcome(store, project, issueKey, 'missed', 'validator_block', actorAccountId, nowIso);
  } catch (error) {
    logger?.error('Validator could not save the miss claim; the decoy is still blocked.', {
      issueKey,
      error: String(error),
    });
    return null;
  }

  if (!claimed.won) {
    // Another act already decided the outcome (for example the user rejected it first).
    // Still make sure the stored record reflects that claim and its events exist.
    try {
      const fresh = (await store.get<DecoyRecord>(KEY.decoy(project, issueKey))) ?? decoy;
      const effective = fresh.claim && fresh.claim.version === 1 ? fresh.claim : claimed.claim;
      const updated: DecoyRecord = {
        ...fresh,
        status: 'revealed',
        outcome: effective.outcome,
        via: effective.via,
        actorAccountId: effective.actorAccountId,
        revealedAt: fresh.revealedAt ?? effective.at,
        claim: effective,
      };
      await ensureOutcomeEvents(store, updated, effective, logger);
      if (!fresh.claim || fresh.status !== 'revealed') {
        await store.set(KEY.decoy(project, issueKey), { ...fresh, ...updated, claim: fresh.claim ?? effective });
      }
    } catch (error) {
      logger?.warn('Validator could not reconcile an existing claim.', { issueKey, error: String(error) });
    }
    return claimed.claim;
  }

  const claim = claimed.claim;
  let updated: DecoyRecord = {
    ...decoy,
    projectKey: project,
    issueKey,
    status: 'revealed',
    outcome: 'missed',
    via: 'validator_block',
    actorAccountId: claim.actorAccountId,
    revealedAt: claim.at,
    claim,
  };

  try {
    const fresh = await store.get<DecoyRecord>(KEY.decoy(project, issueKey));
    if (fresh && !fresh.claim) {
      updated = {
        ...fresh,
        status: 'revealed',
        outcome: 'missed',
        via: 'validator_block',
        actorAccountId: claim.actorAccountId,
        revealedAt: claim.at,
        claim,
      };
    } else if (fresh?.claim) {
      // Extremely unlikely (claim key was absent while record already had a claim). Keep the
      // first claim that is actually stored on the record and make events agree with it.
      updated = {
        ...fresh,
        status: 'revealed',
        outcome: fresh.claim.outcome,
        via: fresh.claim.via,
        actorAccountId: fresh.claim.actorAccountId,
        revealedAt: fresh.revealedAt ?? fresh.claim.at,
      };
      await ensureOutcomeEvents(store, updated, fresh.claim, logger);
      return fresh.claim;
    }
  } catch (error) {
    logger?.warn('Validator could not re-read the decoy record; using payload record.', { issueKey, error: String(error) });
  }

  try {
    await ensureOutcomeEvents(store, updated, claim, logger);
  } catch (error) {
    logger?.warn('Validator could not write result events yet; the worker will reconcile.', { issueKey, error: String(error) });
  }

  try {
    await store.set(KEY.decoy(project, issueKey), updated);
  } catch (error) {
    // The claim remains durable; the scheduled reconciler uses it to finish the reveal.
    logger?.warn('Validator could not update the decoy record yet; the worker will reconcile.', { issueKey, error: String(error) });
  }

  return claim;
}

/**
 * Entry point for the Forge workflow validator function.
 * Always resolves; never throws.
 */
export async function handleValidator(payload: unknown, deps: ValidatorDeps): Promise<ValidatorResult> {
  try {
    const issueKey = extractValidatorIssueKey(payload);
    if (!issueKey) return { ...VALIDATOR_ALLOW };
    const projectKey = projectKeyFromIssueKey(issueKey);
    if (!projectKey) return { ...VALIDATOR_ALLOW };

    let record: DecoyRecord | undefined;
    try {
      record = await deps.store.get<DecoyRecord>(KEY.decoy(projectKey, issueKey));
    } catch (error) {
      // Fail open: a storage problem must never block a real request.
      deps.logger?.error('Validator could not read storage; allowing the transition.', {
        issueKey,
        error: String(error),
      });
      return { ...VALIDATOR_ALLOW };
    }

    if (!isUsableDecoyRecord(record, issueKey, projectKey)) return { ...VALIDATOR_ALLOW };

    const blockMessage = record.blockMessage.trim();
    if (record.isProbe === true) {
      // Wiring probes are blocked but leave no result behind.
      return { result: false, errorMessage: blockMessage };
    }

    const actor = extractValidatorActor(payload);
    await recordValidatorMiss(deps, record, actor, isoNow(deps.clock));

    return { result: false, errorMessage: blockMessage };
  } catch (error) {
    // Any unexpected failure must not block real work.
    deps.logger?.error('Validator failed unexpectedly; allowing the transition.', { error: String(error) });
    return { ...VALIDATOR_ALLOW };
  }
}
