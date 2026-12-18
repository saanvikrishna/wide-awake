import { describe, expect, it } from 'vitest';
import { adfToPlain } from '@core/adf';
import { listAlerts } from '@core/events';
import { JiraApiError } from '@core/errors';
import { KEY } from '@core/keys';
import {
  applyRevealSideEffects,
  extractEventActor,
  handleIssueUpdate,
  isRevealComplete,
  reconcileDecoy,
  reconcileOpenDecoys,
  reconcileProject,
  resolveTransitionActor,
  type RevealDeps,
} from '@core/reveal';
import { emptySideEffects, type DecoyRecord, type OutcomeClaim, type WorkflowSnapshot } from '@core/types';
import { runWorker } from '@core/worker';
import { DEVI, Harness, MARCUS, SOFIA } from '../helpers/harness';
import { indexSpec, openRequestSpec, requestFields } from '../helpers/requests';

const BLOCK_MESSAGE =
  'Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid.';
const EXPLANATION = 'The text says £1,680 but the amount says £16,800.';

const WORKFLOW: WorkflowSnapshot = {
  openStatusName: 'Open',
  approveStatusName: 'Approved',
  rejectStatusName: 'Rejected',
  approveTransitionName: 'Approve',
  rejectTransitionName: 'Reject',
  reopenTransitionName: 'Reopen',
};

function revealDeps(h: Harness): RevealDeps {
  return { store: h.store, jira: h.jira, clock: h.clock, ids: h.ids };
}

function workerDeps(h: Harness) {
  return { store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random };
}

function decoyRecord(issueKey: string, overrides: Partial<DecoyRecord> = {}): DecoyRecord {
  return {
    version: 1,
    issueKey,
    projectKey: 'WA',
    createdAt: '2027-01-04T08:00:00.000Z',
    createdBy: 'worker',
    practice: false,
    rule: 'amount_mismatch',
    sourceIssueKey: 'WA-050',
    explanation: EXPLANATION,
    blockMessage: BLOCK_MESSAGE,
    workflow: WORKFLOW,
    status: 'pending',
    sideEffects: emptySideEffects(),
    ...overrides,
  };
}

function claim(issueKey: string, overrides: Partial<OutcomeClaim> = {}): OutcomeClaim {
  return {
    version: 1,
    projectKey: 'WA',
    issueKey,
    outcome: 'caught',
    via: 'rejected',
    actorAccountId: MARCUS,
    at: '2027-01-04T10:00:00.000Z',
    ...overrides,
  };
}

function updatePayload(key: string, statusName?: string, users: string[] = []): Record<string, unknown> {
  return {
    issue: {
      key,
      fields: {
        ...(statusName ? { status: { id: '9', name: statusName } } : {}),
        project: { key: 'WA' },
      },
    },
    ...(users.length ? { associatedUsers: users.map((accountId) => ({ accountId })) } : {}),
  };
}

function exact(key: string): RegExp {
  return new RegExp(`^${key}$`);
}

interface PlantedDecoy {
  decoyKey: string;
  record: DecoyRecord;
}

/**
 * Saves a ready setup, seeds approved and open requests, and runs the real worker once so it
 * plants one amount-mismatch decoy copied from the single approved request.
 */
