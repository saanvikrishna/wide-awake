/** Setup validation, defaults, team notice and custom-field planning. */

import type { CreateFieldInput, JiraField } from './jira';
import { configHash } from './workflow';
import {
  DEFAULT_RATE_N,
  MAX_RATE_N,
  MIN_RATE_N,
  SETUP_VERSION,
  type NormalizedSetupInput,
  type SetupConfig,
  type SetupDraft,
} from './types';

const FIELD_ID_RE = /^customfield_\d+$/;

export const FIELD_NAMES = {
  amount: 'Amount',
  supplier: 'Supplier',
  invoice: 'Invoice number',
  startDate: 'Start date',
  endDate: 'End date',
} as const;

export const FIELD_DEFINITIONS: Array<CreateFieldInput & { key: keyof typeof FIELD_NAMES }> = [
  {
    key: 'amount',
    name: FIELD_NAMES.amount,
    description: 'Wide Awake: numeric amount that must match the amount written in the request text.',
    type: 'com.atlassian.jira.plugin.system.customfieldtypes:float',
    searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:exactnumber',
  },
  {
    key: 'supplier',
    name: FIELD_NAMES.supplier,
    description: 'Wide Awake: supplier name used for duplicate-invoice decoys.',
    type: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield',
    searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:textsearcher',
  },
  {
    key: 'invoice',
    name: FIELD_NAMES.invoice,
    description: 'Wide Awake: invoice number used for duplicate-invoice decoys.',
    type: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield',
    searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:textsearcher',
  },
  {
    key: 'startDate',
    name: FIELD_NAMES.startDate,
    description: 'Wide Awake: start date used for date-order decoys.',
    type: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker',
    searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:daterange',
  },
  {
    key: 'endDate',
    name: FIELD_NAMES.endDate,
    description: 'Wide Awake: end date used for date-order decoys.',
    type: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker',
    searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:daterange',
  },
];

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type ValidationResult =
  | { ok: true; value: NormalizedSetupInput }
  | { ok: false; errors: Record<string, string> };

/** Validates an untrusted setup draft. Never throws, even for garbage input. */
export function validateSetupDraft(draft: unknown): ValidationResult {
  const errors: Record<string, string> = {};
  const input: SetupDraft = draft && typeof draft === 'object' ? (draft as SetupDraft) : {};

  const approve = trimmed(input.approveTransitionName);
  const reject = trimmed(input.rejectTransitionName);
  const reopenRaw = trimmed(input.reopenTransitionName);
  const reopen = reopenRaw || 'Reopen';

  if (!approve) errors.approveTransitionName = 'Choose the Approve step.';
  else if (approve.length > 80) errors.approveTransitionName = 'Transition name is too long (80 characters max).';
  if (!reject) errors.rejectTransitionName = 'Choose the Reject step.';
  else if (reject.length > 80) errors.rejectTransitionName = 'Transition name is too long (80 characters max).';
  if (approve && reject && approve.toLowerCase() === reject.toLowerCase()) {
    errors.rejectTransitionName = 'The Reject step must be different from the Approve step.';
  }
  if (reopen.length > 80) errors.reopenTransitionName = 'Transition name is too long (80 characters max).';
  else if (approve && reopen.toLowerCase() === approve.toLowerCase()) {
    errors.reopenTransitionName = 'The reopen step must be different from the Approve step.';
  } else if (reject && reopen.toLowerCase() === reject.toLowerCase()) {
    errors.reopenTransitionName = 'The reopen step must be different from the Reject step.';
  }

  const amountFieldId = trimmed(input.amountFieldId);
  if (!amountFieldId) errors.amountFieldId = 'Choose the Amount field.';
  else if (!FIELD_ID_RE.test(amountFieldId)) errors.amountFieldId = 'Amount field must be a custom field.';

  const optional: Array<[keyof Pick<NormalizedSetupInput, 'supplierFieldId' | 'invoiceFieldId' | 'startDateFieldId' | 'endDateFieldId'>, string]> = [
    ['supplierFieldId', 'Supplier field'],
    ['invoiceFieldId', 'Invoice field'],
    ['startDateFieldId', 'Start date field'],
    ['endDateFieldId', 'End date field'],
  ];
  const optionalValues: Partial<Record<string, string>> = {};
  for (const [key, label] of optional) {
    const value = trimmed(input[key]);
    if (!value) continue;
    if (!FIELD_ID_RE.test(value)) errors[key] = `${label} must be a custom field.`;
    else optionalValues[key] = value;
  }
  if (amountFieldId) {
    for (const key of ['supplierFieldId', 'invoiceFieldId', 'startDateFieldId', 'endDateFieldId'] as const) {
      if (optionalValues[key] && optionalValues[key] === amountFieldId) {
        errors[key] = 'Each mapping must use a different field from Amount.';
      }
    }
  }
  if (optionalValues.supplierFieldId && optionalValues.supplierFieldId === optionalValues.invoiceFieldId) {
    errors.invoiceFieldId = 'Supplier and invoice must use different fields.';
  }
  if (optionalValues.startDateFieldId && optionalValues.startDateFieldId === optionalValues.endDateFieldId) {
    errors.endDateFieldId = 'Start and end date must use different fields (or leave both empty).';
  }

  let rateN = DEFAULT_RATE_N;
  if (input.rateN !== undefined && input.rateN !== null && input.rateN !== '') {
    const parsed = typeof input.rateN === 'number' ? input.rateN : Number(String(input.rateN).trim());
    if (!Number.isInteger(parsed) || parsed < MIN_RATE_N || parsed > MAX_RATE_N) {
      errors.rateN = `Frequency must be a whole number from 1 in ${MIN_RATE_N} to 1 in ${MAX_RATE_N}.`;
    } else {
      rateN = parsed;
    }
  }

  const intake = trimmed(input.intakeAccountId);
  if (intake) {
    if (intake.length > 128 || /[\u0000-\u001f\u007f]/.test(intake)) {
      errors.intakeAccountId = 'Intake account ID is not valid.';
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      approveTransitionName: approve,
      rejectTransitionName: reject,
      reopenTransitionName: reopen,
      amountFieldId,
      ...(optionalValues.supplierFieldId ? { supplierFieldId: optionalValues.supplierFieldId } : {}),
      ...(optionalValues.invoiceFieldId ? { invoiceFieldId: optionalValues.invoiceFieldId } : {}),
      ...(optionalValues.startDateFieldId ? { startDateFieldId: optionalValues.startDateFieldId } : {}),
      ...(optionalValues.endDateFieldId ? { endDateFieldId: optionalValues.endDateFieldId } : {}),
      rateN,
      ...(intake ? { intakeAccountId: intake } : {}),
      confirmTeamNotice: input.confirmTeamNotice === true,
    },
  };
}

