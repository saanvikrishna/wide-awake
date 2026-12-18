import { describe, expect, it } from 'vitest';
import { KEY } from '@core/keys';
import { getMyResults, getTeamResults } from '@core/results';
import { EVENT_VERSION, type DecoyEvent } from '@core/types';
import { MemoryKvStore } from '../helpers/memoryKv';

type EventOverrides = Partial<DecoyEvent>;

let counter = 0;

function event(overrides: EventOverrides = {}): DecoyEvent {
  counter += 1;
  return {
    version: EVENT_VERSION,
    projectKey: 'WA',
    issueKey: `WA-${100 + counter}`,
    outcome: 'caught',
    via: 'rejected',
    actorAccountId: 'approver-marcus',
    at: `2027-01-04T09:${String(counter % 60).padStart(2, '0')}:00.000Z`,
    rule: 'amount_mismatch',
    practice: false,
    explanation: 'The text says £1,680 but the amount says £16,800.',
    ...overrides,
  };
}

function seedTeam(store: MemoryKvStore, teamEvent: DecoyEvent): void {
  store.seed(KEY.teamEvent(teamEvent.projectKey, teamEvent.issueKey), teamEvent);
}

function seedMine(store: MemoryKvStore, teamEvent: DecoyEvent, accountId = teamEvent.actorAccountId, suffix = ''): void {
  store.seed(`${KEY.myEvent(teamEvent.projectKey, accountId, teamEvent.issueKey)}${suffix}`, teamEvent);
}

describe('getMyResults', () => {
  it('returns an empty result for a blank or unknown account', async () => {
    const store = new MemoryKvStore();
    for (const account of ['', '   ', 'unknown']) {
      expect(await getMyResults(store, 'WA', account)).toEqual({ total: 0, caught: 0, missed: 0, catchRate: null, decoys: [] });
    }
  });

  it('reads only the signed-in approver’s private events', async () => {
    const store = new MemoryKvStore();
    const mine = event({ issueKey: 'WA-201', actorAccountId: 'approver-marcus', outcome: 'caught', practice: true, at: '2027-01-04T10:00:00.000Z' });
    const mine2 = event({ issueKey: 'WA-202', actorAccountId: 'approver-marcus', outcome: 'missed', via: 'validator_block', at: '2027-01-04T11:00:00.000Z' });
    const sofia = event({ issueKey: 'WA-203', actorAccountId: 'approver-sofia', at: '2027-01-04T12:00:00.000Z' });
    const otherProject = event({ projectKey: 'WB', issueKey: 'WB-204', actorAccountId: 'approver-marcus', at: '2027-01-04T13:00:00.000Z' });
    seedMine(store, mine);
    seedMine(store, mine2);
    seedMine(store, sofia);
    seedMine(store, otherProject);
    // A team event without a matching private event must not leak into My Results.
    seedTeam(store, event({ issueKey: 'WA-205', actorAccountId: 'approver-marcus' }));

    const result = await getMyResults(store, 'wa', 'approver-marcus');
    expect(result.total).toBe(2);
    expect(result.caught).toBe(1);
    expect(result.missed).toBe(1);
    expect(result.catchRate).toBe(0.5);
    expect(result.decoys.map((d) => d.issueKey)).toEqual(['WA-202', 'WA-201']);
    expect(result.decoys[1]).toEqual({
      issueKey: 'WA-201',
      outcome: 'caught',
      via: 'rejected',
      at: '2027-01-04T10:00:00.000Z',
      rule: 'amount_mismatch',
      ruleLabel: 'Amount did not match the text',
      practice: true,
      explanation: 'The text says £1,680 but the amount says £16,800.',
    });
    expect(result.decoys[0]).toMatchObject({ outcome: 'missed', via: 'validator_block', practice: false });

    const sofiaResult = await getMyResults(store, 'WA', 'approver-sofia');
    expect(sofiaResult.total).toBe(1);
    expect(sofiaResult.decoys[0]?.issueKey).toBe('WA-203');
  });

  it('handles account IDs containing colons without prefix collisions', async () => {
    const store = new MemoryKvStore();
    seedMine(store, event({ issueKey: 'WA-301', actorAccountId: 'a' }));
    seedMine(store, event({ issueKey: 'WA-302', actorAccountId: 'a:b' }));
    seedMine(store, event({ issueKey: 'WA-303', actorAccountId: 'a:b:c' }));
    expect((await getMyResults(store, 'WA', 'a')).decoys.map((d) => d.issueKey)).toEqual(['WA-301']);
    expect((await getMyResults(store, 'WA', 'a:b')).decoys.map((d) => d.issueKey)).toEqual(['WA-302']);
    expect((await getMyResults(store, 'WA', 'a:b:c')).decoys.map((d) => d.issueKey)).toEqual(['WA-303']);
  });

  it('deduplicates by issue key, ignores malformed events, and sorts newest first then by key', async () => {
    const store = new MemoryKvStore();
    const first = event({ issueKey: 'WA-402', outcome: 'caught', at: '2027-01-04T10:00:00.000Z' });
    seedMine(store, first);
    seedMine(store, { ...first, outcome: 'missed' }, 'approver-marcus', '-duplicate');
    seedMine(store, event({ issueKey: 'WA-401', outcome: 'missed', via: 'validator_block', at: '2027-01-04T10:00:00.000Z' }));
    seedMine(store, event({ issueKey: 'WA-403', outcome: 'missed', via: 'escape', at: '2027-01-04T12:00:00.000Z', rule: 'date_order' }));
    // Malformed entries under the same prefix.
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-900')}`, { version: 2, issueKey: 'WA-900', outcome: 'caught', at: '2027-01-04T00:00:00.000Z', rule: 'date_order' });
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-901')}`, { version: 1, issueKey: 'WA-901', outcome: 'escaped', at: '2027-01-04T00:00:00.000Z', rule: 'date_order' });
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-902')}`, { version: 1, issueKey: 'WA-902', outcome: 'caught', at: '2027-01-04T00:00:00.000Z', rule: 'unknown_rule' });
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-903')}`, { version: 1, issueKey: 42, outcome: 'caught', at: '2027-01-04T00:00:00.000Z', rule: 'date_order' });
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-904')}`, null);
    store.seed(`${KEY.myEvent('WA', 'approver-marcus', 'WA-905')}`, 'garbage');

    const result = await getMyResults(store, 'WA', 'approver-marcus');
    expect(result.decoys.map((d) => d.issueKey)).toEqual(['WA-403', 'WA-401', 'WA-402']);
    expect(result.total).toBe(3);
    expect(result.caught).toBe(1);
    expect(result.missed).toBe(2);
    expect(result.catchRate).toBeCloseTo(1 / 3, 10);
    expect(result.decoys[0]).toMatchObject({ rule: 'date_order', ruleLabel: 'End date was before the start date', via: 'escape' });
    expect(result.decoys[1]).toMatchObject({ ruleLabel: 'Amount did not match the text' });
  });

  it('reports catch rates of 1 and null appropriately', async () => {
    const store = new MemoryKvStore();
    seedMine(store, event({ issueKey: 'WA-501', outcome: 'caught' }));
    seedMine(store, event({ issueKey: 'WA-502', outcome: 'caught', rule: 'duplicate_invoice' }));
    const allCaught = await getMyResults(store, 'WA', 'approver-marcus');
    expect(allCaught).toMatchObject({ total: 2, caught: 2, missed: 0, catchRate: 1 });
    expect(allCaught.decoys[0]?.ruleLabel).toBe('Same supplier and invoice as an approved request');
    expect(allCaught.decoys[1]?.ruleLabel).toBe('Amount did not match the text');
  });

  it('returns an empty result when the store has no events', async () => {
    const store = new MemoryKvStore();
    expect(await getMyResults(store, 'WA', 'approver-marcus')).toEqual({ total: 0, caught: 0, missed: 0, catchRate: null, decoys: [] });
  });
});

