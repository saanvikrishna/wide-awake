/**
 * Forge Jira REST v3 adapter.
 *
 * - App-level calls use api.asApp().
 * - User-initiated calls (transitions from the panel, wiring check, field/screen admin,
 *   permission checks) use api.asUser(accountId) so Jira applies that user's permissions.
 * - Validator calls never touch this adapter.
 */

import api, { route, type Route } from '@forge/api';
import { plainToAdf } from '../core/adf';
import {
  errorMessage,
  isJiraNotFound,
  JiraApiError,
} from '../core/errors';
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
  JiraTransition,
  ScreenAttachResult,
  TransitionOptions,
} from '../core/jira';
import { normalizeIssueKey } from '../core/keys';

interface ApiResponseLike {
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
  json(): Promise<any>;
}

async function toJiraError(res: ApiResponseLike): Promise<JiraApiError> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  let body: any = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  let messages: string[] = [];
  let errors: Record<string, string> = {};
  if (body && typeof body === 'object') {
    if (Array.isArray(body.errorMessages)) messages.push(...body.errorMessages.map(String));
    if (Array.isArray(body.messages)) messages.push(...body.messages.map(String));
    if (body.errors && typeof body.errors === 'object' && !Array.isArray(body.errors)) {
      errors = Object.fromEntries(Object.entries(body.errors).map(([key, value]) => [key, String(value)]));
    }
    if (typeof body.message === 'string' && body.message.trim()) messages.push(body.message);
    if (typeof body.errorMessage === 'string' && body.errorMessage.trim()) messages.push(body.errorMessage);
  }
  if (messages.length === 0 && Object.keys(errors).length === 0) {
    messages = [text.trim() || `${res.status} ${res.statusText || 'Jira request failed'}`];
  }
  return new JiraApiError(res.status, messages, errors, body);
}

/** Marks a call that should act as the signed-in user (screens only). */
const CURRENT_USER = '__current_user__';

async function jiraFetch(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: Route,
  body?: unknown,
  asUserAccountId?: string,
): Promise<any> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  // In screens (resolvers) Forge acts as the signed-in user with api.asUser(). Passing an account ID
  // (impersonation) is only allowed in background modules marked for it, so it is used only there.
  const requester = asUserAccountId
    ? asUserAccountId === CURRENT_USER
      ? api.asUser().requestJira
      : api.asUser(asUserAccountId).requestJira
    : api.asApp().requestJira;
  const res = (await requester(path, init)) as unknown as ApiResponseLike;
  if (!res.ok) throw await toJiraError(res);
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function jqlQuote(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function normalizeIssue(raw: any): JiraIssue {
  if (!raw || typeof raw !== 'object') {
    return { id: '', key: '', fields: {} };
  }
  return {
    ...raw,
    id: String(raw.id ?? ''),
    key: normalizeIssueKey(String(raw.key ?? '')),
    fields: raw.fields && typeof raw.fields === 'object' ? raw.fields : {},
  };
}

function normalizeField(raw: any): JiraField {
  return {
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    // /field/search does not return `custom`; custom field IDs always start with customfield_.
    custom: raw?.custom === true || /^customfield_\d+$/.test(String(raw?.id ?? '')),
    ...(raw?.key ? { key: String(raw.key) } : {}),
    ...(raw?.orderable !== undefined ? { orderable: Boolean(raw.orderable) } : {}),
    ...(raw?.navigable !== undefined ? { navigable: Boolean(raw.navigable) } : {}),
    ...(raw?.searchable !== undefined ? { searchable: Boolean(raw.searchable) } : {}),
    ...(raw?.clauseNames ? { clauseNames: raw.clauseNames.map(String) } : {}),
    ...(raw?.schema ? { schema: raw.schema } : {}),
  };
}

function normalizeDescription(fields: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...fields };
  if (typeof copy.description === 'string') copy.description = plainToAdf(copy.description);
  return copy;
}

function projectKeyFromFields(fields: Record<string, unknown>): string | null {
  const project = fields.project;
  if (typeof project === 'string') return project;
  if (project && typeof project === 'object') {
    const record = project as Record<string, unknown>;
    if (typeof record.key === 'string') return record.key;
    if (typeof record.id === 'string') return record.id;
  }
  return null;
}

export class ForgeJiraGateway implements JiraGateway {
  /** Pass `{ userContext: true }` when serving screens, so user calls act as the signed-in user. */
  private readonly userContext: boolean;

