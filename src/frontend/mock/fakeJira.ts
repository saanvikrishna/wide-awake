/**
 * In-memory Jira used by the browser mock.
 * It models a company-managed approval workflow (Open -> Approve/Reject, Approved -> Reopen)
 * and calls the real core validator before any transition into Approved, so the mock demo
 * exercises the exact same validator, reveal and results code as the Forge runtime.
 */

import { plainToAdf } from '@core/adf';
import { errorMessage, JiraApiError } from '@core/errors';
import type {
  CreateFieldInput,
  FieldAttachResult,
  IssueSearchQuery,
  JiraChangelogEntry,
  JiraComment,
  JiraField,
  JiraGateway,
  JiraIssue,
  JiraProject,
  JiraStatus,
  JiraTransition,
  ScreenAttachResult,
  TransitionOptions,
} from '@core/jira';
import type { ValidatorResult } from '@core/validator';
import { WORKFLOW } from './mockData';

const APP_ACCOUNT = 'wide-awake-app';

type ValidatorHook = (input: { issueKey: string; transitionName: string; actorAccountId?: string }) => Promise<ValidatorResult>;
type UpdatedHook = (payload: unknown) => Promise<void>;

export interface FakeJiraState {
  issues: JiraIssue[];
  comments: Array<[string, JiraComment[]]>;
  changelogs: Array<[string, JiraChangelogEntry[]]>;
  nextNumber: number;
  nextChangelogId: number;
  customFields: JiraField[];
}

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function statusRef(name: string): JiraStatus {
  if (name === 'Approved') return { id: '3', name: 'Approved', statusCategory: { key: 'done', name: 'Done' } };
  if (name === 'Rejected') return { id: '4', name: 'Rejected', statusCategory: { key: 'done', name: 'Done' } };
  return { id: '1', name: 'Open', statusCategory: { key: 'new', name: 'To Do' } };
}

function transitionFor(issue: JiraIssue): JiraTransition[] {
  const current = issue.fields.status?.name ?? 'Open';
  if (current === 'Open') {
    return [
      { id: '11', name: WORKFLOW.approveTransition, to: statusRef('Approved') },
      { id: '21', name: WORKFLOW.rejectTransition, to: statusRef('Rejected') },
    ];
  }
  if (current === 'Approved') {
    return [{ id: '31', name: WORKFLOW.reopenTransition, to: statusRef('Open') }];
  }
  return [{ id: '31', name: WORKFLOW.reopenTransition, to: statusRef('Open') }];
}

export class FakeJiraGateway implements JiraGateway {
  private issues = new Map<string, JiraIssue>();
  private comments = new Map<string, JiraComment[]>();
  private changelogs = new Map<string, JiraChangelogEntry[]>();
  private nextNumber = 104;
  private nextChangelogId = 1;
  private validatorHook: ValidatorHook | null = null;
  private updatedHook: UpdatedHook | null = null;
  private customFields: JiraField[] = [];
  private readonly now: () => number;

  constructor(now: () => number, fields: JiraField[], seededIssues: JiraIssue[]) {
    this.now = now;
    this.customFields = fields.map((field) => ({ ...field }));
    for (const issue of seededIssues) {
      this.issues.set(issue.key, clone(issue));
      const match = /-(\d+)$/.exec(issue.key);
      if (match) this.nextNumber = Math.max(this.nextNumber, Number(match[1]) + 1);
      this.comments.set(issue.key, []);
      this.changelogs.set(issue.key, []);
    }
  }

  /** Serialisable state so the browser demo can survive a page reload. */
  snapshot(): FakeJiraState {
    return clone({
      issues: [...this.issues.values()],
      comments: [...this.comments.entries()],
      changelogs: [...this.changelogs.entries()],
      nextNumber: this.nextNumber,
      nextChangelogId: this.nextChangelogId,
      customFields: this.customFields,
    });
  }

  restore(state: FakeJiraState): void {
    if (!state || !Array.isArray(state.issues)) return;
    this.issues = new Map(state.issues.map((issue) => [String(issue.key).toUpperCase(), clone(issue)]));
    this.comments = new Map((state.comments ?? []).map(([key, list]) => [String(key), clone(list)]));
    this.changelogs = new Map((state.changelogs ?? []).map(([key, list]) => [String(key), clone(list)]));
    this.customFields = clone(state.customFields ?? []);
    this.nextNumber = Number.isFinite(state.nextNumber) ? state.nextNumber : this.nextNumber;
    this.nextChangelogId = Number.isFinite(state.nextChangelogId) ? state.nextChangelogId : this.nextChangelogId;
  }

  setValidatorHook(hook: ValidatorHook | null): void {
    this.validatorHook = hook;
  }

  setUpdatedHook(hook: UpdatedHook | null): void {
    this.updatedHook = hook;
  }

  private mutateIssue(issue: JiraIssue): void {
    issue.fields.updated = new Date(this.now()).toISOString();
  }