export interface BuildSetupContext {
  projectId: string;
  projectKey: string;
  projectName: string;
  actorAccountId: string;
  nowIso: string;
}

/**
 * Builds the persisted setup. A wiring result survives only if the critical config
 * (project, transitions, field mapping) is unchanged. Notice confirmation is never revoked.
 */
export function buildSetup(input: NormalizedSetupInput, existing: SetupConfig | undefined, ctx: BuildSetupContext): SetupConfig {
  const base = {
    version: SETUP_VERSION,
    projectId: ctx.projectId,
    projectKey: ctx.projectKey.toUpperCase(),
    projectName: ctx.projectName,
    approveTransitionName: input.approveTransitionName,
    rejectTransitionName: input.rejectTransitionName,
    reopenTransitionName: input.reopenTransitionName,
    amountFieldId: input.amountFieldId,
    ...(input.supplierFieldId ? { supplierFieldId: input.supplierFieldId } : {}),
    ...(input.invoiceFieldId ? { invoiceFieldId: input.invoiceFieldId } : {}),
    ...(input.startDateFieldId ? { startDateFieldId: input.startDateFieldId } : {}),
    ...(input.endDateFieldId ? { endDateFieldId: input.endDateFieldId } : {}),
    rateN: input.rateN,
    ...(input.intakeAccountId ? { intakeAccountId: input.intakeAccountId } : {}),
    configuredBy: existing?.configuredBy || ctx.actorAccountId,
    configuredAt: existing?.configuredAt || ctx.nowIso,
    updatedAt: ctx.nowIso,
  };

  const hash = configHash(base);
  const keepWiring = Boolean(existing?.wiring && existing.wiring.ok && existing.wiring.configHash === hash);
  const teamNoticeConfirmedAt = existing?.teamNoticeConfirmedAt
    ? existing.teamNoticeConfirmedAt
    : input.confirmTeamNotice
      ? ctx.nowIso
      : undefined;
  const teamNoticeConfirmedBy = existing?.teamNoticeConfirmedBy
    ? existing.teamNoticeConfirmedBy
    : teamNoticeConfirmedAt
      ? ctx.actorAccountId
      : undefined;

  return {
    ...base,
    ...(keepWiring && existing?.wiring ? { wiring: existing.wiring } : {}),
    ...(teamNoticeConfirmedAt ? { teamNoticeConfirmedAt } : {}),
    ...(teamNoticeConfirmedBy ? { teamNoticeConfirmedBy } : {}),
  };
}

