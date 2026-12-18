/**
 * Configurable in-memory Jira for tests.
 *
 * Models one or more company-managed (or team-managed) projects with a standard approval
 * workflow (Open -> Approve/Reject; Approved/Rejected -> Reopen), an optional workflow
 * validator hook invoked before any transition into Approved, an optional issue-updated
 * hook invoked after transitions, changelog recording, and fault injection.
 */

import { plainToAdf } from '@core/adf';
import { JiraApiError } from '@core/errors';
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
  TransitionOptions,
} from '@core/jira';
import type { ValidatorResult } from '@core/validator';

export const APP_ACCOUNT = 'wide-awake-app';

export interface WorkflowNames {
  open: string;
  approved: string;
  rejected: string;
  approveTransition: string;
  rejectTransition: string;
  reopenTransition: string;
}

export const DEFAULT_WORKFLOW: WorkflowNames = {
  open: 'Open',
  approved: 'Approved',
  rejected: 'Rejected',
  approveTransition: 'Approve',
  rejectTransition: 'Reject',
  reopenTransition: 'Reopen',
};

export interface TestProjectConfig {
  key: string;
  id?: string;
  name?: string;
  simplified?: boolean;
  admins?: string[];
  workflow?: Partial<WorkflowNames>;
}

export interface ResolvedProject {
  key: string;
  id: string;
  name: string;
  simplified: boolean;
  admins: Set<string>;
  workflow: WorkflowNames;
  nextNumber: number;
}

export type ValidatorHook = (input: {
  issueKey: string;
  transitionName: string;
  actorAccountId?: string;
}) => Promise<ValidatorResult> | ValidatorResult;

export type UpdatedHook = (payload: unknown) => Promise<void> | void;

export type JiraOp =
  | 'getIssue'
  | 'searchIssues'
  | 'createIssue'
  | 'deleteIssue'
  | 'updateIssue'
  | 'addLabel'
  | 'addComment'
  | 'listComments'
  | 'getTransitions'
  | 'transitionIssue'
  | 'getChangelog'
  | 'listFields'
  | 'createField'
  | 'attachFields'
  | 'getProject'
  | 'isProjectAdmin';

export interface FaultOptions {
  /** Only fail when the subject (issue key, project key, field name, ...) matches. */
  match?: RegExp | ((subject: string) => boolean);
  error?: (subject: string) => Error;
}

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isUuidKey(projectKey: string, key: string): boolean {
  return new RegExp(`^${escapeRegExp(projectKey)}-\\d+$`, 'i').test(key);
}

function numSuffix(key: string): number {
  const match = /-(\d+)$/.exec(key);
  return match ? Number(match[1]) : 0;
}

export class TestJiraGateway implements JiraGateway {
  readonly projects = new Map<string, ResolvedProject>();
  private issues = new Map<string, JiraIssue>();
  private comments = new Map<string, JiraComment[]>();
  private changelogs = new Map<string, JiraChangelogEntry[]>();
  private nextChangelogId = 1;
  private nextFieldNumber = 30_001;
  private customFields: JiraField[] = [];
  private fieldIdByCreateOrder = new Map<string, string>();
  private hiddenTransitions = new Set<string>();
  private faults: Array<{ op: JiraOp; remaining: number } & FaultOptions> = [];
  private readonly now: () => number;

  validatorHook: ValidatorHook | null = null;
  updatedHook: UpdatedHook | null = null;
  emitUpdates = true;
  loseNextUpdates = 0;
  /** When set, newly created issues start in this status instead of Open. */
  createStatusOverride: ((fields: Record<string, unknown>) => string | undefined) | null = null;
  /** Reporter account IDs that Jira rejects as "not assignable". */
  rejectedReporters = new Set<string>(['invalid-reporter']);
  rejectAllReporters = false;
  forbidFieldCreation = false;
  forbidFieldAttach = false;
  attachFailures = new Set<string>(); // field names whose attach reports attached=false
  fieldConflicts = new Set<string>(); // field names that throw 409 on create
  getIssueNullOnMissing = true;

  // Introspection for assertions.
  calls: Array<{ op: JiraOp; subject: string }> = [];
  createdIssueKeys: string[] = [];
  deletedIssueKeys: string[] = [];
  transitionLog: Array<{ issueKey: string; transitionName: string; toStatus: string; actor?: string; allowed: boolean }> = [];

