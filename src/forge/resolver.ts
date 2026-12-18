/** Forge resolver definitions. Thin adapter over WideAwakeService with authenticated context extraction. */

import Resolver from '@forge/resolver';
import { errorMessage, WideAwakeError } from '../core/errors';
import { normalizeProjectKey } from '../core/keys';
import { WideAwakeService, type ServiceContext } from '../core/services';
import type { IdGenerator, Logger, Random } from '../core/store';
import { systemClock } from '../core/store';
import { ForgeJiraGateway } from './jira';
import { ForgeKvStore } from './kv';

const logger: Logger = {
  info(message, data) {
    console.log(JSON.stringify({ level: 'info', message, ...(data ?? {}) }));
  },
  warn(message, data) {
    console.warn(JSON.stringify({ level: 'warn', message, ...(data ?? {}) }));
  },
  error(message, data) {
    console.error(JSON.stringify({ level: 'error', message, ...(data ?? {}) }));
  },
};

let sequence = 0;
const ids: IdGenerator = {
  next(prefix = 'id') {
    sequence = (sequence + 1) % 1_000_000;
    return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  },
};
const random: Random = { next: () => Math.random() };

const service = new WideAwakeService({
  store: new ForgeKvStore(),
  jira: new ForgeJiraGateway({ userContext: true }),
  clock: systemClock,
  ids,
  random,
  logger,
});

export interface ResolverErrorShape {
  __error: { code: string; message: string };
}

/**
 * Extracts the trusted project and account from the Forge invocation context.
 * The client payload is never trusted for project or user identity.
 */
export function contextFromRequest(context: any): ServiceContext {
  const extension = context?.extension ?? {};
  const projectKey = normalizeProjectKey(
    extension?.project?.key ?? extension?.projectKey ?? context?.project?.key ?? '',
  );
  const accountId = typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!projectKey) {
    throw new WideAwakeError('NO_PROJECT_CONTEXT', 'Open Wide Awake from a Jira project page or project settings.', 400);
  }
  if (!accountId) {
    throw new WideAwakeError('NO_USER_CONTEXT', 'Wide Awake could not identify the signed-in user.', 401);
  }
  return { projectKey, accountId };
}

function guard<T>(fn: () => Promise<T>): Promise<T | ResolverErrorShape> {
  return fn().catch((error: unknown) => {
    const code = error instanceof WideAwakeError ? error.code : 'UNEXPECTED_ERROR';
    const message =
      error instanceof WideAwakeError
        ? error.message
        : `Wide Awake hit an unexpected error: ${errorMessage(error)}`;
    logger.error('Resolver call failed', { code, message });
    return { __error: { code, message } };
  });
}

const resolver = new Resolver();

resolver.define('getProjectPage', ({ context }: any) =>
  guard(() => service.getProjectPage(contextFromRequest(context))),
);

resolver.define('getSettingsPage', ({ context }: any) =>
  guard(() => service.getSettingsPage(contextFromRequest(context))),
);

resolver.define('getSetupOptions', ({ context }: any) =>
  guard(() => service.getSetupOptions(contextFromRequest(context))),
);

resolver.define('saveSetup', ({ payload, context }: any) =>
  guard(() => service.saveSetup(contextFromRequest(context), payload)),
);

resolver.define('createWideAwakeFields', ({ context }: any) =>
  guard(() => service.createWideAwakeFields(contextFromRequest(context))),
);

resolver.define('runWiringCheck', ({ context }: any) =>
  guard(() => service.runWiringCheck(contextFromRequest(context))),
);

resolver.define('createPracticeQueue', ({ context }: any) =>
  guard(() => service.createPracticeQueue(contextFromRequest(context))),
);

resolver.define('actOnIssue', ({ payload, context }: any) =>
  guard(() => service.actOnIssue(contextFromRequest(context), payload ?? {})),
);

resolver.define('getMyResults', ({ context }: any) =>
  guard(() => service.getMyResults(contextFromRequest(context))),
);

resolver.define('getTeamResults', ({ context }: any) =>
  guard(() => service.getTeamResults(contextFromRequest(context))),
);

resolver.define('dismissAlert', ({ payload, context }: any) =>
  guard(() => service.dismissAlert(contextFromRequest(context), payload ?? {})),
);

export const resolverHandler = resolver.getDefinitions();
