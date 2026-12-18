/** Error types shared by core, Forge adapters and tests. */

export class WideAwakeError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'WideAwakeError';
    this.code = code;
    this.status = status;
  }
}

export class ForbiddenError extends WideAwakeError {
  constructor(message = 'Only a project admin can do that.') {
    super('FORBIDDEN', message, 403);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends WideAwakeError {
  constructor(message = 'Not found.') {
    super('NOT_FOUND', message, 404);
    this.name = 'NotFoundError';
  }
}

/** Normalised Jira REST error. `messages` are user-facing strings from Jira. */
export class JiraApiError extends Error {
  readonly status: number;
  readonly messages: string[];
  readonly errors: Record<string, string>;
  readonly body: unknown;

  constructor(
    status: number,
    messages: string[] | string = [],
    errors: Record<string, string> = {},
    body: unknown = undefined,
  ) {
    const list = Array.isArray(messages) ? messages.filter(Boolean) : messages ? [messages] : [];
    if (list.length === 0 && Object.keys(errors).length > 0) {
      list.push(...Object.values(errors));
    }
    super(list.join(' ') || `Jira request failed (${status}).`);
    this.name = 'JiraApiError';
    this.status = status;
    this.messages = list;
    this.errors = errors;
    this.body = body;
  }
}

export function isJiraNotFound(error: unknown): boolean {
  return error instanceof JiraApiError && error.status === 404;
}

export function isJiraForbidden(error: unknown): boolean {
  return error instanceof JiraApiError && (error.status === 401 || error.status === 403);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return 'Unknown error';
  }
}

export function isDecoyBlockError(error: unknown): boolean {
  if (!(error instanceof JiraApiError)) return false;
  return /this was a decoy/i.test(error.message);
}
