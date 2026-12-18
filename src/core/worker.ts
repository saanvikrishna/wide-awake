/**
 * Scheduled worker: repairs pending reveals first, then tops up pending decoys according to
 * the 1-in-N rate. A project lease keeps overlapping runs from planting duplicates.
 */

import { plainToAdf } from './adf';
import { planDecoyMutation, type DecoyMutation } from './decoy-maker';
import { errorMessage, isJiraForbidden, JiraApiError } from './errors';
import { makeAlertDedupeKey, raiseAlert } from './events';
import type { JiraGateway, JiraIssue } from './jira';
import { KEY } from './keys';
import { workflowSnapshotFromSetup } from './practice';
import { reconcileProject } from './reveal';
import type { Clock, IdGenerator, KvStore, Logger, Random } from './store';
import { isoNow } from './store';
import {
  DECOY_LABEL,
  DECOY_VERSION,
  emptySideEffects,
  FICTIONAL_LABEL,
  MAX_DECOYS_PER_RUN,
  PRACTICE_LABEL,
  PROBE_LABEL,
  ruleFieldsFromSetup,
  WORKER_LEASE_MS,
  type DecoyRecord,
  type ProjectLease,
  type SetupConfig,
  type WorkerStatus,
  type WorkflowSnapshot,
} from './types';
import { isSetupReady, statusNameMatches } from './workflow';

export interface WorkerDeps {
  store: KvStore;
  jira: JiraGateway;
  clock: Clock;
  ids: IdGenerator;
  random: Random;
  logger?: Logger;
}

export interface WorkerOptions {
  projectKeys?: string[];
  runBy?: 'worker' | 'resolver';
  maxNewPerRun?: number;
}

export interface WorkerProjectResult {
  projectKey: string;
  ran: boolean;
  created: number;
  skipped?: 'not_ready' | 'lease_held' | 'worker_disabled' | 'error';
  status?: WorkerStatus;
  errors: string[];
}

export interface WorkerRunResult {
  runId: string;
  results: WorkerProjectResult[];
}

const OPEN_EXCLUDED_LABELS = [DECOY_LABEL, PRACTICE_LABEL, PROBE_LABEL];
const SOURCE_EXCLUDED_LABELS = [DECOY_LABEL, PRACTICE_LABEL, PROBE_LABEL, FICTIONAL_LABEL];
const MAX_ERRORS = 12;

async function acquireProjectLease(
  store: KvStore,
  projectKey: string,
  owner: string,
  now: number,
  ttlMs: number,
): Promise<boolean> {
  const key = KEY.lease(projectKey);
  const lease: ProjectLease = { owner, acquiredAt: now, expiresAt: now + ttlMs };
  const options = { ttlSeconds: Math.ceil(ttlMs / 1000) + 30 };
  if (await store.setIfAbsent(key, lease, options)) return true;
  let existing: ProjectLease | undefined;
  try {
    existing = await store.get<ProjectLease>(key);
  } catch {
    return false;
  }
  if (existing && typeof existing.expiresAt === 'number' && existing.expiresAt > now) return false;
  // Logical expiry: Forge may not have swept a TTL key yet. Delete and try once more.
  try {
    await store.delete(key);
  } catch {
    return false;
  }
  return store.setIfAbsent(key, lease, options);
}

async function releaseProjectLease(store: KvStore, projectKey: string, owner: string): Promise<void> {
  const key = KEY.lease(projectKey);
  try {
    const current = await store.get<ProjectLease>(key);
    if (current?.owner === owner) await store.delete(key);
  } catch {
    // Logical expiry handles a missed release.
  }
}

function buildDecoyFields(
  source: JiraIssue,
  mutation: DecoyMutation,
  setup: SetupConfig,
  includeReporter: boolean,
): Record<string, unknown> | null {
  const issueType = source.fields?.issuetype;
  if (!issueType?.id) return null;

  const fields: Record<string, unknown> = {
    project: { key: setup.projectKey },
    summary: String(source.fields?.summary ?? '').trim() || `Request ${source.key}`,
    issuetype: { id: issueType.id },
    labels: (Array.isArray(source.fields?.labels) ? source.fields.labels : []).filter(
      (label) => !SOURCE_EXCLUDED_LABELS.includes(String(label).toLowerCase()),
    ),
  };

  if (mutation.descriptionText !== undefined) {
    fields.description = plainToAdf(mutation.descriptionText);
  } else if (typeof source.fields?.description === 'string') {
    fields.description = plainToAdf(source.fields.description);
  } else if (source.fields?.description !== undefined && source.fields?.description !== null) {
    fields.description = source.fields.description;
  }

  if (source.fields?.priority?.id) fields.priority = { id: source.fields.priority.id };

  // Copy every configured request field, so a decoy carries the same data as the request
  // it was copied from. Without this the copy looks different (a giveaway) and the
  // duplicate-invoice rule has nothing to compare. The mutation is applied afterwards.
  for (const fieldId of Object.values(ruleFieldsFromSetup(setup))) {
    if (!fieldId) continue;
    const value = source.fields?.[fieldId];
    if (value !== undefined && value !== null) fields[fieldId] = value;
  }

  for (const [fieldId, value] of Object.entries(mutation.fieldPatch)) {
    fields[fieldId] = value;
  }

  if (includeReporter && setup.intakeAccountId) {
    fields.reporter = { accountId: setup.intakeAccountId };
  }
  return fields;
}

