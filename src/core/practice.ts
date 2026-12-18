/** Creates the 8-item fictional practice queue with exactly one hidden amount-mismatch decoy. */

import { plainToAdf } from './adf';
import { buildBlockMessage } from './decoy-rules';
import { errorMessage, WideAwakeError } from './errors';
import type { JiraGateway, JiraIssue } from './jira';
import { KEY } from './keys';
import { formatMoney, roundMoney } from './money';
import {
  PRACTICE_BATCH_SIZE,
  PRACTICE_ITEMS,
  practiceDescription,
  practiceSummary,
} from './practice-data';
import type { Clock, KvStore, Logger, Random } from './store';
import { isoNow } from './store';
import {
  DECOY_VERSION,
  emptySideEffects,
  FICTIONAL_LABEL,
  PRACTICE_LABEL,
  type DecoyRecord,
  type PracticeBatch,
  type PracticeItemData,
  type SetupConfig,
  type WorkflowSnapshot,
} from './types';

export interface PracticeDeps {
  store: KvStore;
  jira: JiraGateway;
  clock: Clock;
  random: Random;
  logger?: Logger;
}

export interface PracticeQueueResult {
  createdCount: number;
  /** Issued keys in creation order. Deliberately does not say which one is the decoy. */
  issueKeys: string[];
  rollbackWarnings?: string[];
}

export function workflowSnapshotFromSetup(setup: SetupConfig): WorkflowSnapshot {
  const wiring = setup.wiring;
  if (!wiring?.ok || !wiring.approve || !wiring.reject) {
    throw new WideAwakeError('NOT_READY', 'Run the block test before creating decoys.');
  }
  return {
    ...(wiring.openStatus?.name ? { openStatusName: wiring.openStatus.name } : {}),
    approveStatusName: wiring.approve.toStatus.name,
    rejectStatusName: wiring.reject.toStatus.name,
    approveTransitionName: wiring.approve.name,
    rejectTransitionName: wiring.reject.name,
    reopenTransitionName: setup.reopenTransitionName,
  };
}

export function buildPracticeFields(
  item: PracticeItemData,
  setup: SetupConfig,
  reporterAccountId: string,
  amountOverride?: number,
  includeReporter = true,
): Record<string, unknown> {
  const amount = amountOverride ?? item.amount;
  const fields: Record<string, unknown> = {
    project: { key: setup.projectKey },
    summary: practiceSummary(item),
    description: plainToAdf(practiceDescription(item)),
    labels: [PRACTICE_LABEL, FICTIONAL_LABEL],
    ...(includeReporter && reporterAccountId ? { reporter: { accountId: reporterAccountId } } : {}),
    [setup.amountFieldId]: amount,
  };
  if (setup.supplierFieldId) fields[setup.supplierFieldId] = item.supplier;
  if (setup.invoiceFieldId) fields[setup.invoiceFieldId] = item.invoice;
  if (setup.startDateFieldId) fields[setup.startDateFieldId] = item.startDate;
  if (setup.endDateFieldId) fields[setup.endDateFieldId] = item.endDate;
  return fields;
}

async function deleteQuietly(jira: JiraGateway, issueKey: string, warnings: string[]): Promise<void> {
  try {
    await jira.deleteIssue(issueKey);
  } catch (error) {
    warnings.push(`Could not delete ${issueKey} during rollback: ${errorMessage(error)}`);
  }
}

interface PracticeLock {
  owner: string;
  expiresAt: number;
}

const PRACTICE_LOCK_MS = 120_000;

async function acquirePracticeLock(
  store: KvStore,
  projectKey: string,
  accountId: string,
  nowMs: number,
): Promise<{ acquired: boolean; owner: string }> {
  const owner = `practice-${nowMs}-${Math.floor(Math.random() * 1_000_000_000)}`;
  const key = KEY.practiceLock(projectKey, accountId);
  const value: PracticeLock = { owner, expiresAt: nowMs + PRACTICE_LOCK_MS };
  const options = { ttlSeconds: Math.ceil(PRACTICE_LOCK_MS / 1000) + 30 };
  if (await store.setIfAbsent(key, value, options)) return { acquired: true, owner };
  const existing = await store.get<PracticeLock>(key);
  const expired = !existing || typeof existing.expiresAt !== 'number' || existing.expiresAt <= nowMs;
  if (!expired) return { acquired: false, owner };
  try {
    await store.delete(key);
  } catch {
    return { acquired: false, owner };
  }
  return { acquired: await store.setIfAbsent(key, value, options), owner };
}

async function releasePracticeLock(store: KvStore, projectKey: string, accountId: string, owner: string): Promise<void> {
  const key = KEY.practiceLock(projectKey, accountId);
  try {
    const current = await store.get<PracticeLock>(key);
    if (current?.owner === owner) await store.delete(key);
  } catch {
    // Logical expiry releases a missed lock.
  }
}

