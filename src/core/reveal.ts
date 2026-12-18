/**
 * Reveal reconciliation: claims -> side effects (label, comment, close/reopen, alert) and events.
 *
 * Every Jira mutation is idempotent or guarded by flags, and a per-issue reveal lock stops the
 * event trigger, resolver and scheduled worker from racing each other.
 */

import { adfToPlain, plainToAdf } from './adf';
import { errorMessage, isJiraNotFound, WideAwakeError } from './errors';
import {
  claimOutcome,
  ensureOutcomeEvents,
  extractEventPayload,
  makeAlertDedupeKey,
  raiseAlert,
  sanitizeAccountId,
} from './events';
import type { JiraChangelogEntry, JiraGateway, JiraIssue, JiraStatus, JiraTransition } from './jira';
import { KEY, isIssueKey, normalizeIssueKey, normalizeProjectKey, projectKeyFromIssueKey } from './keys';
import type { Clock, IdGenerator, KvStore, Logger } from './store';
import { isoNow } from './store';
import {
  DECOY_LABEL,
  DECOY_VERSION,
  emptySideEffects,
  type DecoyRecord,
  type Outcome,
  type OutcomeClaim,
  type RevealLock,
  type RevealVia,
  type SideEffectFlags,
  type WorkflowSnapshot,
} from './types';
import { findReopenTransition, findTransitionByName, normalizeName, statusMatches } from './workflow';
import { REVEAL_LOCK_MS } from './types';

export interface RevealDeps {
  store: KvStore;
  jira: JiraGateway;
  clock: Clock;
  ids: IdGenerator;
  logger?: Logger;
}

export interface RevealOutcome {
  ok: boolean;
  skipped?: boolean;
  deleted?: boolean;
  record?: DecoyRecord;
  errors: string[];
}

