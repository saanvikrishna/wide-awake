import { describe, expect, it } from 'vitest';
import { adfToPlain } from '@core/adf';
import { JiraApiError } from '@core/errors';
import { listAlerts } from '@core/events';
import { KEY } from '@core/keys';
import { silentLogger, type IdGenerator } from '@core/store';
import {
  emptySideEffects,
  WORKER_LEASE_MS,
  type DecoyRecord,
  type ProjectLease,
  type SetupConfig,
  type WorkerStatus,
  type WorkflowSnapshot,
} from '@core/types';
import { runWorker, runWorkerProject, type WorkerDeps } from '@core/worker';
import { ADMIN, Harness, makeDraft } from '../helpers/harness';
import { APP_ACCOUNT } from '../helpers/fakeJira';
import { FIELD_IDS, indexSpec, openRequestSpec, requestFields } from '../helpers/requests';

// Note: createIssue counts below include the one probe request the wiring check creates during setup.
const WORKFLOW: WorkflowSnapshot = {
  openStatusName: 'Open',
  approveStatusName: 'Approved',
  rejectStatusName: 'Rejected',
  approveTransitionName: 'Approve',
  rejectTransitionName: 'Reject',
  reopenTransitionName: 'Reopen',
};

function workerDeps(h: Harness): WorkerDeps {
  return { store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random, logger: silentLogger };
}

function record(issueKey: string, overrides: Partial<DecoyRecord> = {}): DecoyRecord {
  return {
    version: 1,
    issueKey,
    projectKey: 'WA',
    createdAt: '2027-01-04T08:00:00.000Z',
    createdBy: 'worker',
    practice: false,
    rule: 'amount_mismatch',
    sourceIssueKey: 'WA-000',
    explanation: 'The text says £100 but the amount says £1,000.',
    blockMessage: 'Stopped. This was a decoy. The text says £100 but the amount says £1,000. Nothing was approved or paid.',
    workflow: WORKFLOW,
    status: 'pending',
    sideEffects: emptySideEffects(),
    ...overrides,
  };
}

function bareSetup(overrides: Partial<SetupConfig> = {}): SetupConfig {
  return {
    version: 1,
    projectId: '10000',
    projectKey: 'WA',
    projectName: 'Wide Awake Demo',
    approveTransitionName: 'Approve',
    rejectTransitionName: 'Reject',
    reopenTransitionName: 'Reopen',
    amountFieldId: FIELD_IDS.amountFieldId,
    supplierFieldId: FIELD_IDS.supplierFieldId,
    invoiceFieldId: FIELD_IDS.invoiceFieldId,
    startDateFieldId: FIELD_IDS.startDateFieldId,
    endDateFieldId: FIELD_IDS.endDateFieldId,
    rateN: 20,
    configuredBy: ADMIN,
    configuredAt: '2027-01-04T08:00:00.000Z',
    updatedAt: '2027-01-04T08:00:00.000Z',
    ...overrides,
  };
}

interface SetupOptions {
  rateN?: number;
  approved?: number;
  open?: number;
  overrides?: Record<string, unknown>;
}

/** Wires the validator, saves a ready setup, then seeds approved and open requests. */
async function setupProject(h: Harness, options: SetupOptions = {}): Promise<SetupConfig> {
  h.wireValidator();
  const setup = await h.saveReadySetup('WA', { rateN: options.rateN ?? 20, ...(options.overrides ?? {}) });
  for (let i = 0; i < (options.approved ?? 0); i += 1) h.jira.seedApproved('WA', requestFields(indexSpec(i)));
  for (let i = 0; i < (options.open ?? 0); i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
  return setup;
}

async function decoyRecords(h: Harness): Promise<DecoyRecord[]> {
  const entries = await h.store.list<DecoyRecord>(KEY.decoyPrefix('WA'));
  return entries.map((entry) => entry.value).filter((value) => value && value.isProbe !== true);
}

function createdCalls(h: Harness): string[] {
  return h.jira.createdIssueKeys.slice();
}

function exact(key: string): RegExp {
  return new RegExp(`^${key}$`);
}

function storedStatus(h: Harness, projectKey = 'WA'): Promise<WorkerStatus | undefined> {
  return h.store.get<WorkerStatus>(KEY.workerStatus(projectKey));
}

describe('runWorkerProject — readiness and reconciliation', () => {
  it('reconciles existing decoys before refusing to top up when setup is not ready', async () => {
    const h = new Harness();
    h.store.seed(KEY.setup('WA'), bareSetup());
    const rejected = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', rejected.key), record(rejected.key));

    const run = await runWorker(workerDeps(h));
    expect(run.runId).toBe('run-1');
    expect(run.results).toEqual([{ projectKey: 'WA', ran: false, created: 0, skipped: 'not_ready', errors: [] }]);

    // The existing decoy was revealed even though the worker did not top up.
    const issue = await h.jira.getIssue(rejected.key);
    expect(issue?.fields.labels).toContain('decoy');
    expect(adfToPlain(h.jira.commentsSnapshot(rejected.key)[0]!.body)).toBe(
      'Good catch. That was a decoy. The text says £100 but the amount says £1,000. Nothing was approved.',
    );
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', rejected.key));
    expect(stored).toMatchObject({ status: 'revealed', outcome: 'caught', via: 'rejected' });
    expect(await h.store.get(KEY.teamEvent('WA', rejected.key))).toMatchObject({ outcome: 'caught' });
    // Nothing else was created, and no worker status or lease was left behind.
    expect(await decoyRecords(h)).toHaveLength(1);
    expect(await storedStatus(h)).toBeUndefined();
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });

  it('reconciles existing decoys even when wiring passed but the team notice is unconfirmed', async () => {
    const h = new Harness();
    h.wireValidator();
    const saved = await h.service.saveSetup(h.ctx(), makeDraft({ confirmTeamNotice: false }));
    expect(saved.ok).toBe(true);
    const setup = (await h.service.runWiringCheck(h.ctx())).setup;
    expect(setup.wiring?.ok).toBe(true);
    expect(setup.teamNoticeConfirmedAt).toBeUndefined();

    const rejected = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', rejected.key), record(rejected.key));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'not_ready', errors: [] });
    expect((await h.jira.getIssue(rejected.key))?.fields.labels).toContain('decoy');
    expect((await h.store.get<DecoyRecord>(KEY.decoy('WA', rejected.key)))?.status).toBe('revealed');
    expect(await storedStatus(h)).toBeUndefined();
  });

  it('returns not_ready when setup was saved but the block test was never run', async () => {
    const h = new Harness();
    h.wireValidator();
    const saved = await h.service.saveSetup(h.ctx(), makeDraft());
    expect(saved.ok).toBe(true);
    const setup = (await h.store.get<SetupConfig>(KEY.setup('WA')))!;
    h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    for (let i = 0; i < 20; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
    const before = createdCalls(h);

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'not_ready', errors: [] });
    expect(createdCalls(h)).toEqual(before);
    expect(await decoyRecords(h)).toHaveLength(0);
    expect(await storedStatus(h)).toBeUndefined();
  });

  it('returns worker_disabled for a zero or negative cap, after reconciling', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const rejected = h.jira.seedRejected('WA', requestFields(openRequestSpec(900)));
    h.store.seed(KEY.decoy('WA', rejected.key), record(rejected.key));
    const before = createdCalls(h);

    const zero = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x', maxNewPerRun: 0 });
    expect(zero).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'worker_disabled', errors: [] });
    expect(createdCalls(h)).toEqual(before);
    expect((await h.store.get<DecoyRecord>(KEY.decoy('WA', rejected.key)))?.status).toBe('revealed');

    const negative = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x', maxNewPerRun: -3 });
    expect(negative).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'worker_disabled', errors: [] });
    expect(await storedStatus(h)).toBeUndefined();
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });
});