  constructor(projects: TestProjectConfig[] = [{ key: 'WA' }], now: () => number = () => Date.now()) {
    this.now = now;
    for (const project of projects) this.addProject(project);
  }

  addProject(config: TestProjectConfig): ResolvedProject {
    const key = config.key.toUpperCase();
    const project: ResolvedProject = {
      key,
      id: config.id ?? String(10_000 + this.projects.size),
      name: config.name ?? `${key} Project`,
      simplified: config.simplified === true,
      admins: new Set(config.admins ?? []),
      workflow: { ...DEFAULT_WORKFLOW, ...(config.workflow ?? {}) },
      nextNumber: 100,
    };
    this.projects.set(key, project);
    return project;
  }

  project(key: string): ResolvedProject {
    const project = this.projects.get(key.toUpperCase());
    if (!project) throw new Error(`Unknown test project ${key}`);
    return project;
  }

  failNext(op: JiraOp, count = 1, options: FaultOptions = {}): void {
    this.faults.push({ op, remaining: count, ...options });
  }

  clearFaults(): void {
    this.faults = [];
  }

  private checkFault(op: JiraOp, subject: string): void {
    this.calls.push({ op, subject });
    for (const fault of this.faults) {
      if (fault.op !== op || fault.remaining <= 0) continue;
      if (typeof fault.match === 'function' && !fault.match(subject)) continue;
      if (fault.match instanceof RegExp && !fault.match.test(subject)) continue;
      fault.remaining -= 1;
      throw fault.error ? fault.error(subject) : new JiraApiError(500, [`Injected ${op} failure for ${subject}`]);
    }
  }

  hideTransition(statusName: string, transitionName: string, projectKey = 'WA'): void {
    this.hiddenTransitions.add(`${projectKey.toUpperCase()}:${statusName.toLowerCase()}:${transitionName.toLowerCase()}`);
  }

  showTransition(statusName: string, transitionName: string, projectKey = 'WA'): void {
    this.hiddenTransitions.delete(`${projectKey.toUpperCase()}:${statusName.toLowerCase()}:${transitionName.toLowerCase()}`);
  }

  addField(field: JiraField): JiraField {
    this.customFields.push(clone(field));
    return clone(field);
  }

  // ---------------------------------------------------------------- statuses & transitions

  private statusRef(project: ResolvedProject, name: string): JiraStatus {
    const wf = project.workflow;
    if (name === wf.approved) return { id: '3', name, statusCategory: { key: 'done', name: 'Done' } };
    if (name === wf.rejected) return { id: '4', name, statusCategory: { key: 'done', name: 'Done' } };
    if (name === wf.open) return { id: '1', name, statusCategory: { key: 'new', name: 'To Do' } };
    return { id: '9', name, statusCategory: { key: 'indeterminate', name: 'In Progress' } };
  }

  private issueProject(issue: JiraIssue): ResolvedProject {
    const key = String(issue.fields?.project?.key ?? '').toUpperCase();
    return this.project(key);
  }

  private transitionsFor(project: ResolvedProject, issue: JiraIssue): JiraTransition[] {
    const wf = project.workflow;
    const current = issue.fields?.status?.name ?? wf.open;
    const hidden = (name: string): boolean =>
      this.hiddenTransitions.has(`${project.key}:${current.toLowerCase()}:${name.toLowerCase()}`);
    if (current === wf.open) {
      const list: JiraTransition[] = [];
      if (!hidden(wf.approveTransition)) list.push({ id: '11', name: wf.approveTransition, to: this.statusRef(project, wf.approved) });
      if (!hidden(wf.rejectTransition)) list.push({ id: '21', name: wf.rejectTransition, to: this.statusRef(project, wf.rejected) });
      return list;
    }
    if (current === wf.approved || current === wf.rejected) {
      if (hidden(wf.reopenTransition)) return [];
      return [{ id: '31', name: wf.reopenTransition, to: this.statusRef(project, wf.open) }];
    }
    return [];
  }

  // ---------------------------------------------------------------- seeding