/** Ready-to-send notice for the team. Plain text so it can be pasted into chat or email by the admin. */
export function buildNoticeText(projectName: string, rateN: number): string {
  const project = projectName?.trim() || 'this project';
  return [
    'Hi team,',
    '',
    `From now on, some approval requests in ${project} will be decoys. A decoy is a copy of a normal-looking request with one detail changed. They are only labelled "decoy" after they are revealed.`,
    '',
    'What you may see:',
    '- If you reject a decoy, the request is closed and you will see: "Good catch. That was a decoy."',
    '- If you approve a decoy, Jira stops the approval, nothing is approved or paid, and you will see why.',
    '',
    'Why we are doing this: it is easy to stop reading when almost everything is fine. Decoys are a check that we are still looking. They are not a trap, and there are no scores or leaderboards. Your own results are private to you. Managers only see team totals, and those stay hidden until at least 5 people and 20 decoys are included.',
    '',
    `How often: about 1 in every ${rateN} open requests waiting for approval may be a decoy. Decoys are closed and labelled "decoy" once revealed, so reports can leave them out.`,
    '',
    'Please keep approving and rejecting requests as you normally would. If something looks wrong, reject it and say why.',
  ].join('\n');
}

export interface FieldSuggestions {
  amountFieldId: string;
  supplierFieldId: string;
  invoiceFieldId: string;
  startDateFieldId: string;
  endDateFieldId: string;
}

/** Suggests custom fields by name, so the setup form can preselect fields created earlier. */
export function suggestFields(fields: JiraField[]): FieldSuggestions {
  // Prefer fields of exactly the right name and type (Wide Awake's own fields once created).
  const exact = mapFieldNamesToIds(fields.filter((field) => field.schema?.custom !== undefined));
  const isNumber = (field: JiraField): boolean => field.schema === undefined || field.schema.type === 'number';
  const find = (kind: 'amount' | 'other', ...patterns: RegExp[]): string => {
    for (const pattern of patterns) {
      const match = fields
        .filter((field) => field.custom && FIELD_ID_RE.test(field.id) && (kind === 'other' || isNumber(field)))
        .sort((a, b) => a.name.localeCompare(b.name))
        .find((field) => pattern.test(field.name.trim()));
      if (match) return match.id;
    }
    return '';
  };
  const amount = exact.amount ?? find('amount', /^amount$/i, /^amount\b/i);
  const supplier = exact.supplier ?? find('other', /^supplier$/i, /^supplier\b/i, /vendor/i);
  const invoice = exact.invoice ?? find('other', /^invoice(?:\s*(?:number|no\.?|#))?$/i, /\binvoice\b/i);
  const startDate = exact.startDate ?? find('other', /^start date$/i, /^start\b/i, /\bstart date\b/i);
  const endDate = exact.endDate ?? find('other', /^end date$/i, /^end\b/i, /\bend date\b/i);
  return {
    amountFieldId: amount,
    supplierFieldId: supplier && supplier !== amount ? supplier : '',
    invoiceFieldId: invoice && invoice !== amount ? invoice : '',
    startDateFieldId: startDate && startDate !== amount ? startDate : '',
    endDateFieldId: endDate && endDate !== amount ? endDate : '',
  };
}

/**
 * A field can be reused only if it has the same name and the same field type. Many sites already
 * have a text field called "Amount"; reusing it would break the amount rule, so it is not reused.
 */
function isCompatibleField(field: JiraField, definition: CreateFieldInput): boolean {
  if (!field.custom || field.name.trim().toLowerCase() !== definition.name.toLowerCase()) return false;
  const customType = field.schema?.custom;
  // Without schema details (older data), fall back to the name match.
  return customType === undefined || customType === definition.type;
}

/** Plans which of Wide Awake's five custom fields still need to be created. */
export function planMissingFields(existing: JiraField[]): Array<CreateFieldInput & { key: keyof typeof FIELD_NAMES }> {
  return FIELD_DEFINITIONS.filter((definition) => !existing.some((field) => isCompatibleField(field, definition)));
}

/** Maps created/existing field names back to IDs, choosing a field of the right type. */
export function mapFieldNamesToIds(fields: JiraField[]): Partial<Record<keyof typeof FIELD_NAMES, string>> {
  const result: Partial<Record<keyof typeof FIELD_NAMES, string>> = {};
  for (const definition of FIELD_DEFINITIONS) {
    const match = fields.find((field) => isCompatibleField(field, definition));
    if (match) result[definition.key] = match.id;
  }
  return result;
}