  constructor(options: { userContext?: boolean } = {}) {
    this.userContext = options.userContext === true;
  }

  /** The identity for a call made on behalf of `accountId`. */
  private who(accountId: string | undefined): string | undefined {
    if (!accountId) return undefined;
    return this.userContext ? CURRENT_USER : accountId;
  }

  async getIssue(key: string): Promise<JiraIssue | null> {
    try {
      const raw = await jiraFetch('GET', route`/rest/api/3/issue/${normalizeIssueKey(key)}?fields=*all`);
      return normalizeIssue(raw);
    } catch (error) {
      if (isJiraNotFound(error)) return null;
      throw error;
    }
  }

  async searchIssues(query: IssueSearchQuery): Promise<JiraIssue[]> {
    const clauses: string[] = [`project = ${jqlQuote(query.projectKey)}`];
    if (query.statusName) clauses.push(`status = ${jqlQuote(query.statusName)}`);
    if (query.label) clauses.push(`labels = ${jqlQuote(query.label)}`);
    if (query.excludeLabels && query.excludeLabels.length > 0) {
      clauses.push(`labels not in (${query.excludeLabels.map(jqlQuote).join(', ')})`);
    }
    const order =
      query.orderBy === 'created_asc'
        ? 'created ASC'
        : query.orderBy === 'updated_desc'
          ? 'updated DESC'
          : 'created DESC';
    const jql = `${clauses.join(' AND ')} ORDER BY ${order}`;
    const limit = Math.max(1, Math.min(1000, Math.trunc(query.maxResults ?? 100)));

    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    let pages = 0;
    while (issues.length < limit && pages < 50) {
      const body: Record<string, unknown> = {
        jql,
        fields: ['*all'],
        maxResults: Math.min(100, limit - issues.length),
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const page = await jiraFetch('POST', route`/rest/api/3/search/jql`, body);
      const batch: any[] = Array.isArray(page?.issues) ? page.issues : [];
      for (const item of batch) {
        if (issues.length >= limit) break;
        issues.push(normalizeIssue(item));
      }
      nextPageToken = typeof page?.nextPageToken === 'string' ? page.nextPageToken : undefined;
      if (!nextPageToken || page?.isLast === true || batch.length === 0) break;
      pages += 1;
    }
    return issues;
  }

  private async resolveDefaultIssueType(projectKeyOrId: string): Promise<{ id: string; name?: string }> {
    const data = await jiraFetch(
      'GET',
      route`/rest/api/3/issue/createmeta/${projectKeyOrId}/issuetypes?maxResults=50`,
    );
    const list: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.issueTypes)
        ? data.issueTypes
        : Array.isArray(data?.values)
          ? data.values
          : [];
    const picked = list.find((item) => item && item.subtask !== true && item.id) ?? list.find((item) => item?.id);
    if (!picked?.id) {
      throw new JiraApiError(400, [
        `No issue type is available in project ${projectKeyOrId} for Wide Awake to create a request.`,
      ]);
    }
    return { id: String(picked.id), ...(picked.name ? { name: String(picked.name) } : {}) };
  }

  async createIssue(fieldsInput: Record<string, unknown>): Promise<JiraIssue> {
    const fields = normalizeDescription(fieldsInput);
    if (!fields.issuetype) {
      const projectKey = projectKeyFromFields(fields);
      if (!projectKey) throw new JiraApiError(400, ['Cannot create an issue without project or issue type.']);
      const issueType = await this.resolveDefaultIssueType(projectKey);
      fields.issuetype = { id: issueType.id };
    }
    const created = await jiraFetch('POST', route`/rest/api/3/issue`, { fields });
    const key = normalizeIssueKey(String(created?.key ?? ''));
    if (!key) throw new JiraApiError(502, ['Jira created the issue but returned no issue key.']);
    const full = await this.getIssue(key);
    if (full) return full;
    return { id: String(created?.id ?? ''), key, fields: fields as JiraIssue['fields'] };
  }

  async deleteIssue(key: string): Promise<void> {
    try {
      await jiraFetch('DELETE', route`/rest/api/3/issue/${normalizeIssueKey(key)}`);
    } catch (error) {
      if (isJiraNotFound(error)) return; // already gone
      throw error;
    }
  }

