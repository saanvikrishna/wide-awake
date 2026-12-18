import { describe, expect, it } from 'vitest';
import {
  orderedRules,
  planDecoyMutation,
  type DecoyMutation,
} from '@core/decoy-maker';
import {
  buildBlockMessage,
  checkAmountMismatch,
  checkDateOrder,
  checkDuplicateInvoice,
} from '@core/decoy-rules';
import type { JiraIssue } from '@core/jira';
import { RULE_ORDER, type RuleFieldIds } from '@core/types';
import { FIELD_IDS, requestFields, type RequestSpec } from '../helpers/requests';

const FIELDS: RuleFieldIds = { ...FIELD_IDS };

function issue(key: string, spec: RequestSpec, fieldOverrides: Record<string, unknown> = {}): JiraIssue {
  return {
    id: `id-${key}`,
    key,
    fields: { ...requestFields({ title: `Purchase ${key}`, ...spec }), ...fieldOverrides } as JiraIssue['fields'],
  };
}

function rawIssue(key: string, fields: Record<string, unknown>): JiraIssue {
  return { id: `id-${key}`, key, fields: fields as JiraIssue['fields'] };
}

function applyMutation(source: JiraIssue, mutation: DecoyMutation): JiraIssue {
  const fields: Record<string, unknown> = { ...source.fields, ...mutation.fieldPatch };
  if (mutation.descriptionText !== undefined) fields.description = mutation.descriptionText;
  return { id: source.id, key: 'NEW-DECOY-0', fields: fields as JiraIssue['fields'] };
}

const FULL_SPEC: RequestSpec = {
  amount: 1680,
  supplier: 'Kiln Technology',
  invoice: 'KT-7701',
  startDate: '2027-01-12',
  endDate: '2027-01-26',
};

describe('orderedRules', () => {
  it('rotates the fixed rule order deterministically', () => {
    expect(orderedRules(0)).toEqual(RULE_ORDER);
    expect(orderedRules(1)).toEqual(['duplicate_invoice', 'date_order', 'amount_mismatch']);
    expect(orderedRules(2)).toEqual(['date_order', 'amount_mismatch', 'duplicate_invoice']);
    expect(orderedRules(3)).toEqual(RULE_ORDER);
    expect(orderedRules(4)).toEqual(['duplicate_invoice', 'date_order', 'amount_mismatch']);
    expect(orderedRules(301)).toEqual(['duplicate_invoice', 'date_order', 'amount_mismatch']);
  });

  it('handles negative and fractional offsets', () => {
    expect(orderedRules(-1)).toEqual(['date_order', 'amount_mismatch', 'duplicate_invoice']);
    expect(orderedRules(-3)).toEqual(RULE_ORDER);
    expect(orderedRules(1.9)).toEqual(['duplicate_invoice', 'date_order', 'amount_mismatch']);
    expect(orderedRules(-1.9)).toEqual(['date_order', 'amount_mismatch', 'duplicate_invoice']);
    expect(orderedRules(NaN)).toEqual(RULE_ORDER);
    expect(orderedRules(Infinity)).toEqual(RULE_ORDER);
  });
});