  async getIssue(key: string): Promise<JiraIssue | null> {
    const issue = this.issues.get(key.toUpperCase());
    return issue ? clone(issue) : null;
  }

  async searchIssues(query: IssueSearchQuery): Promise<JiraIssue[]> {
    const excluded = (query.excludeLabels ?? []).map((label) => label.toLowerCase());
    const wantedLabel = query.label?.toLowerCase();
    const statusName = query.statusName?.trim().toLowerCase();
    let list = [...this.issues.values()].filter((issue) => {
      const projectKey = String(issue.fields.project?.key ?? '').toUpperCase();
      if (projectKey !== query.projectKey.toUpperCase()) return false;
      if (statusName && String(issue.fields.status?.name ?? '').toLowerCase() !== statusName) return false;
      const labels = (issue.fields.labels ?? []).map((label) => label.toLowerCase());
      if (wantedLabel && !labels.includes(wantedLabel)) return false;
      if (excluded.length > 0 && labels.some((label) => excluded.includes(label))) return false;
      return true;
    });

    const num = (issue: JiraIssue): number => Number(String(issue.key).split('-')[1] ?? 0);
    const order = query.orderBy ?? 'created_desc';
    list = list.sort((a, b) => {
      if (order === 'updated_desc') {
        const byUpdated = String(b.fields.updated ?? '').localeCompare(String(a.fields.updated ?? ''));
        return byUpdated !== 0 ? byUpdated : num(b) - num(a);
      }
      const byCreated = String(a.fields.created ?? '').localeCompare(String(b.fields.created ?? ''));
      if (byCreated !== 0) return order === 'created_asc' ? byCreated : -byCreated;
      return order === 'created_asc' ? num(a) - num(b) : num(b) - num(a);
    });
    return list.slice(0, Math.max(1, query.maxResults ?? 100)).map(clone);
  }

  async createIssue(fieldsInput: Record<string, unknown>): Promise<JiraIssue> {
    const fields = { ...fieldsInput };
    const project = (fields.project as { key?: string } | undefined)?.key ?? WORKFLOW.projectKey;
    const summary = typeof fields.summary === 'string' ? fields.summary.trim() : '';
    if (!summary) throw new JiraApiError(400, ['Summary is required.'], { summary: 'Summary is required.' });

    const reporterInput = fields.reporter as { accountId?: string } | undefined;
    if (reporterInput && reporterInput.accountId === 'invalid-reporter') {
      throw new JiraApiError(400, ["The reporter is not assignable."]);
    }

    const key = `${project.toUpperCase()}-${this.nextNumber}`;
    this.nextNumber += 1;
    const nowIso = new Date(this.now()).toISOString();
    const issueTypeInput = fields.issuetype as { id?: string; name?: string } | undefined;
    const issueType = issueTypeInput?.id
      ? { id: issueTypeInput.id, name: issueTypeInput.name ?? (issueTypeInput.id === '10001' ? 'Purchase request' : 'Task') }
      : { id: '10001', name: 'Purchase request' };

    const rest: Record<string, unknown> = {};
    for (const [fieldId, value] of Object.entries(fields)) {
      if (['project', 'summary', 'description', 'labels', 'reporter', 'issuetype', 'priority'].includes(fieldId)) continue;
      rest[fieldId] = value;
    }
    const description =
      fields.description === undefined
        ? undefined
        : typeof fields.description === 'string'
          ? plainToAdf(fields.description)
          : fields.description;

    const labels = Array.isArray(fields.labels) ? fields.labels.map(String) : [];
    const reporter = reporterInput?.accountId ? { accountId: reporterInput.accountId } : { accountId: APP_ACCOUNT };
    const issue: JiraIssue = {
      id: String(10000 + this.nextNumber),
      key,
      fields: {
        ...rest,
        project: { id: WORKFLOW.projectId, key: project.toUpperCase(), name: WORKFLOW.projectName },
        summary,
        ...(description !== undefined ? { description } : {}),
        issuetype: issueType,
        status: statusRef('Open'),
        labels,
        reporter,
        creator: { accountId: reporter.accountId },
        priority: (fields.priority as { id?: string; name?: string } | undefined) ?? { id: '3', name: 'Medium' },
        created: nowIso,
        updated: nowIso,
      },
    };
    this.issues.set(key, issue);
    this.comments.set(key, []);
    this.changelogs.set(key, []);
    return clone(issue);
  }

  async deleteIssue(key: string): Promise<void> {
    const normalized = key.toUpperCase();
    if (!this.issues.has(normalized)) return;
    this.issues.delete(normalized);
    this.comments.delete(normalized);
    this.changelogs.delete(normalized);
  }

  async updateIssue(key: string, fields: Record<string, unknown>): Promise<void> {
    const issue = this.requireIssue(key);
    for (const [fieldId, value] of Object.entries(fields)) {
      if (fieldId === 'description' && typeof value === 'string') issue.fields.description = plainToAdf(value);
      else issue.fields[fieldId] = value;
    }
    this.mutateIssue(issue);
  }