function sentence(text: string): string {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return '';
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

/** Stored records are data, not code: guard against records corrupted or written by an older version. */
function isValidClaim(value: unknown): value is OutcomeClaim {
  if (!value || typeof value !== 'object') return false;
  const claim = value as Partial<OutcomeClaim>;
  return (
    claim.version === 1 &&
    (claim.outcome === 'caught' || claim.outcome === 'missed') &&
    (claim.via === 'rejected' || claim.via === 'validator_block' || claim.via === 'escape') &&
    typeof claim.at === 'string' &&
    typeof claim.actorAccountId === 'string'
  );
}

function isValidWorkflow(value: unknown): value is WorkflowSnapshot {
  if (!value || typeof value !== 'object') return false;
  const workflow = value as Partial<WorkflowSnapshot>;
  return (
    typeof workflow.approveStatusName === 'string' &&
    workflow.approveStatusName.trim() !== '' &&
    typeof workflow.rejectStatusName === 'string' &&
    workflow.rejectStatusName.trim() !== '' &&
    typeof workflow.rejectTransitionName === 'string' &&
    workflow.rejectTransitionName.trim() !== ''
  );
}

function usableClaim(record: DecoyRecord): OutcomeClaim | undefined {
  if (isValidClaim(record.claim)) return record.claim;
  return undefined;
}

async function acquireRevealLock(deps: RevealDeps, projectKey: string, issueKey: string): Promise<{ acquired: boolean; owner: string }> {
  const owner = deps.ids.next('reveal');
  const key = KEY.revealLock(projectKey, issueKey);
  const value: RevealLock = { owner, expiresAt: deps.clock.now() + REVEAL_LOCK_MS };
  const options = { ttlSeconds: Math.ceil(REVEAL_LOCK_MS / 1000) };
  if (await deps.store.setIfAbsent(key, value, options)) return { acquired: true, owner };
  const existing = await deps.store.get<RevealLock>(key);
  const expired = !existing || typeof existing.expiresAt !== 'number' || existing.expiresAt <= deps.clock.now();
  if (!expired) return { acquired: false, owner };
  try {
    await deps.store.delete(key);
  } catch {
    return { acquired: false, owner };
  }
  const second = await deps.store.setIfAbsent(key, value, options);
  return { acquired: second, owner };
}

async function releaseRevealLock(deps: RevealDeps, projectKey: string, issueKey: string, owner: string): Promise<void> {
  const key = KEY.revealLock(projectKey, issueKey);
  try {
    const current = await deps.store.get<RevealLock>(key);
    if (current?.owner === owner) await deps.store.delete(key);
  } catch {
    // Lock expires logically; failure to release only delays the next reconciliation.
  }
}

function isRejectStatus(status: JiraStatus | undefined, workflow: WorkflowSnapshot): boolean {
  return statusMatches(status, workflow.rejectStatusName);
}

function isApproveStatus(status: JiraStatus | undefined, workflow: WorkflowSnapshot): boolean {
  return statusMatches(status, workflow.approveStatusName);
}

function commentFor(record: DecoyRecord, effectiveVia: RevealVia): string {
  const explanation = sentence(record.explanation);
  if (effectiveVia === 'escape') {
    return `Wide Awake: this was a decoy that reached Approved. ${explanation} Nothing should be approved or paid. A project admin has been alerted.`;
  }
  if (record.outcome === 'caught' || effectiveVia === 'rejected') {
    return `Good catch. That was a decoy. ${explanation} Nothing was approved.`;
  }
  return `${sentence(record.blockMessage)} Wide Awake closed this request and added the "decoy" label.`;
}

async function transitionByName(
  jira: JiraGateway,
  issueKey: string,
  transitionName: string,
  available?: JiraTransition[],
): Promise<JiraTransition> {
  const transitions = available ?? (await jira.getTransitions(issueKey));
  const transition = findTransitionByName(transitions, transitionName);
  if (!transition) {
    throw new WideAwakeError(
      'TRANSITION_MISSING',
      `Transition "${transitionName}" is not available from the current status.`,
    );
  }
  await jira.transitionIssue(issueKey, transition.id);
  return transition;
}

/**
 * Applies reveal side effects for a claimed decoy. Safe to call repeatedly.
 * Returns ok=true only when no step failed this pass.
 */
export async function applyRevealSideEffects(
  deps: RevealDeps,
  projectKeyInput: string,
  issueKeyInput: string,
  claimOverride?: OutcomeClaim,
): Promise<RevealOutcome> {
  const project = normalizeProjectKey(projectKeyInput);
  const issueKey = normalizeIssueKey(issueKeyInput);
  const { store, jira, clock, logger } = deps;
  const decoyKey = KEY.decoy(project, issueKey);
  const errors: string[] = [];

  let lockOwner = '';
  try {
    const lock = await acquireRevealLock(deps, project, issueKey);
    if (!lock.acquired) return { ok: false, skipped: true, errors: [] };
    lockOwner = lock.owner;
  } catch (error) {
    return { ok: false, errors: [`Could not acquire reveal lock: ${errorMessage(error)}`] };
  }

  try {
    let record: DecoyRecord | undefined;
    try {
      record = await store.get<DecoyRecord>(decoyKey);
    } catch (error) {
      return { ok: false, errors: [`Could not read decoy record: ${errorMessage(error)}`] };
    }
    if (!record || record.isProbe === true) return { ok: true, errors: [] };
    if (!isValidWorkflow(record.workflow) || typeof record.explanation !== 'string' || typeof record.blockMessage !== 'string') {
      return { ok: false, record, errors: ['The decoy record is incomplete and cannot be reconciled.'] };
    }

    const claim = usableClaim(record) ?? (isValidClaim(claimOverride) ? claimOverride : undefined);
    if (!claim) return { ok: true, record, errors: [] };

    record = {
      ...record,
      status: 'revealed',
      outcome: claim.outcome,
      via: claim.via,
      actorAccountId: sanitizeAccountId(claim.actorAccountId),
      revealedAt: record.revealedAt ?? claim.at,
      claim,
    };

    const flags: SideEffectFlags = { ...emptySideEffects(), ...(record.sideEffects ?? {}) };

    // Result events first: they are idempotent and must exist even if Jira side effects lag.
    try {
      await ensureOutcomeEvents(store, record, claim, logger);
    } catch (error) {
      errors.push(`Could not write result events: ${errorMessage(error)}`);
    }

    let issue: JiraIssue | null;
    try {
      issue = await jira.getIssue(issueKey);
    } catch (error) {
      if (isJiraNotFound(error)) issue = null;
      else {
        errors.push(`Could not read the issue: ${errorMessage(error)}`);
        return await persistRevealFailure(store, decoyKey, record, flags, errors);
      }
    }

    if (!issue) {
      // The issue was deleted. Remove the hidden record; the claim/events (if any) remain for results.
      try {
        await store.delete(decoyKey);
        return { ok: true, deleted: true, record, errors: [] };
      } catch (error) {
        errors.push(`Could not remove the record for a deleted decoy: ${errorMessage(error)}`);
        return { ok: false, record, errors };
      }
    }

    const workflow = record.workflow;
    const initialStatus = issue.fields?.status;
    const initialIsApprove = isApproveStatus(initialStatus, workflow);
    // A decoy in Approved is an escape, whatever earlier claim existed.
    const effectiveVia: RevealVia = initialIsApprove ? 'escape' : claim.via;

    if (effectiveVia === 'escape' && !flags.alertRaised) {
      const dedupeKey = makeAlertDedupeKey('escape', issueKey);
      const alertMessage = `Decoy ${issueKey} reached Approved. Wide Awake is reopening it and closing it as a decoy. Nothing should be approved or paid. Check the workflow validator before creating more decoys.`;
      const saved = await raiseAlert(store, project, dedupeKey, issueKey, 'escape', alertMessage, isoNow(clock), 'wide-awake');
      if (saved) flags.alertRaised = true;
      else errors.push('Could not save the admin escape alert.');
    }

    // 1. Label (only after reveal).
    if (!flags.labelApplied) {
      try {
        const labels = Array.isArray(issue.fields?.labels) ? issue.fields.labels : [];
        if (labels.some((label) => String(label).toLowerCase() === DECOY_LABEL)) {
          flags.labelApplied = true;
        } else {
          await jira.addLabel(issueKey, DECOY_LABEL);
          flags.labelApplied = true;
        }
      } catch (error) {
        errors.push(`Could not add the decoy label: ${errorMessage(error)}`);
      }
    }

    // 2. Status: close a blocked miss, keep a caught reject closed, reopen an escape and close it.
    try {
      let status = initialStatus;
      if (isRejectStatus(status, workflow)) {
        flags.closed = true;
      } else {
        let canRejectNow = false;
        if (effectiveVia === 'escape' && isApproveStatus(status, workflow)) {
          const transitions = await jira.getTransitions(issueKey);
          const reopen = findReopenTransition(transitions, workflow.reopenTransitionName);
          if (!reopen) {
            errors.push(
              `No reopen transition ("${workflow.reopenTransitionName}" or similar) is available from ${status?.name ?? 'Approved'}. The admin alert is raised and the decoy remains flagged.`,
            );
          } else {
            await jira.transitionIssue(issueKey, reopen.id);
            flags.reopened = true;
            canRejectNow = true;
            status = reopen.to;
          }
        } else {
          if (effectiveVia === 'escape' && workflow.openStatusName && statusMatches(status, workflow.openStatusName)) {
            // Someone (or an earlier pass) already reopened it.
            flags.reopened = true;
          }
          canRejectNow = true;
        }
        if (canRejectNow) {
          await transitionByName(jira, issueKey, workflow.rejectTransitionName);
          flags.closed = true;
        }
      }
    } catch (error) {
      errors.push(`Could not move the decoy to a closed/reopened state: ${errorMessage(error)}`);
    }

    // 3. Comment explaining the reveal. An escape always gets its own comment, even when an
    // earlier "Good catch" comment exists from the first reveal; the duplicate check keeps it idempotent.
    if (!flags.commentPosted || effectiveVia === 'escape') {
      try {
        const desired = commentFor(record, effectiveVia);
        const comments = await jira.listComments(issueKey);
        const already = comments.some((comment) => adfToPlain(comment.body).trim() === desired.trim());
        if (!already) {
          await jira.addComment(issueKey, plainToAdf(desired));
        }
        flags.commentPosted = true;
      } catch (error) {
        errors.push(`Could not add the reveal comment: ${errorMessage(error)}`);
      }
    }

    const finalRecord: DecoyRecord = {
      ...record,
      sideEffects: flags,
      ...(errors.length > 0 ? { lastError: errors.join('; ') } : {}),
    };
    if (errors.length === 0) delete finalRecord.lastError;

    try {
      await store.set(decoyKey, finalRecord);
    } catch (error) {
      errors.push(`Could not save reveal progress: ${errorMessage(error)}`);
      return { ok: false, record: finalRecord, errors };
    }
    return { ok: errors.length === 0, record: finalRecord, errors };
  } finally {
    if (lockOwner) await releaseRevealLock(deps, project, issueKey, lockOwner);
  }
}

async function persistRevealFailure(
  store: KvStore,
  decoyKey: string,
  record: DecoyRecord,
  flags: SideEffectFlags,
  errors: string[],
): Promise<RevealOutcome> {
  const failed: DecoyRecord = { ...record, sideEffects: flags, lastError: errors.join('; ') };
  try {
    await store.set(decoyKey, failed);
  } catch {
    // The claim remains; the next pass will retry.
  }
  return { ok: false, record: failed, errors };
}

/** Finds the account that made the latest status transition to `targetStatusName` (or any status). */
export async function resolveTransitionActor(
  jira: JiraGateway,
  issueKey: string,
  targetStatusName: string | undefined,
): Promise<string> {
  let entries: JiraChangelogEntry[] = [];
  try {
    entries = await jira.getChangelog(issueKey);
  } catch {
    return 'unknown';
  }
  const statusEntries = entries.filter((entry) =>
    (entry.items ?? []).some((item) => normalizeName(String(item.field ?? '')) === 'status'),
  );
  const match = statusEntries.find((entry) =>
    (entry.items ?? []).some(
      (item) =>
        normalizeName(String(item.field ?? '')) === 'status' &&
        targetStatusName !== undefined &&
        normalizeName(String(item.toString ?? '')) === normalizeName(targetStatusName),
    ),
  );
  const chosen = match ?? statusEntries[0];
  const actor = chosen?.author?.accountId;
  return sanitizeAccountId(actor);
}

/** Extracts a likely actor from an `avi:jira:updated:issue` payload. */
export function extractEventActor(payload: unknown): string {
  const event = extractEventPayload(payload);
  const candidates: unknown[] = [
    event?.user?.accountId,
    event?.actor?.accountId,
    event?.changelog?.author?.accountId,
    event?.author?.accountId,
  ];
  const associated = event?.associatedUsers;
  if (Array.isArray(associated)) {
    for (const item of associated) {
      if (typeof item === 'string') candidates.push(item);
      else if (item && typeof item === 'object') candidates.push((item as Record<string, unknown>).accountId);
    }
  } else if (associated && typeof associated === 'object') {
    candidates.push((associated as Record<string, unknown>).accountId);
  }
  if (typeof event?.atlassianId === 'string' && /^[a-zA-Z0-9:_-]{3,128}$/.test(event.atlassianId) && !event.atlassianId.startsWith('ari:')) {
    candidates.push(event.atlassianId);
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return sanitizeAccountId(candidate);
  }
  return 'unknown';
}

function projectKeyFromEvent(payload: unknown, issueKey: string): string | null {
  const event = extractEventPayload(payload);
  const fromField = event?.issue?.fields?.project?.key;
  if (typeof fromField === 'string' && fromField.trim()) return normalizeProjectKey(fromField);
  return projectKeyFromIssueKey(issueKey);
}

interface ClaimTarget {
  outcome: Outcome;
  via: RevealVia;
  targetStatusName: string;
}

function classifyStatus(status: JiraStatus | undefined, workflow: WorkflowSnapshot): ClaimTarget | null {
  if (!status) return null;
  if (statusMatches(status, workflow.rejectStatusName)) {
    return { outcome: 'caught', via: 'rejected', targetStatusName: workflow.rejectStatusName };
  }
  if (statusMatches(status, workflow.approveStatusName)) {
    return { outcome: 'missed', via: 'escape', targetStatusName: workflow.approveStatusName };
  }
  return null;
}

async function attachClaim(
  store: KvStore,
  projectKey: string,
  issueKey: string,
  claim: OutcomeClaim,
): Promise<DecoyRecord | undefined> {
  const key = KEY.decoy(projectKey, issueKey);
  try {
    const fresh = await store.get<DecoyRecord>(key);
    if (!fresh) return undefined;
    if (usableClaim(fresh)) return fresh;
    const updated: DecoyRecord = {
      ...fresh,
      status: 'revealed',
      outcome: claim.outcome,
      via: claim.via,
      actorAccountId: sanitizeAccountId(claim.actorAccountId),
      revealedAt: fresh.revealedAt ?? claim.at,
      claim,
    };
    await store.set(key, updated);
    return updated;
  } catch {
    return undefined;
  }
}

export interface IssueUpdateResult {
  handled: boolean;
  issueKey?: string;
  outcome?: Outcome;
  via?: RevealVia;
  actorAccountId?: string;
  reveal?: RevealOutcome;
  reason?: string;
}

/**
 * Handles a Jira `avi:jira:updated:issue` payload (or an equivalent update observed by the resolver).
 * Never throws for malformed payloads.
 */
export async function handleIssueUpdate(payload: unknown, deps: RevealDeps): Promise<IssueUpdateResult> {
  try {
    const event = extractEventPayload(payload);
    const rawKey = event?.issue?.key;
    if (typeof rawKey !== 'string') return { handled: false, reason: 'no_issue_key' };
    const issueKey = normalizeIssueKey(rawKey);
    if (!isIssueKey(issueKey)) return { handled: false, reason: 'invalid_issue_key' };
    const projectKey = projectKeyFromEvent(event, issueKey);
    if (!projectKey) return { handled: false, reason: 'no_project_key' };

    const record = await deps.store.get<DecoyRecord>(KEY.decoy(projectKey, issueKey));
    if (!record || record.isProbe === true) return { handled: false, issueKey, reason: 'not_a_decoy' };

    let status = event?.issue?.fields?.status as JiraStatus | undefined;
    if (!status?.name) {
      try {
        const issue = await deps.jira.getIssue(issueKey);
        if (!issue) return { handled: false, issueKey, reason: 'issue_missing' };
        status = issue.fields.status;
      } catch (error) {
        deps.logger?.warn('Could not read issue while handling update.', { issueKey, error: errorMessage(error) });
        return { handled: false, issueKey, reason: 'issue_read_failed' };
      }
    }

    const target = classifyStatus(status, record.workflow);
    if (!target) {
      // If a claim already exists (for example validator miss waiting for close), keep reconciling.
      const existingClaim = usableClaim(record);
      if (existingClaim) {
        const reveal = await applyRevealSideEffects(deps, projectKey, issueKey);
        return {
          handled: true,
          issueKey,
          outcome: existingClaim.outcome,
          via: existingClaim.via,
          actorAccountId: existingClaim.actorAccountId,
          reveal,
        };
      }
      return { handled: false, issueKey, reason: 'status_not_final' };
    }

    const at = isoNow(deps.clock);
    const claimed = await claimOutcome(deps.store, projectKey, issueKey, target.outcome, target.via, 'unknown', at);
    let claim = claimed.claim;

    if (claimed.won) {
      const fromChangelog = await resolveTransitionActor(deps.jira, issueKey, target.targetStatusName);
      let actor = fromChangelog !== 'unknown' ? fromChangelog : extractEventActor(event);
      if (actor === 'unknown') actor = sanitizeAccountId(claim.actorAccountId);
      if (actor !== claim.actorAccountId) {
        // The claim key is the single source of truth for the outcome; fix the actor before events.
        claim = { ...claim, actorAccountId: actor };
        try {
          await deps.store.set(KEY.claim(projectKey, issueKey), claim);
        } catch {
          // If this write fails, the reveal still proceeds; actor falls back to 'unknown'.
        }
      }
      const recordClaim = usableClaim(record);
      if (recordClaim) claim = recordClaim;
      await attachClaim(deps.store, projectKey, issueKey, claim);
    } else {
      claim = claimed.claim;
    }

    const reveal = await applyRevealSideEffects(deps, projectKey, issueKey, claim);
    return {
      handled: true,
      issueKey,
      outcome: claim.outcome,
      via: claim.via,
      actorAccountId: claim.actorAccountId,
      reveal,
    };
  } catch (error) {
    deps.logger?.error('handleIssueUpdate failed', { error: errorMessage(error) });
    return { handled: false, reason: 'error' };
  }
}

export interface ReconcileResult {
  issueKey: string;
  action: 'deleted' | 'claimed' | 'revealed' | 'pending' | 'skipped' | 'error';
  outcome?: Outcome;
  via?: RevealVia;
  errors: string[];
}

/** True when every reveal step has been recorded as done. */
export function isRevealComplete(record: DecoyRecord): boolean {
  if (record.status !== 'revealed' || !record.claim) return false;
  const flags = record.sideEffects;
  if (!flags?.labelApplied || !flags.commentPosted || !flags.closed) return false;
  if (record.claim.via === 'escape') return Boolean(flags.alertRaised && flags.reopened);
  return true;
}

/** Revealed history is only rechecked for a day; older completed records need no Jira calls. */
const COMPLETE_RECHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

function shouldReconcile(record: DecoyRecord, nowMs: number): boolean {
  if (!isRevealComplete(record)) return true;
  const revealedMs = Date.parse(record.revealedAt ?? '');
  if (!Number.isFinite(revealedMs)) return true;
  return nowMs - revealedMs < COMPLETE_RECHECK_WINDOW_MS;
}

/**
 * Reconciles one decoy record with Jira: detects rejections/escapes, claims them and repairs
 * missing label/comment/close/reopen/alert/events. Used by the scheduled worker and resolvers.
 */
export async function reconcileDecoy(
  deps: RevealDeps,
  projectKeyInput: string,
  issueKeyInput: string,
): Promise<ReconcileResult> {
  const project = normalizeProjectKey(projectKeyInput);
  const issueKey = normalizeIssueKey(issueKeyInput);
  const { store, jira, clock, logger } = deps;
  const decoyKey = KEY.decoy(project, issueKey);

  let record: DecoyRecord | undefined;
  try {
    record = await store.get<DecoyRecord>(decoyKey);
  } catch (error) {
    return { issueKey, action: 'error', errors: [`Could not read decoy record: ${errorMessage(error)}`] };
  }
  if (!record || record.version !== DECOY_VERSION) return { issueKey, action: 'skipped', errors: [] };
  if (record.isProbe === true) return { issueKey, action: 'skipped', errors: [] };
  if (!isValidWorkflow(record.workflow) || typeof record.explanation !== 'string' || typeof record.blockMessage !== 'string') {
    return { issueKey, action: 'skipped', errors: [`Decoy record ${issueKey} is incomplete and was left untouched.`] };
  }

  let issue: JiraIssue | null;
  try {
    issue = await jira.getIssue(issueKey);
  } catch (error) {
    if (isJiraNotFound(error)) issue = null;
    else {
      logger?.warn('Could not fetch decoy issue for reconciliation.', { issueKey, error: errorMessage(error) });
      return { issueKey, action: 'error', errors: [`Could not fetch issue: ${errorMessage(error)}`] };
    }
  }

  if (!issue) {
    try {
      const recordClaim = usableClaim(record);
      if (recordClaim) await ensureOutcomeEvents(store, record, recordClaim, logger);
      await store.delete(decoyKey);
      return { issueKey, action: 'deleted', errors: [] };
    } catch (error) {
      return { issueKey, action: 'error', errors: [`Could not remove deleted decoy record: ${errorMessage(error)}`] };
    }
  }

  const target = classifyStatus(issue.fields?.status, record.workflow);
  let claim = usableClaim(record);
  let claimedNow = false;

  if (!claim && target) {
    try {
      const at = isoNow(clock);
      const claimed = await claimOutcome(store, project, issueKey, target.outcome, target.via, 'unknown', at);
      claim = claimed.claim;
      claimedNow = claimed.won;
      if (claimed.won) {
        const actor = await resolveTransitionActor(jira, issueKey, target.targetStatusName);
        if (actor !== 'unknown') {
          claim = { ...claim, actorAccountId: actor };
          try {
            await store.set(KEY.claim(project, issueKey), claim);
          } catch {
            // Continue; unknown actor is handled without touching counts of approvers.
          }
        }
        await attachClaim(store, project, issueKey, claim);
      } else {
        // Another worker/trigger created the claim; pick up its final version.
        const latest = await store.get<DecoyRecord>(decoyKey);
        const latestClaim = latest ? usableClaim(latest) : undefined;
        if (latest && latestClaim) {
          record = latest;
          claim = latestClaim;
        }
      }
    } catch (error) {
      return { issueKey, action: 'error', errors: [`Could not claim outcome: ${errorMessage(error)}`] };
    }
  }

  if (!claim) {
    return { issueKey, action: 'pending', errors: [] };
  }

  const escapeDetected = Boolean(target && target.via === 'escape');
  const needsReveal =
    claimedNow ||
    escapeDetected ||
    !isRevealComplete(record);

  if (!needsReveal) {
    // Heal missing result events cheaply, without touching Jira.
    try {
      await ensureOutcomeEvents(store, { ...record, claim }, claim, logger);
    } catch {
      // Best effort; the next run retries.
    }
    return { issueKey, action: 'revealed', outcome: claim.outcome, via: claim.via, errors: [] };
  }

  const reveal = await applyRevealSideEffects(deps, project, issueKey, claim);
  return {
    issueKey,
    action: claimedNow ? 'claimed' : 'revealed',
    outcome: claim.outcome,
    via: claim.via,
    errors: reveal.errors,
  };
}

export interface ReconcileProjectSummary {
  reconciled: number;
  revealed: number;
  claimed: number;
  deleted: number;
  pending: number;
  errors: string[];
}

/** Reconciles every decoy record in a project. Stops early after `maxIssues` if specified. */
export async function reconcileProject(
  deps: RevealDeps,
  projectKeyInput: string,
  options: { maxIssues?: number } = {},
): Promise<ReconcileProjectSummary> {
  const project = normalizeProjectKey(projectKeyInput);
  const summary: ReconcileProjectSummary = { reconciled: 0, revealed: 0, claimed: 0, deleted: 0, pending: 0, errors: [] };
  let entries: Array<{ key: string; value: DecoyRecord }>;
  try {
    entries = await deps.store.list<DecoyRecord>(KEY.decoyPrefix(project));
  } catch (error) {
    summary.errors.push(`Could not list decoys: ${errorMessage(error)}`);
    return summary;
  }
  const limit = options.maxIssues ?? entries.length;
  const nowMs = deps.clock.now();
  let examined = 0;
  for (const entry of entries) {
    if (examined >= limit) break;
    const record = entry.value;
    if (!record || record.isProbe === true) continue;
    if (!shouldReconcile(record, nowMs)) continue;
    examined += 1;
    const issueKey = normalizeIssueKey(record.issueKey || '');
    if (!isIssueKey(issueKey)) continue;
    const result = await reconcileDecoy(deps, project, issueKey);
    summary.reconciled += 1;
    if (result.action === 'pending' || result.action === 'skipped') summary.pending += 1;
    if (result.action === 'revealed') summary.revealed += 1;
    if (result.action === 'claimed') summary.claimed += 1;
    if (result.action === 'deleted') summary.deleted += 1;
    if (result.errors.length > 0) summary.errors.push(...result.errors.map((e) => `${issueKey}: ${e}`));
  }
  return summary;
}

/**
 * Reconciles only decoys whose side effects are incomplete or whose reveal is unclaimed but
 * recently touched. Resolvers call this so results are fresh without scanning every historical
 * decoy on each page load.
 */
export async function reconcileOpenDecoys(
  deps: RevealDeps,
  projectKeyInput: string,
  options: { limit?: number } = {},
): Promise<ReconcileProjectSummary> {
  const project = normalizeProjectKey(projectKeyInput);
  const summary: ReconcileProjectSummary = { reconciled: 0, revealed: 0, claimed: 0, deleted: 0, pending: 0, errors: [] };
  let entries: Array<{ key: string; value: DecoyRecord }>;
  try {
    entries = await deps.store.list<DecoyRecord>(KEY.decoyPrefix(project));
  } catch (error) {
    summary.errors.push(`Could not list decoys: ${errorMessage(error)}`);
    return summary;
  }
  const limit = options.limit ?? 12;
  const nowMs = deps.clock.now();
  // Prefer records that need work: pending/unclaimed records or claims with incomplete flags.
  // Recently revealed records are also rechecked so an escape is repaired even if a trigger is lost.
  const candidates = entries
    .filter((entry) => entry.value && entry.value.isProbe !== true)
    .filter((entry) => shouldReconcile(entry.value, nowMs))
    .sort((a, b) => (a.value.createdAt < b.value.createdAt ? 1 : -1))
    .slice(0, limit);

  for (const entry of candidates) {
    const issueKey = normalizeIssueKey(entry.value.issueKey || '');
    if (!isIssueKey(issueKey)) continue;
    const result = await reconcileDecoy(deps, project, issueKey);
    summary.reconciled += 1;
    if (result.action === 'pending' || result.action === 'skipped') summary.pending += 1;
    if (result.action === 'revealed') summary.revealed += 1;
    if (result.action === 'claimed') summary.claimed += 1;
    if (result.action === 'deleted') summary.deleted += 1;
    if (result.errors.length > 0) summary.errors.push(...result.errors.map((e) => `${issueKey}: ${e}`));
  }
  return summary;
}