describe('amount mismatch decoys', () => {
  it('multiplies the text amount by ten in the Amount field and leaves the description untouched', () => {
    const source = issue('WA-101', FULL_SPEC);
    const other = issue('WA-102', { ...FULL_SPEC, supplier: 'Harbourside Furniture', invoice: 'HF-2041' });
    const before = JSON.stringify(source);
    const mutation = planDecoyMutation(source, [source, other], FIELDS, 0);
    expect(JSON.stringify(source)).toBe(before);
    expect(mutation).toEqual({
      rule: 'amount_mismatch',
      sourceIssueKey: 'WA-101',
      explanation: 'The text says £1,680 but the amount says £16,800.',
      blockMessage: 'Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid.',
      fieldPatch: { [FIELD_IDS.amountFieldId]: 16800 },
    });
    expect('descriptionText' in mutation!).toBe(false);
    expect('duplicateOfKey' in mutation!).toBe(false);

    const mutated = applyMutation(source, mutation!);
    expect(mutated.fields.description).toEqual(source.fields.description);
    expect(checkAmountMismatch(mutated, FIELDS)).toMatchObject({
      violated: true,
      explanation: 'The text says £1,680 but the amount says £16,800.',
    });
    // A copy always shares its source's supplier and invoice; apart from the source it is not a duplicate.
    expect(checkDuplicateInvoice(mutated, [], FIELDS).violated).toBe(false);
    expect(checkDateOrder(mutated, FIELDS).violated).toBe(false);
  });

  it('handles pence and non-GBP currencies', () => {
    const source = issue('WA-101', { ...FULL_SPEC, amount: 12.5 });
    const mutation = planDecoyMutation(source, [source], FIELDS, 0)!;
    expect(mutation.fieldPatch).toEqual({ [FIELD_IDS.amountFieldId]: 125 });
    expect(mutation.explanation).toBe('The text says £12.50 but the amount says £125.');

    const usd = issue('WA-102', { ...FULL_SPEC, amount: 40, currency: 'USD' });
    const usdMutation = planDecoyMutation(usd, [usd], FIELDS, 0)!;
    expect(usdMutation.explanation).toBe('The text says $40 but the amount says $400.');
    expect(usdMutation.fieldPatch).toEqual({ [FIELD_IDS.amountFieldId]: 400 });
  });

  it('rounds the multiplied amount to pence', () => {
    const source = issue('WA-101', { ...FULL_SPEC, amount: 0.1 + 0.2 });
    const mutation = planDecoyMutation(source, [source], FIELDS, 0)!;
    expect(mutation.fieldPatch).toEqual({ [FIELD_IDS.amountFieldId]: 3 });
    expect(mutation.explanation).toBe('The text says £0.30 but the amount says £3.');
  });

  it('cannot plan an amount decoy without a positive text amount', () => {
    const noDates = { startDate: undefined, endDate: undefined, omitDescriptionLines: ['start', 'end', 'narrative'] as Array<'start' | 'end' | 'narrative'> };
    expect(planDecoyMutation(issue('WA-101', { ...FULL_SPEC, ...noDates, amount: 0 }), [], FIELDS, 0)).toBeNull();
    expect(planDecoyMutation(issue('WA-101', { ...FULL_SPEC, ...noDates, textAmount: null }), [], FIELDS, 0)).toBeNull();
    expect(planDecoyMutation(issue('WA-101', { ...FULL_SPEC, ...noDates, amount: 200_000_000_000 }), [], FIELDS, 0)).toBeNull();
    // When the dates can still be mutated, the maker falls through to that rule instead.
    expect(planDecoyMutation(issue('WA-101', { ...FULL_SPEC, amount: 0 }), [], FIELDS, 0)?.rule).toBe('date_order');
    expect(planDecoyMutation(issue('WA-101', { ...FULL_SPEC, textAmount: null }), [], FIELDS, 0)?.rule).toBe('date_order');
  });

  it('falls through to the next rule when the amount cannot be mutated', () => {
    const noText = issue('WA-101', { ...FULL_SPEC, textAmount: null });
    const other = issue('WA-102', { ...FULL_SPEC, supplier: 'Harbourside Furniture', invoice: 'HF-2041' });
    const mutation = planDecoyMutation(noText, [noText, other], FIELDS, 0)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect(mutation.explanation).toBe('Supplier Harbourside Furniture and invoice HF-2041 were already approved on WA-102.');

    const noTextNoDates = issue('WA-103', { ...FULL_SPEC, textAmount: null, startDate: undefined, endDate: undefined, omitDescriptionLines: ['start', 'end', 'narrative'] });
    expect(planDecoyMutation(noTextNoDates, [noTextNoDates], FIELDS, 0)).toBeNull();
  });
});