  private insertIssue(project: ResolvedProject, fieldsInput: Record<string, unknown>, statusName?: string): JiraIssue {
    const fields: Record<string, unknown> = { ...fieldsInput };
    const summary = typeof fields.summary === 'string' ? fields.summary.trim() : '';
    if (!summary) throw new JiraApiError(400, ['Summary is required.'], { summary: 'Summary is required.' });
    const key = `${project.key}-${project.nextNumber}`;
    project.nextNumber += 1;
    const nowIso = new Date(this.now()).toISOString();
    const description =
      fields.description === undefined
        ? undefined
        : typeof fields.description === 'string'
          ? plainToAdf(fields.description)
          : fields.description;
    const rest: Record<string, unknown> = {};
    for (const [fieldId, value] of Object.entries(fields)) {
      if (['project', 'summary', 'description', 'labels', 'reporter', 'creator', 'issuetype', 'priority', 'status', 'created', 'updated'].includes(fieldId)) {
        continue;
      }
      rest[fieldId] = value;
    }
    const reporterInput = fields.reporter as { accountId?: string } | undefined;
    const reporter = reporterInput?.accountId ? { accountId: reporterInput.accountId } : { accountId: APP_ACCOUNT };
    const issueTypeInput = fields.issuetype as { id?: string; name?: string } | undefined;
    const labels = Array.isArray(fields.labels) ? fields.labels.map(String) : [];
    const issue: JiraIssue = {
      id: String(20_000 + project.nextNumber),
      key,
      fields: {
        ...rest,
        project: { id: project.id, key: project.key, name: project.name },
        summary,
        ...(description !== undefined ? { description } : {}),
        issuetype: issueTypeInput?.id
          ? { id: issueTypeInput.id, name: issueTypeInput.name ?? 'Purchase request' }
          : { id: '10001', name: 'Purchase request' },
        status: this.statusRef(project, statusName ?? project.workflow.open),
        labels,
        reporter,
        creator: { accountId: reporter.accountId },
        priority: (fields.priority as { id?: string; name?: string } | undefined) ?? { id: '3', name: 'Medium' },
        created: typeof fields.created === 'string' ? fields.created : nowIso,
        updated: typeof fields.updated === 'string' ? fields.updated : nowIso,
      },
    };
    this.issues.set(key, issue);
    this.comments.set(key, []);
    this.changelogs.set(key, []);
    return clone(issue);
  }

  /** Seeds an issue directly. `statusName` defaults to the project's open status (or workflow.approved / rejected). */
  seed(projectKey: string, fields: Record<string, unknown>, statusName?: string): JiraIssue {
    const project = this.project(projectKey);
    return this.insertIssue(project, fields, statusName);
  }

  seedApproved(projectKey: string, fields: Record<string, unknown>): JiraIssue {
    return this.seed(projectKey, fields, this.project(projectKey).workflow.approved);
  }

  seedRejected(projectKey: string, fields: Record<string, unknown>): JiraIssue {
    return this.seed(projectKey, fields, this.project(projectKey).workflow.rejected);
  }

  // ---------------------------------------------------------------- reads

  async getIssue(key: string): Promise<JiraIssue | null> {
    const normalized = key.toUpperCase();
    this.checkFault('getIssue', normalized);
    const issue = this.issues.get(normalized);
    if (!issue) {
      if (this.getIssueNullOnMissing) return null;
      throw new JiraApiError(404, [`Issue ${key} does not exist.`]);
    }
    return clone(issue);
  }

  async searchIssues(query: IssueSearchQuery): Promise<JiraIssue[]> {
    const projectKey = query.projectKey.toUpperCase();
    this.checkFault('searchIssues', projectKey);
    const excluded = (query.excludeLabels ?? []).map((label) => label.toLowerCase());
    const wantedLabel = query.label?.toLowerCase();
    const statusName = query.statusName?.trim().toLowerCase();
    let list = [...this.issues.values()].filter((issue) => {
      if (String(issue.fields.project?.key ?? '').toUpperCase() !== projectKey) return false;
      if (statusName && String(issue.fields.status?.name ?? '').toLowerCase() !== statusName) return false;
      const labels = (issue.fields.labels ?? []).map((label) => String(label).toLowerCase());
      if (wantedLabel && !labels.includes(wantedLabel)) return false;
      if (excluded.length > 0 && labels.some((label) => excluded.includes(label))) return false;
      return true;
    });
    const order = query.orderBy ?? 'created_desc';
    list = list.sort((a, b) => {
      const byCreated = String(a.fields.created ?? '').localeCompare(String(b.fields.created ?? ''));
      if (order === 'updated_desc') {
        const byUpdated = String(b.fields.updated ?? '').localeCompare(String(a.fields.updated ?? ''));
        return byUpdated !== 0 ? byUpdated : numSuffix(b.key) - numSuffix(a.key);
      }
      if (byCreated !== 0) return order === 'created_asc' ? byCreated : -byCreated;
      return order === 'created_asc' ? numSuffix(a.key) - numSuffix(b.key) : numSuffix(b.key) - numSuffix(a.key);
    });
    return list.slice(0, Math.max(1, query.maxResults ?? 100)).map(clone);
  }

