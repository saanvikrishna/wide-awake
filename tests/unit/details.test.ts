import { describe, expect, it } from 'vitest';
import { plainToAdf } from '@core/adf';
import {
  addDaysIso,
  extractDescriptionText,
  extractRequestDetails,
  formatDateHuman,
  formatIsoDate,
  isIsoDate,
  normalizeInvoice,
  normalizeSupplier,
  parseIsoDate,
  updateDetailLines,
} from '@core/details';
import type { JiraIssue } from '@core/jira';
import { fieldToText } from '@core/jira';
import { DEFAULT_FIELDS, FIELD_IDS, NOISE_FIELDS, requestFields } from '../helpers/requests';

const RULE_FIELDS = { ...FIELD_IDS };

function issue(key: string, spec: Parameters<typeof requestFields>[0]): JiraIssue {
  return { id: '1', key, fields: requestFields(spec) as JiraIssue['fields'] };
}

describe('ISO date helpers', () => {
  it('parses valid calendar dates as UTC midnight', () => {
    expect(parseIsoDate('2027-01-12')).toBe(Date.UTC(2027, 0, 12));
    expect(parseIsoDate(' 2028-02-29 ')).toBe(Date.UTC(2028, 1, 29));
    expect(parseIsoDate('2027-12-31')).toBe(Date.UTC(2027, 11, 31));
  });

  it('rejects impossible or malformed dates', () => {
    for (const bad of ['2027-02-29', '2027-02-30', '2027-13-01', '2027-00-10', '2027-01-00', '2027-01-32', '2027-1-1', '2027-01-12T00:00:00Z', '', 'today', '2027/01/12']) {
      expect(parseIsoDate(bad)).toBeNull();
      expect(isIsoDate(bad)).toBe(false);
    }
    expect(isIsoDate('2027-01-12')).toBe(true);
  });

  it('formats ISO dates back without timezone drift', () => {
    expect(formatIsoDate(Date.UTC(2027, 0, 5))).toBe('2027-01-05');
    expect(formatIsoDate(Date.UTC(2026, 11, 31))).toBe('2026-12-31');
    expect(formatIsoDate(parseIsoDate('2027-07-04')!)).toBe('2027-07-04');
  });

  it('adds and subtracts days across month and year boundaries', () => {
    expect(addDaysIso('2027-01-01', 31)).toBe('2027-02-01');
    expect(addDaysIso('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDaysIso('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDaysIso('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDaysIso('not-a-date', 1)).toBeNull();
  });

  it('formats human dates used in explanations', () => {
    expect(formatDateHuman('2027-01-11')).toBe('11 Jan 2027');
    expect(formatDateHuman('2027-12-01')).toBe('1 Dec 2027');
    expect(formatDateHuman('2028-02-29')).toBe('29 Feb 2028');
    expect(formatDateHuman('nonsense')).toBe('nonsense');
  });
});

describe('extractDescriptionText', () => {
  it('reads plain string descriptions and normalises newlines', () => {
    expect(extractDescriptionText({ id: '1', key: 'WA-1', fields: { description: 'a\r\nb\rc' } })).toBe('a\nb\nc');
  });

  it('reads ADF descriptions', () => {
    const adf = plainToAdf('Line one\n\nLine two');
    expect(extractDescriptionText({ id: '1', key: 'WA-1', fields: { description: adf } })).toBe('Line one\n\nLine two');
  });

  it('returns an empty string when no description exists', () => {
    expect(extractDescriptionText({ id: '1', key: 'WA-1', fields: {} })).toBe('');
  });
});

describe('fieldToText', () => {
  it('normalises primitive, option, array and object values', () => {
    expect(fieldToText('  text ')).toBe('text');
    expect(fieldToText(12)).toBe('12');
    expect(fieldToText(true)).toBe('true');
    expect(fieldToText({ value: ' v ' })).toBe('v');
    expect(fieldToText({ name: 'n' })).toBe('n');
    expect(fieldToText({ displayName: 'd' })).toBe('d');
    expect(fieldToText(['a', { value: 'b' }, null])).toBe('a, b');
    expect(fieldToText(null)).toBe('');
    expect(fieldToText({})).toBe('');
  });
});

describe('extractRequestDetails', () => {
  it('reads every detail from custom fields first', () => {
    const item = issue('WA-1', {
      amount: 1680,
      supplier: 'Kiln Technology',
      invoice: 'KT-7701',
      startDate: '2027-01-12',
      endDate: '2027-01-26',
      context: 'Purchase for the team.',
    });
    const details = extractRequestDetails(item, RULE_FIELDS);
    expect(details.amountField).toBe(1680);
    expect(details.textAmount).toMatchObject({ amount: 1680, currency: 'GBP', formatted: '£1,680' });
    expect(details.supplier).toBe('Kiln Technology');
    expect(details.invoice).toBe('KT-7701');
    expect(details.startDate).toBe('2027-01-12');
    expect(details.endDate).toBe('2027-01-26');
    expect(details.summary).toBe(item.fields.summary);
    expect(details.text).toContain('Purchase for the team.');
  });

  it('prefers mapped fields over conflicting description lines', () => {
    const fields = requestFields({
      amount: 1680,
      supplier: 'Field Supplier',
      invoice: 'FIELD-1',
      startDate: '2027-02-01',
      endDate: '2027-02-10',
    });
    fields.description = [
      'Supplier: Description Supplier',
      'Invoice number: DESC-2',
      'Start date: 2027-03-01',
      'End date: 2027-03-10',
      '',
      'Total: £1,680.',
    ].join('\n');
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.supplier).toBe('Field Supplier');
    expect(details.invoice).toBe('FIELD-1');
    expect(details.startDate).toBe('2027-02-01');
    expect(details.endDate).toBe('2027-02-10');
  });

  it('falls back to labelled description lines when fields are missing or unmapped', () => {
    const fields = requestFields({
      amount: 1680,
      supplier: 'Kiln Technology',
      invoice: 'KT-7701',
      startDate: '2027-01-12',
      endDate: '2027-01-26',
    });
    delete fields[FIELD_IDS.supplierFieldId];
    delete fields[FIELD_IDS.invoiceFieldId];
    delete fields[FIELD_IDS.startDateFieldId];
    delete fields[FIELD_IDS.endDateFieldId];
    fields[FIELD_IDS.amountFieldId] = 1680;
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.supplier).toBe('Kiln Technology');
    expect(details.invoice).toBe('KT-7701');
    expect(details.startDate).toBe('2027-01-12');
    expect(details.endDate).toBe('2027-01-26');
  });

  it('reads dates from the narrative fallback when labelled lines are absent', () => {
    const fields = {
      summary: 'Team offsite',
      description: [
        'Catering for the offsite.',
        'Total: £1,150. Work runs 12 Jan 2027 to 26 Jan 2027.',
      ].join('\n'),
      [FIELD_IDS.amountFieldId]: 1150,
    };
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.startDate).toBe('2027-01-12');
    expect(details.endDate).toBe('2027-01-26');
  });

  it('reads inline invoice numbers such as "Invoice INV-1234"', () => {
    const fields = {
      summary: 'Request',
      description: 'Please pay Invoice INV-1234 from Harbour Co. Total: £250.',
      [FIELD_IDS.amountFieldId]: 250,
    };
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.invoice).toBe('INV-1234');
    expect(details.supplier).toBeUndefined();
  });

  it('and invoice numbers from the narrative when a colon line is missing', () => {
    const fields = {
      summary: 'Request',
      description: 'Supplier: Maple Safety Supplies\nInvoice MS-1180 is attached.\nTotal: £315.',
      [FIELD_IDS.amountFieldId]: 315,
    };
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.supplier).toBe('Maple Safety Supplies');
    expect(details.invoice).toBe('MS-1180');
  });

  it('takes the first money amount from summary then description', () => {
    const fields = requestFields({ amount: 1680, context: 'Pay £50 deposit, then £1,680 later.' });
    fields.description = `${fields.description as string}\nRefund cap £9,999.`;
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.textAmount?.amount).toBe(50);
    expect(details.textAmount?.raw).toBe('£50');
  });

  it('handles missing amount field, non-numeric field values and missing text amounts', () => {
    const fields = requestFields({ amount: 500, amountField: null, textAmount: null });
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.amountField).toBeNull();
    expect(details.textAmount).toBeNull();
    fields[FIELD_IDS.amountFieldId] = 'not a number';
    expect(extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS).amountField).toBeNull();
  });

  it('normalises date fields that include a time component', () => {
    const fields = requestFields({ amount: 10, startDate: '2027-01-12', endDate: '2027-01-26' });
    fields[FIELD_IDS.startDateFieldId] = '2027-01-12T00:00:00.000+0000';
    fields[FIELD_IDS.endDateFieldId] = { value: '2027-01-26' };
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.startDate).toBe('2027-01-12');
    expect(details.endDate).toBe('2027-01-26');
  });

  it('parses string amount fields and ignores noise fields', () => {
    const fields = requestFields({ amount: 1234.5, extraFields: { customfield_20001: 'Marketing' } });
    fields[FIELD_IDS.amountFieldId] = '£1,234.50';
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.amountField).toBe(1234.5);
    expect(NOISE_FIELDS.map((f) => f.id)).not.toContain(FIELD_IDS.amountFieldId);
    expect(DEFAULT_FIELDS).toHaveLength(5);
  });

  it('accepts ADF descriptions on issues', () => {
    const fields = requestFields({
      amount: 1680,
      supplier: 'Kiln Technology',
      invoice: 'KT-7701',
      startDate: '2027-01-12',
      endDate: '2027-01-26',
    });
    const plain = fields.description as string;
    delete fields[FIELD_IDS.supplierFieldId];
    delete fields[FIELD_IDS.invoiceFieldId];
    fields.description = plainToAdf(plain);
    const details = extractRequestDetails({ id: '1', key: 'WA-1', fields }, RULE_FIELDS);
    expect(details.supplier).toBe('Kiln Technology');
    expect(details.invoice).toBe('KT-7701');
    expect(details.descriptionText).toContain('Supplier: Kiln Technology');
  });
});

