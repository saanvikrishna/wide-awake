import { describe, expect, it } from 'vitest';
import type { JiraField, JiraStatus, JiraTransition } from '@core/jira';
import {
  buildNoticeText,
  buildSetup,
  FIELD_DEFINITIONS,
  FIELD_NAMES,
  mapFieldNamesToIds,
  planMissingFields,
  suggestFields,
  validateSetupDraft,
  type BuildSetupContext,
} from '@core/setup';
import type { SetupConfig, WiringResult } from '@core/types';
import {
  configHash,
  criticalConfig,
  findReopenTransition,
  findTransitionByName,
  hashString,
  isSetupReady,
  isWiringCurrent,
  normalizeName,
  statusMatches,
  statusNameMatches,
  wiringSucceeded,
} from '@core/workflow';
import { makeDraft } from '../helpers/harness';
import { FIELD_IDS } from '../helpers/requests';

const CTX: BuildSetupContext = {
  projectId: '10000',
  projectKey: 'wa',
  projectName: 'Wide Awake Demo',
  actorAccountId: 'admin-priya',
  nowIso: '2027-01-04T09:00:00.000Z',
};

function validInput(overrides: Record<string, unknown> = {}) {
  const result = validateSetupDraft(makeDraft(overrides));
  if (!result.ok) throw new Error(`Expected valid draft: ${JSON.stringify(result.errors)}`);
  return result.value;
}

function wiring(hash: string, overrides: Partial<WiringResult> = {}): WiringResult {
  return {
    version: 1,
    ok: true,
    checkedAt: '2027-01-04T09:05:00.000Z',
    checkedBy: 'admin-priya',
    configHash: hash,
    steps: [],
    ...overrides,
  };
}

function setupWithWiring(): SetupConfig {
  const base = buildSetup(validInput(), undefined, CTX);
  return { ...base, teamNoticeConfirmedAt: '2027-01-04T09:01:00.000Z', teamNoticeConfirmedBy: 'admin-priya', wiring: wiring(configHash(base)) };
}

function transition(id: string, name: string, toName: string, toId = '1'): JiraTransition {
  const to: JiraStatus = { id: toId, name: toName };
  return { id, name, to };
}

