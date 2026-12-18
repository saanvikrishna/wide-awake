/**
 * Application service layer shared by the Forge resolver and the browser mock.
 * Every method takes an authenticated context (project key + account ID) supplied by the adapter.
 */

import { extractDescriptionText, extractRequestDetails } from './details';
import { errorMessage, ForbiddenError, JiraApiError, NotFoundError, WideAwakeError } from './errors';
import { dismissAlert as dismissAlertCore, listAlerts } from './events';
import type { FieldAttachResult, JiraField, JiraGateway } from './jira';
import { KEY, isIssueKey, normalizeIssueKey, normalizeProjectKey } from './keys';
import { createPracticeQueue as createPracticeQueueCore, workflowSnapshotFromSetup } from './practice';
import { handleIssueUpdate, reconcileOpenDecoys, type IssueUpdateResult } from './reveal';
import {
  getMyResults as getMyResultsCore,
  getTeamResults as getTeamResultsCore,
  type MyResults,
  type TeamResults,
} from './results';
import {
  buildNoticeText,
  buildSetup,
  FIELD_DEFINITIONS,
  FIELD_NAMES,
  mapFieldNamesToIds,
  planMissingFields,
  suggestFields,
  validateSetupDraft,
  type FieldSuggestions,
} from './setup';
import type { Clock, IdGenerator, KvStore, Logger, Random } from './store';
import { isoNow } from './store';
import {
  DEFAULT_RATE_N,
  DECOY_LABEL,
  FICTIONAL_LABEL,
  PRACTICE_LABEL,
  PROBE_LABEL,
  ruleFieldsFromSetup,
  SETUP_VERSION,
  type AdminAlert,
  type DecoyRecord,
  type SetupConfig,
  type SetupDraft,
  type WiringResult,
  type WorkerStatus,
  type PracticeBatch,
} from './types';
import { configHash, isSetupReady, isWiringCurrent } from './workflow';
import { performWiringCheck, type WiringOutcome } from './wiring';

export interface ServiceContext {
  projectKey: string;
  accountId: string;
}

export interface ServiceDeps {
  store: KvStore;
  jira: JiraGateway;
  clock: Clock;
  ids: IdGenerator;
  random: Random;
  logger?: Logger;
}

export interface ProjectInfo {
  id: string;
  key: string;
  name: string;
  simplified?: boolean;
}

export interface PublicSetupSummary {
  configured: boolean;
  rateN: number;
  approveTransitionName?: string;
  rejectTransitionName?: string;
  noticeConfirmed: boolean;
  wiringOk: boolean;
  wiringCheckedAt?: string;
  ready: boolean;
}

export interface PracticeQueueItem {
  issueKey: string;
  summary: string;
  statusName: string;
  labels: string[];
  created?: string;
  /** Issue content shown to the approver, exactly as it appears in Jira. */
  descriptionText: string;
  amountField: number | null;
  textAmount: string | null;
  supplier?: string;
  invoice?: string;
  startDate?: string;
  endDate?: string;
}

export interface ProjectPageData {
  project: ProjectInfo;
  supported: boolean;
  isAdmin: boolean;
  setup: PublicSetupSummary;
  alerts: AdminAlert[];
  workerStatus?: WorkerStatus;
  practice: PracticeQueueItem[];
  approveStatusName: string | null;
  rejectStatusName: string | null;
  openRequestCount: number | null;
}

export interface SettingsPageData {
  project: ProjectInfo;
  setup: SetupConfig | null;
  noticeText: string;
  ready: boolean;
  alerts: AdminAlert[];
  workerStatus?: WorkerStatus;
  practiceInProgress: boolean;
}

export interface SetupOptionsData {
  project: ProjectInfo;
  fields: JiraField[];
  suggestions: FieldSuggestions;
  transitions: Array<{ name: string; toStatusName: string }>;
  existingSetup: SetupConfig | null;
  canManage: boolean;
}

export type SaveSetupResult =
  | { ok: true; data: SettingsPageData }
  | { ok: false; errors: Record<string, string> };

export interface CreateFieldsData {
  fields: Partial<Record<keyof typeof FIELD_NAMES, string>>;
  created: string[];
  existing: string[];
  attach: Array<FieldAttachResult & { fieldName?: string }>;
  warning?: string;
  message: string;
}

