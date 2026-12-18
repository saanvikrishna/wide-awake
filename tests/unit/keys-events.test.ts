import { describe, expect, it } from 'vitest';
import {
  buildDecoyEvent,
  claimOutcome,
  dismissAlert,
  ensureOutcomeEvents,
  extractEventPayload,
  isCountableApprover,
  listAlerts,
  makeAlertDedupeKey,
  raiseAlert,
  sanitizeAccountId,
} from '@core/events';
import {
  decodeKeyPart,
  encodeKeyPart,
  isIssueKey,
  KEY,
  normalizeIssueKey,
  normalizeProjectKey,
  projectKeyFromIssueKey,
} from '@core/keys';
import { emptySideEffects, type DecoyRecord, type OutcomeClaim } from '@core/types';
import { MemoryKvStore } from '../helpers/memoryKv';

function record(overrides: Partial<DecoyRecord> = {}): DecoyRecord {
  return {
    version: 1,
    issueKey: 'WA-150',
    projectKey: 'WA',
    createdAt: '2027-01-04T09:00:00.000Z',
    createdBy: 'worker',
    rule: 'amount_mismatch',
    explanation: 'The text says £1,680 but the amount says £16,800.',
    blockMessage: 'Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid.',
    workflow: {
      openStatusName: 'Open',
      approveStatusName: 'Approved',
      rejectStatusName: 'Rejected',
      approveTransitionName: 'Approve',
      rejectTransitionName: 'Reject',
      reopenTransitionName: 'Reopen',
    },
    status: 'pending',
    sideEffects: emptySideEffects(),
    ...overrides,
  };
}

function claim(overrides: Partial<OutcomeClaim> = {}): OutcomeClaim {
  return {
    version: 1,
    projectKey: 'WA',
    issueKey: 'WA-150',
    outcome: 'caught',
    via: 'rejected',
    actorAccountId: 'approver-marcus',
    at: '2027-01-04T10:00:00.000Z',
    ...overrides,
  };
}

describe('key normalisation', () => {
  it('normalises project and issue keys', () => {
    expect(normalizeProjectKey(' wa ')).toBe('WA');
    expect(normalizeProjectKey(undefined as unknown as string)).toBe('');
    expect(normalizeIssueKey(' wa-123 ')).toBe('WA-123');
  });

  it('extracts project keys from issue keys and validates issue key shape', () => {
    expect(projectKeyFromIssueKey('wa-12')).toBe('WA');
    expect(projectKeyFromIssueKey('OPS_TEAM-9')).toBe('OPS_TEAM');
    expect(projectKeyFromIssueKey('WA-12-3')).toBeNull();
    expect(projectKeyFromIssueKey('not-an-issue')).toBeNull();
    expect(projectKeyFromIssueKey('1WA-2')).toBeNull();
    expect(isIssueKey('wa-1')).toBe(true);
    expect(isIssueKey('OPS_2-10')).toBe(true);
    expect(isIssueKey('WA')).toBe(false);
    expect(isIssueKey('WA-')).toBe(false);
    expect(isIssueKey('')).toBe(false);
  });
});