  async updateIssue(key: string, fields: Record<string, unknown>): Promise<void> {
    await jiraFetch('PUT', route`/rest/api/3/issue/${normalizeIssueKey(key)}`, {
      fields: normalizeDescription(fields),
    });
  }

  async addLabel(key: string, label: string): Promise<void> {
    const issueKey = normalizeIssueKey(key);
    try {
      await jiraFetch('PUT', route`/rest/api/3/issue/${issueKey}`, {
        update: { labels: [{ add: label }] },
      });
    } catch (error) {
      if (!(error instanceof JiraApiError) || error.status !== 400) throw error;
      // Fallback for sites that require a full-field update for labels.
      const issue = await this.getIssue(issueKey);
      if (!issue) throw error;
      const labels = Array.isArray(issue.fields.labels) ? issue.fields.labels.map(String) : [];
      if (labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) return;
      await jiraFetch('PUT', route`/rest/api/3/issue/${issueKey}`, {
        fields: { labels: [...labels, label] },
      });
    }
  }

  async addComment(key: string, body: any): Promise<void> {
    const document = typeof body === 'string' ? plainToAdf(body) : body;
    await jiraFetch('POST', route`/rest/api/3/issue/${normalizeIssueKey(key)}/comment`, { body: document });
  }

  async listComments(key: string): Promise<JiraComment[]> {
    try {
      const data = await jiraFetch(
        'GET',
        route`/rest/api/3/issue/${normalizeIssueKey(key)}/comment?maxResults=100`,
      );
      const comments: any[] = Array.isArray(data?.comments) ? data.comments : Array.isArray(data) ? data : [];
      return comments.map((comment) => ({
        ...(comment?.id ? { id: String(comment.id) } : {}),
        body: comment?.body,
        ...(comment?.author?.accountId ? { author: { accountId: String(comment.author.accountId) } } : {}),
        ...(comment?.created ? { created: String(comment.created) } : {}),
      }));
    } catch (error) {
      if (isJiraNotFound(error)) return [];
      throw error;
    }
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const data = await jiraFetch(
      'GET',
      route`/rest/api/3/issue/${normalizeIssueKey(key)}/transitions?expand=transitions.fields`,
    );
    const transitions: any[] = Array.isArray(data?.transitions) ? data.transitions : [];
    return transitions.map((transition) => ({
      id: String(transition.id),
      name: String(transition.name ?? ''),
      ...(transition.hasScreen !== undefined ? { hasScreen: Boolean(transition.hasScreen) } : {}),
      to: {
        id: String(transition.to?.id ?? ''),
        name: String(transition.to?.name ?? ''),
        ...(transition.to?.statusCategory
          ? {
              statusCategory: {
                key: transition.to.statusCategory.key ? String(transition.to.statusCategory.key) : undefined,
                name: transition.to.statusCategory.name ? String(transition.to.statusCategory.name) : undefined,
              },
            }
          : {}),
      },
    }));
  }

  async transitionIssue(key: string, transitionId: string, options?: TransitionOptions): Promise<void> {
    await jiraFetch(
      'POST',
      route`/rest/api/3/issue/${normalizeIssueKey(key)}/transitions`,
      { transition: { id: String(transitionId) } },
      this.who(options?.actorAccountId),
    );
  }

  async getChangelog(key: string): Promise<JiraChangelogEntry[]> {
    try {
      const data = await jiraFetch(
        'GET',
        route`/rest/api/3/issue/${normalizeIssueKey(key)}/changelog?maxResults=100`,
      );
      const values: any[] = Array.isArray(data?.values) ? data.values : Array.isArray(data) ? data : [];
      return values
        .map((entry) => ({
          ...(entry?.id ? { id: String(entry.id) } : {}),
          ...(entry?.created ? { created: String(entry.created) } : {}),
          ...(entry?.author?.accountId ? { author: { accountId: String(entry.author.accountId) } } : {}),
          items: (Array.isArray(entry?.items) ? entry.items : []).map((item: any) => ({
            field: item?.field !== undefined ? String(item.field) : undefined,
            fieldtype: item?.fieldtype !== undefined ? String(item.fieldtype) : undefined,
            from: item?.from !== undefined ? item.from : null,
            fromString: item?.fromString !== undefined ? item.fromString : null,
            to: item?.to !== undefined ? item.to : null,
            toString: item?.toString !== undefined ? item.toString : null,
          })),
        }))
        .sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
    } catch (error) {
      if (isJiraNotFound(error)) return [];
      throw error;
    }
  }