function reporterProblem(error: unknown): boolean {
  return error instanceof JiraApiError && /reporter|assignable/i.test(errorMessage(error));
}

async function persistDecoyRecord(store: KvStore, record: DecoyRecord): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await store.set(KEY.decoy(record.projectKey, record.issueKey), record);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not store decoy record');
}

function trimErrors(errors: string[]): string[] {
  return errors.slice(0, MAX_ERRORS);
}

interface CreationResult {
  created: number;
  openRequests: number;
  pendingDecoys: number;
  targetDecoys: number;
  notes: string[];
  errors: string[];
}

const EMPTY_COUNTS = { openRequests: 0, pendingDecoys: 0, targetDecoys: 0 };

async function topUpDecoys(
  deps: WorkerDeps,
  setup: SetupConfig,
  wiring: NonNullable<SetupConfig['wiring']>,
  maxNewPerRun: number,
  createdSoFar: number,
): Promise<CreationResult> {
  const { store, jira, random, clock, logger } = deps;
  const projectKey = setup.projectKey;
  const notes: string[] = [];
  const errors: string[] = [];
  let createdCount = 0;

  const openStatusName = wiring.openStatus?.name;
  if (!openStatusName || !wiring.approve || !wiring.reject) {
    errors.push('Wiring result is incomplete (missing statuses or transitions). Run the block check again.');
    return { created: 0, ...EMPTY_COUNTS, notes, errors };
  }

  const openItems = await jira.searchIssues({
    projectKey,
    statusName: openStatusName,
    excludeLabels: OPEN_EXCLUDED_LABELS,
    maxResults: 500,
  });

  const decoyEntries = await store.list<DecoyRecord>(KEY.decoyPrefix(projectKey));
  const decoyKeys = new Set<string>();
  let pendingReal = 0;
  for (const entry of decoyEntries) {
    const record = entry.value;
    if (!record || record.version !== DECOY_VERSION) continue;
    if (record.issueKey) decoyKeys.add(String(record.issueKey).toUpperCase());
    if (record.isProbe === true || record.practice === true) continue;
    if (record.status === 'pending' && !record.claim) pendingReal += 1;
  }

  const target = Math.floor(openItems.length / setup.rateN);
  const needed = Math.min(maxNewPerRun, target - pendingReal);
  const counts = { openRequests: openItems.length, pendingDecoys: pendingReal, targetDecoys: target };
  notes.push(
    `Open requests awaiting approval: ${openItems.length}. Target decoys at 1 in ${setup.rateN}: ${target}. Pending decoys before this run: ${pendingReal}.`,
  );

  if (needed <= 0) {
    return { created: 0, ...counts, notes, errors };
  }

  const approvedSources = await jira.searchIssues({
    projectKey,
    statusName: wiring.approve.toStatus.name,
    excludeLabels: SOURCE_EXCLUDED_LABELS,
    orderBy: 'created_desc',
    maxResults: 100,
  });
  const sources = approvedSources.filter((issue) => !decoyKeys.has(String(issue.key).toUpperCase()));
  if (sources.length === 0) {
    notes.push('No approved requests were available to copy yet. Decoys will start once some requests are approved.');
    return { created: 0, ...counts, notes, errors };
  }

  const fields = ruleFieldsFromSetup(setup);
  const workflow: WorkflowSnapshot = workflowSnapshotFromSetup(setup);
  let updatedPending = pendingReal;

  for (let attempt = 0; attempt < needed; attempt += 1) {
    if (sources.length === 0) break;
    const startIndex = Math.floor(random.next() * sources.length) % sources.length;
    const ruleOffset = updatedPending + createdCount;
    let planted = false;
    let persistFailed = false;

    for (let offset = 0; offset < sources.length && offset < 60; offset += 1) {
      const source = sources[(startIndex + offset) % sources.length]!;
      const mutation = planDecoyMutation(source, approvedSources, fields, ruleOffset);
      if (!mutation) continue;

      let fieldsToCreate = buildDecoyFields(source, mutation, setup, true);
      if (!fieldsToCreate) {
        errors.push(`Skipped an approved source without an issue type.`);
        continue;
      }

      let created: JiraIssue;
      try {
        created = await jira.createIssue(fieldsToCreate);
      } catch (error) {
        if (setup.intakeAccountId && reporterProblem(error)) {
          notes.push('The intake account could not be set as reporter; created without overriding reporter.');
          fieldsToCreate = buildDecoyFields(source, mutation, setup, false);
          if (!fieldsToCreate) continue;
          try {
            created = await jira.createIssue(fieldsToCreate);
          } catch (retryError) {
            errors.push(`Could not create a decoy copy: ${errorMessage(retryError)}`);
            if (isJiraForbidden(retryError)) break;
            continue;
          }
        } else {
          errors.push(`Could not create a decoy copy: ${errorMessage(error)}`);
          if (isJiraForbidden(error)) break;
          continue;
        }
      }

      // Verify the copy landed in the expected open status before recording it as a decoy.
      let verified: JiraIssue | null = created;
      if (!verified.fields?.status?.name) {
        try {
          verified = await jira.getIssue(created.key);
        } catch {
          verified = null;
        }
      }
      const createdStatus = verified?.fields?.status?.name;
      if (!createdStatus || !statusNameMatches(createdStatus, openStatusName)) {
        let removed = false;
        try {
          await jira.deleteIssue(created.key);
          removed = true;
        } catch (deleteError) {
          const dedupe = makeAlertDedupeKey('reveal_failed', created.key, 'unexpected-status');
          await raiseAlert(
            store,
            projectKey,
            dedupe,
            created.key,
            'reveal_failed',
            `A planted decoy landed in status "${createdStatus ?? 'unknown'}" instead of "${openStatusName}" and could not be removed. Remove or approve-check it manually.`,
            isoNow(clock),
          );
          errors.push(`Decoy landed in an unexpected status and rollback failed: ${errorMessage(deleteError)}`);
        }
        if (removed) {
          errors.push(
            `Skipped a source because its copy started in "${createdStatus ?? 'unknown'}" instead of "${openStatusName}".`,
          );
        }
        continue;
      }

      const now = isoNow(clock);
      const record: DecoyRecord = {
        version: DECOY_VERSION,
        issueKey: created.key,
        issueId: created.id,
        projectKey,
        createdAt: now,
        createdBy: 'worker',
        practice: false,
        rule: mutation.rule,
        sourceIssueKey: mutation.sourceIssueKey,
        ...(mutation.duplicateOfKey ? { duplicateOfKey: mutation.duplicateOfKey } : {}),
        explanation: mutation.explanation,
        blockMessage: mutation.blockMessage,
        workflow,
        status: 'pending',
        sideEffects: emptySideEffects(),
      };

      try {
        await persistDecoyRecord(store, record);
      } catch (error) {
        errors.push(`Could not record the decoy in Forge storage: ${errorMessage(error)}`);
        // Critical: a decoy without a record would be treated as a real request. Roll it back.
        try {
          await jira.deleteIssue(created.key);
        } catch (deleteError) {
          await raiseAlert(
            store,
            projectKey,
            makeAlertDedupeKey('orphan_decoy', created.key),
            created.key,
            'orphan_decoy',
            `A decoy copy was created but its hidden record could not be saved, and the copy could not be deleted. Delete or reject ${created.key} manually: it has no protection record.`,
            isoNow(clock),
          );
          errors.push(`Rollback of an unrecorded decoy failed: ${errorMessage(deleteError)}`);
        }
        persistFailed = true;
        break;
      }

      createdCount += 1;
      updatedPending += 1;
      planted = true;
      logger?.info('Planted a decoy', { projectKey, rule: mutation.rule, issueKey: created.key });
      break;
    }

    if (persistFailed) break;
    if (!planted) {
      notes.push('No further approved source could be mutated for the remaining decoy slots.');
      break;
    }
  }

  return { created: createdCount, ...counts, notes, errors };
}