describe('account key encoding', () => {
  it('round-trips arbitrary unicode and punctuation', () => {
    for (const value of ['approver-marcus', '557058:0f1e2d3c-4b5a', 'a:b:c', 'user@example.test', 'Ünïcødé-✓', '005f-test-005f']) {
      expect(decodeKeyPart(encodeKeyPart(value))).toBe(value);
    }
    const encoded = encodeKeyPart('a:b');
    expect(encoded).toMatch(/^[0-9a-f]+$/);
    expect(encoded).not.toContain(':');
  });

  it('maps the empty string to 00 and decodes invalid hex to an empty string', () => {
    expect(encodeKeyPart('')).toBe('00');
    expect(decodeKeyPart('zz')).toBe('');
    expect(decodeKeyPart('abc')).toBe('');
  });

  it('keeps one approver prefix from matching another approver or project', () => {
    const marcus = KEY.myEvent('WA', 'approver-marcus', 'WA-150');
    const sofia = KEY.myEvent('WA', 'approver-sofia', 'WA-150');
    expect(marcus.startsWith(KEY.myEventPrefix('WA', 'approver-marcus'))).toBe(true);
    expect(marcus.startsWith(KEY.myEventPrefix('WA', 'approver-sofia'))).toBe(false);
    expect(marcus.startsWith(KEY.myEventPrefix('WA', 'approver'))).toBe(false);
    expect(sofia.startsWith(KEY.myEventPrefix('WA', 'approver-m'))).toBe(false);
    // Colons in an account ID cannot bleed into the issue-key segment because they are hex encoded.
    expect(KEY.myEvent('WA', 'a:b', 'WA-150').startsWith(KEY.myEventPrefix('WA', 'a'))).toBe(false);
    expect(KEY.myEvent('WA', 'approver-marcus', 'WA-150').startsWith(KEY.myEventPrefix('WB', 'approver-marcus'))).toBe(false);
  });

  it('normalises key inputs so the same logical key always maps to one storage key', () => {
    expect(KEY.decoy('wa', 'wa-5')).toBe(KEY.decoy(' WA ', ' WA-5 '));
    expect(KEY.claim('wa', 'wa-5')).toBe('v1:claim:WA:WA-5');
    expect(KEY.teamEvent('wa', 'wa-5')).toBe('v1:evt:WA:WA-5');
    expect(KEY.alert('wa', 'escape-WA-5')).toBe('v1:alert:WA:escape-WA-5');
    expect(KEY.revealLock('wa', 'wa-5')).toBe('v1:lock:WA:WA-5');
    expect(KEY.setup('wa')).toBe('v1:setup:WA');
    expect(KEY.lease('wa')).toBe('v1:lease:WA');
    expect(KEY.practiceLock('wa', 'a')).toBe('v1:practice-lock:WA:61');
    expect(KEY.practiceBatch('wa', 'a')).toBe('v1:practice-batch:WA:61');
    expect(KEY.workerStatus('wa')).toBe('v1:worker:WA');
  });

  it('keeps key families in isolated prefixes', () => {
    const keys = [
      KEY.setup('WA'),
      KEY.decoy('WA', 'WA-1'),
      KEY.claim('WA', 'WA-1'),
      KEY.teamEvent('WA', 'WA-1'),
      KEY.myEvent('WA', 'approver-marcus', 'WA-1'),
      KEY.alert('WA', 'escape-WA-1'),
      KEY.lease('WA'),
      KEY.practiceLock('WA', 'approver-marcus'),
      KEY.practiceBatch('WA', 'approver-marcus'),
      KEY.revealLock('WA', 'WA-1'),
      KEY.workerStatus('WA'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => key.startsWith(KEY.decoyPrefix('WA')))).toEqual([KEY.decoy('WA', 'WA-1')]);
    expect(keys.filter((key) => key.startsWith(KEY.teamEventPrefix('WA')))).toEqual([KEY.teamEvent('WA', 'WA-1')]);
    expect(keys.filter((key) => key.startsWith(KEY.myEventPrefix('WA', 'approver-marcus')))).toEqual([
      KEY.myEvent('WA', 'approver-marcus', 'WA-1'),
    ]);
    expect(keys.filter((key) => key.startsWith(KEY.alertPrefix('WA')))).toEqual([KEY.alert('WA', 'escape-WA-1')]);
    expect(KEY.setupPrefix()).toBe('v1:setup:');
    expect(KEY.decoy('WB', 'WB-1').startsWith(KEY.decoyPrefix('WA'))).toBe(false);
    expect(KEY.alert('WB', 'x').startsWith(KEY.alertPrefix('WA'))).toBe(false);
  });
});

