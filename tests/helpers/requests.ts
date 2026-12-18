/** Request fixtures and custom-field constants shared by tests. */

import { formatDateHuman } from '@core/details';
import type { JiraField } from '@core/jira';
import { formatMoney } from '@core/money';

export const FIELD_IDS = {
  amountFieldId: 'customfield_10101',
  supplierFieldId: 'customfield_10102',
  invoiceFieldId: 'customfield_10103',
  startDateFieldId: 'customfield_10104',
  endDateFieldId: 'customfield_10105',
} as const;

export const DEFAULT_FIELDS: JiraField[] = [
  { id: 'customfield_10101', name: 'Amount', custom: true },
  { id: 'customfield_10102', name: 'Supplier', custom: true },
  { id: 'customfield_10103', name: 'Invoice number', custom: true },
  { id: 'customfield_10104', name: 'Start date', custom: true },
  { id: 'customfield_10105', name: 'End date', custom: true },
];

export const NOISE_FIELDS: JiraField[] = [
  { id: 'customfield_20001', name: 'Cost centre', custom: true },
  { id: 'customfield_20002', name: 'Delivery lead', custom: true },
];

export interface RequestSpec {
  title?: string;
  context?: string;
  supplier?: string;
  invoice?: string;
  startDate?: string;
  endDate?: string;
  /** Amount written in the request text. */
  amount: number;
  currency?: string;
  /** Amount stored in the Amount field. Defaults to the text amount; null omits the field. */
  amountField?: number | null;
  /** Text amount override; null omits the "Total: ..." line entirely. */
  textAmount?: number | null;
  labels?: string[];
  reporter?: string;
  priority?: { id?: string; name?: string };
  issuetype?: { id?: string; name?: string };
  extraFields?: Record<string, unknown>;
  omitDescriptionLines?: Array<'supplier' | 'invoice' | 'start' | 'end' | 'total' | 'narrative'>;
}

let requestCounter = 0;

/** Builds Jira issue fields for a realistic purchase request (fields + description). */
export function requestFields(spec: RequestSpec): Record<string, unknown> {
  requestCounter += 1;
  const currency = spec.currency ?? 'GBP';
  const omitted = new Set(spec.omitDescriptionLines ?? []);
  const lines: string[] = [];
  lines.push(spec.context ?? `Purchase for the ${spec.title ?? `request ${requestCounter}`}.`);
  lines.push('');
  if (spec.supplier !== undefined && !omitted.has('supplier')) lines.push(`Supplier: ${spec.supplier}`);
  if (spec.invoice !== undefined && !omitted.has('invoice')) lines.push(`Invoice number: ${spec.invoice}`);
  if (spec.startDate !== undefined && !omitted.has('start')) lines.push(`Start date: ${spec.startDate}`);
  if (spec.endDate !== undefined && !omitted.has('end')) lines.push(`End date: ${spec.endDate}`);
  lines.push('');
  const textAmount = spec.textAmount === undefined ? spec.amount : spec.textAmount;
  if (textAmount !== null && !omitted.has('total')) {
    const bits = [`Total: ${formatMoney(textAmount, currency)}.`];
    if (spec.startDate && spec.endDate && !omitted.has('narrative')) {
      bits.push(`Work runs ${formatDateHuman(spec.startDate)} to ${formatDateHuman(spec.endDate)}.`);
    }
    lines.push(bits.join(' '));
  }
  lines.push('');
  lines.push('Please approve or reject this request using the normal Jira approval step.');

  const fields: Record<string, unknown> = {
    summary: spec.title ?? `Request ${requestCounter}`,
    description: lines.join('\n'),
    labels: spec.labels ?? ['purchase-request'],
  };
  if (spec.reporter) fields.reporter = { accountId: spec.reporter };
  if (spec.priority) fields.priority = spec.priority;
  if (spec.issuetype) fields.issuetype = spec.issuetype;

  const amountField = spec.amountField === undefined ? spec.amount : spec.amountField;
  if (amountField !== null) fields[FIELD_IDS.amountFieldId] = amountField;
  if (spec.supplier !== undefined) fields[FIELD_IDS.supplierFieldId] = spec.supplier;
  if (spec.invoice !== undefined) fields[FIELD_IDS.invoiceFieldId] = spec.invoice;
  if (spec.startDate !== undefined) fields[FIELD_IDS.startDateFieldId] = spec.startDate;
  if (spec.endDate !== undefined) fields[FIELD_IDS.endDateFieldId] = spec.endDate;
  if (spec.extraFields) Object.assign(fields, spec.extraFields);
  return fields;
}

/** Deterministic approved-request generator for stress tests. */
export function indexSpec(index: number): RequestSpec {
  const suppliers = ['Kiln Technology', 'Harbourside Furniture', 'Maple Safety Supplies', 'Quill & Press', 'North Star Roasters'];
  const supplier = suppliers[index % suppliers.length]!;
  const day = ((index * 3) % 20) + 1;
  const month = String(((index * 5) % 9) + 1).padStart(2, '0');
  const startDay = String(day).padStart(2, '0');
  const endDay = String(Math.min(28, day + 5)).padStart(2, '0');
  return {
    title: `Approved purchase ${index}`,
    context: `Approved purchase number ${index} for the team.`,
    supplier,
    invoice: `INV-${String(1000 + index)}`,
    startDate: `2027-${month}-${startDay}`,
    endDate: `2027-${month}-${endDay}`,
    amount: 100 + ((index * 37) % 5000) + 0.5 * (index % 2),
  };
}

export function openRequestSpec(index: number): RequestSpec {
  const base = indexSpec(index + 5000);
  return {
    ...base,
    title: `Open request ${index}`,
    context: `An open request waiting for approval, number ${index}.`,
    invoice: `OPEN-${String(2000 + index)}`,
    reporter: 'requester-1',
  };
}