async function saveWorkerStatus(
  store: KvStore,
  projectKey: string,
  status: WorkerStatus,
  logger?: Logger,
): Promise<void> {
  try {
    await store.set(KEY.workerStatus(projectKey), status);
  } catch (error) {
    logger?.warn('Could not save worker status', { projectKey, error: errorMessage(error) });
  }
}

export async function runWorkerProject(
  deps: WorkerDeps,
  setup: SetupConfig,
  options: WorkerOptions & { runId: string } = { runId: 'run' },
): Promise<WorkerProjectResult> {
  const { store, clock, logger } = deps;
  const projectKey = setup.projectKey;
  const runBy = options.runBy ?? 'worker';
  const maxNew = Math.max(0, Math.min(MAX_DECOYS_PER_RUN, options.maxNewPerRun ?? MAX_DECOYS_PER_RUN));
  const errors: string[] = [];

  // Always reconcile existing decoys, even if the setup is not ready or a worker is disabled.
  let reconciled = 0;
  try {
    const summary = await reconcileProject({ store, jira: deps.jira, clock, ids: deps.ids, logger }, projectKey);
    reconciled = summary.revealed + summary.claimed + summary.deleted;
    errors.push(...summary.errors);
  } catch (error) {
    errors.push(`Reconciliation failed: ${errorMessage(error)}`);
  }

  if (!isSetupReady(setup) || !setup.wiring) {
    return { projectKey, ran: false, created: 0, skipped: 'not_ready', errors: trimErrors(errors) };
  }
  if (maxNew === 0) {
    return { projectKey, ran: false, created: 0, skipped: 'worker_disabled', errors: trimErrors(errors) };
  }

  const owner = deps.ids.next('worker');
  let leaseAcquired = false;
  try {
    leaseAcquired = await acquireProjectLease(store, projectKey, owner, clock.now(), WORKER_LEASE_MS);
  } catch (error) {
    errors.push(`Could not acquire the worker lease: ${errorMessage(error)}`);
    return { projectKey, ran: false, created: 0, skipped: 'error', errors: trimErrors(errors) };
  }
  if (!leaseAcquired) {
    return { projectKey, ran: false, created: 0, skipped: 'lease_held', errors: trimErrors(errors) };
  }

  try {
    let creation: CreationResult;
    try {
      creation = await topUpDecoys(deps, setup, setup.wiring, maxNew, 0);
    } catch (error) {
      logger?.error('Worker top-up failed', { projectKey, error: errorMessage(error) });
      creation = { created: 0, ...EMPTY_COUNTS, notes: [], errors: [`Decoy top-up failed: ${errorMessage(error)}`] };
    }
    errors.push(...creation.errors);
    const finalErrors = trimErrors(errors);
    const nowIso = isoNow(clock);
    const status: WorkerStatus = {
      version: 1,
      projectKey,
      lastRunAt: nowIso,
      lastRunBy: runBy,
      runId: options.runId,
      openRequests: creation.openRequests,
      pendingDecoys: creation.pendingDecoys,
      targetDecoys: creation.targetDecoys,
      created: creation.created,
      reconciled,
      errors: finalErrors,
      notes: creation.notes,
      summary:
        creation.created > 0
          ? `Planted ${creation.created} decoy${creation.created === 1 ? '' : 's'}${
              reconciled > 0 ? ` and reconciled ${reconciled} reveal${reconciled === 1 ? '' : 's'}` : ''
            }.`
          : `No new decoys planted${reconciled > 0 ? `; reconciled ${reconciled} reveal${reconciled === 1 ? '' : 's'}` : ''}.`,
    };
    await saveWorkerStatus(store, projectKey, status, logger);
    return { projectKey, ran: true, created: creation.created, status, errors: finalErrors };
  } finally {
    await releaseProjectLease(store, projectKey, owner);
  }
}