describe('normalisation', () => {
  it('normalises suppliers and invoice numbers for comparison', () => {
    expect(normalizeSupplier('  Kiln   Technology ')).toBe('kiln technology');
    expect(normalizeInvoice(' kt-7701 ')).toBe('KT-7701');
    expect(normalizeInvoice('INV 1000')).toBe('INV1000');
  });
});

describe('updateDetailLines', () => {
  const base = [
    'Purchase for the team.',
    '',
    'Supplier: Kiln Technology',
    'Invoice number: KT-7701',
    'Start date: 2027-01-12',
    'End date: 2027-01-26',
    '',
    'Total: £1,680. Work runs 12 Jan 2027 to 26 Jan 2027.',
    '',
    'Please approve or reject this request using the normal Jira approval step.',
  ].join('\n');

  it('replaces supplier, invoice and dates while keeping the narrative intact', () => {
    const updated = updateDetailLines(base, {
      supplier: 'Harbourside Furniture',
      invoice: 'HF-2041',
      startDate: '2027-01-26',
      endDate: '2027-01-12',
    });
    expect(updated).toContain('Supplier: Harbourside Furniture');
    expect(updated).toContain('Invoice number: HF-2041');
    expect(updated).toContain('Start date: 2027-01-26');
    expect(updated).toContain('End date: 2027-01-12');
    expect(updated).toContain('Total: £1,680. Work runs 12 Jan 2027 to 26 Jan 2027.');
    expect(updated).not.toContain('Kiln Technology');
    expect(updated.split('\n')).toHaveLength(base.split('\n').length);
  });

  it('replaces inline invoice numbers', () => {
    const text = 'Please pay Invoice INV-1234 from Harbour Co.';
    expect(updateDetailLines(text, { invoice: 'ZZ-9999' })).toBe('Please pay Invoice ZZ-9999 from Harbour Co.');
  });

  it('appends missing lines at the end', () => {
    const updated = updateDetailLines('Plain description.', {
      supplier: 'Acme',
      invoice: 'AC-1',
      startDate: '2027-01-01',
      endDate: '2027-01-02',
    });
    expect(updated).toBe(
      'Plain description.\nSupplier: Acme\nInvoice number: AC-1\nStart date: 2027-01-01\nEnd date: 2027-01-02',
    );
  });

  it('returns the original text when nothing is requested', () => {
    expect(updateDetailLines(base, {})).toBe(base);
    expect(updateDetailLines('', { supplier: 'Acme' })).toBe('Supplier: Acme');
  });
});