describe('getTeamResults', () => {
  it('is locked with zero progress when there are no events, and exposes no team counts', async () => {
    const store = new MemoryKvStore();
    const result = await getTeamResults(store, 'WA');
    expect(result).toEqual({ locked: true, progress: { approvers: 0, decoys: 0, minApprovers: 5, minDecoys: 20 } });
    expect('team' in result).toBe(false);
  });

  it('stays locked below 20 decoys even with 5 approvers', async () => {
    const store = new MemoryKvStore();
    const approvers = ['approver-marcus', 'approver-sofia', 'approver-devi', 'approver-tom', 'approver-aisha'];
    for (let i = 0; i < 19; i += 1) {
      seedTeam(store, event({ issueKey: `WA-${600 + i}`, actorAccountId: approvers[i % 5]!, outcome: i % 3 === 0 ? 'missed' : 'caught' }));
    }
    const result = await getTeamResults(store, 'WA');
    expect(result).toEqual({ locked: true, progress: { approvers: 5, decoys: 19, minApprovers: 5, minDecoys: 20 } });
    expect(JSON.stringify(result)).not.toContain('caught');
    expect(JSON.stringify(result)).not.toContain('missed');
    expect(JSON.stringify(result)).not.toContain('catchRate');
  });

  it('stays locked below 5 approvers even with 20 decoys', async () => {
    const store = new MemoryKvStore();
    const approvers = ['approver-marcus', 'approver-sofia', 'approver-devi', 'approver-tom'];
    for (let i = 0; i < 20; i += 1) {
      seedTeam(store, event({ issueKey: `WA-${700 + i}`, actorAccountId: approvers[i % 4]! }));
    }
    const result = await getTeamResults(store, 'WA');
    expect(result).toEqual({ locked: true, progress: { approvers: 4, decoys: 20, minApprovers: 5, minDecoys: 20 } });
    expect(JSON.stringify(result)).not.toContain('catchRate');
  });

  it('unlocks exactly at 5 approvers and 20 decoys with counts only', async () => {
    const store = new MemoryKvStore();
    const approvers = ['approver-marcus', 'approver-sofia', 'approver-devi', 'approver-tom', 'approver-aisha'];
    for (let i = 0; i < 20; i += 1) {
      seedTeam(store, event({ issueKey: `WA-${800 + i}`, actorAccountId: approvers[i % 5]!, outcome: i < 13 ? 'caught' : 'missed' }));
    }
    const result = await getTeamResults(store, 'WA');
    expect(result.locked).toBe(false);
    if (result.locked) return;
    expect(result.progress).toEqual({ approvers: 5, decoys: 20, minApprovers: 5, minDecoys: 20 });
    expect(result.team).toEqual({ approvers: 5, decoys: 20, caught: 13, missed: 7, catchRate: 0.65 });

    const serialized = JSON.stringify(result);
    for (const approver of approvers) expect(serialized).not.toContain(approver);
    expect(serialized).not.toContain('WA-8');
    expect(serialized).not.toContain('approver-marcus');
    expect(serialized).not.toContain('amount_mismatch');
    expect(Object.keys(result.team).sort()).toEqual(['approvers', 'catchRate', 'caught', 'decoys', 'missed']);
  });

  it('does not count unknown or blank actors as approvers, but still counts their decoys', async () => {
    const store = new MemoryKvStore();
    const approvers = ['approver-marcus', 'approver-sofia', 'approver-devi', 'approver-tom'];
    for (let i = 0; i < 16; i += 1) {
      seedTeam(store, event({ issueKey: `WA-${900 + i}`, actorAccountId: approvers[i % 4]! }));
    }
    seedTeam(store, event({ issueKey: 'WA-950', actorAccountId: 'unknown', outcome: 'missed', via: 'validator_block' }));
    seedTeam(store, event({ issueKey: 'WA-951', actorAccountId: '   ', outcome: 'missed', via: 'validator_block' }));
    seedTeam(store, event({ issueKey: 'WA-952', actorAccountId: ' unknown ', outcome: 'missed', via: 'validator_block' }));
    seedTeam(store, event({ issueKey: 'WA-953', actorAccountId: '', outcome: 'missed', via: 'validator_block' }));

    const locked = await getTeamResults(store, 'WA');
    expect(locked).toEqual({ locked: true, progress: { approvers: 4, decoys: 20, minApprovers: 5, minDecoys: 20 } });

    seedTeam(store, event({ issueKey: 'WA-954', actorAccountId: 'approver-aisha', outcome: 'caught' }));
    const unlocked = await getTeamResults(store, 'WA');
    expect(unlocked).toMatchObject({ locked: false, team: { approvers: 5, decoys: 21, caught: 17, missed: 4 } });
    expect(unlocked.locked === false && unlocked.team.catchRate).toBeCloseTo(17 / 21, 10);
  });

  it('deduplicates events by issue key, ignores malformed entries and other projects', async () => {
    const store = new MemoryKvStore();
    const approvers = ['approver-marcus', 'approver-sofia', 'approver-devi', 'approver-tom', 'approver-aisha'];
    for (let i = 0; i < 20; i += 1) {
      seedTeam(store, event({ issueKey: `WA-${1000 + i}`, actorAccountId: approvers[i % 5]!, outcome: i % 2 === 0 ? 'caught' : 'missed' }));
    }
    // Duplicate issue key under another key in the same prefix must not double count.
    store.seed(`${KEY.teamEvent('WA', 'WA-1000')}-dup`, { ...event({ issueKey: 'WA-1000', actorAccountId: 'extra-approver', outcome: 'missed' }) });
    // Malformed entries.
    store.seed(KEY.teamEvent('WA', 'WA-1900'), { version: 2, issueKey: 'WA-1900', outcome: 'caught', at: '2027-01-01T00:00:00.000Z', rule: 'date_order' });
    store.seed(KEY.teamEvent('WA', 'WA-1901'), { version: 1, issueKey: 'WA-1901', outcome: 'maybe', at: '2027-01-01T00:00:00.000Z', rule: 'date_order' });
    store.seed(KEY.teamEvent('WA', 'WA-1902'), null);
    store.seed(KEY.teamEvent('WA', 'WA-1903'), { ...event({ issueKey: 'WA-1903' }), at: 5 });
    // Another project's events.
    for (let i = 0; i < 25; i += 1) {
      store.seed(KEY.teamEvent('WB', `WB-${i}`), event({ projectKey: 'WB', issueKey: `WB-${i}`, actorAccountId: 'wb-user' }));
    }

    const result = await getTeamResults(store, 'wa');
    expect(result.locked).toBe(false);
    if (result.locked) return;
    expect(result.team).toEqual({ approvers: 5, decoys: 20, caught: 10, missed: 10, catchRate: 0.5 });
    expect(JSON.stringify(result)).not.toContain('extra-approver');
  });
});