/** Scheduled trigger entry point. Never throws. */
export async function runWorker(deps: WorkerDeps, options: WorkerOptions = {}): Promise<WorkerRunResult> {
  const { store, logger } = deps;
  const runId = deps.ids.next('run');
  const results: WorkerProjectResult[] = [];

  let setups: Array<{ key: string; value: SetupConfig }> = [];
  try {
    setups = await store.list<SetupConfig>(KEY.setupPrefix());
  } catch (error) {
    logger?.error('Worker could not list setups', { error: errorMessage(error) });
    return { runId, results: [] };
  }

  const wanted = options.projectKeys?.map((key) => key.toUpperCase());
  for (const entry of setups) {
    const setup = entry.value;
    if (!setup || setup.version !== 1 || !setup.projectKey) continue;
    if (wanted && !wanted.includes(setup.projectKey.toUpperCase())) continue;
    try {
      const result = await runWorkerProject(deps, setup, {
        ...options,
        runId,
        runBy: options.runBy ?? 'worker',
      });
      results.push(result);
    } catch (error) {
      logger?.error('Worker failed for project', { projectKey: setup.projectKey, error: errorMessage(error) });
      results.push({
        projectKey: setup.projectKey,
        ran: false,
        created: 0,
        skipped: 'error',
        errors: [errorMessage(error)],
      });
    }
  }
  return { runId, results };
}
