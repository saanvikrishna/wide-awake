/**
 * Frontend gateway: Forge bridge in Jira. The in-browser demo backend is available only under
 * `vite dev` (local development and screen tests); it is not included in production builds.
 */

/**
 * `@forge/bridge` is loaded lazily, and only in real (inside-Jira) mode. Importing it outside
 * Jira throws "Unable to establish a connection with the Custom UI bridge", which would break
 * the in-browser demo.
 */
async function loadForgeBridge(): Promise<typeof import('@forge/bridge')> {
  return import('@forge/bridge');
}

export interface AppContext {
  accountId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  isSettingsView: boolean;
  isMock: boolean;
}

export class BackendError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
  }
}

function detectMockMode(): boolean {
  // Demo mode exists only in the local dev server. Vite replaces import.meta.env.DEV with
  // `false` in production builds, so this returns false and the demo code is removed.
  if (!import.meta.env.DEV) return false;
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  const mock = params.get('mock');
  if (mock === '1') return true;
  if (mock === '0') return false;
  return Boolean(import.meta.env.DEV);
}

// `import.meta.env.DEV &&` lets the production build fold this to `false` and drop every demo branch.
export const isMockMode: boolean = import.meta.env.DEV && detectMockMode();

type MockModule = typeof import('./mock/mockBackend');
let mockPromise: Promise<MockModule> | null = null;

function loadMock(): Promise<MockModule> {
  if (!import.meta.env.DEV) {
    return Promise.reject(new BackendError('MOCK_DISABLED', 'Demo mode is not available in this build.'));
  }
  if (!mockPromise) mockPromise = import('./mock/mockBackend');
  return mockPromise;
}

function isErrorShape(value: unknown): value is { __error: { code?: unknown; message?: unknown } } {
  if (!value || typeof value !== 'object' || !('__error' in value)) return false;
  const error = (value as { __error?: unknown }).__error;
  return Boolean(error && typeof error === 'object');
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Something went wrong. Please try again.';
}

export async function getAppContext(): Promise<AppContext> {
  if (isMockMode) {
    const mod = await loadMock();
    const raw = await mod.mockGetContext();
    return {
      accountId: raw.accountId,
      projectId: raw.extension.project.id,
      projectKey: raw.extension.project.key,
      projectName: raw.extension.project.name,
      isSettingsView: raw.extension.type === 'jira:projectSettingsPage',
      isMock: true,
    };
  }

  const { view } = await loadForgeBridge();
  const raw: any = await view.getContext();
  const extension = raw?.extension ?? {};
  const project = extension.project ?? raw?.project ?? {};
  const projectKey = String(project.key ?? extension.projectKey ?? '').trim().toUpperCase();
  const projectName = String(project.name ?? projectKey ?? 'Jira project');
  const type = String(extension.type ?? raw?.moduleKey ?? '');
  return {
    accountId: String(raw?.accountId ?? ''),
    projectId: String(project.id ?? ''),
    projectKey,
    projectName,
    isSettingsView: /settings/i.test(type),
    isMock: false,
  };
}

/** Calls a resolver method. Throws BackendError when the resolver returned `{ __error }`. */
export async function invokeBackend<T>(method: string, payload?: unknown): Promise<T> {
  let raw: unknown;
  if (isMockMode) {
    const mod = await loadMock();
    raw = await mod.mockInvoke(method, payload);
  } else {
    const { invoke: forgeInvoke } = await loadForgeBridge();
    raw = await forgeInvoke(method, payload as Record<string, unknown> | undefined);
  }
  if (isErrorShape(raw)) {
    throw new BackendError(String(raw.__error.code ?? 'UNEXPECTED_ERROR'), String(raw.__error.message ?? 'Something went wrong.'));
  }
  return raw as T;
}