describe('duplicate invoice decoys', () => {
  const source = issue('WA-103', FULL_SPEC);
  const approved = [
    issue('WA-103', FULL_SPEC),
    issue('WA-101', { amount: 300, supplier: 'Maple Safety Supplies', invoice: 'MS-1180', startDate: '2027-02-01', endDate: '2027-02-05' }),
    issue('WA-102', { amount: 900, supplier: 'Harbourside Furniture', invoice: 'HF-2041', startDate: '2027-02-02', endDate: '2027-02-06' }),
  ];

  it('copies the supplier and invoice of the lowest-key approved candidate and updates the description lines', () => {
    const mutation = planDecoyMutation(source, approved, FIELDS, 1)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect(mutation.sourceIssueKey).toBe('WA-103');
    expect(mutation.duplicateOfKey).toBe('WA-101');
    expect(mutation.fieldPatch).toEqual({
      [FIELD_IDS.supplierFieldId]: 'Maple Safety Supplies',
      [FIELD_IDS.invoiceFieldId]: 'MS-1180',
    });
    expect(mutation.explanation).toBe('Supplier Maple Safety Supplies and invoice MS-1180 were already approved on WA-101.');
    expect(mutation.blockMessage).toBe(
      'Stopped. This was a decoy. Supplier Maple Safety Supplies and invoice MS-1180 were already approved on WA-101. Nothing was approved or paid.',
    );
    expect(mutation.descriptionText).toContain('Supplier: Maple Safety Supplies');
    expect(mutation.descriptionText).toContain('Invoice number: MS-1180');
    expect(mutation.descriptionText).not.toContain('Kiln Technology');
    expect(mutation.descriptionText).not.toContain('KT-7701');
    expect(mutation.descriptionText).toContain('Total: £1,680.');
    expect(mutation.descriptionText).toContain('Start date: 2027-01-12');
    expect(mutation.descriptionText).toContain('End date: 2027-01-26');

    const mutated = applyMutation(source, mutation);
    expect(checkDuplicateInvoice(mutated, approved, FIELDS)).toMatchObject({
      violated: true,
      explanation: 'Supplier Maple Safety Supplies and invoice MS-1180 were already approved on WA-101.',
      detail: { duplicateOfKey: 'WA-101' },
    });
    expect(checkAmountMismatch(mutated, FIELDS).violated).toBe(false);
    expect(checkDateOrder(mutated, FIELDS).violated).toBe(false);
  });

  it('skips candidates whose supplier and invoice already match the source', () => {
    const samePair = issue('WA-101', { ...FULL_SPEC });
    const different = issue('WA-102', { amount: 900, supplier: 'Harbourside Furniture', invoice: 'HF-2041', startDate: '2027-02-02', endDate: '2027-02-06' });
    const mutation = planDecoyMutation(source, [source, samePair, different], FIELDS, 1)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect(mutation.duplicateOfKey).toBe('WA-102');
    expect(mutation.explanation).toBe('Supplier Harbourside Furniture and invoice HF-2041 were already approved on WA-102.');
  });

  it('ignores approved candidates with missing supplier or invoice and candidates without the same pair', () => {
    const incomplete = issue('WA-100', { amount: 50, supplier: 'No Invoice Co' });
    const mutation = planDecoyMutation(source, [incomplete, ...approved], FIELDS, 1)!;
    expect(mutation.duplicateOfKey).toBe('WA-101');

    const onlySamePair = [source, issue('WA-100', { ...FULL_SPEC })];
    const fallback = planDecoyMutation(source, onlySamePair, FIELDS, 1)!;
    expect(fallback.rule).toBe('date_order');
  });

  it('cannot plan a duplicate decoy when the source has no supplier or invoice', () => {
    const noSupplier = issue('WA-200', { ...FULL_SPEC, supplier: undefined, omitDescriptionLines: ['supplier'] });
    const mutation = planDecoyMutation(noSupplier, approved, FIELDS, 1)!;
    expect(mutation.rule).toBe('date_order');
  });

  it('leaves the description alone when both fields carry the values and the text has no detail lines', () => {
    const plain = issue('WA-300', {
      ...FULL_SPEC,
      context: 'Plain purchase with a single description paragraph.',
      supplier: 'Harbourside Furniture',
      invoice: 'HF-2041',
      omitDescriptionLines: ['supplier', 'invoice', 'start', 'end', 'narrative'],
    });
    const mutation = planDecoyMutation(plain, [plain, ...approved], FIELDS, 1)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect('descriptionText' in mutation).toBe(false);
    expect(mutation.fieldPatch).toEqual({
      [FIELD_IDS.supplierFieldId]: 'Maple Safety Supplies',
      [FIELD_IDS.invoiceFieldId]: 'MS-1180',
    });
    const mutated = applyMutation(plain, mutation);
    expect(mutated.fields.description).toEqual(plain.fields.description);
    expect(checkDuplicateInvoice(mutated, [plain, ...approved], FIELDS).violated).toBe(true);
  });

  it('rewrites the description lines when supplier and invoice fields are not mapped', () => {
    const amountOnly: RuleFieldIds = { amountFieldId: FIELD_IDS.amountFieldId };
    const mutation = planDecoyMutation(source, approved, amountOnly, 1)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect(mutation.fieldPatch).toEqual({});
    expect(mutation.descriptionText).toContain('Supplier: Maple Safety Supplies');
    expect(mutation.descriptionText).toContain('Invoice number: MS-1180');
    const mutated = applyMutation(source, mutation);
    expect(checkDuplicateInvoice(mutated, approved, amountOnly)).toMatchObject({
      violated: true,
      detail: { duplicateOfKey: 'WA-101' },
    });
  });

  it('rewrites inline invoice text and appends missing lines', () => {
    const inlineSource = rawIssue('WA-500', {
      summary: 'Purchase of safety kit',
      description: 'Purchase of safety kit.\nSupplier: Kiln Technology\nInvoice KT-7701 is attached.\nTotal: £1,680.',
      labels: [],
    });
    const target = rawIssue('WA-501', {
      summary: 'Approved kit',
      description: 'Approved kit.\nSupplier: Maple Safety Supplies\nInvoice MS-1180 is attached.\nTotal: £300.',
      labels: [],
    });
    const noneMapped: RuleFieldIds = { amountFieldId: FIELD_IDS.amountFieldId };
    const mutation = planDecoyMutation(inlineSource, [inlineSource, target], noneMapped, 1)!;
    expect(mutation.rule).toBe('duplicate_invoice');
    expect(mutation.fieldPatch).toEqual({});
    expect(mutation.descriptionText).toBe(
      'Purchase of safety kit.\nSupplier: Maple Safety Supplies\nInvoice MS-1180 is attached.\nTotal: £1,680.',
    );
    expect(checkDuplicateInvoice(applyMutation(inlineSource, mutation), [inlineSource, target], noneMapped).violated).toBe(true);
  });
});