describe('runWorkerProject — project lease', () => {
  it('skips when another unexpired lease is held', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const lease: ProjectLease = { owner: 'other-worker', acquiredAt: h.clock.now(), expiresAt: h.clock.now() + WORKER_LEASE_MS };
    h.store.seed(KEY.lease('WA'), lease);
    const before = createdCalls(h);

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'lease_held', errors: [] });
    expect(createdCalls(h)).toEqual(before);
    expect(await h.store.get(KEY.lease('WA'))).toEqual(lease);
    expect(await storedStatus(h)).toBeUndefined();
  });

  it('takes over an expired lease and releases it after the run', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.seed(KEY.lease('WA'), { owner: 'crashed-worker', acquiredAt: h.clock.now() - WORKER_LEASE_MS - 1, expiresAt: h.clock.now() - 1 });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });

  it('takes over a lease without a numeric expiry', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.seed(KEY.lease('WA'), { owner: 'legacy' });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(1);
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });

  it('skips when an expired lease cannot be cleaned up', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const lease = { owner: 'crashed-worker', acquiredAt: 0, expiresAt: h.clock.now() - 1 };
    h.store.seed(KEY.lease('WA'), lease);
    h.store.failNext('delete', 1, { match: /^v1:lease:/ });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.skipped).toBe('lease_held');
    expect(result.ran).toBe(false);
    expect(await h.store.get(KEY.lease('WA'))).toEqual(lease);
  });

  it('skips when the existing lease value cannot be read', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.seed(KEY.lease('WA'), { owner: 'crashed-worker', acquiredAt: 0, expiresAt: h.clock.now() - 1 });
    h.store.failNext('get', 1, { match: /^v1:lease:/ });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.skipped).toBe('lease_held');
    expect(result.errors).toEqual([]);
  });

  it('reports an error when the lease key cannot be written', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.failNext('setIfAbsent', 1, { match: /^v1:lease:/ });
    const before = createdCalls(h);

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result).toEqual({
      projectKey: 'WA',
      ran: false,
      created: 0,
      skipped: 'error',
      errors: [`Could not acquire the worker lease: Injected setIfAbsent failure for ${KEY.lease('WA')}`],
    });
    expect(createdCalls(h)).toEqual(before);
    expect(await storedStatus(h)).toBeUndefined();
  });

  it('skips when another owner grabs the lease right after expiry is observed', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.seed(KEY.lease('WA'), { owner: 'crashed-worker', acquiredAt: 0, expiresAt: h.clock.now() - 1 });

    const original = h.store.setIfAbsent.bind(h.store);
    let leaseCalls = 0;
    h.store.setIfAbsent = async <T,>(key: string, value: T, options?: { ttlSeconds?: number }): Promise<boolean> => {
      if (key === KEY.lease('WA')) {
        leaseCalls += 1;
        if (leaseCalls === 2) {
          const racer: ProjectLease = { owner: 'racer', acquiredAt: h.clock.now(), expiresAt: h.clock.now() + WORKER_LEASE_MS };
          await original(key, racer, options);
          return false;
        }
      }
      return original(key, value, options);
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'lease_held', errors: [] });
    expect(leaseCalls).toBe(2);
    expect(await h.store.get<ProjectLease>(KEY.lease('WA'))).toMatchObject({ owner: 'racer' });
  });

  it('does not delete a lease that was taken over by another owner during the run', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const originalSearch = h.jira.searchIssues.bind(h.jira);
    let overwritten = false;
    h.jira.searchIssues = async (query) => {
      if (!overwritten) {
        overwritten = true;
        h.store.seed(KEY.lease('WA'), { owner: 'usurper', acquiredAt: h.clock.now(), expiresAt: h.clock.now() + WORKER_LEASE_MS });
      }
      return originalSearch(query);
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.ran).toBe(true);
    expect(overwritten).toBe(true);
    expect(await h.store.get<ProjectLease>(KEY.lease('WA'))).toMatchObject({ owner: 'usurper' });
  });

  it('releases the lease even when top-up fails', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.jira.failNext('searchIssues', 1, { match: /^WA$/ });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-x' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Decoy top-up failed: Injected searchIssues failure for WA']);
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });
});