  async listComments(key: string): Promise<JiraComment[]> {
    const normalized = key.toUpperCase();
    this.checkFault('listComments', normalized);
    return clone(this.comments.get(normalized) ?? []);
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const normalized = key.toUpperCase();
    this.checkFault('getTransitions', normalized);
    const issue = this.requireIssue(normalized);
    return clone(this.transitionsFor(this.issueProject(issue), issue));
  }

  async getChangelog(key: string): Promise<JiraChangelogEntry[]> {
    const normalized = key.toUpperCase();
    this.checkFault('getChangelog', normalized);
    return clone(this.changelogs.get(normalized) ?? []);
  }

  async listFields(): Promise<JiraField[]> {
    this.checkFault('listFields', '*');
    return clone(this.customFields);
  }

  async getProject(projectKeyOrId: string): Promise<JiraProject | null> {
    const wanted = String(projectKeyOrId ?? '').toUpperCase();
    this.checkFault('getProject', wanted);
    const project = [...this.projects.values()].find((p) => p.key === wanted || p.id === projectKeyOrId);
    if (!project) return null;
    return {
      id: project.id,
      key: project.key,
      name: project.name,
      simplified: project.simplified,
      style: project.simplified ? 'next-gen' : 'classic',
      projectTypeKey: project.simplified ? 'software' : 'business',
    };
  }

  async isProjectAdmin(projectKey: string, accountId: string): Promise<boolean> {
    const key = String(projectKey ?? '').toUpperCase();
    this.checkFault('isProjectAdmin', key);
    const project = this.projects.get(key);
    return Boolean(project && accountId && project.admins.has(accountId));
  }

  // ---------------------------------------------------------------- writes

  private requireIssue(key: string): JiraIssue {
    const issue = this.issues.get(key.toUpperCase());
    if (!issue) throw new JiraApiError(404, [`Issue ${key} does not exist.`]);
    return issue;
  }

  async createIssue(fieldsInput: Record<string, unknown>): Promise<JiraIssue> {
    const projectKey = String((fieldsInput.project as { key?: string } | undefined)?.key ?? '').toUpperCase();
    const subject = `${projectKey}:${String(fieldsInput.summary ?? '').slice(0, 60)}`;
    this.checkFault('createIssue', projectKey || subject);
    const project = this.projects.get(projectKey);
    if (!project) throw new JiraApiError(400, [`Project ${projectKey || '(missing)'} does not exist.`]);
    const reporterInput = fieldsInput.reporter as { accountId?: string } | undefined;
    if (reporterInput?.accountId) {
      if (this.rejectAllReporters || this.rejectedReporters.has(reporterInput.accountId)) {
        throw new JiraApiError(400, ['The reporter is not assignable.']);
      }
    }
    const override = this.createStatusOverride ? this.createStatusOverride(fieldsInput) : undefined;
    const created = this.insertIssue(project, fieldsInput, override ?? project.workflow.open);
    this.createdIssueKeys.push(created.key);
    return clone(created);
  }

  async deleteIssue(key: string): Promise<void> {
    const normalized = key.toUpperCase();
    this.checkFault('deleteIssue', normalized);
    if (!this.issues.has(normalized)) return;
    this.issues.delete(normalized);
    this.comments.delete(normalized);
    this.changelogs.delete(normalized);
    this.deletedIssueKeys.push(normalized);
  }