describe('date order decoys', () => {
  const source = issue('WA-101', FULL_SPEC);
  const other = issue('WA-102', { amount: 300, supplier: 'Maple Safety Supplies', invoice: 'MS-1180', startDate: '2027-02-01', endDate: '2027-02-05' });

  it('swaps the start and end dates and updates the labelled description lines', () => {
    const mutation = planDecoyMutation(source, [source, other], FIELDS, 2)!;
    expect(mutation).toMatchObject({
      rule: 'date_order',
      sourceIssueKey: 'WA-101',
      explanation: 'The end date (12 Jan 2027) is before the start date (26 Jan 2027).',
      blockMessage: 'Stopped. This was a decoy. The end date (12 Jan 2027) is before the start date (26 Jan 2027). Nothing was approved or paid.',
      fieldPatch: {
        [FIELD_IDS.startDateFieldId]: '2027-01-26',
        [FIELD_IDS.endDateFieldId]: '2027-01-12',
      },
    });
    expect('duplicateOfKey' in mutation).toBe(false);
    expect(mutation.descriptionText).toContain('Start date: 2027-01-26');
    expect(mutation.descriptionText).toContain('End date: 2027-01-12');
    expect(mutation.descriptionText).not.toContain('Start date: 2027-01-12');
    expect(mutation.descriptionText).toContain('Total: £1,680.');
    expect(mutation.descriptionText).toContain('Supplier: Kiln Technology');

    const mutated = applyMutation(source, mutation);
    expect(checkDateOrder(mutated, FIELDS)).toMatchObject({
      violated: true,
      explanation: 'The end date (12 Jan 2027) is before the start date (26 Jan 2027).',
    });
    expect(checkAmountMismatch(mutated, FIELDS).violated).toBe(false);
    // The copy still carries its source's supplier and invoice; against other approved requests it is not a duplicate.
    expect(checkDuplicateInvoice(mutated, [other], FIELDS).violated).toBe(false);
  });

  it('moves the end date one day earlier when start and end are the same day', () => {
    const sameDay = issue('WA-110', { ...FULL_SPEC, startDate: '2027-01-12', endDate: '2027-01-12' });
    const mutation = planDecoyMutation(sameDay, [sameDay], FIELDS, 2)!;
    expect(mutation.rule).toBe('date_order');
    expect(mutation.fieldPatch).toEqual({
      [FIELD_IDS.startDateFieldId]: '2027-01-12',
      [FIELD_IDS.endDateFieldId]: '2027-01-11',
    });
    expect(mutation.explanation).toBe('The end date (11 Jan 2027) is before the start date (12 Jan 2027).');
    expect(mutation.descriptionText).toContain('Start date: 2027-01-12');
    expect(mutation.descriptionText).toContain('End date: 2027-01-11');
    expect(checkDateOrder(applyMutation(sameDay, mutation), FIELDS).violated).toBe(true);
  });

  it('crosses month and year boundaries when moving the end date earlier', () => {
    const marchFirst = issue('WA-111', { ...FULL_SPEC, startDate: '2027-03-01', endDate: '2027-03-01' });
    const mutation = planDecoyMutation(marchFirst, [marchFirst], FIELDS, 2)!;
    expect(mutation.fieldPatch[FIELD_IDS.endDateFieldId]).toBe('2027-02-28');
    expect(mutation.explanation).toBe('The end date (28 Feb 2027) is before the start date (1 Mar 2027).');

    const newYear = issue('WA-112', { ...FULL_SPEC, startDate: '2027-01-01', endDate: '2027-01-01' });
    expect(planDecoyMutation(newYear, [newYear], FIELDS, 2)!.fieldPatch[FIELD_IDS.endDateFieldId]).toBe('2026-12-31');
  });

  it('skips a source whose dates are already inverted or missing', () => {
    const inverted = issue('WA-120', { ...FULL_SPEC, startDate: '2027-01-26', endDate: '2027-01-12' });
    const fallback = planDecoyMutation(inverted, [inverted], FIELDS, 2)!;
    expect(fallback.rule).toBe('amount_mismatch');

    const noDates = issue('WA-121', { ...FULL_SPEC, startDate: undefined, endDate: undefined, omitDescriptionLines: ['start', 'end', 'narrative'] });
    expect(planDecoyMutation(noDates, [noDates], FIELDS, 2)!.rule).toBe('amount_mismatch');
  });

  it('leaves the description alone when fields carry both dates and the text has no date lines', () => {
    const plain = issue('WA-130', {
      ...FULL_SPEC,
      context: 'Plain purchase with a single description paragraph.',
      omitDescriptionLines: ['start', 'end', 'narrative'],
    });
    const mutation = planDecoyMutation(plain, [plain], FIELDS, 2)!;
    expect(mutation.rule).toBe('date_order');
    expect('descriptionText' in mutation).toBe(false);
    const mutated = applyMutation(plain, mutation);
    expect(mutated.fields.description).toEqual(plain.fields.description);
    expect(checkDateOrder(mutated, FIELDS).violated).toBe(true);
  });

  it('rewrites dates embedded only in narrative text when no date fields are mapped', () => {
    const amountOnly: RuleFieldIds = { amountFieldId: FIELD_IDS.amountFieldId };
    const narrative = rawIssue('WA-140', {
      summary: 'Team offsite catering',
      description: 'Catering for the offsite.\n\nTotal: £1,150. Work runs 12 Jan 2027 to 26 Jan 2027.',
      labels: [],
      [FIELD_IDS.amountFieldId]: 1150,
    });
    const mutation = planDecoyMutation(narrative, [narrative], amountOnly, 2)!;
    expect(mutation.rule).toBe('date_order');
    expect(mutation.fieldPatch).toEqual({});
    expect(mutation.explanation).toBe('The end date (12 Jan 2027) is before the start date (26 Jan 2027).');
    expect(mutation.descriptionText).toContain('Start date: 2027-01-26');
    expect(mutation.descriptionText).toContain('End date: 2027-01-12');
    const mutated = applyMutation(narrative, mutation);
    expect(checkDateOrder(mutated, amountOnly)).toMatchObject({
      violated: true,
      explanation: 'The end date (12 Jan 2027) is before the start date (26 Jan 2027).',
    });
  });

  it('appends date lines when neither fields nor description lines exist', () => {
    const bare = rawIssue('WA-141', {
      summary: 'Bare request',
      description: 'Total: £20. Work runs 5 Mar 2027 to 9 Mar 2027.',
      labels: [],
      [FIELD_IDS.amountFieldId]: 20,
    });
    const mutation = planDecoyMutation(bare, [bare], FIELDS, 2)!;
    expect(mutation.rule).toBe('date_order');
    expect(mutation.fieldPatch).toEqual({
      [FIELD_IDS.startDateFieldId]: '2027-03-09',
      [FIELD_IDS.endDateFieldId]: '2027-03-05',
    });
    expect(mutation.descriptionText).toContain('Start date: 2027-03-09');
    expect(mutation.descriptionText).toContain('End date: 2027-03-05');
    expect(checkDateOrder(applyMutation(bare, mutation), FIELDS).violated).toBe(true);
  });
});