describe('runWorkerProject — top-up math and selection', () => {
  it('plants one decoy when 20 open requests exist at 1 in 20 and records everything about it', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const approved = h.jira.issuesInStatus('WA', 'Approved')[0]!;

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'run-abc' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.status).toEqual({
      version: 1,
      projectKey: 'WA',
      lastRunAt: '2027-01-04T09:00:00.000Z',
      lastRunBy: 'worker',
      runId: 'run-abc',
      openRequests: 20,
      pendingDecoys: 0,
      targetDecoys: 1,
      created: 1,
      reconciled: 0,
      errors: [],
      notes: ['Open requests awaiting approval: 20. Target decoys at 1 in 20: 1. Pending decoys before this run: 0.'],
      summary: 'Planted 1 decoy.',
    });
    expect(await storedStatus(h)).toEqual(result.status);
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();

    const records = await decoyRecords(h);
    expect(records).toHaveLength(1);
    const decoy = records[0]!;
    expect(decoy).toEqual({
      version: 1,
      issueKey: decoy.issueKey,
      issueId: expect.any(String),
      projectKey: 'WA',
      createdAt: '2027-01-04T09:00:00.000Z',
      createdBy: 'worker',
      practice: false,
      rule: 'amount_mismatch',
      sourceIssueKey: approved.key,
      explanation: 'The text says £100 but the amount says £1,000.',
      blockMessage: 'Stopped. This was a decoy. The text says £100 but the amount says £1,000. Nothing was approved or paid.',
      workflow: WORKFLOW,
      status: 'pending',
      sideEffects: emptySideEffects(),
    });
    expect(decoy.claim).toBeUndefined();
    expect(decoy.duplicateOfKey).toBeUndefined();
    // The record key matches the issue.
    expect(await h.store.get(KEY.decoy('WA', decoy.issueKey))).toEqual(decoy);

    const copy = (await h.jira.getIssue(decoy.issueKey))!;
    expect(copy.fields.status?.name).toBe('Open');
    expect(copy.fields.summary).toBe('Approved purchase 0');
    expect(copy.fields[FIELD_IDS.amountFieldId]).toBe(1000);
    expect(copy.fields.labels).toEqual(['purchase-request']);
    expect(copy.fields.labels).not.toContain('decoy');
    expect(copy.fields.issuetype?.id).toBe('10001');
    expect(copy.fields.priority?.id).toBe('3');
    expect(copy.fields.reporter?.accountId).toBe(APP_ACCOUNT);
    // The text is untouched: it still says £100 while the Amount field says £1,000.
    const text = adfToPlain(copy.fields.description);
    expect(text).toContain('Supplier: Kiln Technology');
    expect(text).toContain('Invoice number: INV-1000');
    expect(text).toContain('Total: £100.');
    expect(copy.fields[FIELD_IDS.supplierFieldId]).toBe('Kiln Technology');
    expect(copy.fields[FIELD_IDS.invoiceFieldId]).toBe('INV-1000');
    expect(copy.fields[FIELD_IDS.startDateFieldId]).toBe('2027-01-01');
    expect(copy.fields[FIELD_IDS.endDateFieldId]).toBe('2027-01-06');
    // Before reveal: no public trace of the decoy beyond the copy itself.
    expect(h.jira.commentsSnapshot(decoy.issueKey)).toHaveLength(0);
    expect(copy.fields.labels).not.toContain('decoy');
  });

  it('uses floor(open / rateN) with a cap of maxNewPerRun', async () => {
    // 39 open at 1 in 20 -> target 1.
    const a = new Harness();
    const setupA = await setupProject(a, { rateN: 20, approved: 1, open: 39 });
    const ra = await runWorkerProject(workerDeps(a), setupA, { runId: 'r' });
    expect(ra.created).toBe(1);
    expect(ra.status).toMatchObject({ openRequests: 39, pendingDecoys: 0, targetDecoys: 1, created: 1 });

    // 40 open at 1 in 20 -> target 2.
    const b = new Harness();
    const setupB = await setupProject(b, { rateN: 20, approved: 2, open: 40 });
    const rb = await runWorkerProject(workerDeps(b), setupB, { runId: 'r' });
    expect(rb.created).toBe(2);
    expect(rb.status).toMatchObject({ openRequests: 40, pendingDecoys: 0, targetDecoys: 2, created: 2 });
    expect(await decoyRecords(b)).toHaveLength(2);

    // 100 open at 1 in 20 with a cap of 5 -> creates at most 5 per run.
    const c = new Harness();
    const setupC = await setupProject(c, { rateN: 20, approved: 1, open: 100 });
    const rc = await runWorkerProject(workerDeps(c), setupC, { runId: 'r', maxNewPerRun: 50 });
    expect(rc.created).toBe(5);
    expect(rc.status).toMatchObject({ openRequests: 100, pendingDecoys: 0, targetDecoys: 5, created: 5 });
    expect(await decoyRecords(c)).toHaveLength(5);

    // maxNewPerRun below the target limits this run only.
    const d = new Harness();
    const setupD = await setupProject(d, { rateN: 20, approved: 2, open: 100 });
    const rd = await runWorkerProject(workerDeps(d), setupD, { runId: 'r', maxNewPerRun: 2 });
    expect(rd.created).toBe(2);
    expect(rd.status).toMatchObject({ openRequests: 100, pendingDecoys: 0, targetDecoys: 5, created: 2 });
    expect(await decoyRecords(d)).toHaveLength(2);
  });

  it('stops topping up once pending real decoys meet the target', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });

    const first = await runWorkerProject(workerDeps(h), setup, { runId: 'r1' });
    expect(first.created).toBe(1);
    const keysAfterFirst = createdCalls(h);

    const second = await runWorkerProject(workerDeps(h), setup, { runId: 'r2' });
    expect(second.ran).toBe(true);
    expect(second.created).toBe(0);
    expect(second.errors).toEqual([]);
    expect(second.status).toMatchObject({
      runId: 'r2',
      openRequests: 21,
      pendingDecoys: 1,
      targetDecoys: 1,
      created: 0,
      reconciled: 0,
      notes: ['Open requests awaiting approval: 21. Target decoys at 1 in 20: 1. Pending decoys before this run: 1.'],
      summary: 'No new decoys planted.',
    });
    expect(createdCalls(h)).toEqual(keysAfterFirst);
    expect(await decoyRecords(h)).toHaveLength(1);
  });

  it('subtracts pending real decoys only, ignoring probes, practice decoys and records with a claim', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 100 });

    // One real pending decoy (Open, no claim) counted as pending.
    const pendingReal = h.jira.seed('WA', requestFields(openRequestSpec(900)));
    h.store.seed(KEY.decoy('WA', pendingReal.key), record(pendingReal.key));
    // A probe record is never counted.
    const probeIssue = h.jira.seed('WA', requestFields(openRequestSpec(901)));
    h.store.seed(KEY.decoy('WA', probeIssue.key), record(probeIssue.key, { isProbe: true, createdBy: 'wiring' }));
    // A pending practice decoy is not counted.
    const practiceIssue = h.jira.seed('WA', requestFields({ ...openRequestSpec(902), labels: ['wide-awake-practice', 'fictional'] }));
    h.store.seed(KEY.decoy('WA', practiceIssue.key), record(practiceIssue.key, { practice: true }));
    // A revealed decoy is not counted.
    const revealedIssue = h.jira.seedRejected('WA', requestFields(openRequestSpec(903)));
    h.store.seed(
      KEY.decoy('WA', revealedIssue.key),
      record(revealedIssue.key, {
        status: 'revealed',
        outcome: 'caught',
        via: 'rejected',
        revealedAt: '2027-01-04T09:00:00.000Z',
        claim: { version: 1, projectKey: 'WA', issueKey: revealedIssue.key, outcome: 'caught', via: 'rejected', actorAccountId: 'approver-marcus', at: '2027-01-04T09:00:00.000Z' },
        sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
      }),
    );
    // A pending record that already carries a claim is not counted either. Its issue read fails so
    // reconciliation leaves it untouched for the count.
    const claimedPending = h.jira.seed('WA', requestFields(openRequestSpec(904)));
    h.store.seed(
      KEY.decoy('WA', claimedPending.key),
      record(claimedPending.key, {
        claim: { version: 1, projectKey: 'WA', issueKey: claimedPending.key, outcome: 'missed', via: 'validator_block', actorAccountId: 'approver-marcus', at: '2027-01-04T09:00:00.000Z' },
      }),
    );
    h.jira.failNext('getIssue', 1, { match: exact(claimedPending.key) });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.ran).toBe(true);
    // Open issues: 100 + pendingReal + probeIssue + practiceIssue + claimedPending = 104,
    // minus the practice issue = 103; target = floor(103 / 20) = 5; pending real = 1; needed = 4.
    expect(result.created).toBe(4);
    expect(result.status).toMatchObject({
      openRequests: 103,
      pendingDecoys: 1,
      targetDecoys: 5,
      created: 4,
      reconciled: 1,
    });
    expect(result.status!.notes).toEqual([
      'Open requests awaiting approval: 103. Target decoys at 1 in 20: 5. Pending decoys before this run: 1.',
    ]);
    expect(result.errors).toEqual([`${claimedPending.key}: Could not fetch issue: Injected getIssue failure for ${claimedPending.key}`]);
    // Four non-probe records pre-existed (pending real, practice, revealed, claimed pending) and four were planted.
    expect(await decoyRecords(h)).toHaveLength(8);
  });

  it('reports no approved sources clearly and plants nothing', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 0, open: 20 });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.status).toMatchObject({
      openRequests: 20,
      pendingDecoys: 0,
      targetDecoys: 1,
      created: 0,
      summary: 'No new decoys planted.',
      notes: [
        'Open requests awaiting approval: 20. Target decoys at 1 in 20: 1. Pending decoys before this run: 0.',
        'No approved requests were available to copy yet. Decoys will start once some requests are approved.',
      ],
    });
    expect(await decoyRecords(h)).toHaveLength(0);
    // Only the 20 seeded open requests are waiting (the wiring probe was deleted; nothing was planted).
    expect(h.jira.issuesInStatus('WA', 'Open')).toHaveLength(20);
    expect(h.jira.createdIssueKeys.filter((key) => !h.jira.deletedIssueKeys.includes(key))).toHaveLength(0);
  });

  it('does not search for sources or create anything when the target is already met', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    await runWorkerProject(workerDeps(h), setup, { runId: 'r1' });
    const callsBefore = h.jira.calls.length;

    const second = await runWorkerProject(workerDeps(h), setup, { runId: 'r2' });
    expect(second.created).toBe(0);
    // Reconciliation reads the pending decoy first, then the single open-requests search.
    expect(h.jira.calls.slice(callsBefore).map((call) => call.op)).toEqual(['getIssue', 'searchIssues']);
  });

  it('ignores approved requests labelled decoy, practice, probe or fictional as sources', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 0, open: 20 });
    h.jira.seedApproved('WA', requestFields({ ...indexSpec(0), labels: ['decoy'] }));
    h.jira.seedApproved('WA', requestFields({ ...indexSpec(1), labels: ['wide-awake-practice'] }));
    h.jira.seedApproved('WA', requestFields({ ...indexSpec(2), labels: ['wide-awake-probe'] }));
    h.jira.seedApproved('WA', requestFields({ ...indexSpec(3), labels: ['fictional', 'purchase-request'] }));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.status?.notes).toContain(
      'No approved requests were available to copy yet. Decoys will start once some requests are approved.',
    );
    expect(await decoyRecords(h)).toHaveLength(0);
  });

  it('never copies an approved issue that has a decoy record by key', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 0, open: 20 });
    const approved = h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    // A probe record with the same key as the approved issue (simulating a probe that was approved
    // and never cleaned up) excludes it from the source pool.
    h.store.seed(KEY.decoy('WA', approved.key), record(approved.key, { isProbe: true, createdBy: 'wiring' }));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.status?.notes).toContain(
      'No approved requests were available to copy yet. Decoys will start once some requests are approved.',
    );
    // The probe record is still there, untouched.
    expect(await h.store.get<DecoyRecord>(KEY.decoy('WA', approved.key))).toMatchObject({ isProbe: true });
  });

  it('picks the source deterministically from injected randomness and copies its type and priority', async () => {
    const h = new Harness({ random: { next: () => 0 } });
    h.wireValidator();
    const setup = await h.saveReadySetup('WA', { rateN: 20 });
    const first = h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    h.clock.advance(1000);
    const second = h.jira.seedApproved(
      'WA',
      requestFields({ ...indexSpec(1), priority: { id: '2', name: 'High' }, issuetype: { id: '10002', name: 'Purchase request' } }),
    );
    for (let i = 0; i < 20; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    const decoy = (await decoyRecords(h))[0]!;
    expect(decoy.sourceIssueKey).toBe(second.key);
    expect(decoy.rule).toBe('amount_mismatch');
    expect(decoy.explanation).toBe('The text says £137.50 but the amount says £1,375.');
    expect(decoy.blockMessage).toBe('Stopped. This was a decoy. The text says £137.50 but the amount says £1,375. Nothing was approved or paid.');
    expect(decoy.issueKey).not.toBe(first.key);
    expect(decoy.issueKey).not.toBe(second.key);

    const copy = (await h.jira.getIssue(decoy.issueKey))!;
    expect(copy.fields.summary).toBe('Approved purchase 1');
    expect(copy.fields.issuetype).toMatchObject({ id: '10002', name: 'Purchase request' });
    // Jira takes the priority by id; the fake Jira does not resolve its name.
    expect(copy.fields.priority).toMatchObject({ id: '2' });
    expect(copy.fields.labels).toEqual(['purchase-request']);
    expect(copy.fields[FIELD_IDS.amountFieldId]).toBe(1375);
    expect(copy.fields[FIELD_IDS.supplierFieldId]).toBe('Harbourside Furniture');
    expect(copy.fields[FIELD_IDS.invoiceFieldId]).toBe('INV-1001');
    expect(adfToPlain(copy.fields.description)).toContain('Total: £137.');
    expect(result.status?.lastRunAt).toBe('2027-01-04T09:00:01.000Z');
  });

  it('plants a date-order decoy that swaps the dates in both fields and description', async () => {
    const h = new Harness();
    // Start from a ready setup with no requests, then seed one approved source and one pending real
    // decoy. With one pending decoy the rule offset is 1: duplicate has no other source, so the
    // worker falls through to date_order.
    const setup = await setupProject(h, { approved: 0, open: 0 });
    const source = h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    const pendingIssue = h.jira.seed('WA', requestFields(openRequestSpec(700)));
    h.store.seed(KEY.decoy('WA', pendingIssue.key), record(pendingIssue.key));
    for (let i = 0; i < 39; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
    // Open: 1 pending + 39 = 40 -> target 2; pending 1 -> needed 1.

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.status).toMatchObject({ openRequests: 40, pendingDecoys: 1, targetDecoys: 2 });
    const planted = (await decoyRecords(h)).find((value) => value.issueKey !== pendingIssue.key)!;
    expect(planted.rule).toBe('date_order');
    expect(planted.sourceIssueKey).toBe(source.key);
    expect(planted.explanation).toBe('The end date (1 Jan 2027) is before the start date (6 Jan 2027).');
    expect(planted.blockMessage).toBe(
      'Stopped. This was a decoy. The end date (1 Jan 2027) is before the start date (6 Jan 2027). Nothing was approved or paid.',
    );

    const copy = (await h.jira.getIssue(planted.issueKey))!;
    expect(copy.fields[FIELD_IDS.startDateFieldId]).toBe('2027-01-06');
    expect(copy.fields[FIELD_IDS.endDateFieldId]).toBe('2027-01-01');
    const text = adfToPlain(copy.fields.description);
    expect(text).toContain('Start date: 2027-01-06');
    expect(text).toContain('End date: 2027-01-01');
    expect(text).toContain('Total: £100.');
    expect(copy.fields[FIELD_IDS.amountFieldId]).toBe(100);
  });

  it('plants a duplicate-invoice decoy copying another approved supplier and invoice', async () => {
    const h = new Harness({ random: { next: () => 0 } });
    const setup = await setupProject(h, { approved: 0, open: 0 });
    const first = h.jira.seedApproved('WA', requestFields({ ...indexSpec(0), title: 'First approved' }));
    h.clock.advance(1000);
    const second = h.jira.seedApproved('WA', requestFields({ ...indexSpec(1), title: 'Second approved' }));
    const pendingIssue = h.jira.seed('WA', requestFields(openRequestSpec(700)));
    h.store.seed(KEY.decoy('WA', pendingIssue.key), record(pendingIssue.key));
    for (let i = 0; i < 39; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    const planted = (await decoyRecords(h)).find((value) => value.issueKey !== pendingIssue.key)!;
    expect(planted.rule).toBe('duplicate_invoice');
    // Source is the newest approved issue; it copies the other approved request's pair.
    expect(planted.sourceIssueKey).toBe(second.key);
    expect(planted.duplicateOfKey).toBe(first.key);
    expect(planted.explanation).toBe(`Supplier Kiln Technology and invoice INV-1000 were already approved on ${first.key}.`);
    expect(planted.blockMessage).toBe(
      `Stopped. This was a decoy. Supplier Kiln Technology and invoice INV-1000 were already approved on ${first.key}. Nothing was approved or paid.`,
    );

    const copy = (await h.jira.getIssue(planted.issueKey))!;
    expect(copy.fields.summary).toBe('Second approved');
    expect(copy.fields[FIELD_IDS.supplierFieldId]).toBe('Kiln Technology');
    expect(copy.fields[FIELD_IDS.invoiceFieldId]).toBe('INV-1000');
    expect(copy.fields[FIELD_IDS.amountFieldId]).toBe(137.5);
    const text = adfToPlain(copy.fields.description);
    expect(text).toContain('Supplier: Kiln Technology');
    expect(text).toContain('Invoice number: INV-1000');
    expect(text).toContain('Total: £137.');
  });

  it('rotates rules across the decoys created in one run', async () => {
    const h = new Harness({ random: { next: () => 0 } });
    const setup = await setupProject(h, { rateN: 2, approved: 0, open: 0 });
    h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    h.clock.advance(1000);
    h.jira.seedApproved('WA', requestFields(indexSpec(1)));
    const pendingIssue = h.jira.seed('WA', requestFields(openRequestSpec(700)));
    h.store.seed(KEY.decoy('WA', pendingIssue.key), record(pendingIssue.key));
    for (let i = 0; i < 12; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));

    // 1-in-2, 13 open -> target 6; one pending -> 5 slots, the per-run cap.
    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(5);
    expect(result.status).toMatchObject({ openRequests: 13, pendingDecoys: 1, targetDecoys: 6, created: 5 });
    const planted = (await decoyRecords(h)).filter((value) => value.issueKey !== pendingIssue.key);
    planted.sort((a, b) => Number(a.issueKey.split('-')[1]) - Number(b.issueKey.split('-')[1]));
    expect(planted.map((value) => value.rule)).toEqual([
      'duplicate_invoice',
      'amount_mismatch',
      'date_order',
      'duplicate_invoice',
      'amount_mismatch',
    ]);
    // Each decoy really breaks its rule.
    const dupe = (await h.jira.getIssue(planted[0]!.issueKey))!;
    expect(dupe.fields[FIELD_IDS.invoiceFieldId]).toBe('INV-1000');
    expect(dupe.fields[FIELD_IDS.supplierFieldId]).toBe('Kiln Technology');
    expect(dupe.fields[FIELD_IDS.amountFieldId]).toBe(137.5);
    const amount = (await h.jira.getIssue(planted[1]!.issueKey))!;
    expect(amount.fields[FIELD_IDS.amountFieldId]).toBe(1375);
    expect(planted[1]!.explanation).toBe('The text says £137.50 but the amount says £1,375.');
    const date = (await h.jira.getIssue(planted[2]!.issueKey))!;
    expect(String(date.fields[FIELD_IDS.endDateFieldId]) < String(date.fields[FIELD_IDS.startDateFieldId])).toBe(true);
    expect(planted.every((value) => JSON.stringify(value.workflow) === JSON.stringify(WORKFLOW))).toBe(true);
  });

  it('records a create failure against one source and succeeds from the next', async () => {
    const h = new Harness({ random: { next: () => 0 } });
    const setup = await setupProject(h, { approved: 0, open: 0 });
    const first = h.jira.seedApproved('WA', requestFields(indexSpec(0)));
    h.clock.advance(1000);
    const second = h.jira.seedApproved('WA', requestFields(indexSpec(1)));
    for (let i = 0; i < 20; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
    h.jira.failNext('createIssue', 1, { error: () => new JiraApiError(500, ['Jira exploded']) });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.errors).toEqual(['Could not create a decoy copy: Jira exploded']);
    const planted = (await decoyRecords(h))[0]!;
    // The newest source (second) failed to copy; the worker moved on to the older one.
    expect(planted.sourceIssueKey).toBe(first.key);
    expect(planted.issueKey).not.toBe(second.key);
    expect(planted.explanation).toBe('The text says £100 but the amount says £1,000.');
    expect(h.jira.calls.filter((call) => call.op === 'createIssue')).toHaveLength(3);
  });

  it('stops trying sources when Jira forbids creating issues', async () => {
    const h = new Harness({ random: { next: () => 0 } });
    const setup = await setupProject(h, { approved: 2, open: 20 });
    h.jira.failNext('createIssue', 1, { error: () => new JiraApiError(403, ['Forbidden']) });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Could not create a decoy copy: Forbidden']);
    expect(result.status?.notes).toContain('No further approved source could be mutated for the remaining decoy slots.');
    expect(h.jira.calls.filter((call) => call.op === 'createIssue')).toHaveLength(2);
    expect(await decoyRecords(h)).toHaveLength(0);
  });

  it('uses the intake account as reporter when Jira accepts it', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20, overrides: { intakeAccountId: 'intake-bot' } });
    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    const decoy = (await decoyRecords(h))[0]!;
    const copy = (await h.jira.getIssue(decoy.issueKey))!;
    expect(copy.fields.reporter?.accountId).toBe('intake-bot');
    expect(h.jira.calls.filter((call) => call.op === 'createIssue')).toHaveLength(2);
  });

  it('falls back to the default reporter when Jira rejects the intake account', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20, overrides: { intakeAccountId: 'invalid-reporter' } });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.status?.notes).toContain(
      'The intake account could not be set as reporter; created without overriding reporter.',
    );
    const decoy = (await decoyRecords(h))[0]!;
    const copy = (await h.jira.getIssue(decoy.issueKey))!;
    expect(copy.fields.reporter?.accountId).toBe(APP_ACCOUNT);
    expect(h.jira.calls.filter((call) => call.op === 'createIssue')).toHaveLength(3);
  });

  it('reports an error when the reporter fallback retry also fails', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20, overrides: { intakeAccountId: 'intake-bot' } });
    let calls = 0;
    h.jira.failNext('createIssue', 2, {
      error: () => {
        calls += 1;
        return calls === 1 ? new JiraApiError(400, ['The reporter is not assignable.']) : new JiraApiError(500, ['still down']);
      },
    });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Could not create a decoy copy: still down']);
    expect(result.status?.notes).toContain(
      'The intake account could not be set as reporter; created without overriding reporter.',
    );
    expect(await decoyRecords(h)).toHaveLength(0);
  });
});

