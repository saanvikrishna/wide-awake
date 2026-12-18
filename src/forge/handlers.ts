/** Forge runtime handlers: workflow validator, issue-updated trigger and scheduled worker. */

import { handleIssueUpdate, reconcileProject } from '../core/reveal';
import type { IdGenerator, Logger, Random } from '../core/store';
import { systemClock } from '../core/store';
import { handleValidator, type ValidatorResult } from '../core/validator';
import { runWorker as runWorkerCore } from '../core/worker';
import { runPersonalDataReport } from '../core/privacy';
import { privacy } from '@forge/api';
import { ForgeJiraGateway } from './jira';
import { ForgeKvStore } from './kv';

const runtimeLogger: Logger = {
  info(message, data) {
    console.log(JSON.stringify({ level: 'info', message, ...(data ?? {}) }));
  },
  warn(message, data) {
    console.warn(JSON.stringify({ level: 'warn', message, ...(data ?? {}) }));
  },
  error(message, data) {
    console.error(JSON.stringify({ level: 'error', message, ...(data ?? {}) }));
  },
};

let sequence = 0;
const runtimeIds: IdGenerator = {
  next(prefix = 'id') {
    sequence = (sequence + 1) % 1_000_000;
    return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  },
};

const runtimeRandom: Random = { next: () => Math.random() };

/** Workflow validator function. Always resolves, always fails open for real requests. */
export async function validatorHandler(event: unknown): Promise<ValidatorResult> {
  return handleValidator(event, {
    store: new ForgeKvStore(),
    clock: systemClock,
    logger: runtimeLogger,
  });
}

/** avi:jira:updated:issue trigger. Catches rejections and detects escapes. */
export async function onIssueUpdatedHandler(event: unknown): Promise<void> {
  try {
    await handleIssueUpdate(event, {
      store: new ForgeKvStore(),
      jira: new ForgeJiraGateway(),
      clock: systemClock,
      ids: runtimeIds,
      logger: runtimeLogger,
    });
  } catch (error) {
    runtimeLogger.error('Issue-updated trigger failed', { error: String(error) });
  }
}

/** Scheduled worker (every five minutes). Repairs reveals first, then tops up decoys. */
export async function workerHandler(): Promise<void> {
  try {
    const result = await runWorkerCore({
      store: new ForgeKvStore(),
      jira: new ForgeJiraGateway(),
      clock: systemClock,
      ids: runtimeIds,
      random: runtimeRandom,
      logger: runtimeLogger,
    });
    runtimeLogger.info('Worker run finished', {
      runId: result.runId,
      projects: result.results.map((project) => ({
        projectKey: project.projectKey,
        ran: project.ran,
        created: project.created,
        skipped: project.skipped,
        errors: project.errors.length,
      })),
    });
  } catch (error) {
    runtimeLogger.error('Worker run failed', { error: String(error) });
  }
}

/**
 * Weekly personal data report. Atlassian requires apps that store account IDs to report them
 * and to erase the data of closed accounts.
 */
export async function privacyReportHandler(): Promise<void> {
  try {
    await runPersonalDataReport({
      store: new ForgeKvStore(),
      clock: systemClock,
      report: (accounts) => privacy.reportPersonalData(accounts),
      logger: runtimeLogger,
    });
  } catch (error) {
    runtimeLogger.error('Personal data report failed', { error: String(error) });
  }
}

export { reconcileProject };