describe('payload and actor helpers', () => {
  it('extracts only plain object payloads', () => {
    expect(extractEventPayload({ a: 1 })).toEqual({ a: 1 });
    expect(extractEventPayload(null)).toBeNull();
    expect(extractEventPayload('x')).toBeNull();
    expect(extractEventPayload([1])).toBeNull();
    expect(extractEventPayload(7)).toBeNull();
  });

  it('sanitises account IDs and decides who counts as an approver', () => {
    expect(sanitizeAccountId('  abc  ')).toBe('abc');
    expect(sanitizeAccountId('')).toBe('unknown');
    expect(sanitizeAccountId(undefined)).toBe('unknown');
    expect(sanitizeAccountId(42)).toBe('unknown');
    expect(isCountableApprover('abc')).toBe(true);
    expect(isCountableApprover(' unknown ')).toBe(false);
    expect(isCountableApprover('unknown')).toBe(false);
    expect(isCountableApprover('')).toBe(false);
    expect(isCountableApprover('   ')).toBe(false);
    expect(isCountableApprover(undefined)).toBe(false);
    expect(isCountableApprover(null)).toBe(false);
  });
});

describe('claimOutcome', () => {
  it('lets the first writer win and returns the stored claim to later writers', async () => {
    const store = new MemoryKvStore();
    const first = await claimOutcome(store, 'wa', 'WA-150', 'missed', 'validator_block', 'approver-marcus', '2027-01-04T10:00:00.000Z');
    expect(first.won).toBe(true);
    expect(first.claim).toMatchObject({ projectKey: 'WA', outcome: 'missed', via: 'validator_block', actorAccountId: 'approver-marcus' });

    const second = await claimOutcome(store, 'WA', 'wa-150', 'caught', 'rejected', 'approver-sofia', '2027-01-04T10:01:00.000Z');
    expect(second.won).toBe(false);
    expect(second.claim).toEqual(first.claim);
    expect(await store.get(KEY.claim('WA', 'WA-150'))).toEqual(first.claim);
  });

  it('sanitises a blank actor to unknown on the stored claim', async () => {
    const store = new MemoryKvStore();
    const result = await claimOutcome(store, 'WA', 'WA-150', 'caught', 'rejected', '   ', '2027-01-04T10:00:00.000Z');
    expect(result.claim.actorAccountId).toBe('unknown');
  });

  it('falls back to the proposed claim when the existing claim entry is malformed', async () => {
    const store = new MemoryKvStore();
    store.seed(KEY.claim('WA', 'WA-150'), { version: 99, outcome: 'caught' });
    const result = await claimOutcome(store, 'WA', 'WA-150', 'missed', 'validator_block', 'approver-marcus', '2027-01-04T10:00:00.000Z');
    expect(result.won).toBe(false);
    expect(result.claim.outcome).toBe('missed');
    expect(await store.get(KEY.claim('WA', 'WA-150'))).toEqual({ version: 99, outcome: 'caught' });
  });

  it('propagates storage failures so callers can decide how to fail safe', async () => {
    const store = new MemoryKvStore();
    store.failNext('setIfAbsent');
    await expect(
      claimOutcome(store, 'WA', 'WA-150', 'caught', 'rejected', 'approver-marcus', '2027-01-04T10:00:00.000Z'),
    ).rejects.toThrow(/Injected setIfAbsent/);
  });
});

