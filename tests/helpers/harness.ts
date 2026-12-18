/** Test harness: wires the real WideAwakeService and core handlers to in-memory adapters. */

import { handleIssueUpdate } from '@core/reveal';
import { WideAwakeService, type ServiceContext } from '@core/services';
import type { Clock, IdGenerator, KvStore, Random } from '@core/store';
import { counterIds, seededRandom, silentLogger } from '@core/store';
import { handleValidator } from '@core/validator';
import { TestJiraGateway, type TestProjectConfig } from './fakeJira';
import { MemoryKvStore } from './memoryKv';
import { DEFAULT_FIELDS, FIELD_IDS } from './requests';

export const ADMIN = 'admin-priya';
export const MARCUS = 'approver-marcus';
export const SOFIA = 'approver-sofia';
export const DEVI = 'approver-devi';
export const TOM = 'approver-tom';
export const AISHA = 'approver-aisha';
export const APPROVERS = [MARCUS, SOFIA, DEVI, TOM, AISHA];

export interface MutableClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function makeClock(startMs: number): MutableClock {
  let current = startMs;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    },
  };
}

export function makeDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    approveTransitionName: 'Approve',
    rejectTransitionName: 'Reject',
    reopenTransitionName: 'Reopen',
    amountFieldId: FIELD_IDS.amountFieldId,
    supplierFieldId: FIELD_IDS.supplierFieldId,
    invoiceFieldId: FIELD_IDS.invoiceFieldId,
    startDateFieldId: FIELD_IDS.startDateFieldId,
    endDateFieldId: FIELD_IDS.endDateFieldId,
    rateN: 20,
    confirmTeamNotice: true,
    ...overrides,
  };
}

export interface HarnessOptions {
  now?: number;
  seed?: number;
  projects?: TestProjectConfig[];
  fields?: typeof DEFAULT_FIELDS;
  random?: Random;
}

export const DEFAULT_PROJECTS: TestProjectConfig[] = [
  { key: 'WA', id: '10000', name: 'Wide Awake Demo', admins: [ADMIN] },
];

export class Harness {
  readonly clock: MutableClock;
  readonly store: MemoryKvStore;
  readonly jira: TestJiraGateway;
  readonly ids: IdGenerator;
  readonly random: Random;
  readonly service: WideAwakeService;

  constructor(options: HarnessOptions = {}) {
    this.clock = makeClock(options.now ?? Date.UTC(2027, 0, 4, 9, 0, 0));
    this.store = new MemoryKvStore(() => this.clock.now());
    this.jira = new TestJiraGateway(options.projects ?? DEFAULT_PROJECTS, () => this.clock.now());
    for (const field of options.fields ?? DEFAULT_FIELDS) this.jira.addField(field);
    this.ids = counterIds('t');
    this.random = options.random ?? seededRandom(options.seed ?? 12345);
    this.service = new WideAwakeService({
      store: this.store,
      jira: this.jira,
      clock: this.clock,
      ids: this.ids,
      random: this.random,
      logger: silentLogger,
    });
  }

  /** Connects the real workflow validator to the fake Jira so approving a decoy is blocked. */
  wireValidator(store: KvStore = this.store, clock: Clock = this.clock): void {
    this.jira.validatorHook = ({ issueKey, actorAccountId }) =>
      handleValidator(
        { issue: { key: issueKey }, user: { accountId: actorAccountId ?? 'unknown' } },
        { store, clock },
      );
  }

  /** Connects the real issue-updated trigger to the fake Jira. */
  wireTrigger(): void {
    this.jira.updatedHook = async (payload) => {
      await handleIssueUpdate(payload, {
        store: this.store,
        jira: this.jira,
        clock: this.clock,
        ids: this.ids,
      });
    };
  }

  ctx(projectKey = 'WA', accountId = ADMIN): ServiceContext {
    return { projectKey, accountId };
  }

  /** Saves setup, runs the block test and returns the saved setup (throws if either fails). */
  async saveReadySetup(projectKey = 'WA', overrides: Record<string, unknown> = {}, admin = ADMIN) {
    const saved = await this.service.saveSetup(this.ctx(projectKey, admin), makeDraft(overrides));
    if (!saved.ok) throw new Error(`saveSetup failed: ${JSON.stringify(saved.errors)}`);
    const outcome = await this.service.runWiringCheck(this.ctx(projectKey, admin));
    if (!outcome.result.ok) {
      throw new Error(`runWiringCheck failed: ${outcome.result.error ?? 'unknown'} :: ${JSON.stringify(outcome.result.steps)}`);
    }
    return outcome.setup;
  }
}