describe('runWorkerProject — copy verification and rollback', () => {
  it('rolls back a copy that lands in a non-open status', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.jira.createStatusOverride = (fields) => {
      const summary = String(fields.summary ?? '');
      return summary.startsWith('Approved purchase') ? 'Approved' : undefined;
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Skipped a source because its copy started in "Approved" instead of "Open".']);
    const created = h.jira.createdIssueKeys.filter((key) => !h.jira.deletedIssueKeys.includes(key));
    // The copy was rolled back and the probe deleted, so no app-created issue remains.
    expect(created).toHaveLength(0);
    expect(await decoyRecords(h)).toHaveLength(0);
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
  });

  it('raises a reveal_failed alert when a mis-started copy cannot be rolled back', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.jira.createStatusOverride = (fields) => (String(fields.summary ?? '').startsWith('Approved purchase') ? 'Approved' : undefined);
    const nextKey = `${'WA'}-${h.jira.project('WA').nextNumber}`;
    h.jira.failNext('deleteIssue', 1, { match: exact(nextKey) });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual([
      `Decoy landed in an unexpected status and rollback failed: Injected deleteIssue failure for ${nextKey}`,
    ]);
    const alerts = await listAlerts(h.store, 'WA');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'reveal_failed',
      issueKey: nextKey,
      dedupeKey: `reveal_failed-${nextKey}-unexpected-status`,
      message: `A planted decoy landed in status "Approved" instead of "Open" and could not be removed. Remove or approve-check it manually.`,
      createdAt: '2027-01-04T09:00:00.000Z',
      createdBy: 'wide-awake',
    });
    expect(await decoyRecords(h)).toHaveLength(0);
    expect(h.jira.statusOf(nextKey)).toBe('Approved');
  });

  it('treats an unreadable status on the created copy as unknown and rolls it back', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const originalCreate = h.jira.createIssue.bind(h.jira);
    let createdKey = '';
    h.jira.createIssue = async (fields) => {
      const created = await originalCreate(fields);
      createdKey = created.key;
      return { ...created, fields: { ...created.fields, status: undefined } };
    };
    const originalGet = h.jira.getIssue.bind(h.jira);
    h.jira.getIssue = async (key) => {
      if (key === createdKey) throw new JiraApiError(500, ['read failed']);
      return originalGet(key);
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Skipped a source because its copy started in "unknown" instead of "Open".']);
    expect(createdKey).not.toBe('');
    expect(h.jira.deletedIssueKeys).toContain(createdKey);
    expect(await decoyRecords(h)).toHaveLength(0);
  });

  it('re-reads the created issue when the create response has no status', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const originalCreate = h.jira.createIssue.bind(h.jira);
    h.jira.createIssue = async (fields) => {
      const created = await originalCreate(fields);
      return { ...created, fields: { ...created.fields, status: undefined } };
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    const copy = (await h.jira.getIssue((await decoyRecords(h))[0]!.issueKey))!;
    expect(copy.fields.status?.name).toBe('Open');
  });

  it('rolls the copy back when its hidden record cannot be saved after three attempts', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.failNext('set', 3, { match: /^v1:decoy:/ });
    h.store.resetStats();

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    const created = h.jira.createdIssueKeys.filter((key) => !h.jira.deletedIssueKeys.includes(key));
    expect(created).toHaveLength(0);
    const attemptedKey = h.jira.createdIssueKeys[h.jira.createdIssueKeys.length - 1]!;
    expect(result.errors).toEqual([
      `Could not record the decoy in Forge storage: Injected set failure for ${KEY.decoy('WA', attemptedKey)}`,
    ]);
    expect(await h.store.get(KEY.decoy('WA', attemptedKey))).toBeUndefined();
    expect(h.jira.deletedIssueKeys).toContain(attemptedKey);
    // The worker tried to save the decoy record three times before giving up; the only other plain
    // write is the worker status.
    expect(h.store.getStats().failures.set).toBe(3);
    expect(h.store.getStats().ops.set).toBe(4);
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
    expect(await storedStatus(h)).toMatchObject({ created: 0, reconciled: 0 });
  });

  it('succeeds when the first two record saves fail and the third works', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.failNext('set', 2, { match: /^v1:decoy:/ });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    const records = await decoyRecords(h);
    expect(records).toHaveLength(1);
    expect(h.jira.deletedIssueKeys).not.toContain(records[0]!.issueKey);
    expect(h.store.getStats().failures.set).toBe(2);
  });

  it('raises an orphan_decoy alert when the record save and the rollback delete both fail', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const nextKey = `${'WA'}-${h.jira.project('WA').nextNumber}`;
    h.store.failNext('set', 3, { match: /^v1:decoy:/ });
    h.jira.failNext('deleteIssue', 1, { match: exact(nextKey) });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual([
      `Could not record the decoy in Forge storage: Injected set failure for ${KEY.decoy('WA', nextKey)}`,
      `Rollback of an unrecorded decoy failed: Injected deleteIssue failure for ${nextKey}`,
    ]);
    expect(await decoyRecords(h)).toHaveLength(0);
    expect(h.jira.statusOf(nextKey)).toBe('Open');
    const alerts = await listAlerts(h.store, 'WA');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'orphan_decoy',
      issueKey: nextKey,
      dedupeKey: `orphan_decoy-${nextKey}`,
      message: `A decoy copy was created but its hidden record could not be saved, and the copy could not be deleted. Delete or reject ${nextKey} manually: it has no protection record.`,
    });
  });
});