  async updateIssue(key: string, fields: Record<string, unknown>): Promise<void> {
    const normalized = key.toUpperCase();
    this.checkFault('updateIssue', normalized);
    const issue = this.requireIssue(normalized);
    for (const [fieldId, value] of Object.entries(fields)) {
      if (fieldId === 'description' && typeof value === 'string') issue.fields.description = plainToAdf(value);
      else issue.fields[fieldId] = value;
    }
    issue.fields.updated = new Date(this.now()).toISOString();
  }

  async addLabel(key: string, label: string): Promise<void> {
    const normalized = key.toUpperCase();
    this.checkFault('addLabel', normalized);
    const issue = this.requireIssue(normalized);
    const labels = Array.isArray(issue.fields.labels) ? issue.fields.labels : [];
    if (!labels.some((existing) => String(existing).toLowerCase() === label.toLowerCase())) labels.push(label);
    issue.fields.labels = labels;
    issue.fields.updated = new Date(this.now()).toISOString();
  }

  async addComment(key: string, body: any): Promise<void> {
    const normalized = key.toUpperCase();
    this.checkFault('addComment', normalized);
    const issue = this.requireIssue(normalized);
    const list = this.comments.get(issue.key) ?? [];
    const document = typeof body === 'string' ? plainToAdf(body) : body;
    list.push({
      id: String(list.length + 1),
      body: clone(document),
      author: { accountId: APP_ACCOUNT },
      created: new Date(this.now()).toISOString(),
    });
    this.comments.set(issue.key, list);
    issue.fields.updated = new Date(this.now()).toISOString();
  }

  async transitionIssue(key: string, transitionId: string, options?: TransitionOptions): Promise<void> {
    const normalized = key.toUpperCase();
    this.checkFault('transitionIssue', normalized);
    const issue = this.requireIssue(normalized);
    const project = this.issueProject(issue);
    const wf = project.workflow;
    const transition = this.transitionsFor(project, issue).find((item) => item.id === transitionId);
    if (!transition) throw new JiraApiError(400, ['That workflow step is not available from the current status.']);
    const actor = options?.actorAccountId ?? APP_ACCOUNT;

    if (transition.to.name === wf.approved && this.validatorHook) {
      const verdict = await this.validatorHook({
        issueKey: issue.key,
        transitionName: transition.name,
        ...(options?.actorAccountId ? { actorAccountId: options.actorAccountId } : {}),
      });
      if (!verdict.result) {
        this.transitionLog.push({ issueKey: issue.key, transitionName: transition.name, toStatus: transition.to.name, actor, allowed: false });
        throw new JiraApiError(400, [verdict.errorMessage ?? 'Transition blocked.']);
      }
    }
    this.transitionLog.push({ issueKey: issue.key, transitionName: transition.name, toStatus: transition.to.name, actor, allowed: true });

    const previous = issue.fields.status ?? this.statusRef(project, wf.open);
    const next = transition.to;
    issue.fields.status = next;
    issue.fields.updated = new Date(this.now()).toISOString();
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

    if (this.loseNextUpdates > 0) {
      this.loseNextUpdates -= 1;
      return;
    }
    if (this.updatedHook && this.emitUpdates) {
      try {
        await this.updatedHook({
          issue: {
            key: issue.key,
            fields: { status: next, project: { key: project.key }, labels: [...(issue.fields.labels ?? [])] },
          },
          associatedUsers: [{ accountId: actor }],
        });
      } catch {
        // The real trigger can be delayed or lost; resolvers and the worker reconcile later.
      }
    }
  }

  async createField(input: CreateFieldInput, _options?: { actorAccountId?: string }): Promise<JiraField> {
    this.checkFault('createField', input.name);
    if (this.forbidFieldCreation) {
      throw new JiraApiError(403, ['You do not have permission to create fields.']);
    }
    if (this.fieldConflicts.has(input.name)) {
      throw new JiraApiError(409, [`A field named ${input.name} already exists.`]);
    }
    const existing = this.customFields.find((field) => field.name.toLowerCase() === input.name.toLowerCase());
    if (existing) return clone(existing);
    const id = `customfield_${this.nextFieldNumber}`;
    this.nextFieldNumber += 1;
    const field: JiraField = {
      id,
      name: input.name,
      custom: true,
      orderable: true,
      navigable: true,
      searchable: true,
      clauseNames: [id],
      schema: { type: 'string', custom: input.type, customId: Number(id.split('_')[1]) },
    };
    this.customFields.push(field);
    this.fieldIdByCreateOrder.set(input.name, id);
    return clone(field);
  }