  async listFields(): Promise<JiraField[]> {
    // GET /field can leave out recently created custom fields, which made setup create them twice.
    // The paginated search lists every custom field; system fields come from GET /field.
    const byId = new Map<string, JiraField>();
    const system = await jiraFetch('GET', route`/rest/api/3/field`);
    for (const raw of Array.isArray(system) ? system : []) {
      const field = normalizeField(raw);
      if (field.id && field.name) byId.set(field.id, field);
    }
    for (let startAt = 0; startAt < 5000; ) {
      const page = await jiraFetch('GET', route`/rest/api/3/field/search?type=custom&startAt=${startAt}&maxResults=100`);
      const values: any[] = Array.isArray(page?.values) ? page.values : [];
      for (const raw of values) {
        const field = normalizeField(raw);
        if (field.id && field.name) byId.set(field.id, field);
      }
      if (values.length === 0 || page?.isLast === true) break;
      startAt += values.length;
    }
    return [...byId.values()];
  }

  async createField(input: CreateFieldInput, options?: { actorAccountId?: string }): Promise<JiraField> {
    const data = await jiraFetch(
      'POST',
      route`/rest/api/3/field`,
      {
        name: input.name,
        description: input.description,
        type: input.type,
        searcherKey: input.searcherKey,
      },
      this.who(options?.actorAccountId),
    );
    const field = normalizeField(data);
    if (!field.id) throw new JiraApiError(502, [`Jira did not return an ID for the "${input.name}" field.`]);
    return field;
  }