async function plantDecoy(
  h: Harness,
  options: { approved?: number; open?: number; setup?: Record<string, unknown>; trigger?: boolean } = {},
): Promise<PlantedDecoy> {
  h.wireValidator();
  if (options.trigger) h.wireTrigger();
  await h.saveReadySetup('WA', { rateN: 20, ...(options.setup ?? {}) });
  const approvedCount = options.approved ?? 1;
  const openCount = options.open ?? 20;
  for (let i = 0; i < approvedCount; i += 1) h.jira.seedApproved('WA', requestFields(indexSpec(i)));
  for (let i = 0; i < openCount; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
  const before = new Set(h.jira.createdIssueKeys);
  const run = await runWorker(workerDeps(h), { projectKeys: ['WA'], maxNewPerRun: 1 });
  const result = run.results[0];
  expect(result?.created, JSON.stringify(result)).toBe(1);
  const created = h.jira.createdIssueKeys.filter((key) => !before.has(key));
  expect(created).toHaveLength(1);
  const decoyKey = created[0]!;
  const records = await h.store.list<DecoyRecord>(KEY.decoyPrefix('WA'));
  const record = records.find((entry) => entry.value.issueKey === decoyKey)?.value;
  expect(record, 'worker should store a hidden decoy record').toBeDefined();
  expect(record!.rule).toBe('amount_mismatch');
  return { decoyKey, record: record! };
}

describe('extractEventActor', () => {
  it('reads the actor from every supported payload shape', () => {
    expect(extractEventActor({ user: { accountId: 'user-1' } })).toBe('user-1');
    expect(extractEventActor({ actor: { accountId: 'actor-1' } })).toBe('actor-1');
    expect(extractEventActor({ changelog: { author: { accountId: 'changelog-1' } } })).toBe('changelog-1');
    expect(extractEventActor({ author: { accountId: 'author-1' } })).toBe('author-1');
  });

  it('prefers the first non-blank candidate in order', () => {
    expect(extractEventActor({ user: { accountId: '  ' }, actor: { accountId: 'actor-2' } })).toBe('actor-2');
    expect(
      extractEventActor({
        user: { accountId: 42 },
        actor: { accountId: '' },
        changelog: { author: { accountId: 'changelog-2' } },
      }),
    ).toBe('changelog-2');
    expect(extractEventActor({ user: { accountId: ' user-2 ' }, actor: { accountId: 'actor-3' } })).toBe('user-2');
  });

  it('reads associated users as strings, objects or a single object', () => {
    expect(extractEventActor({ associatedUsers: ['assoc-1', { accountId: 'assoc-2' }] })).toBe('assoc-1');
    expect(extractEventActor({ associatedUsers: [{ accountId: 'assoc-2' }, 'assoc-1'] })).toBe('assoc-2');
    expect(extractEventActor({ associatedUsers: { accountId: 'assoc-3' } })).toBe('assoc-3');
    expect(extractEventActor({ associatedUsers: [null, 7, { accountId: '  ' }, { accountId: 'assoc-4' }] })).toBe('assoc-4');
    expect(extractEventActor({ associatedUsers: [] })).toBe('unknown');
  });

  it('uses a safe atlassianId but never an ARI or malformed one', () => {
    expect(extractEventActor({ atlassianId: 'user-123' })).toBe('user-123');
    expect(extractEventActor({ atlassianId: 'ari:cloud:jira:123' })).toBe('unknown');
    expect(extractEventActor({ atlassianId: 'ab' })).toBe('unknown');
    expect(extractEventActor({ atlassianId: 'has space' })).toBe('unknown');
    expect(extractEventActor({ atlassianId: 99 })).toBe('unknown');
  });

  it('returns unknown for empty or malformed payloads and never throws', () => {
    for (const payload of [null, undefined, 'text', 42, [], {}, { user: null }, { user: 'nope' }]) {
      expect(extractEventActor(payload)).toBe('unknown');
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.user = cyclic;
    expect(extractEventActor(cyclic)).toBe('unknown');
  });
});

describe('resolveTransitionActor', () => {
  it('finds the author of the transition into the target status', async () => {
    const h = new Harness();
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    await h.jira.approveIssueInJira(issue.key, MARCUS);
    await h.jira.transitionIssue(issue.key, '31', { actorAccountId: DEVI });
    // Newest first: reopen by DEVI, then approve by MARCUS.
    expect(await resolveTransitionActor(h.jira, issue.key, 'Approved')).toBe(MARCUS);
    expect(await resolveTransitionActor(h.jira, issue.key, 'Open')).toBe(DEVI);
  });

  it('falls back to the latest status change when the target status is unknown or absent', async () => {
    const h = new Harness();
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    await h.jira.approveIssueInJira(issue.key, MARCUS);
    await h.jira.transitionIssue(issue.key, '31', { actorAccountId: SOFIA });
    expect(await resolveTransitionActor(h.jira, issue.key, 'Rejected')).toBe(SOFIA);
    expect(await resolveTransitionActor(h.jira, issue.key, undefined)).toBe(SOFIA);
  });

  it('returns unknown when there is no changelog, the read fails, or the author is missing', async () => {
    const h = new Harness();
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    expect(await resolveTransitionActor(h.jira, issue.key, 'Approved')).toBe('unknown');

    await h.jira.approveIssueInJira(issue.key, MARCUS);
    h.jira.failNext('getChangelog', 1);
    expect(await resolveTransitionActor(h.jira, issue.key, 'Approved')).toBe('unknown');
  });
});

describe('handleIssueUpdate', () => {
  it('ignores payloads without a usable issue key or project', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const cases: Array<[unknown, string]> = [
      [null, 'no_issue_key'],
      [undefined, 'no_issue_key'],
      ['WA-150', 'no_issue_key'],
      [{}, 'no_issue_key'],
      [{ issue: {} }, 'no_issue_key'],
      [{ issue: { key: 42 } }, 'no_issue_key'],
      [{ issue: { key: 'WA' } }, 'invalid_issue_key'],
      [{ issue: { key: 'not a key' } }, 'invalid_issue_key'],
    ];
    for (const [payload, reason] of cases) {
      expect(await handleIssueUpdate(payload, deps), JSON.stringify(payload)).toMatchObject({ handled: false, reason });
    }
  });

  it('ignores real requests, probes and missing issues', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const real = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    expect(await handleIssueUpdate(updatePayload(real.key, 'Rejected'), deps)).toEqual({
      handled: false,
      issueKey: real.key,
      reason: 'not_a_decoy',
    });

    const probe = h.jira.seed('WA', requestFields(openRequestSpec(2)));
    h.store.seed(KEY.decoy('WA', probe.key), decoyRecord(probe.key, { isProbe: true, createdBy: 'wiring' }));
    expect(await handleIssueUpdate(updatePayload(probe.key, 'Approved'), deps)).toEqual({
      handled: false,
      issueKey: probe.key,
      reason: 'not_a_decoy',
    });

    const { decoyKey } = await plantDecoy(h);
    h.jira.hardDelete(decoyKey);
    expect(await handleIssueUpdate(updatePayload(decoyKey), deps)).toEqual({
      handled: false,
      issueKey: decoyKey,
      reason: 'issue_missing',
    });
    // The hidden record is left for the reconciler to clean up.
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toBeDefined();
  });

  it('does not reveal a pending decoy whose status is not final yet', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    const deps = revealDeps(h);
    expect(await handleIssueUpdate(updatePayload(decoyKey, 'Open'), deps)).toEqual({
      handled: false,
      issueKey: decoyKey,
      reason: 'status_not_final',
    });
    expect(await handleIssueUpdate(updatePayload(decoyKey), deps)).toEqual({
      handled: false,
      issueKey: decoyKey,
      reason: 'status_not_final',
    });
    const issue = await h.jira.getIssue(decoyKey);
    expect(issue?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(0);
  });

  it('reads the issue when the payload has no status, and survives a Jira read failure', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    const deps = revealDeps(h);
    h.jira.failNext('getIssue', 1, { match: exact(decoyKey) });
    expect(await handleIssueUpdate(updatePayload(decoyKey), deps)).toEqual({
      handled: false,
      issueKey: decoyKey,
      reason: 'issue_read_failed',
    });

    // Without a failing read, the missing status is fetched from Jira and is still Open.
    expect(await handleIssueUpdate(updatePayload(decoyKey), deps)).toEqual({
      handled: false,
      issueKey: decoyKey,
      reason: 'status_not_final',
    });
  });

  it('never throws: a hostile payload becomes a handled=false error result', async () => {
    const h = new Harness();
    const hostile = {
      get issue(): never {
        throw new Error('boom');
      },
    };
    expect(await handleIssueUpdate(hostile, revealDeps(h))).toEqual({ handled: false, reason: 'error' });
  });

  it('reveals a rejected decoy: claim, label, comment, events, no alert', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    // Before any reveal: no label, no comment, no event, no claim.
    const before = await h.jira.getIssue(decoyKey);
    expect(before?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(0);
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);

    await h.jira.rejectIssueInJira(decoyKey, MARCUS);
    // Jira changed status, but the trigger is not wired so nothing has been revealed yet.
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    expect((await h.jira.getIssue(decoyKey))?.fields.labels).not.toContain('decoy');

    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Rejected', [MARCUS]), revealDeps(h));
    expect(result).toMatchObject({
      handled: true,
      issueKey: decoyKey,
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: MARCUS,
    });
    expect(result.reveal?.ok).toBe(true);

    const issue = await h.jira.getIssue(decoyKey);
    expect(issue?.fields.status?.name).toBe('Rejected');
    expect(issue?.fields.labels?.filter((label) => label === 'decoy')).toHaveLength(1);

    const comments = h.jira.commentsSnapshot(decoyKey);
    expect(comments).toHaveLength(1);
    expect(adfToPlain(comments[0]!.body)).toBe(
      `Good catch. That was a decoy. ${record.explanation} Nothing was approved.`,
    );

    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored).toMatchObject({
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: MARCUS,
      revealedAt: '2027-01-04T09:00:00.000Z',
      claim: {
        version: 1,
        projectKey: 'WA',
        issueKey: decoyKey,
        outcome: 'caught',
        via: 'rejected',
        actorAccountId: MARCUS,
        at: '2027-01-04T09:00:00.000Z',
      },
      sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
    });
    expect(stored?.lastError).toBeUndefined();
    expect(await h.store.get(KEY.claim('WA', decoyKey))).toEqual(stored?.claim);

    const teamEvent = await h.store.get(KEY.teamEvent('WA', decoyKey));
    expect(teamEvent).toMatchObject({
      version: 1,
      projectKey: 'WA',
      issueKey: decoyKey,
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: MARCUS,
      at: '2027-01-04T09:00:00.000Z',
      rule: 'amount_mismatch',
      practice: false,
      explanation: record.explanation,
    });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toEqual(teamEvent);
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
  });

  it('reveals automatically when the issue-updated trigger is wired', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h, { trigger: true });
    await h.jira.rejectIssueInJira(decoyKey, SOFIA);
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored).toMatchObject({ status: 'revealed', outcome: 'caught', via: 'rejected', actorAccountId: SOFIA });
    expect(stored?.sideEffects).toMatchObject({ labelApplied: true, commentPosted: true, closed: true });
    const issue = await h.jira.getIssue(decoyKey);
    expect(issue?.fields.labels).toContain('decoy');
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(1);
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ outcome: 'caught', actorAccountId: SOFIA });
  });

  it('reconciles a validator-blocked decoy on the following update: closes, labels and comments', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    await expect(h.jira.approveIssueInJira(decoyKey, MARCUS)).rejects.toThrow(/This was a decoy/);

    // The validator recorded the miss and refused the transition without touching the issue.
    expect(h.jira.statusOf(decoyKey)).toBe('Open');
    expect((await h.jira.getIssue(decoyKey))?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(0);
    expect(await h.jira.listComments(decoyKey)).toHaveLength(0);
    const blocked = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(blocked).toMatchObject({
      status: 'revealed',
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: MARCUS,
      revealedAt: '2027-01-04T09:00:00.000Z',
    });
    expect(blocked?.sideEffects).toEqual(emptySideEffects());

    // An issue-updated event arrives while the issue is still Open; the claim triggers reconciliation.
    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Open', [MARCUS]), revealDeps(h));
    expect(result).toMatchObject({
      handled: true,
      issueKey: decoyKey,
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: MARCUS,
    });
    expect(result.reveal?.ok).toBe(true);

    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const issue = await h.jira.getIssue(decoyKey);
    expect(issue?.fields.labels).toContain('decoy');
    const comments = h.jira.commentsSnapshot(decoyKey);
    expect(comments).toHaveLength(1);
    expect(adfToPlain(comments[0]!.body)).toBe(
      `${record.blockMessage} Wide Awake closed this request and added the "decoy" label.`,
    );

    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
    expect(stored?.outcome).toBe('missed');
    expect(stored?.via).toBe('validator_block');

    const teamEvent = await h.store.get(KEY.teamEvent('WA', decoyKey));
    expect(teamEvent).toMatchObject({ outcome: 'missed', via: 'validator_block', actorAccountId: MARCUS });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toEqual(teamEvent);
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
  });

  it('reopens, alerts and closes a decoy that reached Approved', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    h.jira.forceStatus(decoyKey, 'Approved', SOFIA);

    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Approved', [SOFIA]), revealDeps(h));
    expect(result).toMatchObject({
      handled: true,
      issueKey: decoyKey,
      outcome: 'missed',
      via: 'escape',
      actorAccountId: SOFIA,
    });
    expect(result.reveal?.ok).toBe(true);

    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const transitions = h.jira.transitionLog.filter((entry) => entry.issueKey === decoyKey && entry.allowed);
    expect(transitions.map((entry) => [entry.transitionName, entry.toStatus])).toEqual([
      ['Reopen', 'Open'],
      ['Reject', 'Rejected'],
    ]);

    const issue = await h.jira.getIssue(decoyKey);
    expect(issue?.fields.labels).toContain('decoy');
    const comments = h.jira.commentsSnapshot(decoyKey);
    expect(comments).toHaveLength(1);
    expect(adfToPlain(comments[0]!.body)).toBe(
      `Wide Awake: this was a decoy that reached Approved. ${record.explanation} Nothing should be approved or paid. A project admin has been alerted.`,
    );

    const alerts = await listAlerts(h.store, 'WA');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      version: 1,
      projectKey: 'WA',
      dedupeKey: `escape-${decoyKey}`,
      issueKey: decoyKey,
      kind: 'escape',
      createdAt: '2027-01-04T09:00:00.000Z',
      createdBy: 'wide-awake',
      message: `Decoy ${decoyKey} reached Approved. Wide Awake is reopening it and closing it as a decoy. Nothing should be approved or paid. Check the workflow validator before creating more decoys.`,
    });

    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored).toMatchObject({ status: 'revealed', outcome: 'missed', via: 'escape', actorAccountId: SOFIA });
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: true,
      alertRaised: true,
    });
    expect(isRevealComplete(stored!)).toBe(true);
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({
      outcome: 'missed',
      via: 'escape',
      actorAccountId: SOFIA,
    });
    expect(await h.store.get(KEY.myEvent('WA', SOFIA, decoyKey))).toBeDefined();
  });

  it('finds the reopen step by its common name when the configured name is different', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h, { setup: { reopenTransitionName: 'Send back' } });
    const setup = await h.store.get<{ reopenTransitionName: string }>(KEY.setup('WA'));
    expect(setup?.reopenTransitionName).toBe('Send back');
    h.jira.forceStatus(decoyKey, 'Approved', SOFIA);
    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Approved', [SOFIA]), revealDeps(h));
    expect(result.reveal?.ok).toBe(true);
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.sideEffects).toMatchObject({ reopened: true, closed: true, alertRaised: true });
  });

  it('keeps the admin alert and flags the decoy when no reopen step is available, then repairs it later', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    h.jira.hideTransition('Approved', 'Reopen');
    h.jira.forceStatus(decoyKey, 'Approved', SOFIA);

    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Approved', [SOFIA]), revealDeps(h));
    expect(result).toMatchObject({ handled: true, issueKey: decoyKey, outcome: 'missed', via: 'escape' });
    expect(result.reveal?.ok).toBe(false);
    expect(result.reveal?.errors).toEqual([
      'No reopen transition ("Reopen" or similar) is available from Approved. The admin alert is raised and the decoy remains flagged.',
    ]);

    // Still Approved, but labelled, commented and alerted.
    expect(h.jira.statusOf(decoyKey)).toBe('Approved');
    expect((await h.jira.getIssue(decoyKey))?.fields.labels).toContain('decoy');
    expect(adfToPlain(h.jira.commentsSnapshot(decoyKey)[0]!.body)).toContain('reached Approved');
    expect(await listAlerts(h.store, 'WA')).toHaveLength(1);

    const stuck = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stuck?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: false,
      reopened: false,
      alertRaised: true,
    });
    expect(stuck?.lastError).toContain('No reopen transition');
    expect(isRevealComplete(stuck!)).toBe(false);

    // Once the transition is available again, reconciliation finishes the job without duplicates.
    h.jira.showTransition('Approved', 'Reopen');
    const again = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(again).toMatchObject({ action: 'revealed', outcome: 'missed', via: 'escape', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const repaired = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(repaired?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: true,
      alertRaised: true,
    });
    expect(repaired?.lastError).toBeUndefined();
    expect(isRevealComplete(repaired!)).toBe(true);
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(1);
    expect((await h.jira.getIssue(decoyKey))?.fields.labels?.filter((l) => l === 'decoy')).toHaveLength(1);
    expect(await listAlerts(h.store, 'WA')).toHaveLength(1);
  });

  it('keeps the first claim when a blocked decoy is later rejected in Jira', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    await expect(h.jira.approveIssueInJira(decoyKey, MARCUS)).rejects.toThrow(/This was a decoy/);
    await h.jira.rejectIssueInJira(decoyKey, SOFIA);

    const result = await handleIssueUpdate(updatePayload(decoyKey, 'Rejected', [SOFIA]), revealDeps(h));
    expect(result).toMatchObject({
      handled: true,
      issueKey: decoyKey,
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: MARCUS,
    });
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.claim).toMatchObject({ outcome: 'missed', via: 'validator_block', actorAccountId: MARCUS });
    expect(stored?.sideEffects).toMatchObject({ labelApplied: true, commentPosted: true, closed: true });
    // A validator-blocked decoy gets the "closed" comment, not a "Good catch".
    expect(adfToPlain(h.jira.commentsSnapshot(decoyKey)[0]!.body)).toBe(
      `${record.blockMessage} Wide Awake closed this request and added the "decoy" label.`,
    );
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: MARCUS,
    });
    expect(await h.store.list(KEY.myEventPrefix('WA', SOFIA))).toHaveLength(0);
  });
});

