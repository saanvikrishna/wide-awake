/**
 * Browser demo backend.
 *
 * Runs the exact core services (validator, reveal, results, worker, wiring, setup) against an
 * in-memory Forge storage and an in-memory Jira. State is cached in sessionStorage so the demo
 * survives a page reload in the same tab; append `reset=1` to the URL for a clean start.
 */

import { errorMessage, ForbiddenError, WideAwakeError } from '@core/errors';
import { handleIssueUpdate } from '@core/reveal';
import { WideAwakeService, type ServiceContext } from '@core/services';
import { counterIds, seededRandom, silentLogger, systemClock } from '@core/store';
import { handleValidator } from '@core/validator';
import { runWorker } from '@core/worker';
import { FakeJiraGateway, type FakeJiraState } from './fakeJira';
import { InMemoryKvStore, type InMemoryKvEntry } from './inMemoryKv';
import { MOCK_ACTORS, MOCK_FIELDS, MOCK_SEED_ISSUES, WORKFLOW } from './mockData';

const STORAGE_KEY = 'wide-awake:mock:v1';

interface MockSnapshot {
  version: 1;
  kv: Array<[string, InMemoryKvEntry]>;
  jira: FakeJiraState;
  actor: string;
}

interface MockContext {
  accountId: string;
  extension: {
    project: { id: string; key: string; name: string };
    type: 'jira:projectSettingsPage' | 'jira:projectPage';
  };
  moduleKey: string;
}

function hasWindow(): boolean {
  return typeof window !== 'undefined';
}

function wantsReset(): boolean {
  if (!hasWindow()) return false;
  return new URLSearchParams(window.location.search).get('reset') === '1';
}

function isSettingsView(): boolean {
  if (!hasWindow()) return false;
  return new URLSearchParams(window.location.search).get('view') === 'settings';
}

const clock = systemClock;
const store = new InMemoryKvStore();
const jira = new FakeJiraGateway(() => clock.now(), MOCK_FIELDS, MOCK_SEED_ISSUES);
const ids = counterIds('demo');
const random = seededRandom(0x5eed1234);
let actor: string = WORKFLOW.adminAccountId;

const service = new WideAwakeService({
  store,
  jira,
  clock,
  ids,
  random,
  logger: silentLogger,
});

jira.setValidatorHook(async ({ issueKey, actorAccountId }) =>
  handleValidator(
    { issue: { key: issueKey }, user: { accountId: actorAccountId ?? 'unknown' } },
    { store, clock },
  ),
);

jira.setUpdatedHook(async (payload) => {
  await handleIssueUpdate(payload, { store, jira, clock, ids });
});

function persist(): void {
  if (!hasWindow()) return;
  try {
    const snapshot: MockSnapshot = {
      version: 1,
      kv: store.dump(),
      jira: jira.snapshot(),
      actor,
    };
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Private browsing or a full quota only means the demo will not survive a reload.
  }
}

function restore(): void {
  if (!hasWindow()) return;
  if (wantsReset()) {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    return;
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const snapshot = JSON.parse(raw) as MockSnapshot;
    if (!snapshot || snapshot.version !== 1) return;
    store.restore(snapshot.kv);
    jira.restore(snapshot.jira);
    if (typeof snapshot.actor === 'string' && MOCK_ACTORS.some((item) => item.accountId === snapshot.actor)) {
      actor = snapshot.actor;
    }
  } catch {
    // A corrupt snapshot falls back to the seeded demo state.
  }
}

restore();

function makeContext(): MockContext {
  const settings = isSettingsView();
  return {
    accountId: actor,
    extension: {
      project: { id: WORKFLOW.projectId, key: WORKFLOW.projectKey, name: WORKFLOW.projectName },
      type: settings ? 'jira:projectSettingsPage' : 'jira:projectPage',
    },
    moduleKey: settings ? 'wide-awake-settings-page' : 'wide-awake-project-page',
  };
}

async function dispatch(method: string, payload: unknown): Promise<unknown> {
  const ctx: ServiceContext = { projectKey: WORKFLOW.projectKey, accountId: actor };
  switch (method) {
    case 'getProjectPage':
      return service.getProjectPage(ctx);
    case 'getSettingsPage':
      return service.getSettingsPage(ctx);
    case 'getSetupOptions':
      return service.getSetupOptions(ctx);
    case 'saveSetup':
      return service.saveSetup(ctx, payload);
    case 'createWideAwakeFields':
      return service.createWideAwakeFields(ctx);
    case 'runWiringCheck':
      return service.runWiringCheck(ctx);
    case 'createPracticeQueue':
      return service.createPracticeQueue(ctx);
    case 'actOnIssue':
      return service.actOnIssue(ctx, (payload ?? {}) as { issueKey?: unknown; action?: unknown });
    case 'getMyResults':
      return service.getMyResults(ctx);
    case 'getTeamResults':
      return service.getTeamResults(ctx);
    case 'dismissAlert':
      return service.dismissAlert(ctx, (payload ?? {}) as { dedupeKey?: unknown });
    case 'mockGetInfo':
      return { actor, actors: MOCK_ACTORS, projectKey: WORKFLOW.projectKey };
    case 'mockSetActor': {
      const next = typeof (payload as { accountId?: unknown })?.accountId === 'string' ? (payload as { accountId: string }).accountId : '';
      if (!MOCK_ACTORS.some((item) => item.accountId === next)) {
        throw new WideAwakeError('BAD_ACTOR', 'That demo user does not exist.');
      }
      actor = next;
      return { actor };
    }
    case 'mockRunWorker': {
      const admin = await jira.isProjectAdmin(WORKFLOW.projectKey, actor);
      if (!admin) throw new ForbiddenError('Only a project admin can run the worker in this demo.');
      return runWorker({ store, jira, clock, ids, random, logger: silentLogger });
    }
    default:
      throw new WideAwakeError('UNKNOWN_METHOD', `Unknown Wide Awake method: ${method}`);
  }
}

export async function mockGetContext(): Promise<MockContext> {
  return makeContext();
}

export async function mockInvoke(method: string, payload?: unknown): Promise<unknown> {
  try {
    const result = await dispatch(method, payload);
    persist();
    return result;
  } catch (error) {
    persist();
    const code = error instanceof WideAwakeError ? error.code : 'UNEXPECTED_ERROR';
    const message =
      error instanceof WideAwakeError
        ? error.message
        : `Wide Awake hit an unexpected error: ${errorMessage(error)}`;
    return { __error: { code, message } };
  }
}