  async attachFieldsToProjectScreens(
    projectId: string,
    fieldIds: string[],
    options?: { actorAccountId?: string },
  ): Promise<FieldAttachResult[]> {
    if (fieldIds.length === 0) return [];
    const actor = this.who(options?.actorAccountId);
    const failures = new Map<string, string>();
    const updated = new Map<string, string[]>();
    const failAll = (detail: string): FieldAttachResult[] =>
      fieldIds.map((fieldId) => ({ fieldId, attached: false, detail }));
    const markAdded = (fieldId: string, screenId: string) => {
      const list = updated.get(fieldId) ?? [];
      if (!list.includes(screenId)) list.push(screenId);
      updated.set(fieldId, list);
    };
    const fail = (fieldId: string, detail: string) => {
      if (!failures.has(fieldId)) failures.set(fieldId, detail);
    };

    try {
      // 1. Project -> issue type screen scheme(s)
      const schemeData = await jiraFetch(
        'GET',
        route`/rest/api/3/issuetypescreenscheme/project?projectId=${projectId}`,
        undefined,
        actor,
      );
      const schemeValues: any[] = Array.isArray(schemeData?.values) ? schemeData.values : [];
      const schemeIds = [
        ...new Set(
          schemeValues
            .map((value) => value?.issueTypeScreenScheme?.id)
            .filter((id) => id !== undefined && id !== null)
            .map(String),
        ),
      ];
      if (schemeIds.length === 0) {
        return failAll(
          'No issue type screen scheme is associated with this project through the Jira API. A Jira admin can add the fields to the project screens manually.',
        );
      }

      // 2. Issue type screen scheme -> screen scheme(s)
      const screenSchemeIds = new Set<string>();
      for (const schemeId of schemeIds) {
        const mapping = await jiraFetch(
          'GET',
          route`/rest/api/3/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=${schemeId}`,
          undefined,
          actor,
        );
        for (const item of Array.isArray(mapping?.values) ? mapping.values : []) {
          if (item?.screenSchemeId !== undefined) screenSchemeIds.add(String(item.screenSchemeId));
        }
      }
      if (screenSchemeIds.size === 0) return failAll('No screen schemes are mapped to this project.');

      // 3. Screen scheme -> screens (default/create/edit/view)
      const screenIds = new Set<string>();
      for (const screenSchemeId of screenSchemeIds) {
        // Jira has no single-scheme GET (it returns 405); the list endpoint filtered by id works.
        const page = await jiraFetch('GET', route`/rest/api/3/screenscheme?id=${screenSchemeId}`, undefined, actor);
        const scheme = Array.isArray(page?.values) ? page.values[0] : undefined;
        const screens = scheme?.screens && typeof scheme.screens === 'object' ? scheme.screens : {};
        for (const screenId of Object.values(screens)) {
          if (screenId !== undefined && screenId !== null) screenIds.add(String(screenId));
        }
      }
      if (screenIds.size === 0) return failAll('No screens were found for this project.');

      // 4. Screen -> default tab
      const targets: Array<{ screenId: string; tabId: string }> = [];
      for (const screenId of screenIds) {
        try {
          const tabs = await jiraFetch('GET', route`/rest/api/3/screens/${screenId}/tabs`, undefined, actor);
          const list: any[] = Array.isArray(tabs) ? tabs : [];
          const tab = list.find((item) => item?.isDefault === true) ?? list[0];
          if (tab?.id !== undefined && tab?.id !== null) {
            targets.push({ screenId, tabId: String(tab.id) });
          } else {
            for (const fieldId of fieldIds) fail(fieldId, `Screen ${screenId} has no tabs.`);
          }
        } catch (error) {
          for (const fieldId of fieldIds) fail(fieldId, `Screen ${screenId}: ${errorMessage(error)}`);
        }
      }
      if (targets.length === 0) return failAll('No screen tabs were found for this project.');

      // 5. Add each field to each tab where it is not already present.
      for (const target of targets) {
        const existing = new Set<string>();
        try {
          const fieldsOnTab = await jiraFetch(
            'GET',
            route`/rest/api/3/screens/${target.screenId}/tabs/${target.tabId}/fields`,
            undefined,
            actor,
          );
          for (const field of Array.isArray(fieldsOnTab) ? fieldsOnTab : []) {
            if (field?.id !== undefined) existing.add(String(field.id));
          }
        } catch {
          // If the fields cannot be listed, still try adding; duplicate errors are treated as success.
        }
        for (const fieldId of fieldIds) {
          if (existing.has(fieldId)) continue;
          try {
            await jiraFetch(
              'POST',
              route`/rest/api/3/screens/${target.screenId}/tabs/${target.tabId}/fields`,
              { fieldId },
              actor,
            );
            markAdded(fieldId, target.screenId);
          } catch (error) {
            if (error instanceof JiraApiError && /already|exists|duplicate/i.test(error.message)) continue;
            fail(fieldId, `Screen ${target.screenId}: ${errorMessage(error)}`);
          }
        }
      }
    } catch (error) {
      if (error instanceof JiraApiError && (error.status === 401 || error.status === 403)) {
        return failAll(`Jira refused to update project screens: ${error.message}`);
      }
      return failAll(`Could not update project screens: ${errorMessage(error)}`);
    }

    return fieldIds.map((fieldId) => {
      const error = failures.get(fieldId);
      const screens = updated.get(fieldId) ?? [];
      if (error) {
        return {
          fieldId,
          attached: false,
          detail: error,
          ...(screens.length > 0 ? { screensUpdated: screens } : {}),
        };
      }
      return {
        fieldId,
        attached: true,
        detail:
          screens.length > 0
            ? `Added to ${screens.length} screen tab${screens.length === 1 ? '' : 's'}.`
            : 'Already present on the project screens.',
        ...(screens.length > 0 ? { screensUpdated: screens } : {}),
      };
    });
  }

  async getProject(projectKeyOrId: string): Promise<JiraProject | null> {
    try {
      const data = await jiraFetch('GET', route`/rest/api/3/project/${projectKeyOrId}`);
      if (!data?.id || !data?.key) return null;
      return {
        id: String(data.id),
        key: String(data.key).toUpperCase(),
        name: String(data.name ?? data.key),
        ...(data.simplified !== undefined ? { simplified: Boolean(data.simplified) } : {}),
        ...(data.style ? { style: String(data.style) } : {}),
        ...(data.projectTypeKey ? { projectTypeKey: String(data.projectTypeKey) } : {}),
      };
    } catch (error) {
      if (isJiraNotFound(error)) return null;
      throw error;
    }
  }

  async isProjectAdmin(projectKey: string, accountId: string): Promise<boolean> {
    if (!accountId) return false;
    const data = await jiraFetch(
      'GET',
      route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=ADMINISTER_PROJECTS,ADMINISTER`,
      undefined,
      this.who(accountId),
    );
    // Project admins, and Jira admins (who can configure every project even without the project role).
    return (
      data?.permissions?.ADMINISTER_PROJECTS?.havePermission === true ||
      data?.permissions?.ADMINISTER?.havePermission === true
    );
  }
}

// Keeps the unused import honest if a future method needs the raw result wrapper.
export type { ScreenAttachResult };