describe('outcome events', () => {
  it('builds an event from the decoy record and claim', () => {
    const event = buildDecoyEvent(record({ practice: true, rule: 'date_order' }), claim({ outcome: 'caught', via: 'rejected' }));
    expect(event).toEqual({
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-marcus',
      at: '2027-01-04T10:00:00.000Z',
      rule: 'date_order',
      practice: true,
      explanation: 'The text says £1,680 but the amount says £16,800.',
    });
    expect(buildDecoyEvent(record({ practice: undefined }), claim()).practice).toBe(false);
  });

  it('writes one team event and one private event at deterministic keys', async () => {
    const store = new MemoryKvStore();
    const decoy = record();
    const outcome = claim();
    const first = await ensureOutcomeEvents(store, decoy, outcome);
    expect(first.teamEvent).toMatchObject({ issueKey: 'WA-150', outcome: 'caught', actorAccountId: 'approver-marcus' });
    expect(first.myEvent).toEqual(first.teamEvent);
    expect(await store.get(KEY.teamEvent('WA', 'WA-150'))).toEqual(first.teamEvent);
    expect(await store.get(KEY.myEvent('WA', 'approver-marcus', 'WA-150'))).toEqual(first.myEvent);

    // A second call with a different claim never double counts or overwrites.
    const second = await ensureOutcomeEvents(
      store,
      decoy,
      claim({ outcome: 'missed', via: 'validator_block', actorAccountId: 'approver-sofia', at: '2027-01-05T00:00:00.000Z' }),
    );
    expect(second.teamEvent).toEqual(first.teamEvent);
    const team = await store.list(KEY.teamEventPrefix('WA'));
    expect(team).toHaveLength(1);
    const mine = await store.list(KEY.myEventPrefix('WA', 'approver-marcus'));
    expect(mine).toHaveLength(1);
    expect(await store.list(KEY.myEventPrefix('WA', 'approver-sofia'))).toHaveLength(0);
  });

  it('pins events to the actor of the first stored team event', async () => {
    const store = new MemoryKvStore();
    store.seed(KEY.teamEvent('WA', 'WA-150'), {
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-first',
      at: '2027-01-04T10:00:00.000Z',
      rule: 'amount_mismatch',
      practice: false,
      explanation: 'x',
    });
    const result = await ensureOutcomeEvents(store, record(), claim({ actorAccountId: 'approver-second' }));
    expect(result.teamEvent?.actorAccountId).toBe('approver-first');
    expect(result.myEvent?.actorAccountId).toBe('approver-first');
    expect(await store.get(KEY.myEvent('WA', 'approver-second', 'WA-150'))).toBeUndefined();
    expect(await store.get(KEY.myEvent('WA', 'approver-first', 'WA-150'))).toBeDefined();
  });

  it('does not create a private event or count an unknown actor, but still writes the team event', async () => {
    const store = new MemoryKvStore();
    const result = await ensureOutcomeEvents(store, record(), claim({ actorAccountId: 'unknown' }));
    expect(result.teamEvent).toMatchObject({ actorAccountId: 'unknown' });
    expect(result.myEvent).toBeUndefined();
    expect(await store.get(KEY.teamEvent('WA', 'WA-150'))).toBeDefined();
    expect(await store.list(KEY.myEventPrefix('WA', 'unknown'))).toHaveLength(0);
  });

  it('sanitises a blank claim actor to unknown in the stored team event', async () => {
    const store = new MemoryKvStore();
    const result = await ensureOutcomeEvents(store, record(), claim({ actorAccountId: '' }));
    expect(result.teamEvent?.actorAccountId).toBe('unknown');
    expect(result.myEvent).toBeUndefined();
  });

  it('swallows storage failures with warnings so reveal can continue', async () => {
    const store = new MemoryKvStore();
    const warnings: string[] = [];
    const logger = { info() {}, warn: (m: string) => warnings.push(m), error() {} };
    store.failNext('get', 1, { match: /^v1:evt:/ });
    store.failNext('setIfAbsent', 1, { match: /^v1:evt:/ });
    const result = await ensureOutcomeEvents(store, record(), claim(), logger);
    expect(result.teamEvent).toBeUndefined();
    expect(result.myEvent).toBeDefined();
    expect(warnings).toContain('Could not write team event');

    const store2 = new MemoryKvStore();
    store2.failNext('get', 1, { match: /^v1:my:/ });
    store2.failNext('setIfAbsent', 1, { match: /^v1:my:/ });
    const result2 = await ensureOutcomeEvents(store2, record(), claim(), logger);
    expect(result2.teamEvent).toBeDefined();
    expect(result2.myEvent).toBeUndefined();
    expect(warnings).toContain('Could not write private event');
  });

  it('reuses an existing private event instead of replacing it', async () => {
    const store = new MemoryKvStore();
    const existing = {
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-marcus',
      at: '2027-01-01T00:00:00.000Z',
      rule: 'amount_mismatch',
      practice: false,
      explanation: 'original',
    };
    store.seed(KEY.myEvent('WA', 'approver-marcus', 'WA-150'), existing);
    const result = await ensureOutcomeEvents(store, record(), claim({ at: '2027-01-04T10:00:00.000Z' }));
    expect(result.teamEvent?.at).toBe('2027-01-04T10:00:00.000Z');
    expect(result.myEvent).toEqual(existing);
  });
});

