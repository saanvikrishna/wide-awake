import { describe, expect, it } from 'vitest';
import { KEY } from '@core/keys';
import { isoNow, silentLogger, type Logger } from '@core/store';
import { emptySideEffects, type DecoyRecord } from '@core/types';
import {
  extractValidatorActor,
  extractValidatorIssueKey,
  handleValidator,
  isUsableDecoyRecord,
  recordValidatorMiss,
  VALIDATOR_ALLOW,
  type ValidatorDeps,
} from '@core/validator';
import { MemoryKvStore } from '../helpers/memoryKv';

const NOW = Date.UTC(2027, 0, 4, 9, 0, 0);
const BLOCK_MESSAGE =
  'Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid.';

function makeDeps(store = new MemoryKvStore(), logger?: Logger): ValidatorDeps {
  return { store, clock: { now: () => NOW }, ...(logger ? { logger } : {}) };
}

function payload(key = 'WA-150', actor = 'approver-marcus'): Record<string, unknown> {
  return { issue: { key }, user: { accountId: actor } };
}

function decoy(overrides: Partial<DecoyRecord> = {}): DecoyRecord {
  return {
    version: 1,
    issueKey: 'WA-150',
    issueId: '20001',
    projectKey: 'WA',
    createdAt: '2027-01-04T08:00:00.000Z',
    createdBy: 'worker',
    practice: false,
    rule: 'amount_mismatch',
    sourceIssueKey: 'WA-110',
    explanation: 'The text says £1,680 but the amount says £16,800.',
    blockMessage: BLOCK_MESSAGE,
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

function seedDecoy(store: MemoryKvStore, record: DecoyRecord = decoy()): DecoyRecord {
  store.seed(KEY.decoy(record.projectKey, record.issueKey), record);
  return record;
}

describe('validator payload helpers', () => {
  it('extracts and normalises the issue key from the event payload', () => {
    expect(extractValidatorIssueKey({ issue: { key: ' wa-150 ' } })).toBe('WA-150');
    expect(extractValidatorIssueKey({ issue: { key: 'OPS_2-7' } })).toBe('OPS_2-7');
    expect(extractValidatorIssueKey({ issue: { key: 'WA' } })).toBeNull();
    expect(extractValidatorIssueKey({ issue: { key: 'WA-abc' } })).toBeNull();
    expect(extractValidatorIssueKey({ issue: { key: 42 } })).toBeNull();
    expect(extractValidatorIssueKey({ issue: {} })).toBeNull();
    expect(extractValidatorIssueKey({})).toBeNull();
    expect(extractValidatorIssueKey(null)).toBeNull();
    expect(extractValidatorIssueKey('WA-150')).toBeNull();
    expect(extractValidatorIssueKey(['WA-150'])).toBeNull();
  });

  it('extracts the actor from several payload shapes, preferring user.accountId', () => {
    expect(extractValidatorActor({ user: { accountId: ' approver-marcus ' } })).toBe('approver-marcus');
    expect(extractValidatorActor({ context: { user: { accountId: 'ctx-user' } } })).toBe('ctx-user');
    expect(extractValidatorActor({ actor: { accountId: 'actor-user' } })).toBe('actor-user');
    expect(extractValidatorActor({ author: { accountId: 'author-user' } })).toBe('author-user');
    expect(
      extractValidatorActor({
        user: { accountId: '   ' },
        context: { user: { accountId: 'ctx-user' } },
        actor: { accountId: 'actor-user' },
      }),
    ).toBe('ctx-user');
    expect(extractValidatorActor({ user: { accountId: 42 }, actor: { accountId: 'actor-user' } })).toBe('actor-user');
    expect(extractValidatorActor({})).toBe('unknown');
    expect(extractValidatorActor(null)).toBe('unknown');
  });
});

describe('isUsableDecoyRecord', () => {
  it('accepts structurally valid pending or revealed records for the same issue and project', () => {
    expect(isUsableDecoyRecord(decoy(), 'WA-150', 'WA')).toBe(true);
    expect(isUsableDecoyRecord(decoy({ status: 'revealed' }), 'wa-150', 'wa')).toBe(true);
  });

  it('rejects anything else so a corrupt record can never block a real request', () => {
    const cases: unknown[] = [
      null,
      undefined,
      'decoy',
      42,
      [],
      decoy({ version: 2 as unknown as 1 }),
      decoy({ issueKey: 'WA-151' }),
      decoy({ projectKey: 'WB' }),
      decoy({ blockMessage: '' }),
      decoy({ blockMessage: '   ' }),
      decoy({ status: 'closed' as unknown as 'pending' }),
      { ...decoy(), blockMessage: undefined },
      { ...decoy(), issueKey: 150 },
    ];
    for (const value of cases) {
      expect(isUsableDecoyRecord(value, 'WA-150', 'WA'), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('handleValidator — allows real work and fails open', () => {
  it('allows when there is no usable issue key', async () => {
    const store = new MemoryKvStore();
    const deps = makeDeps(store);
    for (const input of [null, undefined, {}, { issue: {} }, { issue: { key: 'WA' } }, { issue: { key: 'WA-x' } }, 'WA-150', []]) {
      expect(await handleValidator(input, deps)).toEqual({ result: true });
    }
    expect(store.keys()).toEqual([]);
  });

  it('allows a real issue with no decoy record and makes no writes', async () => {
    const store = new MemoryKvStore();
    const result = await handleValidator(payload('WA-200'), makeDeps(store));
    expect(result).toEqual(VALIDATOR_ALLOW);
    expect('errorMessage' in result).toBe(false);
    expect(store.keys()).toEqual([]);
  });

  it('alls a decoy record stored under a different issue key or project', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store, decoy({ issueKey: 'WA-150' }));
    store.seed(KEY.decoy('WB', 'WB-150'), decoy({ issueKey: 'WB-150', projectKey: 'WB' }));
    expect(await handleValidator(payload('WA-151'), makeDeps(store))).toEqual({ result: true });
    expect(await handleValidator(payload('WB-151'), makeDeps(store))).toEqual({ result: true });
  });

  it('allows a real issue when the stored record is malformed', async () => {
    const malformed: unknown[] = [
      'broken',
      { version: 1 },
      decoy({ version: 9 as unknown as 1 }),
      decoy({ issueKey: 'WA-999' }),
      decoy({ blockMessage: '' }),
      decoy({ status: 'weird' as unknown as 'pending' }),
    ];
    for (const value of malformed) {
      const store = new MemoryKvStore();
      store.seed(KEY.decoy('WA', 'WA-150'), value);
      expect(await handleValidator(payload('WA-150'), makeDeps(store)), JSON.stringify(value)).toEqual({ result: true });
      expect(store.keys()).toEqual([KEY.decoy('WA', 'WA-150')]);
    }
  });

  it('fails open when storage cannot be read', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.failNext('get', 1, { match: /^v1:decoy:/ });
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (message) => errors.push(message) };
    const result = await handleValidator(payload('WA-150'), makeDeps(store, logger));
    expect(result).toEqual({ result: true });
    expect(errors).toContain('Validator could not read storage; allowing the transition.');
  });

  it('never throws, even for hostile payloads or unexpected failures', async () => {
    const hostile = {
      get issue(): never {
        throw new Error('boom');
      },
    };
    const store = new MemoryKvStore();
    expect(await handleValidator(hostile, makeDeps(store))).toEqual({ result: true });

    const deps = makeDeps(store);
    Object.defineProperty(deps, 'clock', {
      get(): never {
        throw new Error('clock exploded');
      },
    });
    seedDecoy(store);
    const result = await handleValidator(payload('WA-150'), deps);
    expect(result).toEqual({ result: true });
  });
});

describe('handleValidator — blocks decoys', () => {
  it('refuses a decoy with its exact block message and records the miss', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    const result = await handleValidator(payload('wa-150', 'approver-marcus'), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    expect(Object.keys(result).sort()).toEqual(['errorMessage', 'result']);

    const claim = await store.get(KEY.claim('WA', 'WA-150'));
    expect(claim).toEqual({
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: 'approver-marcus',
      at: isoNow({ now: () => NOW }),
    });

    const record = await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'));
    expect(record).toMatchObject({
      status: 'revealed',
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: 'approver-marcus',
      revealedAt: '2027-01-04T09:00:00.000Z',
      claim,
    });

    const teamEvent = await store.get(KEY.teamEvent('WA', 'WA-150'));
    expect(teamEvent).toMatchObject({
      issueKey: 'WA-150',
      outcome: 'missed',
      via: 'validator_block',
      actorAccountId: 'approver-marcus',
      rule: 'amount_mismatch',
      practice: false,
      explanation: 'The text says £1,680 but the amount says £16,800.',
    });
    expect(await store.get(KEY.myEvent('WA', 'approver-marcus', 'WA-150'))).toEqual(teamEvent);
  });

  it('keeps the stored record fields when updating it, and trims the returned message', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store, decoy({ blockMessage: `  ${BLOCK_MESSAGE}  `, createdAt: '2027-01-01T00:00:00.000Z' }));
    const result = await handleValidator(payload(), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    const record = await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'));
    expect(record?.createdAt).toBe('2027-01-01T00:00:00.000Z');
    expect(record?.sourceIssueKey).toBe('WA-110');
    expect(record?.sideEffects).toEqual(emptySideEffects());
  });

  it('blocks a probe without leaving any persistence behind', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store, decoy({ issueKey: 'WA-190', isProbe: true, createdBy: 'wiring' }));
    const before = store.snapshot();
    const result = await handleValidator(payload('WA-190'), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    expect(store.keys()).toEqual([KEY.decoy('WA', 'WA-190')]);
    expect(await store.get(KEY.claim('WA', 'WA-190'))).toBeUndefined();
    expect(await store.get(KEY.teamEvent('WA', 'WA-190'))).toBeUndefined();
    expect(await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-190'))).toEqual(
      before[0]?.[1].value ? JSON.parse(before[0][1].value) : undefined,
    );
  });

  it('records the miss with an unknown actor and no private event when the payload has no actor', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    const result = await handleValidator({ issue: { key: 'WA-150' } }, makeDeps(store));
    expect(result.result).toBe(false);
    const record = await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'));
    expect(record?.actorAccountId).toBe('unknown');
    expect(record?.status).toBe('revealed');
    const teamEvent = await store.get(KEY.teamEvent('WA', 'WA-150'));
    expect(teamEvent).toMatchObject({ outcome: 'missed', actorAccountId: 'unknown' });
    expect(await store.list(KEY.myEventPrefix('WA', 'unknown'))).toHaveLength(0);
  });

  it('still refuses the transition when the claim cannot be saved', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.failNext('setIfAbsent', 1, { match: /^v1:claim:/ });
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (message) => errors.push(message) };
    const result = await handleValidator(payload(), makeDeps(store, logger));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    expect(await store.get(KEY.claim('WA', 'WA-150'))).toBeUndefined();
    expect(await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'))).toMatchObject({ status: 'pending' });
    expect(await store.get(KEY.teamEvent('WA', 'WA-150'))).toBeUndefined();
    expect(errors).toContain('Validator could not save the miss claim; the decoy is still blocked.');
  });

  it('still refuses and keeps the claim durable when events and the record cannot be written', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.failNext('set', 1, { match: /^v1:decoy:/ });
    store.failNext('setIfAbsent', 2, { match: /^v1:(evt|my):/ });
    store.failNext('get', 2, { match: /^v1:(evt|my):/ });
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => warnings.push(message) };
    const result = await handleValidator(payload(), makeDeps(store, logger));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    expect(await store.get(KEY.claim('WA', 'WA-150'))).toMatchObject({ outcome: 'missed', via: 'validator_block' });
    expect(await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'))).toMatchObject({ status: 'pending' });
    expect(warnings).toContain('Validator could not update the decoy record yet; the worker will reconcile.');
  });

  it('still refuses when every storage write fails', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.chaos = (op) => (op === 'get' && false ? new Error('nope') : op === 'set' || op === 'setIfAbsent' || op === 'get' ? new Error('storage down') : undefined);
    // Reads must succeed once for the record lookup; fail everything after that.
    let reads = 0;
    store.chaos = (op, key) => {
      if (op === 'get' && key === KEY.decoy('WA', 'WA-150') && reads === 0) {
        reads += 1;
        return undefined;
      }
      return new Error('storage down');
    };
    const result = await handleValidator(payload(), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
  });

  it('respects an outcome already claimed by another act (reject wins over validator)', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    const existingClaim = {
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-sofia',
      at: '2027-01-04T08:30:00.000Z',
    };
    store.seed(KEY.claim('WA', 'WA-150'), existingClaim);
    const result = await handleValidator(payload('WA-150', 'approver-marcus'), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    expect(await store.get(KEY.claim('WA', 'WA-150'))).toEqual(existingClaim);
    const record = await store.get<DecoyRecord>(KEY.decoy('WA', 'WA-150'));
    expect(record).toMatchObject({
      status: 'revealed',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-sofia',
      revealedAt: '2027-01-04T08:30:00.000Z',
      claim: existingClaim,
    });
    const teamEvent = await store.get(KEY.teamEvent('WA', 'WA-150'));
    expect(teamEvent).toMatchObject({ outcome: 'caught', via: 'rejected', actorAccountId: 'approver-sofia' });
    expect(await store.get(KEY.myEvent('WA', 'approver-sofia', 'WA-150'))).toEqual(teamEvent);
    expect(await store.get(KEY.myEvent('WA', 'approver-marcus', 'WA-150'))).toBeUndefined();
  });

  it('does not duplicate events when a rejected decoy is later re-approved and blocked again', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.seed(KEY.claim('WA', 'WA-150'), {
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-sofia',
      at: '2027-01-04T08:30:00.000Z',
    });
    await handleValidator(payload('WA-150', 'approver-marcus'), makeDeps(store));
    await handleValidator(payload('WA-150', 'approver-devi'), makeDeps(store));
    expect(await store.list(KEY.teamEventPrefix('WA'))).toHaveLength(1);
    expect(await store.list(KEY.myEventPrefix('WA', 'approver-sofia'))).toHaveLength(1);
    expect(await store.list(KEY.myEventPrefix('WA', 'approver-marcus'))).toHaveLength(0);
    expect(await store.get(KEY.teamEvent('WA', 'WA-150'))).toMatchObject({ outcome: 'caught', actorAccountId: 'approver-sofia' });
  });

  it('reconciles a record that already carried a claim while the claim key was missing', async () => {
    const store = new MemoryKvStore();
    const recordClaim = {
      version: 1 as const,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught' as const,
      via: 'rejected' as const,
      actorAccountId: 'approver-sofia',
      at: '2027-01-04T08:30:00.000Z',
    };
    seedDecoy(store, decoy({ status: 'revealed', claim: recordClaim, outcome: 'caught', via: 'rejected', actorAccountId: 'approver-sofia' }));
    const result = await handleValidator(payload('WA-150', 'approver-marcus'), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    // The stored record's claim wins; events follow it, not the validator's losing claim.
    const events = await store.list(KEY.teamEventPrefix('WA'));
    expect(events).toHaveLength(1);
    expect(events[0]?.value).toMatchObject({ outcome: 'caught', actorAccountId: 'approver-sofia' });
    const claim = await store.get<typeof recordClaim>(KEY.claim('WA', 'WA-150'));
    expect(claim).toMatchObject({ outcome: 'missed', via: 'validator_block' });
  });

  it('logs and survives when reconciling an existing claim throws', async () => {
    const store = new MemoryKvStore();
    seedDecoy(store);
    store.seed(KEY.claim('WA', 'WA-150'), {
      version: 1,
      projectKey: 'WA',
      issueKey: 'WA-150',
      outcome: 'caught',
      via: 'rejected',
      actorAccountId: 'approver-sofia',
      at: '2027-01-04T08:30:00.000Z',
    });
    // claimOutcome read succeeds; the follow-up record read fails.
    let decoyReads = 0;
    store.chaos = (op, key) => {
      if (op === 'get' && key === KEY.decoy('WA', 'WA-150')) {
        decoyReads += 1;
        if (decoyReads >= 2) return new Error('read failed');
      }
      return undefined;
    };
    const result = await handleValidator(payload(), makeDeps(store));
    expect(result).toEqual({ result: false, errorMessage: BLOCK_MESSAGE });
    store.chaos = null;
  });
});

