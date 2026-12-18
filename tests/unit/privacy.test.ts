import { describe, expect, it } from 'vitest';
import { encodeKeyPart, KEY } from '@core/keys';
import {
  CLOSED_ACCOUNT,
  collectAccounts,
  isAccountId,
  REPORT_BATCH_LIMIT,
  runPersonalDataReport,
  type ReportedAccount,
} from '@core/privacy';
import { MemoryKvStore } from '../helpers/memoryKv';

const A = '5b10a2844c20165700ede21g'.replace('g', 'a'); // 24 hex
const B = '712020:0f1c2d3e-4a5b-6c7d-8e9f-a0b1c2d3e4f5';
const C = '557058:11111111-2222-3333-4444-555555555555';
const clock = { now: () => Date.parse('2027-01-10T00:00:00.000Z') };

function seeded(): MemoryKvStore {
  const store = new MemoryKvStore();
  store.seed(KEY.setup('WA'), { version: 1, projectKey: 'WA', configuredBy: A, configuredAt: '2027-01-01T00:00:00.000Z', intakeAccountId: C });
  store.seed(KEY.decoy('WA', 'WA-7'), { version: 1, issueKey: 'WA-7', createdBy: 'worker', actorAccountId: B, revealedAt: '2027-01-05T00:00:00.000Z' });
  store.seed(KEY.teamEvent('WA', 'WA-7'), { version: 1, issueKey: 'WA-7', outcome: 'missed', actorAccountId: B, at: '2027-01-05T00:00:00.000Z' });
  store.seed(KEY.myEvent('WA', B, 'WA-7'), { version: 1, issueKey: 'WA-7', outcome: 'missed', actorAccountId: B, at: '2027-01-05T00:00:00.000Z' });
  store.seed(KEY.myEvent('WA', A, 'WA-8'), { version: 1, issueKey: 'WA-8', outcome: 'caught', actorAccountId: A, at: '2027-01-06T00:00:00.000Z' });
  return store;
}

describe('personal data reporting', () => {
  it('recognises Atlassian account ID formats and ignores system actors', () => {
    expect(isAccountId(A)).toBe(true);
    expect(isAccountId(B)).toBe(true);
    expect(isAccountId('worker')).toBe(false);
    expect(isAccountId('closed-account')).toBe(false);
    expect(isAccountId('WA-7')).toBe(false);
  });

  it('collects every stored account ID once, with its latest write time', async () => {
    const accounts = await collectAccounts(seeded(), '2027-01-10T00:00:00.000Z');
    expect(accounts).toEqual(
      [
        { accountId: A, updatedAt: '2027-01-06T00:00:00.000Z' },
        { accountId: B, updatedAt: '2027-01-05T00:00:00.000Z' },
        { accountId: C, updatedAt: '2027-01-01T00:00:00.000Z' },
      ].sort((x, y) => x.accountId.localeCompare(y.accountId)),
    );
  });

  it('erases a closed account: deletes its private results and replaces its ID elsewhere', async () => {
    const store = seeded();
    const result = await runPersonalDataReport({
      store,
      clock,
      report: async (accounts) => accounts.map((a) => ({ accountId: a.accountId, status: a.accountId === B ? 'closed' : 'updated' })),
    });
    expect(result.errors).toEqual([]);
    expect(result.closed).toEqual([B]);
    expect(await store.get(KEY.myEvent('WA', B, 'WA-7'))).toBeUndefined();
    expect(await store.get(KEY.teamEvent('WA', 'WA-7'))).toMatchObject({ outcome: 'missed', actorAccountId: CLOSED_ACCOUNT });
    expect(await store.get(KEY.decoy('WA', 'WA-7'))).toMatchObject({ actorAccountId: CLOSED_ACCOUNT, createdBy: 'worker' });
    // Other people are untouched.
    expect(await store.get(KEY.myEvent('WA', A, 'WA-8'))).toMatchObject({ actorAccountId: A });
    const left = JSON.stringify(await store.list(''));
    expect(left).not.toContain(B);
    expect(left).not.toContain(encodeKeyPart(B));
  });

  it(`reports in batches of at most ${REPORT_BATCH_LIMIT}`, async () => {
    const store = new MemoryKvStore();
    for (let i = 0; i < 200; i += 1) {
      const id = i.toString(16).padStart(24, '0');
      store.seed(KEY.teamEvent('WA', `WA-${i}`), { actorAccountId: id, at: '2027-01-02T00:00:00.000Z' });
    }
    const sizes: number[] = [];
    const result = await runPersonalDataReport({
      store,
      clock,
      report: async (accounts: ReportedAccount[]) => {
        sizes.push(accounts.length);
        return [];
      },
    });
    expect(sizes).toEqual([90, 90, 20]);
    expect(result.reported).toBe(200);
  });

  it('keeps going when one batch fails, and never throws', async () => {
    const store = new MemoryKvStore();
    for (let i = 0; i < 100; i += 1) store.seed(KEY.teamEvent('WA', `WA-${i}`), { actorAccountId: i.toString(16).padStart(24, '0') });
    let call = 0;
    const result = await runPersonalDataReport({
      store,
      clock,
      report: async () => {
        call += 1;
        if (call === 1) throw new Error('Atlassian unavailable');
        return [];
      },
    });
    expect(result.batches).toBe(1);
    expect(result.errors[0]).toContain('Atlassian unavailable');
  });

  it('does nothing when no account IDs are stored', async () => {
    let called = false;
    const result = await runPersonalDataReport({ store: new MemoryKvStore(), clock, report: async () => { called = true; return []; } });
    expect(called).toBe(false);
    expect(result).toMatchObject({ reported: 0, batches: 0, closed: [] });
  });
});