describe('planDecoyMutation invariants', () => {
  it('always returns a mutation that breaks exactly the rule it names', () => {
    const sources = [
      issue('WA-101', FULL_SPEC),
      issue('WA-102', { ...FULL_SPEC, supplier: 'Harbourside Furniture', invoice: 'HF-2041', startDate: '2027-01-12', endDate: '2027-01-12' }),
      issue('WA-103', { ...FULL_SPEC, supplier: 'Quill & Press', invoice: 'QP-3300', amount: 0.05 }),
      issue('WA-104', { ...FULL_SPEC, supplier: 'North Star Roasters', invoice: 'NS-4100', amount: 2500, currency: 'EUR' }),
      issue('WA-105', { ...FULL_SPEC, supplier: 'Brightline Office', invoice: 'BL-5100' }),
    ];
    const approved = [
      ...sources,
      issue('WA-100', { amount: 99, supplier: 'Maple Safety Supplies', invoice: 'MS-1180', startDate: '2027-02-01', endDate: '2027-02-05' }),
    ];

    for (const source of sources) {
      for (let offset = 0; offset < 6; offset += 1) {
        const mutation = planDecoyMutation(source, approved, FIELDS, offset);
        expect(mutation, `${source.key} offset ${offset}`).not.toBeNull();
        if (!mutation) continue;
        const mutated = applyMutation(source, mutation);
        // Copies naturally keep their source's supplier and invoice, so duplicate checks exclude the source.
        const approvedWithoutSource = approved.filter((item) => item.key !== source.key);
        const checks = {
          amount_mismatch: checkAmountMismatch(mutated, FIELDS),
          duplicate_invoice: checkDuplicateInvoice(mutated, approvedWithoutSource, FIELDS),
          date_order: checkDateOrder(mutated, FIELDS),
        };
        expect(checks[mutation.rule].violated, `${source.key} offset ${offset} rule ${mutation.rule}`).toBe(true);
        expect(mutation.explanation).toBe(checks[mutation.rule].explanation);
        expect(mutation.blockMessage).toBe(buildBlockMessage(mutation.explanation));
        expect(mutation.sourceIssueKey).toBe(source.key);
        for (const [rule, check] of Object.entries(checks)) {
          if (rule !== mutation.rule) expect(check.violated, `${source.key} ${mutation.rule} should not also break ${rule}`).toBe(false);
        }
        if (mutation.rule === 'amount_mismatch') {
          expect(mutation.descriptionText).toBeUndefined();
          expect(mutated.fields.description).toEqual(source.fields.description);
          expect(mutated.fields[FIELD_IDS.amountFieldId]).toBe(Math.round(Number(mutated.fields[FIELD_IDS.amountFieldId]) * 100) / 100);
        }
        if (mutation.rule === 'duplicate_invoice') {
          expect(mutation.duplicateOfKey).toBeTruthy();
          expect(mutation.duplicateOfKey).not.toBe(source.key);
        }
        if (mutation.rule === 'date_order') {
          expect(mutation.duplicateOfKey).toBeUndefined();
        }
      }
    }
  });

  it('returns null when no rule can be applied', () => {
    const empty = rawIssue('WA-999', { summary: 'Nothing to see', description: 'No amounts, no details.', labels: [] });
    expect(planDecoyMutation(empty, [empty], FIELDS, 0)).toBeNull();
    expect(planDecoyMutation(empty, [empty], FIELDS, 1)).toBeNull();
    expect(planDecoyMutation(empty, [empty], FIELDS, 2)).toBeNull();
  });
});