describe('recordValidatorMiss', () => {
  it('uses the payload record when storage is empty and writes the claim and events itself', async () => {
    const store = new MemoryKvStore();
    const deps = makeDeps(store);
    const record = decoy({ issueKey: 'WA-160' });
    const claim = await recordValidatorMiss(deps, record, 'approver-devi', '2027-01-04T09:00:00.000Z');
    expect(claim).toMatchObject({ issueKey: 'WA-160', outcome: 'missed', via: 'validator_block', actorAccountId: 'approver-devi' });
    expect(await store.get(KEY.claim('WA', 'WA-160'))).toEqual(claim);
    expect(await store.get(KEY.teamEvent('WA', 'WA-160'))).toBeDefined();
    expect(await store.get(KEY.myEvent('WA', 'approver-devi', 'WA-160'))).toBeDefined();
  });

  it('keeps the first stored claim when the claim key is missing but the record already had one', async () => {
    const store = new MemoryKvStore();
    const recordClaim = {
      version: 1 as const,
      projectKey: 'WA',
      issueKey: 'WA-161',
      outcome: 'caught' as const,
      via: 'rejected' as const,
      actorAccountId: 'approver-sofia',
      at: '2027-01-04T08:00:00.000Z',
    };
    store.seed(KEY.decoy('WA', 'WA-161'), decoy({ issueKey: 'WA-161', status: 'revealed', claim: recordClaim }));
    const claim = await recordValidatorMiss(makeDeps(store), decoy({ issueKey: 'WA-161' }), 'approver-devi', '2027-01-04T09:00:00.000Z');
    expect(claim).toEqual(recordClaim);
    expect(await store.get(KEY.teamEvent('WA', 'WA-161'))).toMatchObject({ outcome: 'caught', actorAccountId: 'approver-sofia' });
  });
});