export interface PracticeQueueResponse {
  createdCount: number;
  message: string;
}

export type ActAction = 'approve' | 'reject';

export interface ActResult {
  ok: boolean;
  issueKey: string;
  action: ActAction;
  blocked?: boolean;
  caught?: boolean;
  escaped?: boolean;
  message: string;
}

function sentence(text: string): string {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return '';
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

function caughtMessage(explanation: string): string {
  return `Good catch. That was a decoy. ${sentence(explanation)} Nothing was approved.`;
}

function isTeamManaged(project: { simplified?: boolean; style?: string }): boolean {
  return project.simplified === true || project.style === 'next-gen';
}

const TEAM_MANAGED_MESSAGE =
  'Wide Awake only supports company-managed Jira projects. This project is team-managed, so decoys and workflow validators are not available here.';

export class WideAwakeService {
  constructor(readonly deps: ServiceDeps) {}

  private get store(): KvStore {
    return this.deps.store;
  }

  private get jira(): JiraGateway {
    return this.deps.jira;
  }

  private async checkAdmin(projectKey: string, accountId: string): Promise<boolean> {
    const account = String(accountId ?? '').trim();
    if (!account || account === 'unknown') return false;
    try {
      return await this.jira.isProjectAdmin(normalizeProjectKey(projectKey), account);
    } catch (error) {
      this.deps.logger?.warn('Admin check failed; treating the user as not an admin.', { error: errorMessage(error) });
      return false;
    }
  }

  private async assertAdmin(ctx: ServiceContext): Promise<string> {
    const projectKey = normalizeProjectKey(ctx.projectKey);
    if (!(await this.checkAdmin(projectKey, ctx.accountId))) {
      throw new ForbiddenError('Only a project admin can change Wide Awake settings.');
    }
    return projectKey;
  }

  private revealDeps() {
    return {
      store: this.store,
      jira: this.jira,
      clock: this.deps.clock,
      ids: this.deps.ids,
      ...(this.deps.logger ? { logger: this.deps.logger } : {}),
    };
  }

  private async getProjectOrThrow(projectKeyInput: string) {
    const projectKey = normalizeProjectKey(projectKeyInput);
    const project = await this.jira.getProject(projectKey);
    if (!project) throw new NotFoundError(`Project ${projectKey} was not found.`);
    return project;
  }

  private publicSetup(setup: SetupConfig | null): PublicSetupSummary {
    if (!setup) {
      return {
        configured: false,
        rateN: DEFAULT_RATE_N,
        noticeConfirmed: false,
        wiringOk: false,
        ready: false,
      };
    }
    return {
      configured: true,
      rateN: setup.rateN,
      approveTransitionName: setup.approveTransitionName,
      rejectTransitionName: setup.rejectTransitionName,
      noticeConfirmed: Boolean(setup.teamNoticeConfirmedAt),
      wiringOk: isWiringCurrent(setup),
      ...(setup.wiring?.checkedAt ? { wiringCheckedAt: setup.wiring.checkedAt } : {}),
      ready: isSetupReady(setup),
    };
  }

  private currentHash(setup: SetupConfig): string {
    return configHash(setup);
  }

  async getProjectPage(ctx: ServiceContext): Promise<ProjectPageData> {
    const projectKey = normalizeProjectKey(ctx.projectKey);
    let setup: SetupConfig | null = null;
    try {
      setup = (await this.store.get<SetupConfig>(KEY.setup(projectKey))) ?? null;
    } catch (error) {
      this.deps.logger?.warn('Could not read setup while loading project page', { projectKey, error: errorMessage(error) });
    }

    let project: ProjectInfo;
    if (setup) {
      project = { id: setup.projectId, key: setup.projectKey, name: setup.projectName };
    } else {
      const fetched = await this.getProjectOrThrow(projectKey);
      project = { id: fetched.id, key: fetched.key, name: fetched.name };
    }

    const isAdmin = await this.checkAdmin(projectKey, ctx.accountId);
    const alerts: AdminAlert[] = [];
    let workerStatus: WorkerStatus | undefined;

    if (isAdmin) {
      try {
        alerts.push(...(await listAlerts(this.store, projectKey)));
      } catch {
        // Alerts are optional on page load.
      }
      try {
        workerStatus = (await this.store.get<WorkerStatus>(KEY.workerStatus(projectKey))) ?? undefined;
      } catch {
        workerStatus = undefined;
      }
    }

    const publicSetup = this.publicSetup(setup);
    let practice: PracticeQueueItem[] = [];
    let openRequestCount: number | null = null;
    let approveStatusName: string | null = setup?.wiring?.approve?.toStatus.name ?? null;
    let rejectStatusName: string | null = setup?.wiring?.reject?.toStatus.name ?? null;

    if (setup && publicSetup.configured) {
      const configuredSetup = setup;
      const activeRecords = await this.safeList<DecoyRecord>(KEY.decoyPrefix(projectKey));
      // Status names from the most recent decoy snapshot keep the practice filter working even if
      // settings were edited and wiring was reset.
      const latestWorkflow = [...activeRecords]
        .filter((entry) => entry.value && entry.value.workflow && entry.value.isProbe !== true)
        .sort((a, b) => (a.value.createdAt < b.value.createdAt ? 1 : -1))[0]?.value.workflow;
      if (latestWorkflow) {
        approveStatusName = latestWorkflow.approveStatusName;
        rejectStatusName = latestWorkflow.rejectStatusName;
      }
      try {
        // Each person sees only their own practice queue.
        const batch = await this.store
          .get<PracticeBatch>(KEY.practiceBatch(projectKey, ctx.accountId))
          .catch(() => undefined);
        const mine = new Set((batch?.issueKeys ?? []).map((key) => key.toUpperCase()));
        const practiceIssues = (await this.jira.searchIssues({
          projectKey,
          label: PRACTICE_LABEL,
          orderBy: 'created_asc',
          maxResults: 200,
        })).filter((issue) => mine.has(String(issue.key).toUpperCase()));
        const ruleFields = ruleFieldsFromSetup(configuredSetup);
        practice = practiceIssues.map((issue) => {
          const details = extractRequestDetails(issue, ruleFields);
          return {
            issueKey: issue.key,
            summary: String(issue.fields?.summary ?? ''),
            statusName: String(issue.fields?.status?.name ?? ''),
            labels: Array.isArray(issue.fields?.labels) ? issue.fields.labels.map(String) : [],
            ...(issue.fields?.created ? { created: String(issue.fields.created) } : {}),
            descriptionText: extractDescriptionText(issue),
            amountField: details.amountField,
            textAmount: details.textAmount?.formatted ?? null,
            ...(details.supplier ? { supplier: details.supplier } : {}),
            ...(details.invoice ? { invoice: details.invoice } : {}),
            ...(details.startDate ? { startDate: details.startDate } : {}),
            ...(details.endDate ? { endDate: details.endDate } : {}),
          };
        });
      } catch (error) {
        this.deps.logger?.warn('Could not list practice requests', { projectKey, error: errorMessage(error) });
      }

      if (publicSetup.ready && setup.wiring?.openStatus?.name) {
        try {
          const open = await this.jira.searchIssues({
            projectKey,
            statusName: setup.wiring.openStatus.name,
            excludeLabels: [DECOY_LABEL, PRACTICE_LABEL, PROBE_LABEL],
            maxResults: 500,
          });
          openRequestCount = open.length;
        } catch (error) {
          this.deps.logger?.warn('Could not count open requests', { projectKey, error: errorMessage(error) });
        }
      }
    }

    return {
      project,
      supported: true,
      isAdmin,
      setup: publicSetup,
      alerts,
      ...(workerStatus ? { workerStatus } : {}),
      practice,
      approveStatusName,
      rejectStatusName,
      openRequestCount,
    };
  }

  private async safeList<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    try {
      return await this.store.list<T>(prefix);
    } catch {
      return [];
    }
  }

  async getSettingsPage(ctx: ServiceContext): Promise<SettingsPageData> {
    const projectKey = await this.assertAdmin(ctx);
    const project = await this.getProjectOrThrow(projectKey);
    if (isTeamManaged(project)) throw new WideAwakeError('TEAM_MANAGED', TEAM_MANAGED_MESSAGE);

    let setup: SetupConfig | null = null;
    try {
      setup = (await this.store.get<SetupConfig>(KEY.setup(projectKey))) ?? null;
    } catch (error) {
      throw new WideAwakeError('STORAGE_UNAVAILABLE', `Could not read Wide Awake settings: ${errorMessage(error)}`, 503);
    }

    const alerts = await listAlerts(this.store, projectKey).catch(() => []);
    const workerStatus = (await this.store.get<WorkerStatus>(KEY.workerStatus(projectKey)).catch(() => undefined)) ?? undefined;
    const decoys = await this.safeList<DecoyRecord>(KEY.decoyPrefix(projectKey));
    const practiceInProgress = decoys.some(
      (entry) => entry.value?.practice === true && entry.value.isProbe !== true && entry.value.status === 'pending',
    );

    return {
      project: { id: project.id, key: project.key, name: project.name },
      setup,
      noticeText: buildNoticeText(project.name, setup?.rateN ?? DEFAULT_RATE_N),
      ready: isSetupReady(setup),
      alerts,
      ...(workerStatus ? { workerStatus } : {}),
      practiceInProgress,
    };
  }

  async getSetupOptions(ctx: ServiceContext): Promise<SetupOptionsData> {
    const projectKey = await this.assertAdmin(ctx);
    const project = await this.getProjectOrThrow(projectKey);
    if (isTeamManaged(project)) throw new WideAwakeError('TEAM_MANAGED', TEAM_MANAGED_MESSAGE);

    let allFields: JiraField[] = [];
    try {
      allFields = await this.jira.listFields();
    } catch (error) {
      throw new WideAwakeError('FIELDS_UNAVAILABLE', `Could not list Jira fields: ${errorMessage(error)}`, 502);
    }
    const customFields = allFields
      .filter((field) => field.custom && /^customfield_\d+$/.test(field.id))
      .sort((a, b) => a.name.localeCompare(b.name));

    const existingSetup = (await this.store.get<SetupConfig>(KEY.setup(projectKey))) ?? null;
    const suggestions = suggestFields(allFields);

    // Aggregate transitions from a few recent issues so the Approve/Reject pickers show real steps.
    const transitionMap = new Map<string, string>();
    try {
      const recent = await this.jira.searchIssues({ projectKey, orderBy: 'updated_desc', maxResults: 5 });
      for (const issue of recent) {
        try {
          const transitions = await this.jira.getTransitions(issue.key);
          for (const transition of transitions) {
            const mapKey = `${transition.name.toLowerCase()}::${transition.to.name.toLowerCase()}`;
            if (!transitionMap.has(mapKey)) transitionMap.set(mapKey, transition.to.name);
          }
        } catch {
          // A single unreadable issue should not block setup.
        }
      }
    } catch {
      // No recent issues or no browse permission; the UI still allows typing the configured names.
    }
    const transitions = [...transitionMap.entries()]
      .map(([key, toStatusName]) => ({ name: key.split('::')[0] ?? '', toStatusName }))
      .filter((entry) => entry.name)
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      project: { id: project.id, key: project.key, name: project.name, simplified: project.simplified },
      fields: customFields,
      suggestions,
      transitions,
      existingSetup,
      canManage: true,
    };
  }

  async saveSetup(ctx: ServiceContext, draft: SetupDraft | unknown): Promise<SaveSetupResult> {
    const projectKey = await this.assertAdmin(ctx);
    const validation = validateSetupDraft(draft);
    if (!validation.ok) return { ok: false, errors: validation.errors };

    const project = await this.getProjectOrThrow(projectKey);
    if (isTeamManaged(project)) throw new WideAwakeError('TEAM_MANAGED', TEAM_MANAGED_MESSAGE);

    const existing = (await this.store.get<SetupConfig>(KEY.setup(project.key))) ?? undefined;
    const setup = buildSetup(validation.value, existing, {
      projectId: project.id,
      projectKey: project.key,
      projectName: project.name,
      actorAccountId: ctx.accountId,
      nowIso: isoNow(this.deps.clock),
    });
    await this.store.set(KEY.setup(project.key), setup);
    return { ok: true, data: await this.getSettingsPage(ctx) };
  }

  async createWideAwakeFields(ctx: ServiceContext): Promise<CreateFieldsData> {
    const projectKey = await this.assertAdmin(ctx);
    const project = await this.getProjectOrThrow(projectKey);
    if (isTeamManaged(project)) throw new WideAwakeError('TEAM_MANAGED', TEAM_MANAGED_MESSAGE);

    let existingFields: JiraField[] = [];
    try {
      existingFields = await this.jira.listFields();
    } catch (error) {
      throw new WideAwakeError('FIELDS_UNAVAILABLE', `Could not list Jira fields: ${errorMessage(error)}`, 502);
    }
    const missing = planMissingFields(existingFields);
    const created: string[] = [];
    const existed: string[] = [];

    for (const definition of missing) {
      try {
        await this.jira.createField(
          {
            name: definition.name,
            description: definition.description,
            type: definition.type,
            searcherKey: definition.searcherKey,
          },
          { actorAccountId: ctx.accountId },
        );
        created.push(definition.name);
      } catch (error) {
        const message = errorMessage(error);
        const isConflict = error instanceof JiraApiError && (error.status === 409 || /already exists/i.test(message));
        if (isConflict) continue;
        if (error instanceof JiraApiError && (error.status === 401 || error.status === 403)) {
          throw new WideAwakeError(
            'FIELD_CREATE_FORBIDDEN',
            'Wide Awake could not create fields automatically because this needs Jira Admin (Administer Jira) permission. You can still pick existing custom fields in setup, or ask a Jira admin to create: Amount (Number), Supplier (Text), Invoice number (Text), Start date (Date), End date (Date).',
            403,
          );
        }
        throw new WideAwakeError('FIELD_CREATE_FAILED', `Could not create the "${definition.name}" field: ${message}`, 502);
      }
    }

    let refreshed: JiraField[] = [];
    try {
      refreshed = await this.jira.listFields();
    } catch (error) {
      throw new WideAwakeError('FIELDS_UNAVAILABLE', `Fields were created but could not be listed again: ${errorMessage(error)}`, 502);
    }
    const mapped = mapFieldNamesToIds(refreshed);
    const mappedIds = Object.values(mapped).filter((id): id is string => Boolean(id));
    const existingNames = new Set(existed);
    for (const definition of FIELD_DEFINITIONS) {
      if (!created.includes(definition.name) && mapped[definition.key]) existingNames.add(mapped[definition.key]!);
    }

    let attach: Array<FieldAttachResult & { fieldName?: string }> = [];
    try {
      if (mappedIds.length > 0) {
        const results = await this.jira.attachFieldsToProjectScreens(project.id, mappedIds, {
          actorAccountId: ctx.accountId,
        });
        const nameById = new Map<string, string>();
        for (const definition of FIELD_DEFINITIONS) {
          const id = mapped[definition.key];
          if (id) nameById.set(id, definition.name);
        }
        attach = results.map((result) => ({ ...result, fieldName: nameById.get(result.fieldId) }));
      }
    } catch (error) {
      attach = mappedIds.map((fieldId) => ({
        fieldId,
        attached: false,
        detail: `Could not update project screens: ${errorMessage(error)}`,
      }));
    }

    const unattached = attach.filter((item) => !item.attached);
    const warning =
      unattached.length > 0
        ? `Some fields could not be added to the project screens (${unattached
            .map((item) => item.fieldName ?? item.fieldId)
            .join(', ')}). A Jira admin can add them manually under Project settings > Issue types > Screens.`
        : undefined;
    const existing = Object.keys(mapped)
      .filter((keyName) => !created.includes(FIELD_NAMES[keyName as keyof typeof FIELD_NAMES]))
      .map((keyName) => FIELD_NAMES[keyName as keyof typeof FIELD_NAMES]);
    const message =
      created.length > 0
        ? `Created ${created.join(', ')}${existing.length ? ` and found ${existing.join(', ')}` : ''}.`
        : 'All five Wide Awake fields already exist and can be used.';

    return {
      fields: mapped,
      created,
      existing,
      attach,
      ...(warning ? { warning } : {}),
      message,
    };
  }

  async runWiringCheck(ctx: ServiceContext): Promise<WiringOutcome> {
    const projectKey = await this.assertAdmin(ctx);
    const setup = await this.store.get<SetupConfig>(KEY.setup(projectKey));
    if (!setup) throw new WideAwakeError('NOT_CONFIGURED', 'Save the setup before testing the block.');
    return performWiringCheck(
      {
        store: this.store,
        jira: this.jira,
        clock: this.deps.clock,
        ids: this.deps.ids,
        ...(this.deps.logger ? { logger: this.deps.logger } : {}),
      },
      setup,
      ctx.accountId,
    );
  }

  async createPracticeQueue(ctx: ServiceContext): Promise<PracticeQueueResponse> {
    // Anyone who can open the project page can practise on their own private queue.
    const projectKey = normalizeProjectKey(ctx.projectKey);
    if (!ctx.accountId || ctx.accountId === 'unknown') {
      throw new WideAwakeError('NO_USER_CONTEXT', 'Wide Awake could not identify the signed-in user.', 401);
    }
    const setup = await this.store.get<SetupConfig>(KEY.setup(projectKey));
    if (!setup) throw new WideAwakeError('NOT_CONFIGURED', 'Finish setup before creating a practice queue.');
    if (!isSetupReady(setup)) {
      const missing: string[] = [];
      if (!setup.teamNoticeConfirmedAt) missing.push('confirm the team was told about decoys');
      if (!setup.wiring?.ok || setup.wiring.configHash !== this.currentHash(setup)) missing.push('pass the block test');
      throw new WideAwakeError(
        'NOT_READY',
        `Wide Awake is not ready to create decoys yet: ${missing.join(' and ') || 'finish setup first'}.`,
      );
    }
    const result = await createPracticeQueueCore(
      {
        store: this.store,
        jira: this.jira,
        clock: this.deps.clock,
        random: this.deps.random,
        ...(this.deps.logger ? { logger: this.deps.logger } : {}),
      },
      setup,
      ctx.accountId,
    );
    return {
      createdCount: result.createdCount,
      message: `Created ${result.createdCount} fictional practice requests with one hidden decoy. Approve or reject them below, or open them in Jira.`,
    };
  }

  async actOnIssue(ctx: ServiceContext, input: { issueKey?: unknown; action?: unknown }): Promise<ActResult> {
    const projectKey = normalizeProjectKey(ctx.projectKey);
    const issueKey = normalizeIssueKey(typeof input?.issueKey === 'string' ? input.issueKey : '');
    const action: ActAction | null = input?.action === 'approve' || input?.action === 'reject' ? input.action : null;
    if (!issueKey || !isIssueKey(issueKey) || !action) {
      return { ok: false, issueKey, action: action ?? 'approve', message: 'Choose Approve or Reject.' };
    }
    if (!issueKey.startsWith(`${projectKey}-`)) {
      return { ok: false, issueKey, action, message: 'That request is not in this project.' };
    }

    let issue;
    try {
      issue = await this.jira.getIssue(issueKey);
    } catch (error) {
      return { ok: false, issueKey, action, message: `Could not read ${issueKey}: ${errorMessage(error)}` };
    }
    if (!issue) return { ok: false, issueKey, action, message: `Could not find ${issueKey}.` };

    const labels = (Array.isArray(issue.fields?.labels) ? issue.fields.labels : []).map((label) => String(label).toLowerCase());
    if (!labels.includes(PRACTICE_LABEL)) {
      return {
        ok: false,
        issueKey,
        action,
        message: 'Only practice requests can be approved or rejected here. Open real requests in Jira.',
      };
    }
    if (labels.includes(DECOY_LABEL)) {
      return { ok: false, issueKey, action, message: 'This practice request has already been revealed.' };
    }

    const setup = await this.store.get<SetupConfig>(KEY.setup(projectKey));
    if (!setup) return { ok: false, issueKey, action, message: 'Wide Awake is not set up for this project.' };
    const transitionName = action === 'approve' ? setup.approveTransitionName : setup.rejectTransitionName;

    let transitions;
    try {
      transitions = await this.jira.getTransitions(issueKey);
    } catch (error) {
      return { ok: false, issueKey, action, message: `Could not read Jira workflow steps: ${errorMessage(error)}` };
    }
    const transition = transitions.find(
      (item) => item.name.trim().toLowerCase() === transitionName.trim().toLowerCase(),
    );
    if (!transition) {
      return {
        ok: false,
        issueKey,
        action,
        message: `The "${transitionName}" step is not available for ${issueKey} right now. Open it in Jira to continue.`,
      };
    }

    try {
      await this.jira.transitionIssue(issueKey, transition.id, { actorAccountId: ctx.accountId });
    } catch (error) {
      if (error instanceof JiraApiError) {
        const blocked = /this was a decoy/i.test(error.message);
        return { ok: false, issueKey, action, blocked, message: error.message };
      }
      return { ok: false, issueKey, action, message: `Jira could not complete the transition: ${errorMessage(error)}` };
    }

    // Successful transition: immediately reconcile this practice request through the same
    // handler used by the Jira trigger (the trigger may also fire later; everything is idempotent).
    let updatedIssue = null;
    try {
      updatedIssue = await this.jira.getIssue(issueKey);
    } catch {
      updatedIssue = null;
    }
    const status = updatedIssue?.fields?.status ?? { id: transition.to.id, name: transition.to.name };
    const updateResult: IssueUpdateResult = await handleIssueUpdate(
      {
        issue: { key: issueKey, fields: { status, project: { key: projectKey } } },
        associatedUsers: [{ accountId: ctx.accountId }],
      },
      this.revealDeps(),
    );

    if (updateResult.handled && updateResult.issueKey) {
      const record = await this.store.get<DecoyRecord>(KEY.decoy(projectKey, issueKey)).catch(() => undefined);
      if (record?.claim?.via === 'rejected' && record.outcome === 'caught') {
        return {
          ok: true,
          issueKey,
          action,
          caught: true,
          message: caughtMessage(record.explanation),
        };
      }
      if (record?.outcome === 'missed' && (record.via === 'escape' || action === 'approve')) {
        return {
          ok: true,
          issueKey,
          action,
          escaped: true,
          message:
            'Wide Awake: this decoy reached Approved by mistake. It has been reopened, labelled and closed, and the project admin was alerted.',
        };
      }
    }

    return {
      ok: true,
      issueKey,
      action,
      message: action === 'approve' ? `${issueKey} approved.` : `${issueKey} rejected.`,
    };
  }

  async getMyResults(ctx: ServiceContext): Promise<MyResults> {
    const projectKey = normalizeProjectKey(ctx.projectKey);
    const setup = await this.store.get<SetupConfig>(KEY.setup(projectKey)).catch(() => undefined);
    if (setup) {
      try {
        await reconcileOpenDecoys(this.revealDeps(), projectKey, { limit: 8 });
      } catch (error) {
        this.deps.logger?.warn('Reconcile before My Results failed', { projectKey, error: errorMessage(error) });
      }
    }
    return getMyResultsCore(this.store, projectKey, ctx.accountId);
  }

  async getTeamResults(ctx: ServiceContext): Promise<TeamResults> {
    const projectKey = normalizeProjectKey(ctx.projectKey);
    const setup = await this.store.get<SetupConfig>(KEY.setup(projectKey)).catch(() => undefined);
    if (setup) {
      try {
        await reconcileOpenDecoys(this.revealDeps(), projectKey, { limit: 8 });
      } catch (error) {
        this.deps.logger?.warn('Reconcile before Team Results failed', { projectKey, error: errorMessage(error) });
      }
    }
    return getTeamResultsCore(this.store, projectKey);
  }

  async dismissAlert(ctx: ServiceContext, input: { dedupeKey?: unknown }): Promise<{ ok: boolean }> {
    const projectKey = await this.assertAdmin(ctx);
    const dedupeKey = typeof input?.dedupeKey === 'string' ? input.dedupeKey : '';
    const ok = await dismissAlertCore(this.store, projectKey, dedupeKey);
    return { ok };
  }
}

// Re-export useful helpers/types for adapters.
export { handleIssueUpdate };
export type { WiringResult };
export { SETUP_VERSION };