  private requireIssue(key: string): JiraIssue {
    const issue = this.issues.get(key.toUpperCase());
    if (!issue) throw new JiraApiError(404, [`Issue ${key} does not exist.`]);
    return issue;
  }

  async addLabel(key: string, label: string): Promise<void> {
    const issue = this.requireIssue(key);
    const labels = Array.isArray(issue.fields.labels) ? issue.fields.labels : [];
    if (!labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) labels.push(label);
    issue.fields.labels = labels;
    this.mutateIssue(issue);
  }

  async addComment(key: string, body: any): Promise<void> {
    const issue = this.requireIssue(key);
    const list = this.comments.get(issue.key) ?? [];
    const document = typeof body === 'string' ? plainToAdf(body) : body;
    list.push({
      id: String(list.length + 1),
      body: clone(document),
      author: { accountId: APP_ACCOUNT },
      created: new Date(this.now()).toISOString(),
    });
    this.comments.set(issue.key, list);
  }

  async listComments(key: string): Promise<JiraComment[]> {
    return clone(this.comments.get(key.toUpperCase()) ?? []);
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    return clone(transitionFor(this.requireIssue(key)));
  }

  async transitionIssue(key: string, transitionId: string, options?: TransitionOptions): Promise<void> {
    const issue = this.requireIssue(key);
    const transition = transitionFor(issue).find((item) => item.id === transitionId);
    if (!transition) throw new JiraApiError(400, ['That workflow step is not available from the current status.']);
    const actor = options?.actorAccountId ?? APP_ACCOUNT;

    if (transition.to.name === 'Approved' && this.validatorHook) {
      const verdict = await this.validatorHook({
        issueKey: issue.key,
        transitionName: transition.name,
        ...(options?.actorAccountId ? { actorAccountId: options.actorAccountId } : {}),
      });
      if (!verdict.result) {
        throw new JiraApiError(400, [verdict.errorMessage ?? 'Transition blocked by Wide Awake.']);
      }
    }

    const previous = issue.fields.status ?? statusRef('Open');
    const next = transition.to;
    issue.fields.status = next;
    this.mutateIssue(issue);
    const entry: JiraChangelogEntry = {
      id: String(this.nextChangelogId++),
      author: { accountId: actor },
      created: new Date(this.now()).toISOString(),
      items: [
        {
          field: 'status',
          fieldtype: 'jira',
          from: previous.id,
          fromString: previous.name,
          to: next.id,
          toString: next.name,
        },
      ],
    };
    this.changelogs.set(issue.key, [entry, ...(this.changelogs.get(issue.key) ?? [])]);

    if (this.updatedHook) {
      try {
        await this.updatedHook({
          issue: {
            key: issue.key,
            fields: { status: next, project: { key: WORKFLOW.projectKey }, labels: issue.fields.labels ?? [] },
          },
          associatedUsers: [{ accountId: actor }],
        });
      } catch {
        // The real trigger can be delayed or lost; resolvers and the worker reconcile later.
      }
    }
  }

  async getChangelog(key: string): Promise<JiraChangelogEntry[]> {
    return clone(this.changelogs.get(key.toUpperCase()) ?? []);
  }

  async listFields(): Promise<JiraField[]> {
    return clone(this.customFields);
  }

  async createField(input: CreateFieldInput, _options?: { actorAccountId?: string }): Promise<JiraField> {
    const existing = this.customFields.find((field) => field.name.toLowerCase() === input.name.toLowerCase());
    if (existing) return clone(existing);
    const field: JiraField = {
      id: `customfield_${10001 + this.customFields.length}`,
      name: input.name,
      custom: true,
      schema: { type: 'string', custom: input.type, customId: 10001 + this.customFields.length },
    };
    this.customFields.push(field);
    return clone(field);
  }

  async attachFieldsToProjectScreens(_projectId: string, fieldIds: string[]): Promise<FieldAttachResult[]> {
    return fieldIds.map((fieldId) => ({
      fieldId,
      attached: true,
      detail: 'The mock has no screen configuration to update.',
    }));
  }

  async getProject(projectKeyOrId: string): Promise<JiraProject | null> {
    if (projectKeyOrId.toUpperCase() !== WORKFLOW.projectKey.toUpperCase() && projectKeyOrId !== WORKFLOW.projectId) {
      return null;
    }
    return {
      id: WORKFLOW.projectId,
      key: WORKFLOW.projectKey,
      name: WORKFLOW.projectName,
      simplified: false,
      style: 'classic',
      projectTypeKey: 'software',
    };
  }

  async isProjectAdmin(_projectKey: string, accountId: string): Promise<boolean> {
    return accountId === WORKFLOW.adminAccountId;
  }

  /** Test/demo helper: force a status directly (used only by optional mock scenarios). */
  debugSetStatus(key: string, statusName: string): void {
    const issue = this.requireIssue(key);
    issue.fields.status = statusRef(statusName);
    this.mutateIssue(issue);
  }

  debugError(error: unknown): string {
    return errorMessage(error);
  }
}

export type { ScreenAttachResult };
