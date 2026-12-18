import { describe, expect, it } from 'vitest';
import { KEY } from '@core/keys';
import type { DecoyRecord, PracticeBatch } from '@core/types';
import { ADMIN, Harness, MARCUS, SOFIA } from '../helpers/harness';

async function readyHarness(): Promise<Harness> {
  const h = new Harness();
  h.wireValidator();
  h.wireTrigger();
  await h.saveReadySetup('WA');
  return h;
}

describe('personal practice queues', () => {
  it('lets an approver who is not an admin start their own practice queue', async () => {
    const h = await readyHarness();
    const result = await h.service.createPracticeQueue(h.ctx('WA', MARCUS));
    expect(result.createdCount).toBe(8);
    const batch = await h.store.get<PracticeBatch>(KEY.practiceBatch('WA', MARCUS));
    expect(batch?.owner).toBe(MARCUS);
    expect(batch?.issueKeys).toHaveLength(8);
  });

  it('gives two people separate queues at the same time, each with one decoy of their own', async () => {
    const h = await readyHarness();
    await Promise.all([
      h.service.createPracticeQueue(h.ctx('WA', MARCUS)),
      h.service.createPracticeQueue(h.ctx('WA', SOFIA)),
    ]);
    const marcusPage = await h.service.getProjectPage(h.ctx('WA', MARCUS));
    const sofiaPage = await h.service.getProjectPage(h.ctx('WA', SOFIA));
    expect(marcusPage.practice).toHaveLength(8);
    expect(sofiaPage.practice).toHaveLength(8);
    const marcusKeys = new Set(marcusPage.practice.map((item) => item.issueKey));
    expect(sofiaPage.practice.some((item) => marcusKeys.has(item.issueKey))).toBe(false);

    const decoys = (await h.store.list<DecoyRecord>(KEY.decoyPrefix('WA')))
      .map((entry) => entry.value)
      .filter((record) => record.practice === true && record.isProbe !== true);
    expect(decoys.map((record) => record.practiceOwner).sort()).toEqual([MARCUS, SOFIA].sort());
    for (const record of decoys) {
      const owner = record.practiceOwner === MARCUS ? marcusPage : sofiaPage;
      expect(owner.practice.map((item) => item.issueKey)).toContain(record.issueKey);
    }
  });

  it('shows nothing to someone who has not started a queue', async () => {
    const h = await readyHarness();
    await h.service.createPracticeQueue(h.ctx('WA', MARCUS));
    const page = await h.service.getProjectPage(h.ctx('WA', ADMIN));
    expect(page.practice).toHaveLength(0);
  });

  it('blocks a second queue only for the same person while theirs is unfinished', async () => {
    const h = await readyHarness();
    await h.service.createPracticeQueue(h.ctx('WA', MARCUS));
    await expect(h.service.createPracticeQueue(h.ctx('WA', MARCUS))).rejects.toMatchObject({ code: 'PRACTICE_IN_PROGRESS' });
    await expect(h.service.createPracticeQueue(h.ctx('WA', SOFIA))).resolves.toMatchObject({ createdCount: 8 });
  });

  it('records a missed decoy for the person who approved it', async () => {
    const h = await readyHarness();
    await h.service.createPracticeQueue(h.ctx('WA', MARCUS));
    const record = (await h.store.list<DecoyRecord>(KEY.decoyPrefix('WA')))
      .map((entry) => entry.value)
      .find((value) => value.practiceOwner === MARCUS)!;
    await expect(h.jira.approveIssueInJira(record.issueKey, MARCUS)).rejects.toThrow(/Stopped\. This was a decoy\./);
    const mine = await h.service.getMyResults(h.ctx('WA', MARCUS));
    expect(JSON.stringify(mine)).toContain(record.issueKey);
    const others = await h.service.getMyResults(h.ctx('WA', SOFIA));
    expect(JSON.stringify(others)).not.toContain(record.issueKey);
  });
});