describe('applyRevealSideEffects', () => {
  it('does nothing when there is no record, the record is a probe, or there is no claim', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    expect(await applyRevealSideEffects(deps, 'WA', 'WA-999')).toEqual({ ok: true, errors: [] });

    const probeIssue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', probeIssue.key), decoyRecord(probeIssue.key, { isProbe: true, createdBy: 'wiring' }));
    expect(await applyRevealSideEffects(deps, 'WA', probeIssue.key, claim(probeIssue.key))).toEqual({ ok: true, errors: [] });
    expect((await h.jira.getIssue(probeIssue.key))?.fields.labels).not.toContain('decoy');
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);

    const pendingIssue = h.jira.seed('WA', requestFields(openRequestSpec(2)));
    const pending = decoyRecord(pendingIssue.key);
    h.store.seed(KEY.decoy('WA', pendingIssue.key), pending);
    const result = await applyRevealSideEffects(deps, 'WA', pendingIssue.key);
    expect(result).toEqual({ ok: true, record: pending, errors: [] });
    expect(h.jira.statusOf(pendingIssue.key)).toBe('Open');
    expect((await h.jira.getIssue(pendingIssue.key))?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(pendingIssue.key)).toHaveLength(0);
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);
  });

  it('does not throw on a corrupt stored record', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    const brokenCases: unknown[] = [
      decoyRecord(issue.key, { workflow: undefined as unknown as WorkflowSnapshot }),
      decoyRecord(issue.key, { explanation: undefined as unknown as string }),
      decoyRecord(issue.key, { blockMessage: 42 as unknown as string }),
    ];
    for (const broken of brokenCases) {
      h.store.seed(KEY.decoy('WA', issue.key), broken);
      const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual(['The decoy record is incomplete and cannot be reconciled.']);
    }
    expect(h.jira.statusOf(issue.key)).toBe('Open');
    expect((await h.jira.getIssue(issue.key))?.fields.labels).not.toContain('decoy');
  });

  it('ignores an invalid claim stored on the record and accepts a valid override', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    const record = decoyRecord(issue.key, {
      claim: { version: 2, outcome: 'caught', via: 'rejected', actorAccountId: MARCUS, at: '2027-01-04T10:00:00.000Z' } as unknown as OutcomeClaim,
    });
    h.store.seed(KEY.decoy('WA', issue.key), record);
    // Malformed claim without an override: treated as no claim, nothing is touched.
    const untouched = await applyRevealSideEffects(deps, 'WA', issue.key);
    expect(untouched.ok).toBe(true);
    expect(untouched.record).toEqual(record);
    expect(h.jira.statusOf(issue.key)).toBe('Open');

    // A valid override reveals normally.
    const revealed = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(revealed.ok).toBe(true);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    // Explicitly configured as rejected, so it reads as caught even though the claim says caught.
    expect((await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key)))?.claim).toMatchObject({ outcome: 'caught' });
  });

  it('is idempotent: a second pass adds no label, comment, transition or event', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key, { at: '2027-01-04T10:00:00.000Z' });

    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(true);
    expect(first.errors).toEqual([]);
    const callsAfterFirst = h.jira.calls.length;

    const second = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(second.ok).toBe(true);
    expect(second.errors).toEqual([]);
    expect(h.jira.calls.slice(callsAfterFirst).map((call) => call.op)).toEqual(['getIssue']);
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    expect((await h.jira.getIssue(issue.key))?.fields.labels?.filter((label) => label === 'decoy')).toHaveLength(1);
    expect(h.jira.transitionLog.filter((entry) => entry.issueKey === issue.key)).toHaveLength(1);
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(1);
    expect(await h.store.list(KEY.myEventPrefix('WA', MARCUS))).toHaveLength(1);

    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(stored).toMatchObject({
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: MARCUS,
      revealedAt: '2027-01-04T10:00:00.000Z',
      claim: outcomeClaim,
    });
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
    expect(adfToPlain(h.jira.commentsSnapshot(issue.key)[0]!.body)).toBe(
      `Good catch. That was a decoy. ${EXPLANATION} Nothing was approved.`,
    );
  });

  it('uses the claim stored on the record over any override', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    const recordClaim = claim(issue.key, { actorAccountId: SOFIA, outcome: 'caught', via: 'rejected' });
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key, { claim: recordClaim }));
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key, { actorAccountId: MARCUS, outcome: 'missed', via: 'validator_block' }));
    expect(result.ok).toBe(true);
    expect(result.record?.claim).toEqual(recordClaim);
    expect(await h.store.get(KEY.teamEvent('WA', issue.key))).toMatchObject({ outcome: 'caught', actorAccountId: SOFIA });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, issue.key))).toBeUndefined();
  });

  it('retries only the label step after a Jira failure and clears lastError on success', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key);

    h.jira.failNext('addLabel', 1, { match: exact(issue.key) });
    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(false);
    expect(first.errors).toEqual([`Could not add the decoy label: Injected addLabel failure for ${issue.key}`]);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect((await h.jira.getIssue(issue.key))?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    expect(await h.store.get(KEY.teamEvent('WA', issue.key))).toBeDefined();

    const partial = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(partial?.sideEffects).toEqual({
      labelApplied: false,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
    expect(partial?.lastError).toBe(first.errors[0]);

    const callsBeforeRetry = h.jira.calls.length;
    const second = await applyRevealSideEffects(deps, 'WA', issue.key);
    expect(second.ok).toBe(true);
    expect(second.errors).toEqual([]);
    // Only the missing label is applied; the comment and close steps are skipped.
    expect(h.jira.calls.slice(callsBeforeRetry).map((call) => call.op)).toEqual(['getIssue', 'addLabel']);
    expect((await h.jira.getIssue(issue.key))?.fields.labels).toContain('decoy');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    const complete = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(complete?.sideEffects.labelApplied).toBe(true);
    expect(complete?.lastError).toBeUndefined();
  });

  it('retries the close step when the Reject transition was unavailable', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key);
    h.jira.hideTransition('Open', 'Reject');

    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(false);
    expect(first.errors).toEqual([
      'Could not move the decoy to a closed/reopened state: Transition "Reject" is not available from the current status.',
    ]);
    expect(h.jira.statusOf(issue.key)).toBe('Open');
    expect((await h.jira.getIssue(issue.key))?.fields.labels).toContain('decoy');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    const partial = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(partial?.sideEffects).toMatchObject({ labelApplied: true, commentPosted: true, closed: false });
    expect(partial?.lastError).toContain('Transition "Reject" is not available');

    h.jira.showTransition('Open', 'Reject');
    const second = await applyRevealSideEffects(deps, 'WA', issue.key);
    expect(second.ok).toBe(true);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    const complete = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(complete?.sideEffects.closed).toBe(true);
    expect(complete?.lastError).toBeUndefined();
  });

  it('retries the comment step after a comment failure without re-labelling or re-closing', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key);

    h.jira.failNext('addComment', 1, { match: exact(issue.key) });
    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(false);
    expect(first.errors).toEqual([`Could not add the reveal comment: Injected addComment failure for ${issue.key}`]);
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(0);
    const partial = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(partial?.sideEffects).toMatchObject({ labelApplied: true, commentPosted: false, closed: true });

    const callsBeforeRetry = h.jira.calls.length;
    const second = await applyRevealSideEffects(deps, 'WA', issue.key);
    expect(second.ok).toBe(true);
    expect(h.jira.calls.slice(callsBeforeRetry).map((call) => call.op)).toEqual(['getIssue', 'listComments', 'addComment']);
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    const complete = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(complete?.sideEffects.commentPosted).toBe(true);
    expect(complete?.lastError).toBeUndefined();
  });

  it('does not post a duplicate comment if an identical comment already exists', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    // Simulate a previous run that posted the comment but crashed before recording the flag.
    await h.jira.addComment(issue.key, `Good catch. That was a decoy. ${EXPLANATION} Nothing was approved.`);
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result.ok).toBe(true);
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    expect((await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key)))?.sideEffects.commentPosted).toBe(true);
  });

  it('records failure and retries when the issue cannot be read', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key);

    h.jira.failNext('getIssue', 1, { match: exact(issue.key) });
    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(false);
    expect(first.errors).toEqual([`Could not read the issue: Injected getIssue failure for ${issue.key}`]);
    const failed = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(failed).toMatchObject({ status: 'revealed', outcome: 'caught', via: 'rejected', claim: outcomeClaim });
    expect(failed?.sideEffects).toEqual(emptySideEffects());
    expect(failed?.lastError).toContain('Could not read the issue');
    // Result events are written before any Jira side effect so the result is not lost.
    expect(await h.store.get(KEY.teamEvent('WA', issue.key))).toBeDefined();
    expect((await h.jira.getIssue(issue.key))?.fields.labels).not.toContain('decoy');

    const second = await applyRevealSideEffects(deps, 'WA', issue.key);
    expect(second.ok).toBe(true);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect((await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key)))?.lastError).toBeUndefined();
  });

  it('removes the hidden record and keeps events when the decoy issue was deleted', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.jira.hardDelete(issue.key);

    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result).toMatchObject({ ok: true, deleted: true, errors: [] });
    expect(await h.store.get(KEY.decoy('WA', issue.key))).toBeUndefined();
    expect(await h.store.get(KEY.teamEvent('WA', issue.key))).toMatchObject({ outcome: 'caught', actorAccountId: MARCUS });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, issue.key))).toBeDefined();
  });

  it('reports a cleanup failure without throwing when the deleted record cannot be removed', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.jira.hardDelete(issue.key);
    h.store.failNext('delete', 1, { match: /^v1:decoy:/ });
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([`Could not remove the record for a deleted decoy: Injected delete failure for ${KEY.decoy('WA', issue.key)}`]);
    expect(await h.store.get(KEY.decoy('WA', issue.key))).toBeDefined();
  });

  it('reports a save failure at the end and still completes cleanly on retry', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const outcomeClaim = claim(issue.key);

    h.store.failNext('set', 1, { match: new RegExp(`^${KEY.decoy('WA', issue.key)}$`) });
    const first = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(first.ok).toBe(false);
    expect(first.errors).toEqual([`Could not save reveal progress: Injected set failure for ${KEY.decoy('WA', issue.key)}`]);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect((await h.jira.getIssue(issue.key))?.fields.labels).toContain('decoy');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    // The stored record is unchanged (still pending, no claim), so a retry recovers.
    expect(await h.store.peek<DecoyRecord>(KEY.decoy('WA', issue.key))).toMatchObject({ status: 'pending' });

    const second = await applyRevealSideEffects(deps, 'WA', issue.key, outcomeClaim);
    expect(second.ok).toBe(true);
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(1);
    expect((await h.jira.getIssue(issue.key))?.fields.labels?.filter((label) => label === 'decoy')).toHaveLength(1);
    expect(h.jira.transitionLog.filter((entry) => entry.issueKey === issue.key)).toHaveLength(1);
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(1);
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(stored?.status).toBe('revealed');
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
  });

  it('skips when another worker holds an unexpired reveal lock and takes over once it expires', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.seed(KEY.revealLock('WA', issue.key), { owner: 'other-worker', expiresAt: h.clock.now() + 30_000 });

    const skipped = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(skipped).toEqual({ ok: false, skipped: true, errors: [] });
    expect(h.jira.statusOf(issue.key)).toBe('Open');
    expect((await h.jira.getIssue(issue.key))?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(issue.key)).toHaveLength(0);
    // The other owner's lock is untouched.
    expect(await h.store.get(KEY.revealLock('WA', issue.key))).toMatchObject({ owner: 'other-worker' });

    h.clock.advance(30_000);
    const taken = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(taken.ok).toBe(true);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    // The lock is released after a successful pass.
    expect(await h.store.get(KEY.revealLock('WA', issue.key))).toBeUndefined();
  });

  it('treats a lock without a numeric expiry as expired and replaces it', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.seed(KEY.revealLock('WA', issue.key), { owner: 'legacy-lock' });
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result.ok).toBe(true);
    expect(h.jira.statusOf(issue.key)).toBe('Rejected');
    expect(await h.store.get(KEY.revealLock('WA', issue.key))).toBeUndefined();
  });

  it('keeps the old lock and reports an error if deleting an expired lock fails', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.seed(KEY.revealLock('WA', issue.key), { owner: 'stale', expiresAt: h.clock.now() - 1 });
    h.store.failNext('delete', 1, { match: /^v1:lock:/ });
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result).toEqual({ ok: false, skipped: true, errors: [] });
    expect(h.jira.statusOf(issue.key)).toBe('Open');
  });

  it('reports a lock acquisition failure without touching the issue', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.failNext('setIfAbsent', 1, { match: /^v1:lock:/ });
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      `Could not acquire reveal lock: Injected setIfAbsent failure for ${KEY.revealLock('WA', issue.key)}`,
    ]);
    expect(h.jira.statusOf(issue.key)).toBe('Open');
  });

  it('reports a record read failure without touching the issue', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.failNext('get', 1, { match: /^v1:decoy:/ });
    const result = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([`Could not read decoy record: Injected get failure for ${KEY.decoy('WA', issue.key)}`]);
    // No lock is left behind.
    expect(await h.store.get(KEY.revealLock('WA', issue.key))).toBeUndefined();
  });

  it('returns the in-memory revealed record even when saving progress fails', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    const issue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    h.store.failNext('set', 1, { match: /^v1:decoy:/ });
    const failed = await applyRevealSideEffects(deps, 'WA', issue.key, claim(issue.key));
    expect(failed.ok).toBe(false);
    expect(failed.errors[0]).toContain('Could not save reveal progress');
    expect(failed.record?.status).toBe('revealed');
    expect(failed.record?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
    // What is on disk is still the untouched pending record; the next pass retries safely.
    expect(await h.store.peek<DecoyRecord>(KEY.decoy('WA', issue.key))).toMatchObject({ status: 'pending' });
  });
});

