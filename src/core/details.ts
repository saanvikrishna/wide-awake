/** Extracts structured request details from Jira custom fields, falling back to labelled description lines. */

import { adfToPlain } from './adf';
import { fieldToText, type JiraIssue } from './jira';
import { findTextAmount, parseAmountValue } from './money';
import type { RequestDetails, RuleFieldIds } from './types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseIsoDate(value: string): number | null {
  const match = ISO_DATE_RE.exec(String(value ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

export function isIsoDate(value: string): boolean {
  return parseIsoDate(value) !== null;
}

export function formatIsoDate(ms: number): string {
  const date = new Date(ms);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(iso: string, days: number): string | null {
  const ms = parseIsoDate(iso);
  if (ms === null) return null;
  return formatIsoDate(ms + days * 24 * 60 * 60 * 1000);
}

/** 2027-01-11 -> "11 Jan 2027" */
export function formatDateHuman(iso: string): string {
  const ms = parseIsoDate(iso);
  if (ms === null) return iso;
  const date = new Date(ms);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCFullYear()}`;
}

export function extractDescriptionText(issue: JiraIssue): string {
  const description = issue.fields?.description;
  if (typeof description === 'string') return description.replace(/\r\n?/g, '\n');
  return adfToPlain(description);
}

function fieldValue(issue: JiraIssue, fieldId?: string): unknown {
  if (!fieldId) return undefined;
  return issue.fields?.[fieldId];
}

function parseStructuredDetails(descriptionText: string): {
  supplier?: string;
  invoice?: string;
  startDate?: string;
  endDate?: string;
} {
  const text = descriptionText ?? '';
  const result: { supplier?: string; invoice?: string; startDate?: string; endDate?: string } = {};

  const supplierLine = /^\s*Supplier\s*:\s*(.+?)\s*$/im.exec(text);
  if (supplierLine?.[1]) result.supplier = supplierLine[1].trim();

  const invoiceLine = /^\s*Invoice(?:\s*(?:number|no\.?|#))?\s*:\s*([A-Za-z0-9][A-Za-z0-9._\-/]*)\s*$/im.exec(text);
  if (invoiceLine?.[1]) {
    result.invoice = invoiceLine[1].trim();
  } else {
    const invoiceInline = /\bInvoice(?:\s*(?:number|no\.?|#))?\s+([A-Z]{1,12}-[A-Z0-9]{1,24})\b/i.exec(text);
    if (invoiceInline?.[1]) result.invoice = invoiceInline[1].trim();
  }

  const startLine = /^\s*Start date\s*:\s*(\d{4}-\d{2}-\d{2})\s*$/im.exec(text);
  if (startLine?.[1] && isIsoDate(startLine[1])) result.startDate = startLine[1];

  const endLine = /^\s*End date\s*:\s*(\d{4}-\d{2}-\d{2})\s*$/im.exec(text);
  if (endLine?.[1] && isIsoDate(endLine[1])) result.endDate = endLine[1];

  // Narrative fallback: "Work runs 12 Jan 2027 to 26 Jan 2027"
  if (!result.startDate || !result.endDate) {
    const narrative = /\b(\d{1,2})\s+([A-Z][a-z]{2})\s+(\d{4})\s+(?:to|until|through|-)\s+(\d{1,2})\s+([A-Z][a-z]{2})\s+(\d{4})\b/.exec(
      text,
    );
    if (narrative) {
      const parsePart = (day: string, mon: string, year: string): string | null => {
        const monthIndex = MONTHS.findIndex((m) => m.toLowerCase() === mon.toLowerCase());
        if (monthIndex < 0) return null;
        const iso = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(Number(day)).padStart(2, '0')}`;
        return isIsoDate(iso) ? iso : null;
      };
      const start = parsePart(narrative[1] ?? '', narrative[2] ?? '', narrative[3] ?? '');
      const end = parsePart(narrative[4] ?? '', narrative[5] ?? '', narrative[6] ?? '');
      if (start && !result.startDate) result.startDate = start;
      if (end && !result.endDate) result.endDate = end;
    }
  }

  return result;
}

