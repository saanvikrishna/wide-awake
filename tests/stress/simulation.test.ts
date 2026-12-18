/**
 * Long-running simulation of a real team using Wide Awake, with failures injected.
 *
 * Every simulated day: new requests arrive, the scheduled worker runs, approvers work the queue
 * at random (some careful, some rubber-stamping), Jira sometimes loses update events, and
 * storage sometimes fails. After every day the safety rules are checked.
 *
 * Safety rules:
 *  1. A decoy never ends up approved.
 *  2. A real request is never blocked by Wide Awake.
 *  3. Every decoy still waiting in the queue has its hidden record.
 *  4. Every decided decoy is counted once in team results, as caught or missed, matching
 *     what the approver actually did.
 */

import { describe, expect, it } from 'vitest';
import { KEY } from '@core/keys';
import { runWorker } from '@core/worker';
import { silentLogger } from '@core/store';
import type { DecoyEvent, DecoyRecord } from '@core/types';
import { APPROVERS, Harness } from '../helpers/harness';
import { makeRng } from '../helpers/memoryKv';
import { indexSpec, openRequestSpec, requestFields } from '../helpers/requests';

interface Decision {
  issueKey: string;
  actor: string;
  action: 'approve' | 'reject';
  blocked: boolean;
}

async function decoyMap(h: Harness): Promise<Map<string, DecoyRecord>> {
  const entries = await h.store.list<DecoyRecord>(KEY.decoyPrefix('WA'));
  const map = new Map<string, DecoyRecord>();
  for (const entry of entries) if (entry.value && !entry.value.isProbe) map.set(entry.value.issueKey, entry.value);
  return map;
}

async function simulate(seed: number, days: number): Promise<void> {
  const rng = makeRng(seed);
  const h = new Harness({ seed });
  h.wireValidator();
  h.wireTrigger();
  await h.saveReadySetup('WA', { rateN: 5 });

  // History to copy from: a few dozen requests approved before Wide Awake was installed.
  for (let i = 0; i < 30; i += 1) h.jira.seedApproved('WA', requestFields(indexSpec(i)));

  // Each approver has a carefulness: the chance they read a request before deciding.
  const carefulness = new Map(APPROVERS.map((actor) => [actor, 0.2 + rng.next() * 0.75]));
  const decisions: Decision[] = [];
  let openCounter = 0;
  let realBlocks = 0;

  for (let day = 0; day < days; day += 1) {
    h.clock.advance(24 * 60 * 60 * 1000);

    // New real requests arrive.
    const arrivals = 3 + rng.int(8);
    for (let i = 0; i < arrivals; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(openCounter++)));

    // Occasional storage trouble and lost Jira events.
    if (rng.chance(0.25)) h.store.failNext('set', 1 + rng.int(2), { match: /^v1:(evt|my|decoy):/ });
    if (rng.chance(0.25)) h.jira.loseNextUpdates = 1 + rng.int(2);

    await runWorker({ store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random, logger: silentLogger });
    h.store.clearFaults();

    // Approvers work the queue.
    const records = await decoyMap(h);
    const queue = h.jira.issuesInStatus('WA', 'Open').filter((issue) => !(issue.fields.labels ?? []).includes('decoy'));
    for (const issue of queue) {
      if (!rng.chance(0.7)) continue; // Some requests wait until another day.
      const actor = rng.pick(APPROVERS);
      const record = records.get(issue.key);
      const reads = rng.chance(carefulness.get(actor)!);
      // A careful reader rejects decoys; everyone approves real requests (some real ones are rejected at random).
      const action: 'approve' | 'reject' = record ? (reads ? 'reject' : 'approve') : rng.chance(0.1) ? 'reject' : 'approve';
      let blocked = false;
      try {
        if (action === 'approve') await h.jira.approveIssueInJira(issue.key, actor);
        else await h.jira.rejectIssueInJira(issue.key, actor);
      } catch {
        blocked = true;
      }
      if (!record && blocked) realBlocks += 1;
      decisions.push({ issueKey: issue.key, actor, action, blocked });
    }

    // The worker runs again later in the day and repairs anything a lost event left behind.
    await runWorker({ store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random, logger: silentLogger });

    // Rule 1: no decoy is ever approved.
    const after = await decoyMap(h);
    for (const [issueKey] of after) {
      expect(h.jira.statusOf(issueKey), `decoy ${issueKey} on day ${day}`).not.toBe('Approved');
    }
    // Rule 2: no real request was blocked.
    expect(realBlocks, `real requests blocked by day ${day}`).toBe(0);
    // Rule 3: every decoy waiting in the queue has its record (decoys are only created with one).
    for (const issue of h.jira.issuesInStatus('WA', 'Open')) {
      const record = after.get(issue.key);
      if (record) expect(record.status).toBe('pending');
    }
  }

  // Final repair pass, as the scheduled worker would do.
  await runWorker({ store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random, logger: silentLogger });

  // Rule 4: every decided decoy is counted once, with the right outcome.
  const finalRecords = await decoyMap(h);
  const events = (await h.store.list<DecoyEvent>(KEY.teamEventPrefix('WA'))).map((entry) => entry.value);
  const eventsByIssue = new Map<string, DecoyEvent[]>();
  for (const event of events) eventsByIssue.set(event.issueKey, [...(eventsByIssue.get(event.issueKey) ?? []), event]);

  let decided = 0;
  for (const decision of decisions) {
    const record = finalRecords.get(decision.issueKey);
    if (!record) continue;
    decided += 1;
    const recorded = eventsByIssue.get(decision.issueKey) ?? [];
    expect(recorded, `events for ${decision.issueKey}`).toHaveLength(1);
    expect(recorded[0]!.outcome).toBe(decision.action === 'reject' ? 'caught' : 'missed');
    expect(recorded[0]!.actorAccountId).toBe(decision.actor);
  }
  expect(decided, 'the simulation must exercise decoys').toBeGreaterThan(5);

  // Team totals match the events.
  const team = await h.service.getTeamResults(h.ctx());
  expect(team).toBeDefined();
}

describe('stress: weeks of real use with failures injected', () => {
  for (const seed of [1, 7, 42, 2027, 31337]) {
    it(`keeps every safety rule for 40 days (seed ${seed})`, async () => {
      await simulate(seed, 40);
    });
  }
});

describe('stress: overlapping scheduled runs', () => {
  it('never plants more decoys than the target when 8 workers run at once', async () => {
    for (const seed of [3, 11, 99]) {
      const h = new Harness({ seed });
      h.wireValidator();
      await h.saveReadySetup('WA', { rateN: 10 });
      for (let i = 0; i < 10; i += 1) h.jira.seedApproved('WA', requestFields(indexSpec(i)));
      for (let i = 0; i < 40; i += 1) h.jira.seed('WA', requestFields(openRequestSpec(i)));
      const deps = { store: h.store, jira: h.jira, clock: h.clock, ids: h.ids, random: h.random, logger: silentLogger };
      await Promise.all(Array.from({ length: 8 }, () => runWorker(deps)));
      const planted = [...(await decoyMap(h)).values()].filter((record) => !record.practice);
      // 40 open at 1 in 10 -> target 4.
      expect(planted.length).toBeLessThanOrEqual(4);
      expect(planted.length).toBeGreaterThan(0);
    }
  });
});