describe('isRevealComplete', () => {
  const complete = {
    labelApplied: true,
    commentPosted: true,
    closed: true,
    reopened: false,
    alertRaised: false,
  };

  it('requires revealed status, a claim and label, comment and close flags', () => {
    const base = decoyRecord('WA-150', { status: 'revealed', claim: claim('WA-150'), sideEffects: { ...complete } });
    expect(isRevealComplete(base)).toBe(true);
    expect(isRevealComplete({ ...base, status: 'pending' })).toBe(false);
    expect(isRevealComplete({ ...base, claim: undefined })).toBe(false);
    expect(isRevealComplete({ ...base, sideEffects: { ...complete, labelApplied: false } })).toBe(false);
    expect(isRevealComplete({ ...base, sideEffects: { ...complete, commentPosted: false } })).toBe(false);
    expect(isRevealComplete({ ...base, sideEffects: { ...complete, closed: false } })).toBe(false);
    expect(isRevealComplete({ ...base, sideEffects: undefined as unknown as DecoyRecord['sideEffects'] })).toBe(false);
  });

  it('also requires the alert and reopen flags for an escape claim', () => {
    const escape = decoyRecord('WA-151', {
      status: 'revealed',
      claim: claim('WA-151', { outcome: 'missed', via: 'escape' }),
      sideEffects: { ...complete },
    });
    expect(isRevealComplete(escape)).toBe(false);
    expect(isRevealComplete({ ...escape, sideEffects: { ...complete, alertRaised: true } })).toBe(false);
    expect(isRevealComplete({ ...escape, sideEffects: { ...complete, reopened: true } })).toBe(false);
    expect(isRevealComplete({ ...escape, sideEffects: { ...complete, alertRaised: true, reopened: true } })).toBe(true);
  });

  it('does not require alert/reopen flags for caught or validator-blocked claims', () => {
    for (const via of ['rejected', 'validator_block'] as const) {
      const record = decoyRecord('WA-152', {
        status: 'revealed',
        claim: claim('WA-152', { outcome: via === 'rejected' ? 'caught' : 'missed', via }),
        sideEffects: { ...complete },
      });
      expect(isRevealComplete(record)).toBe(true);
    }
  });
});