describe('runWorkerProject — degraded wiring, errors and worker status', () => {
  it('reports an incomplete wiring result without touching Jira requests', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const broken: SetupConfig = {
      ...setup,
      wiring: { ...setup.wiring!, openStatus: undefined, approve: undefined, reject: undefined },
    };
    const callsBefore = h.jira.calls.length;

    const result = await runWorkerProject(workerDeps(h), broken, { runId: 'r' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Wiring result is incomplete (missing statuses or transitions). Run the block check again.']);
    expect(result.status).toMatchObject({ openRequests: 0, pendingDecoys: 0, targetDecoys: 0, created: 0, summary: 'No new decoys planted.' });
    // Only reconciliation reads happened; no open/source searches or creates.
    expect(h.jira.calls.slice(callsBefore).map((call) => call.op)).toEqual([]);
    expect(result.status?.notes).toEqual([]);
  });

  it('catches a failure in the approved-source search and still saves worker status', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const originalSearch = h.jira.searchIssues.bind(h.jira);
    let searches = 0;
    h.jira.searchIssues = async (query) => {
      searches += 1;
      if (searches === 2) throw new Error('source search down');
      return originalSearch(query);
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Decoy top-up failed: source search down']);
    expect(result.status).toMatchObject({ created: 0, reconciled: 0, summary: 'No new decoys planted.' });
    expect(await storedStatus(h)).toMatchObject({ errors: ['Decoy top-up failed: source search down'] });
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });

  it('reports when the decoy listing fails during top-up', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const originalList = h.store.list.bind(h.store);
    let decoyLists = 0;
    h.store.list = async <T,>(prefix: string) => {
      if (prefix === KEY.decoyPrefix('WA')) {
        decoyLists += 1;
        if (decoyLists === 2) throw new Error('decoy list down');
      }
      return originalList<T>(prefix);
    };

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual(['Decoy top-up failed: decoy list down']);
    expect(await h.store.get(KEY.lease('WA'))).toBeUndefined();
  });

  it('still returns the in-memory status when the worker status cannot be saved', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    h.store.failNext('set', 1, { match: /^v1:worker:/ });

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.status).toMatchObject({ created: 1, summary: 'Planted 1 decoy.' });
    expect(await storedStatus(h)).toBeUndefined();
  });

  it('reconciles first and includes reconciled counts in status and summary', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const rejected = h.jira.seedRejected('WA', requestFields(openRequestSpec(900)));
    h.store.seed(KEY.decoy('WA', rejected.key), record(rejected.key));
    const deleted = h.jira.seed('WA', requestFields(openRequestSpec(901)));
    h.store.seed(KEY.decoy('WA', deleted.key), record(deleted.key));
    h.jira.hardDelete(deleted.key);

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.ran).toBe(true);
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.status).toMatchObject({ created: 1, reconciled: 2, summary: 'Planted 1 decoy and reconciled 2 reveals.' });
    expect((await h.jira.getIssue(rejected.key))?.fields.labels).toContain('decoy');
    expect(await h.store.get(KEY.decoy('WA', deleted.key))).toBeUndefined();
    // The revealed decoy's record is kept for results, plus the one newly planted.
    expect(await decoyRecords(h)).toHaveLength(2);
  });

  it('uses the singular reveal wording when nothing new was planted', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 0, open: 20 });
    const rejected = h.jira.seedRejected('WA', requestFields(openRequestSpec(900)));
    h.store.seed(KEY.decoy('WA', rejected.key), record(rejected.key));

    const result = await runWorkerProject(workerDeps(h), setup, { runId: 'r' });
    expect(result.created).toBe(0);
    expect(result.status).toMatchObject({ created: 0, reconciled: 1, summary: 'No new decoys planted; reconciled 1 reveal.' });
  });
});

