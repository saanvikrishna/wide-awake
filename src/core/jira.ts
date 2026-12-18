/** Jira gateway contract. The Forge adapter implements this with REST v3; the mock implements it in memory. */

import type { AdfDoc } from './adf';

export interface JiraUser {
  accountId: string;
  displayName?: string;
  emailAddress?: string;
}

export interface JiraStatus {
  id: string;
  name: string;
  statusCategory?: { key?: string; name?: string };
}

export interface JiraIssueType {
  id: string;
  name: string;
  subtask?: boolean;
}

export interface JiraTransition {
  id: string;
  name: string;
  to: JiraStatus;
  hasScreen?: boolean;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    status?: JiraStatus;
    issuetype?: JiraIssueType;
    labels?: string[];
    reporter?: JiraUser;
    creator?: JiraUser;
    project?: { id?: string; key?: string; name?: string };
    priority?: { id?: string; name?: string };
    created?: string;
    updated?: string;
    [customFieldOrName: string]: unknown;
  };
}

export interface JiraComment {
  id?: string;
  body?: unknown;
  author?: JiraUser;
  created?: string;
}

export interface JiraFieldSchema {
  type?: string;
  custom?: string;
  customId?: number;
  system?: string;
}

export interface JiraField {
  id: string;
  key?: string;
  name: string;
  custom: boolean;
  orderable?: boolean;
  navigable?: boolean;
  searchable?: boolean;
  clauseNames?: string[];
  schema?: JiraFieldSchema;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
  /** Jira returns simplified=true for team-managed projects. */
  simplified?: boolean;
  style?: string;
  projectTypeKey?: string;
}

export interface JiraChangelogItem {
  field?: string;
  fieldtype?: string;
  from?: string | null;
  fromString?: string | null;
  to?: string | null;
  toString?: string | null;
}

export interface JiraChangelogEntry {
  id?: string;
  author?: JiraUser;
  created?: string;
  items?: JiraChangelogItem[];
}

export interface IssueSearchQuery {
  projectKey: string;
  /** Exact status name, e.g. "Open" or "Approved". */
  statusName?: string;
  /** Issues that have this label. */
  label?: string;
  /** Issues that have none of these labels. */
  excludeLabels?: string[];
  orderBy?: 'created_desc' | 'created_asc' | 'updated_desc';
  maxResults?: number;
}

export interface CreateFieldInput {
  name: string;
  description: string;
  /** e.g. com.atlassian.jira.plugin.system.customfieldtypes:float */
  type: string;
  searcherKey: string;
}

export interface ScreenAttachResult {
  attached: boolean;
  detail: string;
  screensUpdated?: string[];
}

export interface FieldAttachResult {
  fieldId: string;
  attached: boolean;
  detail: string;
  screensUpdated?: string[];
}

export interface TransitionOptions {
  /** When set, Jira executes the transition as this user (REST asUser). Otherwise as the app. */
  actorAccountId?: string;
}

export interface JiraGateway {
  getIssue(key: string): Promise<JiraIssue | null>;
  searchIssues(query: IssueSearchQuery): Promise<JiraIssue[]>;
  /** Creates an issue. If `issuetype` is omitted the adapter picks a default non-subtask issue type. */
  createIssue(fields: Record<string, unknown>): Promise<JiraIssue>;
  deleteIssue(key: string): Promise<void>;
  updateIssue(key: string, fields: Record<string, unknown>): Promise<void>;
  addLabel(key: string, label: string): Promise<void>;
  addComment(key: string, body: AdfDoc | string): Promise<void>;
  listComments(key: string): Promise<JiraComment[]>;
  getTransitions(key: string): Promise<JiraTransition[]>;
  transitionIssue(key: string, transitionId: string, options?: TransitionOptions): Promise<void>;
  getChangelog(key: string): Promise<JiraChangelogEntry[]>;
  listFields(): Promise<JiraField[]>;
  createField(input: CreateFieldInput, options?: { actorAccountId?: string }): Promise<JiraField>;
  /** Best-effort attach of one or more fields to the screens used by the project. */
  attachFieldsToProjectScreens(
    projectId: string,
    fieldIds: string[],
    options?: { actorAccountId?: string },
  ): Promise<FieldAttachResult[]>;
  getProject(projectKeyOrId: string): Promise<JiraProject | null>;
  isProjectAdmin(projectKey: string, accountId: string): Promise<boolean>;
}

/** Normalise custom field values that may be primitives, option objects, or arrays. */
export function fieldToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(fieldToText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.value === 'string') return record.value.trim();
    if (typeof record.name === 'string') return record.name.trim();
    if (typeof record.displayName === 'string') return record.displayName.trim();
  }
  return '';
}