describe('reconcileDecoy', () => {
  it('skips missing, probe, wrong-version and malformed records without touching Jira', async () => {
    const h = new Harness();
    const deps = revealDeps(h);
    expect(await reconcileDecoy(deps, 'WA', 'WA-404')).toEqual({ issueKey: 'WA-404', action: 'skipped', errors: [] });

    const probeIssue = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', probeIssue.key), decoyRecord(probeIssue.key, { isProbe: true, createdBy: 'wiring' }));
    expect(await reconcileDecoy(deps, 'WA', probeIssue.key)).toEqual({ issueKey: probeIssue.key, action: 'skipped', errors: [] });

    const oldIssue = h.jira.seed('WA', requestFields(openRequestSpec(2)));
    h.store.seed(KEY.decoy('WA', oldIssue.key), decoyRecord(oldIssue.key, { version: 2 as unknown as 1 }));
    expect(await reconcileDecoy(deps, 'WA', oldIssue.key)).toEqual({ issueKey: oldIssue.key, action: 'skipped', errors: [] });

    const corruptIssue = h.jira.seed('WA', requestFields(openRequestSpec(3)));
    h.store.seed(KEY.decoy('WA', corruptIssue.key), decoyRecord(corruptIssue.key, { workflow: undefined as unknown as WorkflowSnapshot }));
    expect(await reconcileDecoy(deps, 'WA', corruptIssue.key)).toEqual({
      issueKey: corruptIssue.key,
      action: 'skipped',
      errors: [`Decoy record ${corruptIssue.key} is incomplete and was left untouched.`],
    });
    expect(h.jira.calls).toEqual([]);
  });

  it('returns pending for an untouched decoy still waiting for approval', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    const result = await reconcileDecoy(revealDeps(h), 'wa', decoyKey.toLowerCase());
    expect(result).toEqual({ issueKey: decoyKey, action: 'pending', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Open');
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toEqual(record);
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);
  });

  it('claims and reveals a decoy rejected directly in Jira without a trigger', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    await h.jira.rejectIssueInJira(decoyKey, MARCUS);

    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'claimed', outcome: 'caught', via: 'rejected', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    expect((await h.jira.getIssue(decoyKey))?.fields.labels).toContain('decoy');
    expect(adfToPlain(h.jira.commentsSnapshot(decoyKey)[0]!.body)).toBe(
      `Good catch. That was a decoy. ${record.explanation} Nothing was approved.`,
    );
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.claim).toMatchObject({ outcome: 'caught', via: 'rejected', actorAccountId: MARCUS });
    expect(isRevealComplete(stored!)).toBe(true);
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ outcome: 'caught', actorAccountId: MARCUS });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toBeDefined();
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
  });

  it('claims and repairs a decoy that escaped to Approved without a trigger', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    h.jira.forceStatus(decoyKey, 'Approved', SOFIA);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'claimed', outcome: 'missed', via: 'escape', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    expect(await listAlerts(h.store, 'WA')).toHaveLength(1);
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: true,
      alertRaised: true,
    });
    expect(isRevealComplete(stored!)).toBe(true);
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ outcome: 'missed', via: 'escape', actorAccountId: SOFIA });
  });

  it('keeps the recorded actor when the changelog has none (seeded rejected issue)', async () => {
    const h = new Harness();
    const issue = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WA', issue.key), decoyRecord(issue.key));
    const result = await reconcileDecoy(revealDeps(h), 'WA', issue.key);
    expect(result).toEqual({ issueKey: issue.key, action: 'claimed', outcome: 'caught', via: 'rejected', errors: [] });
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', issue.key));
    expect(stored?.claim).toMatchObject({ outcome: 'caught', via: 'rejected', actorAccountId: 'unknown' });
    const teamEvent = await h.store.get(KEY.teamEvent('WA', issue.key));
    expect(teamEvent).toMatchObject({ outcome: 'caught', actorAccountId: 'unknown' });
    expect(await h.store.list(KEY.myEventPrefix('WA', 'unknown'))).toHaveLength(0);
    expect(await h.store.get(KEY.myEvent('WA', 'unknown', issue.key))).toBeUndefined();
  });

  it('reveals (rather than re-claims) a validator-blocked decoy', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    await expect(h.jira.approveIssueInJira(decoyKey, DEVI)).rejects.toThrow(/This was a decoy/);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'revealed', outcome: 'missed', via: 'validator_block', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.claim).toMatchObject({ outcome: 'missed', via: 'validator_block', actorAccountId: DEVI });
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: false,
      alertRaised: false,
    });
  });

  it('heals missing result events on a complete revealed decoy without touching Jira', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    await h.jira.rejectIssueInJira(decoyKey, MARCUS);
    expect((await reconcileDecoy(revealDeps(h), 'WA', decoyKey)).action).toBe('claimed');
    // Lose the events, as if the store write had failed at the time.
    await h.store.delete(KEY.teamEvent('WA', decoyKey));
    await h.store.delete(KEY.myEvent('WA', MARCUS, decoyKey));
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);

    const callsBefore = h.jira.calls.length;
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'revealed', outcome: 'caught', via: 'rejected', errors: [] });
    expect(h.jira.calls.slice(callsBefore)).toEqual([{ op: 'getIssue', subject: decoyKey }]);
    const teamEvent = await h.store.get(KEY.teamEvent('WA', decoyKey));
    expect(teamEvent).toMatchObject({ outcome: 'caught', via: 'rejected', actorAccountId: MARCUS });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toEqual(teamEvent);
  });

  it('deletes the hidden record when an unclaimed decoy issue no longer exists', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    h.jira.hardDelete(decoyKey);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'deleted', errors: [] });
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toBeUndefined();
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(0);
    expect(await listAlerts(h.store, 'WA')).toEqual([]);
  });

  it('keeps claimed result events when a claimed decoy issue no longer exists', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    await expect(h.jira.approveIssueInJira(decoyKey, MARCUS)).rejects.toThrow(/This was a decoy/);
    h.jira.hardDelete(decoyKey);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'deleted', errors: [] });
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toBeUndefined();
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ outcome: 'missed', via: 'validator_block', actorAccountId: MARCUS });
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toBeDefined();
  });

  it('treats a Jira 404 when fetching the issue as a deleted issue', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    h.jira.getIssueNullOnMissing = false;
    h.jira.hardDelete(decoyKey);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'deleted', errors: [] });
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toBeUndefined();
  });

  it('returns an error when the decoy record or the issue cannot be read', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    const deps = revealDeps(h);

    h.store.failNext('get', 1, { match: /^v1:decoy:/ });
    expect(await reconcileDecoy(deps, 'WA', decoyKey)).toEqual({
      issueKey: decoyKey,
      action: 'error',
      errors: [`Could not read decoy record: Injected get failure for ${KEY.decoy('WA', decoyKey)}`],
    });

    h.jira.failNext('getIssue', 1, { match: exact(decoyKey) });
    expect(await reconcileDecoy(deps, 'WA', decoyKey)).toEqual({
      issueKey: decoyKey,
      action: 'error',
      errors: [`Could not fetch issue: Injected getIssue failure for ${decoyKey}`],
    });
    expect(await h.store.get(KEY.claim('WA', decoyKey))).toBeUndefined();
  });

  it('returns an error when the outcome claim cannot be saved', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    await h.jira.rejectIssueInJira(decoyKey, MARCUS);
    h.store.failNext('setIfAbsent', 1, { match: /^v1:claim:/ });
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result.action).toBe('error');
    expect(result.errors).toEqual([`Could not claim outcome: Injected setIfAbsent failure for ${KEY.claim('WA', decoyKey)}`]);
    expect((await h.jira.getIssue(decoyKey))?.fields.labels).not.toContain('decoy');
    expect(h.jira.commentsSnapshot(decoyKey)).toHaveLength(0);
  });

  it('uses an outcome already claimed by another writer and reveals with that claim', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    await h.jira.rejectIssueInJira(decoyKey, MARCUS);
    // Someone (the event handler) wrote the claim key first, but the record was not updated yet.
    const existing = claim(decoyKey, { actorAccountId: SOFIA, outcome: 'caught', via: 'rejected' });
    h.store.seed(KEY.claim('WA', decoyKey), existing);

    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'revealed', outcome: 'caught', via: 'rejected', errors: [] });
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    expect(stored?.claim).toEqual(existing);
    expect(stored?.actorAccountId).toBe(SOFIA);
    expect(isRevealComplete(stored!)).toBe(true);
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ actorAccountId: SOFIA, outcome: 'caught' });
    expect(await h.store.get(KEY.myEvent('WA', SOFIA, decoyKey))).toBeDefined();
    expect(await h.store.get(KEY.myEvent('WA', MARCUS, decoyKey))).toBeUndefined();
  });

  it('treats a decoy that reaches Approved after being caught as a fresh escape', async () => {
    const h = new Harness();
    const { decoyKey, record } = await plantDecoy(h);
    await h.jira.rejectIssueInJira(decoyKey, MARCUS);
    expect((await reconcileDecoy(revealDeps(h), 'WA', decoyKey)).action).toBe('claimed');
    // Reopened, then forced to Approved bypassing the validator.
    h.jira.forceStatus(decoyKey, 'Open', MARCUS);
    h.jira.forceStatus(decoyKey, 'Approved', SOFIA);

    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    expect(result).toEqual({ issueKey: decoyKey, action: 'revealed', outcome: 'caught', via: 'rejected', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Rejected');
    const alerts = await listAlerts(h.store, 'WA');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'escape', dedupeKey: `escape-${decoyKey}` });
    const stored = await h.store.get<DecoyRecord>(KEY.decoy('WA', decoyKey));
    // The original outcome (caught) is kept, but the escape was repaired: alert + reopen flags set.
    expect(stored?.claim).toMatchObject({ outcome: 'caught', via: 'rejected', actorAccountId: MARCUS });
    expect(stored?.sideEffects).toEqual({
      labelApplied: true,
      commentPosted: true,
      closed: true,
      reopened: true,
      alertRaised: true,
    });
    const comments = h.jira.commentsSnapshot(decoyKey);
    expect(comments).toHaveLength(2);
    expect(adfToPlain(comments[0]!.body)).toMatch(/^Good catch\. That was a decoy\./);
    expect(adfToPlain(comments[1]!.body)).toBe(
      `Wide Awake: this was a decoy that reached Approved. ${record.explanation} Nothing should be approved or paid. A project admin has been alerted.`,
    );
    // Events stay pinned to the first outcome.
    expect(await h.store.get(KEY.teamEvent('WA', decoyKey))).toMatchObject({ outcome: 'caught', actorAccountId: MARCUS });
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(1);
  });

  it('stays pending when a claim key exists but the decoy is still open with no claim on its record', async () => {
    const h = new Harness();
    const { decoyKey } = await plantDecoy(h);
    // The decoy is still in Open and another process wrote a claim key (for example a validator miss in progress).
    const existing = claim(decoyKey, { outcome: 'missed', via: 'validator_block', actorAccountId: MARCUS });
    h.store.seed(KEY.claim('WA', decoyKey), existing);
    const result = await reconcileDecoy(revealDeps(h), 'WA', decoyKey);
    // There is a claim key but no target status and no claim on the record: nothing to do yet.
    expect(result).toEqual({ issueKey: decoyKey, action: 'pending', errors: [] });
    expect(h.jira.statusOf(decoyKey)).toBe('Open');
    expect(await h.store.get(KEY.decoy('WA', decoyKey))).toMatchObject({ status: 'pending' });
  });
});