  async attachFieldsToProjectScreens(
    _projectId: string,
    fieldIds: string[],
    _options?: { actorAccountId?: string },
  ): Promise<FieldAttachResult[]> {
    this.checkFault('attachFields', fieldIds.join(','));
    return fieldIds.map((fieldId) => {
      const field = this.customFields.find((item) => item.id === fieldId);
      if (this.forbidFieldAttach) {
        return { fieldId, attached: false, detail: 'Jira refused to update project screens: Forbidden' };
      }
      if (field && this.attachFailures.has(field.name)) {
        return { fieldId, attached: false, detail: `Screen 1: not allowed for ${field.name}` };
      }
      return { fieldId, attached: true, detail: 'Added to 1 screen tab.', screensUpdated: ['1'] };
    });
  }

  // ---------------------------------------------------------------- test helpers

  async rejectIssueInJira(issueKey: string, actorAccountId: string): Promise<void> {
    const transitions = await this.getTransitions(issueKey);
    const reject = transitions.find((t) => t.name === this.issueProject(this.requireIssue(issueKey)).workflow.rejectTransition);
    if (!reject) throw new Error(`No reject transition for ${issueKey}`);
    await this.transitionIssue(issueKey, reject.id, { actorAccountId });
  }

  async approveIssueInJira(issueKey: string, actorAccountId: string): Promise<void> {
    const transitions = await this.getTransitions(issueKey);
    const approve = transitions.find((t) => t.name === this.issueProject(this.requireIssue(issueKey)).workflow.approveTransition);
    if (!approve) throw new Error(`No approve transition for ${issueKey}`);
    await this.transitionIssue(issueKey, approve.id, { actorAccountId });
  }

  /** Force a status without workflow validation or hooks (simulates a validator bypass / direct DB edit). */
  forceStatus(issueKey: string, statusName: string, actorAccountId = APP_ACCOUNT): void {
    const issue = this.requireIssue(issueKey);
    const project = this.issueProject(issue);
    const previous = issue.fields.status ?? { id: '1', name: project.workflow.open };
    const next = this.statusRef(project, statusName);
    issue.fields.status = next;
    const entry: JiraChangelogEntry = {
      id: String(this.nextChangelogId++),
      author: { accountId: actorAccountId },
      created: new Date(this.now()).toISOString(),
      items: [{ field: 'status', fieldtype: 'jira', from: previous.id, fromString: previous.name, to: next.id, toString: next.name }],
    };
    this.changelogs.set(issue.key, [entry, ...(this.changelogs.get(issue.key) ?? [])]);
  }

  /** Removes an issue without a trace (simulates deletion in Jira). */
  hardDelete(issueKey: string): void {
    const key = issueKey.toUpperCase();
    this.issues.delete(key);
    this.comments.delete(key);
    this.changelogs.delete(key);
  }

  issueCount(): number {
    return this.issues.size;
  }

  allIssueKeys(): string[] {
    return [...this.issues.keys()].sort((a, b) => numSuffix(a) - numSuffix(b));
  }

  issuesSnapshot(): JiraIssue[] {
    return [...this.issues.values()].map(clone);
  }

  commentsSnapshot(issueKey: string): JiraComment[] {
    return clone(this.comments.get(issueKey.toUpperCase()) ?? []);
  }

  /** Issues currently in a status, with optional label filters. */
  issuesInStatus(projectKey: string, statusName: string): JiraIssue[] {
    const wanted = statusName.toLowerCase();
    return [...this.issues.values()]
      .filter(
        (issue) =>
          String(issue.fields.project?.key ?? '').toUpperCase() === projectKey.toUpperCase() &&
          String(issue.fields.status?.name ?? '').toLowerCase() === wanted,
      )
      .map(clone);
  }

  /** Raw status lookup for the current in-memory issue. */
  statusOf(issueKey: string): string | undefined {
    return this.issues.get(issueKey.toUpperCase())?.fields.status?.name;
  }
}
