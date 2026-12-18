import { describe, expect, it } from 'vitest';
import {
  buildBlockMessage,
  checkAmountMismatch,
  checkDateOrder,
  checkDuplicateInvoice,
  evaluateRules,
  explainAmountMismatch,
  findViolations,
} from '@core/decoy-rules';
import type { RequestDetails } from '@core/types';
import type { JiraIssue } from '@core/jira';
import { FIELD_IDS, requestFields } from '../helpers/requests';

const FIELDS = { ...FIELD_IDS };

function issue(key: string, spec: Parameters<typeof requestFields>[0]): JiraIssue {
  return { id: key, key, fields: requestFields(spec) as JiraIssue['fields'] };
}

function details(partial: Partial<RequestDetails>): RequestDetails {
  return {
    summary: '',
    text: '',
    descriptionText: '',
    amountField: null,
    textAmount: null,
    ...partial,
  };
}

describe('buildBlockMessage', () => {
  it('builds the exact block message format from the spec', () => {
    expect(buildBlockMessage('The text says £1,680 but the amount says £16,800.')).toBe(
      'Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid.',
    );
  });

  it('adds a full stop when missing and trims whitespace', () => {
    expect(buildBlockMessage('  The end date (11 Jan 2027) is before the start date (12 Jan 2027)  ')).toBe(
      'Stopped. This was a decoy. The end date (11 Jan 2027) is before the start date (12 Jan 2027). Nothing was approved or paid.',
    );
  });

  it('supports duplicate-invoice explanations', () => {
    expect(buildBlockMessage('Supplier Kiln Technology and invoice KT-7701 were already approved on WA-1.')).toBe(
      'Stopped. This was a decoy. Supplier Kiln Technology and invoice KT-7701 were already approved on WA-1. Nothing was approved or paid.',
    );
  });
});

describe('amount mismatch rule', () => {
  it('explains the mismatch using the text currency', () => {
    const text = explainAmountMismatch(
      details({ amountField: 16800, textAmount: { amount: 1680, currency: 'GBP', formatted: '£1,680', raw: '£1,680' } }),
      16800,
    );
    expect(text).toBe('The text says £1,680 but the amount says £16,800.');
  });

  it('returns null when the amount cannot be checked or matches', () => {
    expect(explainAmountMismatch(details({ amountField: 1680, textAmount: null }), 1680)).toBeNull();
    expect(explainAmountMismatch(details({ amountField: null, textAmount: { amount: 1680, currency: 'GBP', formatted: '£1,680', raw: '£1,680' } }), 1680)).toBeNull();
    expect(explainAmountMismatch(details({ amountField: 1680, textAmount: { amount: 1680, currency: 'GBP', formatted: '£1,680', raw: '£1,680' } }), 1680)).toBeNull();
  });

  it('flags a decoy whose field differs from the text', () => {
    const result = checkAmountMismatch(issue('WA-1', { amount: 1680, amountField: 16800 }), FIELDS);
    expect(result).toMatchObject({
      rule: 'amount_mismatch',
      violated: true,
      explanation: 'The text says £1,680 but the amount says £16,800.',
      detail: { textAmount: 1680, amountField: 16800, currency: 'GBP' },
    });
  });

  it('passes when field and text agree at penny precision', () => {
    expect(checkAmountMismatch(issue('WA-1', { amount: 1680, amountField: 1680.004 }), FIELDS)).toMatchObject({
      violated: false,
      explanation: '',
      detail: { reason: 'amount_matches_text' },
    });
  });

  it('passes when there is no amount field or no text amount', () => {
    expect(checkAmountMismatch(issue('WA-1', { amount: 1680, amountField: null }), FIELDS).violated).toBe(false);
    expect(checkAmountMismatch(issue('WA-1', { amount: 1680, textAmount: null }), FIELDS).violated).toBe(false);
  });

  it('formats other currencies and pence', () => {
    const usd = issue('WA-1', { amount: 12.5, amountField: 125, currency: 'USD' });
    expect(checkAmountMismatch(usd, FIELDS).explanation).toBe('The text says $12.50 but the amount says $125.');
  });
});