describe('reconcileProject', () => {
  function seedRecord(h: Harness, issueKey: string, overrides: Partial<DecoyRecord> = {}): DecoyRecord {
    const record = decoyRecord(issueKey, overrides);
    h.store.seed(KEY.decoy('WA', issueKey), record);
    return record;
  }

  it('reconciles pending, claimed and deleted decoys and reports a summary', async () => {
    const h = new Harness();
    // a) still open -> pending
    const a = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, a.key);
    // b) rejected in Jira without trigger -> claimed and revealed
    const b = h.jira.seedRejected('WA', requestFields(openRequestSpec(2)));
    seedRecord(h, b.key);
    // c) issue deleted -> record removed
    const c = h.jira.seed('WA', requestFields(openRequestSpec(3)));
    seedRecord(h, c.key);
    h.jira.hardDelete(c.key);

    const summary = await reconcileProject(revealDeps(h), 'wa');
    expect(summary).toEqual({ reconciled: 3, revealed: 0, claimed: 1, deleted: 1, pending: 1, errors: [] });
    expect(h.jira.statusOf(a.key)).toBe('Open');
    expect(h.jira.statusOf(b.key)).toBe('Rejected');
    expect((await h.jira.getIssue(b.key))?.fields.labels).toContain('decoy');
    expect(await h.store.get(KEY.decoy('WA', c.key))).toBeUndefined();
    expect(await h.store.get(KEY.decoy('WA', a.key))).toMatchObject({ status: 'pending' });
    expect(await h.store.get(KEY.decoy('WA', b.key))).toMatchObject({ status: 'revealed', outcome: 'caught' });
  });

  it('skips probes, invalid issue keys and completed decoys older than 24 hours', async () => {
    const h = new Harness();
    const probe = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, probe.key, { isProbe: true, createdBy: 'wiring' });

    h.store.seed(KEY.decoy('WA', 'not-a-real-key'), decoyRecord('not-a-real-key'));

    const old = h.jira.seedRejected('WA', requestFields(openRequestSpec(2)));
    seedRecord(h, old.key, {
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      revealedAt: '2027-01-03T08:00:00.000Z', // 25 hours before the clock
      claim: claim(old.key, { at: '2027-01-03T08:00:00.000Z' }),
      sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
    });

    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary).toEqual({ reconciled: 0, revealed: 0, claimed: 0, deleted: 0, pending: 0, errors: [] });
    expect(h.jira.calls).toEqual([]);
  });

  it('rechecks completed decoys within the 24 hour window', async () => {
    const h = new Harness();
    const fresh = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    const revealedAt = new Date(h.clock.now() - 23 * 60 * 60 * 1000).toISOString();
    seedRecord(h, fresh.key, {
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      revealedAt,
      claim: claim(fresh.key, { at: revealedAt }),
      sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
    });

    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary).toEqual({ reconciled: 1, revealed: 1, claimed: 0, deleted: 0, pending: 0, errors: [] });
    expect(h.jira.calls.map((call) => call.op)).toEqual(['getIssue']);
    // Missing events were healed.
    expect(await h.store.get(KEY.teamEvent('WA', fresh.key))).toMatchObject({ outcome: 'caught', via: 'rejected' });
  });

  it('rechecks a completed record whose revealedAt is unreadable', async () => {
    const h = new Harness();
    const issue = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, issue.key, {
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      revealedAt: 'not-a-date',
      claim: claim(issue.key, { at: '2027-01-04T08:00:00.000Z' }),
      sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
    });
    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary.reconciled).toBe(1);
    expect(summary.revealed).toBe(1);
  });

  it('stops after maxIssues records have been examined', async () => {
    const h = new Harness();
    for (let i = 0; i < 5; i += 1) {
      const issue = h.jira.seed('WA', requestFields(openRequestSpec(i)));
      seedRecord(h, issue.key);
    }
    const first = await reconcileProject(revealDeps(h), 'WA', { maxIssues: 2 });
    expect(first).toEqual({ reconciled: 2, revealed: 0, claimed: 0, deleted: 0, pending: 2, errors: [] });
    expect(h.jira.calls.filter((call) => call.op === 'getIssue')).toHaveLength(2);

    const none = await reconcileProject(revealDeps(h), 'WA', { maxIssues: 0 });
    expect(none.reconciled).toBe(0);
  });

  it('prefixes per-record errors with the issue key and counts skipped records as pending', async () => {
    const h = new Harness();
    const corrupt = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, corrupt.key, { workflow: undefined as unknown as WorkflowSnapshot });
    const failing = h.jira.seed('WA', requestFields(openRequestSpec(2)));
    seedRecord(h, failing.key);
    h.jira.failNext('getIssue', 1, { match: exact(failing.key) });

    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary.reconciled).toBe(2);
    expect(summary.pending).toBe(1); // the corrupt record's "skipped" action counts as not reconciled
    expect(summary.errors).toEqual([
      `${corrupt.key}: Decoy record ${corrupt.key} is incomplete and was left untouched.`,
      `${failing.key}: Could not fetch issue: Injected getIssue failure for ${failing.key}`,
    ]);
  });

  it('reports a listing failure and returns zeros', async () => {
    const h = new Harness();
    h.store.failNext('list', 1, { match: /^v1:decoy:/ });
    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary).toEqual({
      reconciled: 0,
      revealed: 0,
      claimed: 0,
      deleted: 0,
      pending: 0,
      errors: ['Could not list decoys: Injected list failure for v1:decoy:WA:'],
    });
  });

  it('ignores records in other projects', async () => {
    const h = new Harness();
    const other = h.jira.addProject({ key: 'WB', id: '20000', name: 'Other', admins: [] });
    const wbIssue = h.jira.seed(other.key, requestFields(openRequestSpec(1)));
    h.store.seed(KEY.decoy('WB', wbIssue.key), decoyRecord(wbIssue.key, { projectKey: 'WB' }));
    const summary = await reconcileProject(revealDeps(h), 'WA');
    expect(summary.reconciled).toBe(0);
    expect(h.jira.calls).toEqual([]);
  });
});