describe('runWorker', () => {
  it('runs each stored setup once with a shared runId and records the caller', async () => {
    const h = new Harness({
      projects: [
        { key: 'WA', id: '10000', name: 'Wide Awake Demo', admins: [ADMIN] },
        { key: 'WB', id: '20000', name: 'Second Project', admins: [ADMIN] },
      ],
    });
    h.wireValidator();
    await h.saveReadySetup('WA');
    await h.saveReadySetup('WB');

    const run = await runWorker(workerDeps(h), { runBy: 'resolver' });
    expect(run.runId).toBe('run-1');
    expect(run.results.map((item) => item.projectKey)).toEqual(['WA', 'WB']);
    expect(run.results.every((item) => item.ran)).toBe(true);
    for (const key of ['WA', 'WB']) {
      const status = await storedStatus(h, key);
      expect(status).toMatchObject({ runId: 'run-1', lastRunBy: 'resolver', created: 0 });
    }
  });

  it('filters setups by project key, case-insensitively', async () => {
    const h = new Harness({
      projects: [
        { key: 'WA', id: '10000', name: 'Wide Awake Demo', admins: [ADMIN] },
        { key: 'WB', id: '20000', name: 'Second Project', admins: [ADMIN] },
      ],
    });
    h.wireValidator();
    await h.saveReadySetup('WA');
    await h.saveReadySetup('WB');

    const run = await runWorker(workerDeps(h), { projectKeys: ['wb', 'WA'] });
    expect(run.results.map((item) => item.projectKey)).toEqual(['WA', 'WB']);

    const onlyWb = await runWorker(workerDeps(h), { projectKeys: ['wb'] });
    expect(onlyWb.results.map((item) => item.projectKey)).toEqual(['WB']);
    expect(onlyWb.results[0]).toMatchObject({ ran: true, created: 0 });

    const none = await runWorker(workerDeps(h), { projectKeys: ['NOPE'] });
    expect(none.results).toEqual([]);
  });

  it('skips malformed or unknown-version setups in storage', async () => {
    const h = new Harness();
    h.store.seed('v1:setup:AA', null);
    h.store.seed('v1:setup:BB', 'garbage');
    h.store.seed('v1:setup:CC', { version: 2, projectKey: 'CC' });
    h.store.seed('v1:setup:DD', { version: 1 });

    const run = await runWorker(workerDeps(h));
    expect(run.results).toEqual([]);
  });

  it('returns an empty result when setups cannot be listed', async () => {
    const h = new Harness();
    h.store.failNext('list', 1, { match: /^v1:setup:/ });

    const run = await runWorker(workerDeps(h));
    expect(run).toEqual({ runId: 'run-1', results: [] });
  });

  it('converts a thrown error for one project into an error result without stopping the next project', async () => {
    const h = new Harness({
      projects: [
        { key: 'WA', id: '10000', name: 'Wide Awake Demo', admins: [ADMIN] },
        { key: 'WB', id: '20000', name: 'Second Project', admins: [ADMIN] },
      ],
    });
    h.wireValidator();
    await h.saveReadySetup('WA');
    await h.saveReadySetup('WB');
    const realIds = h.ids;
    let workerCalls = 0;
    const flakyIds: IdGenerator = {
      next(prefix?: string) {
        if (prefix === 'worker') {
          // Throw only for the first project's worker lease acquisition.
          workerCalls += 1;
          if (workerCalls === 1) throw new Error('id service unavailable');
        }
        return realIds.next(prefix);
      },
    };
    const deps: WorkerDeps = { ...workerDeps(h), ids: flakyIds };

    const run = await runWorker(deps);
    expect(run.results).toHaveLength(2);
    expect(run.results[0]).toEqual({ projectKey: 'WA', ran: false, created: 0, skipped: 'error', errors: ['id service unavailable'] });
    expect(run.results[1]).toMatchObject({ projectKey: 'WB', ran: true, created: 0, errors: [] });
  });

  it('defaults to the worker caller and unique run IDs', async () => {
    const h = new Harness();
    h.wireValidator();
    await h.saveReadySetup('WA');

    const first = await runWorker(workerDeps(h));
    const second = await runWorker(workerDeps(h));
    expect(first.runId).toMatch(/^run-\d+$/);
    expect(second.runId).toMatch(/^run-\d+$/);
    expect(second.runId).not.toBe(first.runId);
    expect(await storedStatus(h)).toMatchObject({ runId: second.runId, lastRunBy: 'worker' });
  });

  it('works end to end: plants a decoy, the validator blocks it, and the next run closes and reports it', async () => {
    const h = new Harness();
    const setup = await setupProject(h, { approved: 1, open: 20 });
    const first = await runWorkerProject(workerDeps(h), setup, { runId: 'r1' });
    expect(first.created).toBe(1);
    const decoy = (await decoyRecords(h))[0]!;

    await expect(h.jira.approveIssueInJira(decoy.issueKey, 'approver-marcus')).rejects.toThrow(
      'Stopped. This was a decoy. The text says £100 but the amount says £1,000. Nothing was approved or paid.',
    );
    expect(h.jira.statusOf(decoy.issueKey)).toBe('Open');

    h.clock.advance(5 * 60 * 1000);
    const second = await runWorkerProject(workerDeps(h), setup, { runId: 'r2' });
    expect(second.errors).toEqual([]);
    // Closing the blocked decoy brings open requests back to 20, so the worker plants a replacement.
    expect(second.status).toMatchObject({ reconciled: 1, created: 1, openRequests: 20, pendingDecoys: 0, targetDecoys: 1 });
    expect(second.status?.summary).toBe('Planted 1 decoy and reconciled 1 reveal.');
    expect(h.jira.statusOf(decoy.issueKey)).toBe('Rejected');
    const allRecords = await decoyRecords(h);
    expect(allRecords).toHaveLength(2);
    expect(allRecords.find((value) => value.issueKey === decoy.issueKey)).toMatchObject({ status: 'revealed', outcome: 'missed' });
    expect(allRecords.find((value) => value.issueKey !== decoy.issueKey)).toMatchObject({ status: 'pending' });
    const issue = await h.jira.getIssue(decoy.issueKey);
    expect(issue?.fields.labels).toContain('decoy');
    expect(adfToPlain(h.jira.commentsSnapshot(decoy.issueKey)[0]!.body)).toBe(
      'Stopped. This was a decoy. The text says £100 but the amount says £1,000. Nothing was approved or paid. Wide Awake closed this request and added the "decoy" label.',
    );
    const events = await h.store.list(KEY.teamEventPrefix('WA'));
    expect(events).toHaveLength(1);
    expect(events[0]!.value).toMatchObject({ outcome: 'missed', via: 'validator_block', actorAccountId: 'approver-marcus' });
  });
});