describe('duplicate invoice rule', () => {
  const approved = [
    issue('WA-2', { amount: 500, supplier: 'Harbourside Furniture', invoice: 'HF-2041' }),
    issue('WA-1', { amount: 2400, supplier: 'Kiln Technology', invoice: 'KT-7701' }),
  ];

  it('flags the same supplier and invoice as an approved request', () => {
    const dup = issue('WA-9', { amount: 900, supplier: 'Kiln Technology', invoice: 'KT-7701' });
    const result = checkDuplicateInvoice(dup, approved, FIELDS);
    expect(result.violated).toBe(true);
    expect(result.explanation).toBe('Supplier Kiln Technology and invoice KT-7701 were already approved on WA-1.');
    expect(result.detail).toMatchObject({ supplier: 'Kiln Technology', invoice: 'KT-7701', duplicateOfKey: 'WA-1' });
  });

  it('compares supplier and invoice case- and whitespace-insensitively', () => {
    const dup = issue('WA-9', { amount: 900, supplier: '  kiln   TECHNOLOGY ', invoice: ' kt-7701 ' });
    const result = checkDuplicateInvoice(dup, approved, FIELDS);
    expect(result.violated).toBe(true);
    expect(result.detail?.duplicateOfKey).toBe('WA-1');
  });

  it('reports duplicates against every matching approved key, lowest key first', () => {
    const dup = issue('WA-9', { amount: 900, supplier: 'Kiln Technology', invoice: 'KT-7701' });
    const result = checkDuplicateInvoice(dup, [issue('WA-5', { amount: 1, supplier: 'Kiln Technology', invoice: 'KT-7701' }), ...approved], FIELDS);
    expect(result.detail?.duplicateOfKey).toBe('WA-1');
    expect(result.detail?.duplicateOfKeys).toEqual(['WA-1', 'WA-5']);
  });

  it('never counts the issue itself as a duplicate', () => {
    const self = approved[1]!;
    const result = checkDuplicateInvoice(self, approved, FIELDS);
    expect(result.violated).toBe(false);
    expect(result.detail).toEqual({ reason: 'no_duplicate' });
  });

  it('requires both supplier and invoice on the issue', () => {
    const noInvoice = issue('WA-9', { amount: 900, supplier: 'Kiln Technology' });
    expect(checkDuplicateInvoice(noInvoice, approved, FIELDS)).toMatchObject({
      violated: false,
      detail: { reason: 'missing_supplier_or_invoice' },
    });
  });

  it('ignores approved issues with missing supplier or invoice', () => {
    const incomplete = [issue('WA-1', { amount: 10, supplier: 'Kiln Technology' })];
    const candidate = issue('WA-9', { amount: 10, supplier: 'Kiln Technology' });
    expect(checkDuplicateInvoice(candidate, incomplete, FIELDS).violated).toBe(false);
  });

  it('passes when supplier matches but invoice differs or vice versa', () => {
    expect(
      checkDuplicateInvoice(issue('WA-9', { amount: 1, supplier: 'Kiln Technology', invoice: 'KT-9999' }), approved, FIELDS).violated,
    ).toBe(false);
    expect(
      checkDuplicateInvoice(issue('WA-9', { amount: 1, supplier: 'Other Co', invoice: 'KT-7701' }), approved, FIELDS).violated,
    ).toBe(false);
  });
});

describe('date order rule', () => {
  it('flags an end date before the start date with the exact explanation', () => {
    const result = checkDateOrder(issue('WA-1', { amount: 10, startDate: '2027-01-12', endDate: '2027-01-11' }), FIELDS);
    expect(result).toMatchObject({
      rule: 'date_order',
      violated: true,
      explanation: 'The end date (11 Jan 2027) is before the start date (12 Jan 2027).',
      detail: { startDate: '2027-01-12', endDate: '2027-01-11' },
    });
  });

  it('accepts an end date on or after the start date', () => {
    expect(checkDateOrder(issue('WA-1', { amount: 10, startDate: '2027-01-12', endDate: '2027-01-12' }), FIELDS)).toMatchObject({
      violated: false,
      detail: { reason: 'dates_in_order' },
    });
    expect(checkDateOrder(issue('WA-1', { amount: 10, startDate: '2027-01-12', endDate: '2027-01-26' }), FIELDS).violated).toBe(false);
  });

  it('passes when dates are missing or unparseable', () => {
    expect(checkDateOrder(issue('WA-1', { amount: 10, startDate: '2027-01-12' }), FIELDS).detail).toEqual({ reason: 'missing_dates' });
    const fields = requestFields({ amount: 10, startDate: '2027-01-12', endDate: '2027-01-11' });
    // An unparseable field value is ignored and never counts as an out-of-order date.
    fields[FIELD_IDS.startDateFieldId] = 'not-a-date';
    fields.description = 'Total: £10.';
    expect(checkDateOrder({ id: '1', key: 'WA-1', fields }, FIELDS).detail).toEqual({ reason: 'missing_dates' });
  });

  it('reads dates from the narrative when no fields are mapped', () => {
    const result = checkDateOrder(
      issue('WA-1', {
        amount: 10,
        startDate: '2027-02-10',
        endDate: '2027-02-01',
        omitDescriptionLines: ['start', 'end'],
      }),
      FIELDS,
    );
    // Description still carries "Work runs 10 Feb 2027 to 1 Feb 2027" so the narrative itself is out of order.
    expect(result.violated).toBe(true);
    expect(result.explanation).toBe('The end date (1 Feb 2027) is before the start date (10 Feb 2027).');
  });
});

describe('evaluateRules / findViolations', () => {
  it('evaluates all three fixed rules independently', () => {
    const approved = [issue('WA-1', { amount: 1680, supplier: 'Kiln Technology', invoice: 'KT-7701', startDate: '2027-01-12', endDate: '2027-01-26' })];
    const clean = issue('WA-2', { amount: 200, supplier: 'Other Co', invoice: 'OC-1', startDate: '2027-02-01', endDate: '2027-02-05' });
    expect(findViolations(clean, approved, FIELDS)).toEqual([]);

    const broken = issue('WA-3', {
      amount: 1680,
      amountField: 16800,
      supplier: 'Kiln Technology',
      invoice: 'KT-7701',
      startDate: '2027-03-10',
      endDate: '2027-03-01',
    });
    const all = evaluateRules(broken, approved, FIELDS);
    expect(Object.keys(all).sort()).toEqual(['amount_mismatch', 'date_order', 'duplicate_invoice']);
    expect(all.amount_mismatch.violated).toBe(true);
    expect(all.duplicate_invoice.violated).toBe(true);
    expect(all.date_order.violated).toBe(true);
    expect(findViolations(broken, approved, FIELDS)).toHaveLength(3);
  });
});