describe('reconcileOpenDecoys', () => {
  function seedRecord(h: Harness, issueKey: string, overrides: Partial<DecoyRecord> = {}): void {
    h.store.seed(KEY.decoy('WA', issueKey), decoyRecord(issueKey, overrides));
  }

  it('reconciles at most the 12 newest records by default', async () => {
    const h = new Harness();
    const keys: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const issue = h.jira.seed('WA', requestFields(openRequestSpec(i)));
      keys.push(issue.key);
      const createdAt = new Date(Date.UTC(2027, 0, 4, 8, i, 0)).toISOString();
      seedRecord(h, issue.key, { createdAt });
    }
    const summary = await reconcileOpenDecoys(revealDeps(h), 'WA');
    expect(summary.reconciled).toBe(12);
    expect(summary.pending).toBe(12);
    const fetched = h.jira.calls.filter((call) => call.op === 'getIssue').map((call) => call.subject);
    // Newest 12 are minutes 3..14; the three oldest (0, 1, 2) are left for the next pass.
    const newestTwelve = keys.slice(3);
    expect(fetched.sort()).toEqual([...newestTwelve].sort());
  });

  it('honours an explicit limit and skips completed records outside the recheck window', async () => {
    const h = new Harness();
    const old = h.jira.seedRejected('WA', requestFields(openRequestSpec(100)));
    seedRecord(h, old.key, {
      createdAt: '2027-01-04T08:59:00.000Z', // newest, but complete and older than 24h
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      revealedAt: '2027-01-01T08:00:00.000Z',
      claim: claim(old.key, { at: '2027-01-01T08:00:00.000Z' }),
      sideEffects: { labelApplied: true, commentPosted: true, closed: true, reopened: false, alertRaised: false },
    });
    for (let i = 0; i < 4; i += 1) {
      const issue = h.jira.seed('WA', requestFields(openRequestSpec(i)));
      seedRecord(h, issue.key, { createdAt: new Date(Date.UTC(2027, 0, 4, 8, i, 0)).toISOString() });
    }
    const summary = await reconcileOpenDecoys(revealDeps(h), 'WA', { limit: 2 });
    expect(summary.reconciled).toBe(2);
    expect(summary.pending).toBe(2);
    expect(h.jira.calls.filter((call) => call.op === 'getIssue').map((call) => call.subject)).not.toContain(old.key);
  });

  it('skips probe records and reports listing failures', async () => {
    const h = new Harness();
    const probe = h.jira.seed('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, probe.key, { isProbe: true, createdBy: 'wiring' });
    const summary = await reconcileOpenDecoys(revealDeps(h), 'WA');
    expect(summary).toEqual({ reconciled: 0, revealed: 0, claimed: 0, deleted: 0, pending: 0, errors: [] });
    expect(h.jira.calls).toEqual([]);

    h.store.failNext('list', 1, { match: /^v1:decoy:/ });
    const failed = await reconcileOpenDecoys(revealDeps(h), 'WA');
    expect(failed.errors).toEqual(['Could not list decoys: Injected list failure for v1:decoy:WA:']);
  });

  it('claims and reveals decoys found during the scan, including escapes', async () => {
    const h = new Harness();
    const caught = h.jira.seedRejected('WA', requestFields(openRequestSpec(1)));
    seedRecord(h, caught.key);
    const escape = h.jira.seed('WA', requestFields(openRequestSpec(2)));
    seedRecord(h, escape.key);
    h.jira.forceStatus(escape.key, 'Approved', SOFIA);
    const summary = await reconcileOpenDecoys(revealDeps(h), 'WA');
    expect(summary).toEqual({ reconciled: 2, revealed: 0, claimed: 2, deleted: 0, pending: 0, errors: [] });
    expect(h.jira.statusOf(escape.key)).toBe('Rejected');
    expect(await listAlerts(h.store, 'WA')).toHaveLength(1);
    // Both results are recorded once each.
    expect(await h.store.list(KEY.teamEventPrefix('WA'))).toHaveLength(2);
  });
});