function normaliseDateField(value: unknown): string | undefined {
  const text = fieldToText(value);
  if (!text) return undefined;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  return iso && isIsoDate(iso) ? iso : undefined;
}

/** Reads amount, text, supplier, invoice and dates from an issue. */
export function extractRequestDetails(issue: JiraIssue, fields: RuleFieldIds): RequestDetails {
  const summary = String(issue.fields?.summary ?? '').trim();
  const descriptionText = extractDescriptionText(issue);
  const text = `${summary}\n${descriptionText}`;
  const parsed = parseStructuredDetails(descriptionText);

  const supplierFromField = fieldToText(fieldValue(issue, fields.supplierFieldId));
  const invoiceFromField = fieldToText(fieldValue(issue, fields.invoiceFieldId));
  const startFromField = normaliseDateField(fieldValue(issue, fields.startDateFieldId));
  const endFromField = normaliseDateField(fieldValue(issue, fields.endDateFieldId));

  const supplier = supplierFromField || parsed.supplier;
  const invoice = invoiceFromField || parsed.invoice;
  const startDate = startFromField || parsed.startDate;
  const endDate = endFromField || parsed.endDate;

  const amountField = parseAmountValue(issue.fields?.[fields.amountFieldId]);
  const found = findTextAmount(text);
  const textAmount = found
    ? { amount: found.amount, currency: found.currency, formatted: found.formatted, raw: found.raw }
    : null;

  return {
    summary,
    text,
    descriptionText,
    amountField,
    textAmount,
    ...(supplier ? { supplier } : {}),
    ...(invoice ? { invoice } : {}),
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  };
}

export function normalizeSupplier(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeInvoice(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, '');
}

export interface DetailUpdates {
  supplier?: string;
  invoice?: string;
  startDate?: string;
  endDate?: string;
}

function replaceLine(text: string, lineRegex: RegExp, label: string, value: string): string {
  if (lineRegex.test(text)) {
    lineRegex.lastIndex = 0;
    return text.replace(lineRegex, (_match, prefix: string) => `${prefix}${value}`);
  }
  lineRegex.lastIndex = 0;
  const trimmed = text.replace(/\s+$/, '');
  return `${trimmed}${trimmed ? '\n' : ''}${label}: ${value}`;
}

/**
 * Updates the labelled detail lines in a description while keeping narrative intact.
 * Used by the duplicate-invoice and date-order mutations so the description still agrees
 * with the changed field (only the amount mutation deliberately leaves text untouched).
 */
export function updateDetailLines(descriptionText: string, updates: DetailUpdates): string {
  let text = descriptionText ?? '';
  if (updates.supplier !== undefined) {
    text = replaceLine(text, /^(\s*Supplier\s*:\s*).*$/im, 'Supplier', updates.supplier);
  }
  if (updates.invoice !== undefined) {
    if (/^\s*Invoice(?:\s*(?:number|no\.?|#))?\s*:/im.test(text)) {
      text = replaceLine(
        text,
        /^(\s*Invoice(?:\s*(?:number|no\.?|#))?\s*:\s*).*$/im,
        'Invoice number',
        updates.invoice,
      );
    } else {
      const inline = /\b(Invoice(?:\s*(?:number|no\.?|#))?\s+)([A-Z]{1,12}-[A-Z0-9]{1,24})\b/i;
      if (inline.test(text)) {
        text = text.replace(inline, (_m, prefix: string) => `${prefix}${updates.invoice}`);
      } else {
        text = replaceLine(text, /^(\s*Invoice(?:\s*(?:number|no\.?|#))?\s*:\s*).*$/im, 'Invoice number', updates.invoice ?? '');
      }
    }
  }
  if (updates.startDate !== undefined) {
    text = replaceLine(text, /^(\s*Start date\s*:\s*).*$/im, 'Start date', updates.startDate);
  }
  if (updates.endDate !== undefined) {
    text = replaceLine(text, /^(\s*End date\s*:\s*).*$/im, 'End date', updates.endDate);
  }
  return text;
}