describe('admin alerts', () => {
  it('builds safe dedupe keys', () => {
    expect(makeAlertDedupeKey('escape', 'WA-150')).toBe('escape-WA-150');
    expect(makeAlertDedupeKey('reveal_failed', 'WA-150', 'unexpected status')).toBe('reveal_failed-WA-150-unexpected_status');
    expect(makeAlertDedupeKey('escape', 'a/b:c d')).toBe('escape-a_b_c_d');
    expect(makeAlertDedupeKey('escape', 'x'.repeat(200))).toHaveLength(120);
  });

  it('raises an alert once and lists alerts newest first', async () => {
    const store = new MemoryKvStore();
    expect(await raiseAlert(store, 'wa', 'escape-WA-1', 'WA-1', 'escape', 'first', '2027-01-01T00:00:00.000Z')).toBe(true);
    expect(await raiseAlert(store, 'WA', 'escape-WA-1', 'WA-1', 'escape', 'changed', '2027-01-02T00:00:00.000Z')).toBe(true);
    expect(await raiseAlert(store, 'WA', 'escape-WA-2', 'WA-2', 'escape', 'second', '2027-01-02T00:00:00.000Z', 'custom')).toBe(true);
    expect(await raiseAlert(store, 'WB', 'escape-WB-1', 'WB-1', 'orphan_decoy', 'other project', '2027-01-03T00:00:00.000Z')).toBe(true);

    const alerts = await listAlerts(store, 'wa');
    expect(alerts.map((a) => a.dedupeKey)).toEqual(['escape-WA-2', 'escape-WA-1']);
    expect(alerts[1]?.message).toBe('first');
    expect(alerts[1]?.createdBy).toBe('wide-awake');
    expect(alerts[0]?.createdBy).toBe('custom');
    expect(alerts[0]?.projectKey).toBe('WA');
  });

  it('ignores malformed alert entries and returns false when saving fails', async () => {
    const store = new MemoryKvStore();
    store.seed(KEY.alert('WA', 'broken'), { version: 2, dedupeKey: 'broken' });
    store.seed(KEY.alert('WA', 'nokey'), { version: 1 });
    expect(await listAlerts(store, 'WA')).toEqual([]);
    store.failNext('get', 1, { match: /^v1:alert:/ });
    expect(await raiseAlert(store, 'WA', 'new', 'WA-9', 'worker_error', 'x', '2027-01-01T00:00:00.000Z')).toBe(false);
  });

  it('dismisses alerts only with a safe dedupe key', async () => {
    const store = new MemoryKvStore();
    await raiseAlert(store, 'WA', 'escape-WA-1', 'WA-1', 'escape', 'first', '2027-01-01T00:00:00.000Z');
    expect(await dismissAlert(store, 'WA', 'escape-WA-1')).toBe(true);
    expect(await listAlerts(store, 'WA')).toEqual([]);
    expect(await dismissAlert(store, 'WA', '../escape')).toBe(false);
    expect(await dismissAlert(store, 'WA', '')).toBe(false);
    expect(await dismissAlert(store, 'WA', 'a'.repeat(121))).toBe(false);
    expect(await dismissAlert(store, 'WA', 'valid.key-1_2')).toBe(true);
  });
});