/** Throws WideAwakeError with a clear message if creation fails; created issues are rolled back. */
export async function createPracticeQueue(
  deps: PracticeDeps,
  setup: SetupConfig,
  actorAccountId: string,
): Promise<PracticeQueueResult> {
  const { store, jira, clock, random } = deps;
  const projectKey = setup.projectKey;
  const workflow = workflowSnapshotFromSetup(setup);

  const lock = await acquirePracticeLock(store, projectKey, actorAccountId, clock.now());
  if (!lock.acquired) {
    throw new WideAwakeError(
      'PRACTICE_IN_PROGRESS',
      'A practice queue is already being created. Wait a moment and refresh.',
    );
  }

  try {
    // One active practice queue per person: their own unrevealed practice decoy means a queue is in progress.
    const existing = await store.list<DecoyRecord>(KEY.decoyPrefix(projectKey));
    const activePracticeDecoy = existing.some(
      (entry) =>
        entry.value &&
        entry.value.practice === true &&
        entry.value.isProbe !== true &&
        entry.value.status === 'pending' &&
        entry.value.practiceOwner === actorAccountId,
    );
    if (activePracticeDecoy) {
      throw new WideAwakeError(
        'PRACTICE_IN_PROGRESS',
        'A practice queue is already in progress. Approve or reject the remaining items (including its hidden decoy) before creating another.',
      );
    }

    const rawPick = Math.floor(random.next() * PRACTICE_BATCH_SIZE);
    const decoyIndex = Math.min(PRACTICE_BATCH_SIZE - 1, Math.max(0, rawPick));
    const reporter = setup.intakeAccountId || actorAccountId;
    const created: string[] = [];
    const warnings: string[] = [];
    let decoyKey: string | null = null;
    let includeReporter = Boolean(reporter);

    try {
      for (let index = 0; index < PRACTICE_ITEMS.length; index += 1) {
        const item = PRACTICE_ITEMS[index]!;
        const isDecoy = index === decoyIndex;
        const amount = isDecoy ? roundMoney(item.amount * 10) : item.amount;
        let issue: JiraIssue;
        try {
          issue = await jira.createIssue(buildPracticeFields(item, setup, reporter, amount, includeReporter));
        } catch (error) {
          // If Jira rejects the reporter override, create every practice item the same way without it.
          const canRetryWithoutReporter =
            includeReporter && error instanceof Error && /reporter|assignable/i.test(error.message);
          if (!canRetryWithoutReporter) {
            throw new WideAwakeError(
              'PRACTICE_CREATE_FAILED',
              `Could not create practice request ${index + 1} of ${PRACTICE_ITEMS.length}: ${errorMessage(error)}`,
            );
          }
          includeReporter = false;
          try {
            issue = await jira.createIssue(buildPracticeFields(item, setup, reporter, amount, false));
          } catch (retryError) {
            throw new WideAwakeError(
              'PRACTICE_CREATE_FAILED',
              `Could not create practice request ${index + 1} of ${PRACTICE_ITEMS.length}: ${errorMessage(retryError)}`,
            );
          }
        }
        created.push(issue.key);

        if (isDecoy) {
          const text = formatMoney(item.amount, item.currency);
          const shown = formatMoney(amount, item.currency);
          const explanation = `The text says ${text} but the amount says ${shown}.`;
          const record: DecoyRecord = {
            version: DECOY_VERSION,
            issueKey: issue.key,
            issueId: issue.id,
            projectKey,
            createdAt: isoNow(clock),
            createdBy: 'practice',
            practice: true,
            practiceOwner: actorAccountId,
            rule: 'amount_mismatch',
            explanation,
            blockMessage: buildBlockMessage(explanation),
            workflow,
            status: 'pending',
            sideEffects: emptySideEffects(),
          };
          try {
            await store.set(KEY.decoy(projectKey, issue.key), record);
            decoyKey = issue.key;
          } catch (error) {
            throw new WideAwakeError(
              'PRACTICE_STORE_FAILED',
              `The practice decoy could not be recorded safely, so the queue was rolled back: ${errorMessage(error)}`,
            );
          }
        }
      }
      const batch: PracticeBatch = {
        version: 1,
        projectKey,
        owner: actorAccountId,
        issueKeys: created,
        createdAt: isoNow(clock),
      };
      try {
        await store.set(KEY.practiceBatch(projectKey, actorAccountId), batch);
      } catch (error) {
        throw new WideAwakeError(
          'PRACTICE_STORE_FAILED',
          `The practice queue could not be saved for you, so it was rolled back: ${errorMessage(error)}`,
        );
      }
      return {
        createdCount: created.length,
        issueKeys: created,
        ...(warnings.length ? { rollbackWarnings: warnings } : {}),
      };
    } catch (error) {
      // Delete every created issue (and the hidden record if it exists) so a failed batch leaves nothing behind.
      for (const key of created) await deleteQuietly(jira, key, warnings);
      if (decoyKey) {
        try {
          await store.delete(KEY.decoy(projectKey, decoyKey));
        } catch {
          // The decoy issue was deleted; a stale record is cleaned up by the reconciler.
        }
      }
      if (error instanceof WideAwakeError) {
        if (warnings.length > 0) {
          throw new WideAwakeError(
            error.code,
            `${error.message} Rollback warnings: ${warnings.join('; ')}`,
            error.status,
          );
        }
        throw error;
      }
      throw new WideAwakeError('PRACTICE_CREATE_FAILED', `Could not create the practice queue: ${errorMessage(error)}`);
    }
  } finally {
    await releasePracticeLock(store, projectKey, actorAccountId, lock.owner);
  }
}