describe('validateSetupDraft', () => {
  it('accepts a fully specified draft and normalises defaults', () => {
    const result = validateSetupDraft(makeDraft({ intakeAccountId: '  intake-user  ' }));
    expect(result).toEqual({
      ok: true,
      value: {
        approveTransitionName: 'Approve',
        rejectTransitionName: 'Reject',
        reopenTransitionName: 'Reopen',
        amountFieldId: FIELD_IDS.amountFieldId,
        supplierFieldId: FIELD_IDS.supplierFieldId,
        invoiceFieldId: FIELD_IDS.invoiceFieldId,
        startDateFieldId: FIELD_IDS.startDateFieldId,
        endDateFieldId: FIELD_IDS.endDateFieldId,
        rateN: 20,
        intakeAccountId: 'intake-user',
        confirmTeamNotice: true,
      },
    });
  });

  it('accepts a minimal draft: only approve, reject and the amount field are required', () => {
    const result = validateSetupDraft({ approveTransitionName: ' Approve ', rejectTransitionName: 'Reject', amountFieldId: FIELD_IDS.amountFieldId });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      approveTransitionName: 'Approve',
      rejectTransitionName: 'Reject',
      reopenTransitionName: 'Reopen',
      amountFieldId: FIELD_IDS.amountFieldId,
      rateN: 20,
      confirmTeamNotice: false,
    });
    expect(result.value.supplierFieldId).toBeUndefined();
    expect(result.value.intakeAccountId).toBeUndefined();
  });

  it('requires Approve, Reject and Amount', () => {
    const result = validateSetupDraft({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual({
      approveTransitionName: 'Choose the Approve step.',
      rejectTransitionName: 'Choose the Reject step.',
      amountFieldId: 'Choose the Amount field.',
    });
  });

  it('rejects names that are too long or reused across steps', () => {
    const tooLong = validateSetupDraft(makeDraft({ approveTransitionName: 'a'.repeat(81), rejectTransitionName: 'b'.repeat(81), reopenTransitionName: 'c'.repeat(81) }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.errors.approveTransitionName).toMatch(/80 characters max/);
      expect(tooLong.errors.rejectTransitionName).toMatch(/80 characters max/);
      expect(tooLong.errors.reopenTransitionName).toMatch(/80 characters max/);
    }

    const sameReject = validateSetupDraft(makeDraft({ approveTransitionName: 'Approve', rejectTransitionName: ' approve ' }));
    expect(sameReject.ok).toBe(false);
    if (!sameReject.ok) expect(sameReject.errors.rejectTransitionName).toMatch(/Reject step must be different/);

    const sameReopenAsApprove = validateSetupDraft(makeDraft({ reopenTransitionName: 'APPROVE' }));
    expect(sameReopenAsApprove.ok).toBe(false);
    if (!sameReopenAsApprove.ok) expect(sameReopenAsApprove.errors.reopenTransitionName).toMatch(/reopen step must be different from the Approve step/);

    const sameReopenAsReject = validateSetupDraft(makeDraft({ reopenTransitionName: 'reject' }));
    expect(sameReopenAsReject.ok).toBe(false);
    if (!sameReopenAsReject.ok) expect(sameReopenAsReject.errors.reopenTransitionName).toMatch(/reopen step must be different from the Reject step/);
  });

  it('defaults an empty reopen name to Reopen', () => {
    const result = validateSetupDraft(makeDraft({ reopenTransitionName: '   ' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.reopenTransitionName).toBe('Reopen');
  });

  it('requires custom fields for the amount and every optional mapping', () => {
    const bad = validateSetupDraft(makeDraft({
      amountFieldId: 'summary',
      supplierFieldId: 'customfield_x',
      invoiceFieldId: 'description',
      startDateFieldId: 'customfield_1 ',
      endDateFieldId: 'duedate',
    }));
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.amountFieldId).toBe('Amount field must be a custom field.');
    expect(bad.errors.supplierFieldId).toBe('Supplier field must be a custom field.');
    expect(bad.errors.invoiceFieldId).toBe('Invoice field must be a custom field.');
    expect(bad.errors.startDateFieldId).toBeUndefined();
    expect(bad.errors.endDateFieldId).toBe('End date field must be a custom field.');
  });

  it('rejects reusing the amount field or pairing start and end together', () => {
    const amountReuse = validateSetupDraft(makeDraft({ supplierFieldId: FIELD_IDS.amountFieldId, startDateFieldId: FIELD_IDS.amountFieldId }));
    expect(amountReuse.ok).toBe(false);
    if (!amountReuse.ok) {
      expect(amountReuse.errors.supplierFieldId).toMatch(/different field from Amount/);
      expect(amountReuse.errors.startDateFieldId).toMatch(/different field from Amount/);
    }

    const pair = validateSetupDraft(makeDraft({ supplierFieldId: 'customfield_1', invoiceFieldId: 'customfield_1', startDateFieldId: 'customfield_2', endDateFieldId: 'customfield_2' }));
    expect(pair.ok).toBe(false);
    if (!pair.ok) {
      expect(pair.errors.invoiceFieldId).toBe('Supplier and invoice must use different fields.');
      expect(pair.errors.endDateFieldId).toBe('Start and end date must use different fields (or leave both empty).');
    }
  });

  it('validates the decoy frequency between 2 and 100 inclusive', () => {
    for (const rate of [2, 3, 20, 100, '2', ' 100 ', 5]) {
      const result = validateSetupDraft(makeDraft({ rateN: rate }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.rateN).toBe(Number(rate));
    }
    for (const rate of [1, 101, 2.5, 0, -5, 'abc', 'Infinity', NaN, Infinity, true, {}]) {
      const result = validateSetupDraft(makeDraft({ rateN: rate }));
      expect(result.ok, `rate ${String(rate)} should be rejected`).toBe(false);
      if (!result.ok) expect(result.errors.rateN).toMatch(/whole number from 1 in 2 to 1 in 100/);
    }
    for (const rate of [undefined, null, '']) {
      const result = validateSetupDraft(makeDraft({ rateN: rate }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.rateN).toBe(20);
    }
  });

  it('validates the optional intake account ID', () => {
    for (const intake of ['abc-123', '557058:0f1e2d3c', 'x'.repeat(128)]) {
      const result = validateSetupDraft(makeDraft({ intakeAccountId: intake }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.intakeAccountId).toBe(intake);
    }
    for (const intake of ['a\nb', 'a\u0000b', 'a\u007fb', 'x'.repeat(129)]) {
      const result = validateSetupDraft(makeDraft({ intakeAccountId: intake }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.intakeAccountId).toBe('Intake account ID is not valid.');
    }
    const blank = validateSetupDraft(makeDraft({ intakeAccountId: '   ' }));
    expect(blank.ok).toBe(true);
    if (blank.ok) expect(blank.value.intakeAccountId).toBeUndefined();
  });

  it('only treats a literal true as notice confirmation', () => {
    for (const value of ['true', 1, {}, null, undefined, false]) {
      const result = validateSetupDraft(makeDraft({ confirmTeamNotice: value }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.confirmTeamNotice).toBe(false);
    }
  });

  it('never throws on garbage input', () => {
    for (const garbage of [null, undefined, 0, 'text', true, [], [makeDraft()], { approveTransitionName: 42, rejectTransitionName: {}, amountFieldId: [], rateN: {} }, Object.create(null)]) {
      expect(() => validateSetupDraft(garbage)).not.toThrow();
      expect(validateSetupDraft(garbage).ok).toBe(false);
    }
  });
});

describe('buildSetup', () => {
  it('builds a versioned config with an uppercase project key', () => {
    const setup = buildSetup(validInput({ confirmTeamNotice: false }), undefined, CTX);
    expect(setup).toMatchObject({
      version: 1,
      projectId: '10000',
      projectKey: 'WA',
      projectName: 'Wide Awake Demo',
      approveTransitionName: 'Approve',
      rejectTransitionName: 'Reject',
      reopenTransitionName: 'Reopen',
      amountFieldId: FIELD_IDS.amountFieldId,
      supplierFieldId: FIELD_IDS.supplierFieldId,
      rateN: 20,
      configuredBy: 'admin-priya',
      configuredAt: '2027-01-04T09:00:00.000Z',
      updatedAt: '2027-01-04T09:00:00.000Z',
    });
    expect(setup.wiring).toBeUndefined();
    expect(setup.teamNoticeConfirmedAt).toBeUndefined();
    expect('intakeAccountId' in setup).toBe(false);
  });

  it('records notice confirmation once and never revokes it', () => {
    const confirmed = buildSetup(validInput({ confirmTeamNotice: true }), undefined, CTX);
    expect(confirmed.teamNoticeConfirmedAt).toBe('2027-01-04T09:00:00.000Z');
    expect(confirmed.teamNoticeConfirmedBy).toBe('admin-priya');

    const laterCtx = { ...CTX, actorAccountId: 'admin-two', nowIso: '2027-02-01T10:00:00.000Z' };
    const unconfirmedDraft = buildSetup(validInput({ confirmTeamNotice: false }), confirmed, laterCtx);
    expect(unconfirmedDraft.teamNoticeConfirmedAt).toBe('2027-01-04T09:00:00.000Z');
    expect(unconfirmedDraft.teamNoticeConfirmedBy).toBe('admin-priya');
    expect(unconfirmedDraft.configuredBy).toBe('admin-priya');
    expect(unconfirmedDraft.configuredAt).toBe('2027-01-04T09:00:00.000Z');
    expect(unconfirmedDraft.updatedAt).toBe('2027-02-01T10:00:00.000Z');
  });

  it('keeps wiring when only non-critical settings change, and drops it when critical config changes', () => {
    const existing = setupWithWiring();
    const rateChange = buildSetup(validInput({ rateN: 10, confirmTeamNotice: false }), existing, { ...CTX, nowIso: '2027-01-05T09:00:00.000Z' });
    expect(rateChange.rateN).toBe(10);
    expect(rateChange.wiring).toEqual(existing.wiring);
    expect(isWiringCurrent(rateChange)).toBe(true);
    expect(isSetupReady(rateChange)).toBe(true);

    const intakeChange = buildSetup(validInput({ intakeAccountId: 'someone' }), existing, CTX);
    expect(intakeChange.wiring).toEqual(existing.wiring);

    // The reopen step is only used to repair an escape, so renaming it does not invalidate the block test.
    const reopens = buildSetup(validInput({ reopenTransitionName: 'Send back' }), existing, CTX);
    expect(reopens.reopenTransitionName).toBe('Send back');
    expect(reopens.wiring).toEqual(existing.wiring);
    expect(isWiringCurrent(reopens)).toBe(true);
  });

  it('drops wiring when a transition or field mapping changes', () => {
    const existing = setupWithWiring();
    for (const overrides of [
      { approveTransitionName: 'Approve request' },
      { rejectTransitionName: 'Decline' },
      { amountFieldId: 'customfield_999' },
      { supplierFieldId: 'customfield_998' },
      { invoiceFieldId: '' },
      { startDateFieldId: 'customfield_997' },
      { endDateFieldId: '' },
    ]) {
      const next = buildSetup(validInput(overrides), existing, CTX);
      expect(next.wiring, JSON.stringify(overrides)).toBeUndefined();
      expect(isWiringCurrent(next), JSON.stringify(overrides)).toBe(false);
    }
    const moved = buildSetup(validInput(), existing, { ...CTX, projectId: '20000' });
    expect(moved.wiring).toBeUndefined();
  });

  it('drops a failed or mismatched wiring result', () => {
    const existing = setupWithWiring();
    const failed = { ...existing, wiring: wiring(existing.wiring!.configHash, { ok: false }) };
    expect(buildSetup(validInput(), failed, CTX).wiring).toBeUndefined();
    const wrongHash = { ...existing, wiring: wiring('deadbeefdeadbeef') };
    expect(buildSetup(validInput(), wrongHash, CTX).wiring).toBeUndefined();
  });

  it('records notice confirmation made in the same save that keeps wiring', () => {
    const base = buildSetup(validInput({ confirmTeamNotice: false }), undefined, CTX);
    const wired: SetupConfig = { ...base, wiring: wiring(configHash(base)) };
    expect(isSetupReady(wired)).toBe(false);
    const confirmed = buildSetup(validInput({ confirmTeamNotice: true }), wired, { ...CTX, nowIso: '2027-01-04T10:00:00.000Z' });
    expect(confirmed.teamNoticeConfirmedAt).toBe('2027-01-04T10:00:00.000Z');
    expect(confirmed.wiring).toBeDefined();
    expect(isSetupReady(confirmed)).toBe(true);
  });
});

describe('buildNoticeText', () => {
  it('contains the ready-to-send notice with the project name and rate', () => {
    const text = buildNoticeText('Wide Awake Demo', 20);
    expect(text).toContain('Hi team,');
    expect(text).toContain('approval requests in Wide Awake Demo will be decoys');
    expect(text).toContain('Good catch. That was a decoy.');
    expect(text).toContain('Jira stops the approval, nothing is approved or paid');
    expect(text).toContain('not a trap, and there are no scores or leaderboards');
    expect(text).toContain('Your own results are private to you');
    expect(text).toContain('at least 5 people and 20 decoys');
    expect(text).toContain('about 1 in every 20 open requests');
    expect(text).toContain('only labelled "decoy" after they are revealed');
    expect(text).toContain('Please keep approving and rejecting requests as you normally would');
  });

  it('falls back to a generic project label and reflects the configured rate', () => {
    const text = buildNoticeText('   ', 7);
    expect(text).toContain('approval requests in this project will be decoys');
    expect(text).toContain('about 1 in every 7 open requests');
    expect(buildNoticeText(undefined as unknown as string, 2)).toContain('this project');
  });
});

describe('field helpers', () => {
  const fields: JiraField[] = [
    { id: 'customfield_1', name: 'Supplier', custom: true },
    { id: 'customfield_2', name: 'Amount (legacy)', custom: true },
    { id: 'customfield_3', name: 'Amount', custom: true },
    { id: 'customfield_4', name: 'Invoice number', custom: true },
    { id: 'customfield_5', name: 'Start date', custom: true },
    { id: 'customfield_6', name: 'End date', custom: true },
    { id: 'customfield_7', name: 'Amount', custom: false },
    { id: 'summary', name: 'Summary', custom: false },
    { id: 'customfield_8', name: 'Vendor contact', custom: true },
    { id: 'customfield_9', name: 'Due date', custom: true },
  ];

  it('suggests the matching custom fields by name', () => {
    expect(suggestFields(fields)).toEqual({
      amountFieldId: 'customfield_3',
      supplierFieldId: 'customfield_1',
      invoiceFieldId: 'customfield_4',
      startDateFieldId: 'customfield_5',
      endDateFieldId: 'customfield_6',
    });
  });

  it('never suggests the same field for two mappings and ignores non-custom fields', () => {
    const onlyAmount: JiraField[] = [
      { id: 'customfield_1', name: 'Amount', custom: true },
      { id: 'customfield_2', name: 'Invoice', custom: true },
      { id: 'customfield_3', name: 'Start', custom: true },
      { id: 'customfield_4', name: 'End', custom: true },
    ];
    const result = suggestFields(onlyAmount);
    expect(result.amountFieldId).toBe('customfield_1');
    expect(result.invoiceFieldId).toBe('customfield_2');
    expect(result.startDateFieldId).toBe('customfield_3');
    expect(result.endDateFieldId).toBe('customfield_4');

    expect(suggestFields([])).toEqual({ amountFieldId: '', supplierFieldId: '', invoiceFieldId: '', startDateFieldId: '', endDateFieldId: '' });
    expect(suggestFields([{ id: 'customfield_7', name: 'Amount', custom: false }]).amountFieldId).toBe('');
    expect(suggestFields([{ id: 'customfield_1', name: 'Amount', custom: true }, { id: 'customfield_2', name: 'Amount', custom: true }]).amountFieldId).toBe('customfield_1');
    expect(suggestFields([{ id: 'customfield_1', name: 'Vendor', custom: true }]).supplierFieldId).toBe('customfield_1');
    expect(suggestFields([{ id: 'customfield_1', name: 'Invoice #', custom: true }]).invoiceFieldId).toBe('customfield_1');
  });

  it('plans only the missing Wide Awake fields, matching names case-insensitively', () => {
    expect(FIELD_DEFINITIONS.map((d) => d.name)).toEqual(['Amount', 'Supplier', 'Invoice number', 'Start date', 'End date']);
    expect(FIELD_DEFINITIONS.map((d) => d.key)).toEqual(['amount', 'supplier', 'invoice', 'startDate', 'endDate']);
    expect(planMissingFields([]).map((d) => d.name)).toEqual(['Amount', 'Supplier', 'Invoice number', 'Start date', 'End date']);
    expect(planMissingFields([{ id: 'customfield_1', name: ' amount ', custom: true }, { id: 'customfield_2', name: 'Invoice number', custom: true }]).map((d) => d.name)).toEqual(['Supplier', 'Start date', 'End date']);

    const amount = FIELD_DEFINITIONS.find((d) => d.key === 'amount')!;
    expect(amount.type).toBe('com.atlassian.jira.plugin.system.customfieldtypes:float');
    expect(amount.searcherKey).toBe('com.atlassian.jira.plugin.system.customfieldtypes:exactnumber');
    for (const key of ['supplier', 'invoice'] as const) {
      const def = FIELD_DEFINITIONS.find((d) => d.key === key)!;
      expect(def.type).toBe('com.atlassian.jira.plugin.system.customfieldtypes:textfield');
      expect(def.searcherKey).toBe('com.atlassian.jira.plugin.system.customfieldtypes:textsearcher');
    }
    for (const key of ['startDate', 'endDate'] as const) {
      const def = FIELD_DEFINITIONS.find((d) => d.key === key)!;
      expect(def.type).toBe('com.atlassian.jira.plugin.system.customfieldtypes:datepicker');
      expect(def.searcherKey).toBe('com.atlassian.jira.plugin.system.customfieldtypes:daterange');
    }
  });

  it('maps field names back to IDs using custom fields only', () => {
    const mapped = mapFieldNamesToIds([
      { id: 'customfield_1', name: 'amount', custom: true },
      { id: 'customfield_2', name: 'Supplier', custom: false },
      { id: 'customfield_3', name: 'Invoice number ', custom: true },
      { id: 'customfield_4', name: 'End date', custom: true },
      { id: 'customfield_5', name: 'Start date', custom: true },
    ]);
    expect(mapped).toEqual({
      amount: 'customfield_1',
      invoice: 'customfield_3',
      endDate: 'customfield_4',
      startDate: 'customfield_5',
    });
    expect(FIELD_NAMES.amount).toBe('Amount');
  });
});

describe('workflow helpers', () => {
  it('normalises names and finds transitions case- and whitespace-insensitively', () => {
    expect(normalizeName('  Approve   Request ')).toBe('approve request');
    expect(normalizeName(undefined as unknown as string)).toBe('');
    const list = [transition('11', 'Approve', 'Approved'), transition('21', 'Reject', 'Rejected')];
    expect(findTransitionByName(list, ' approve ')?.id).toBe('11');
    expect(findTransitionByName(list, 'Approve   request')).toBeUndefined();
    expect(findTransitionByName(list, '')).toBeUndefined();
    expect(findTransitionByName([], 'Approve')).toBeUndefined();
  });

  it('finds the reopen transition by configured name or common variants', () => {
    const approvedTransitions = [transition('31', 'Reopen', 'Open'), transition('32', 'Approve', 'Approved')];
    expect(findReopenTransition(approvedTransitions, 'Reopen')?.id).toBe('31');
    expect(findReopenTransition(approvedTransitions, 'Missing')?.id).toBe('31');
    expect(findReopenTransition([transition('33', 'Re-open', 'Open')], 'Missing')?.name).toBe('Re-open');
    expect(findReopenTransition([transition('34', 'Reopen Issue', 'To Do')], 'Missing')?.name).toBe('Reopen Issue');
    expect(findReopenTransition([transition('35', 'Reopen', 'Changes Needed'), transition('36', 'Back to Open', 'Open')], 'Nope')?.id).toBe('36');
    expect(findReopenTransition([transition('35', 'Reopen', 'Changes Needed')], 'Nope')?.id).toBe('35');
    expect(findReopenTransition([transition('37', 'Return to open', 'Open')], 'Nope')?.id).toBe('37');
    // Configured name wins even if it points somewhere else.
    expect(findReopenTransition([transition('38', 'Reopen', 'Open'), transition('39', 'Send back', 'To Do')], 'Send back')?.id).toBe('39');
    expect(findReopenTransition([transition('40', 'Approve', 'Approved')], 'Reopen')).toBeUndefined();
  });

  it('matches statuses by name or id', () => {
    expect(statusNameMatches(' Approved ', 'approved')).toBe(true);
    expect(statusNameMatches('Approved', 'Rejected')).toBe(false);
    expect(statusNameMatches(undefined, 'Approved')).toBe(false);
    expect(statusNameMatches('Approved', '')).toBe(false);
    const status: JiraStatus = { id: '3', name: 'Approved' };
    expect(statusMatches(status, 'approved')).toBe(true);
    expect(statusMatches(status, '3')).toBe(true);
    expect(statusMatches(status, '4')).toBe(false);
    expect(statusMatches(undefined, 'Approved')).toBe(false);
    expect(statusMatches(null, 'Approved')).toBe(false);
    expect(statusMatches(status, undefined)).toBe(false);
  });

  it('hashes critical config only', () => {
    const base = setupWithWiring();
    const hash = configHash(base);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(hashString('')).toMatch(/^[0-9a-f]{16}$/);

    expect(configHash({ ...base, rateN: 2, teamNoticeConfirmedAt: '2027-05-01T00:00:00.000Z', configureBy: 'x' } as unknown as SetupConfig)).toBe(hash);
    expect(configHash({ ...base, approveTransitionName: 'APROVE ' })).not.toBe(hash);
    expect(configHash({ ...base, approveTransitionName: 'approve' })).toBe(hash); // names are normalised
    expect(configHash({ ...base, amountFieldId: ' customfield_10101 ' })).toBe(hash); // IDs are trimmed
    expect(configHash({ ...base, amountFieldId: 'customfield_10102' })).not.toBe(hash);
    expect(configHash({ ...base, rejectTransitionName: 'Decline' })).not.toBe(hash);
    expect(configHash({ ...base, endDateFieldId: undefined })).not.toBe(hash);
    expect(configHash({ ...base, projectId: '999' })).not.toBe(hash);
    expect(criticalConfig({})).toEqual({
      projectId: '',
      approveTransitionName: '',
      rejectTransitionName: '',
      amountFieldId: '',
      supplierFieldId: '',
      invoiceFieldId: '',
      startDateFieldId: '',
      endDateFieldId: '',
    });
  });

  it('gates readiness on a confirmed notice and current wiring', () => {
    const setup = setupWithWiring();
    expect(isWiringCurrent(setup)).toBe(true);
    expect(isSetupReady(setup)).toBe(true);
    expect(wiringSucceeded(setup)).toEqual(setup.wiring);

    expect(isSetupReady(null)).toBe(false);
    expect(isSetupReady(undefined)).toBe(false);
    expect(isWiringCurrent(null)).toBe(false);
    expect(wiringSucceeded({ ...setup, wiring: undefined })).toBeUndefined();

    const noNotice: SetupConfig = { ...setup, teamNoticeConfirmedAt: undefined };
    expect(isWiringCurrent(noNotice)).toBe(true);
    expect(isSetupReady(noNotice)).toBe(false);

    const stale: SetupConfig = { ...setup, approveTransitionName: 'Other' };
    expect(isWiringCurrent(stale)).toBe(false);
    expect(isSetupReady(stale)).toBe(false);

    const failed: SetupConfig = { ...setup, wiring: { ...setup.wiring!, ok: false } };
    expect(isWiringCurrent(failed)).toBe(false);
  });
});

describe('field reuse checks the field type', () => {
  it('does not reuse a text field called Amount; plans a number field instead', async () => {
    const { planMissingFields, mapFieldNamesToIds } = await import('@core/setup');
    const existing = [
      { id: 'customfield_1', name: 'Amount', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
      { id: 'customfield_2', name: 'Start date', custom: true, schema: { type: 'date', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker' } },
    ];
    const missing = planMissingFields(existing).map((field) => field.name);
    expect(missing).toContain('Amount');
    expect(missing).not.toContain('Start date');
    const ids = mapFieldNamesToIds([
      ...existing,
      { id: 'customfield_9', name: 'Amount', custom: true, schema: { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } },
    ]);
    expect(ids.amount).toBe('customfield_9');
    expect(ids.startDate).toBe('customfield_2');
  });
});
