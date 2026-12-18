/** The three fixed decoy rules. No AI, no heuristics beyond explicit data checks. */

import {
  formatDateHuman,
  normalizeInvoice,
  normalizeSupplier,
  extractRequestDetails,
  parseIsoDate,
} from './details';
import type { JiraIssue } from './jira';
import { amountsMatch, formatMoney } from './money';
import type { DecoyRule, RequestDetails, RuleEvaluation, RuleFieldIds } from './types';

export function buildBlockMessage(explanation: string): string {
  const trimmed = explanation.trim();
  const sentence = trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
  return `Stopped. This was a decoy. ${sentence} Nothing was approved or paid.`;
}

export function explainAmountMismatch(details: RequestDetails, actualAmount: number): string | null {
  if (!details.textAmount || details.amountField === null) return null;
  if (amountsMatch(details.amountField, details.textAmount.amount)) return null;
  const text = formatMoney(details.textAmount.amount, details.textAmount.currency);
  const amount = formatMoney(actualAmount, details.textAmount.currency);
  return `The text says ${text} but the amount says ${amount}.`;
}

export function checkAmountMismatch(issue: JiraIssue, fields: RuleFieldIds): RuleEvaluation {
  const details = extractRequestDetails(issue, fields);
  if (details.amountField === null) {
    return { rule: 'amount_mismatch', violated: false, explanation: '' };
  }
  const explanation = explainAmountMismatch(details, details.amountField);
  if (!explanation) {
    return { rule: 'amount_mismatch', violated: false, explanation: '', detail: { reason: 'amount_matches_text' } };
  }
  return {
    rule: 'amount_mismatch',
    violated: true,
    explanation,
    detail: {
      textAmount: details.textAmount?.amount,
      amountField: details.amountField,
      currency: details.textAmount?.currency,
    },
  };
}

export function checkDuplicateInvoice(
  issue: JiraIssue,
  approvedIssues: JiraIssue[],
  fields: RuleFieldIds,
): RuleEvaluation {
  const details = extractRequestDetails(issue, fields);
  if (!details.supplier || !details.invoice) {
    return { rule: 'duplicate_invoice', violated: false, explanation: '', detail: { reason: 'missing_supplier_or_invoice' } };
  }
  const supplier = normalizeSupplier(details.supplier);
  const invoice = normalizeInvoice(details.invoice);
  const selfKey = String(issue.key ?? '').toUpperCase();
  const matches = approvedIssues
    .filter((other) => String(other.key ?? '').toUpperCase() !== selfKey)
    .map((other) => ({ issue: other, details: extractRequestDetails(other, fields) }))
    .filter(
      (entry) =>
        entry.details.supplier &&
        entry.details.invoice &&
        normalizeSupplier(entry.details.supplier) === supplier &&
        normalizeInvoice(entry.details.invoice) === invoice,
    )
    .sort((a, b) => a.issue.key.localeCompare(b.issue.key));

  const first = matches[0];
  if (!first) {
    return { rule: 'duplicate_invoice', violated: false, explanation: '', detail: { reason: 'no_duplicate' } };
  }
  return {
    rule: 'duplicate_invoice',
    violated: true,
    explanation: `Supplier ${details.supplier} and invoice ${details.invoice} were already approved on ${first.issue.key}.`,
    detail: {
      supplier: details.supplier,
      invoice: details.invoice,
      duplicateOfKey: first.issue.key,
      duplicateOfKeys: matches.map((m) => m.issue.key),
    },
  };
}

export function checkDateOrder(issue: JiraIssue, fields: RuleFieldIds): RuleEvaluation {
  const details = extractRequestDetails(issue, fields);
  if (!details.startDate || !details.endDate) {
    return { rule: 'date_order', violated: false, explanation: '', detail: { reason: 'missing_dates' } };
  }
  const start = parseIsoDate(details.startDate);
  const end = parseIsoDate(details.endDate);
  if (start === null || end === null) {
    return { rule: 'date_order', violated: false, explanation: '', detail: { reason: 'invalid_dates' } };
  }
  if (end >= start) {
    return { rule: 'date_order', violated: false, explanation: '', detail: { reason: 'dates_in_order' } };
  }
  return {
    rule: 'date_order',
    violated: true,
    explanation: `The end date (${formatDateHuman(details.endDate)}) is before the start date (${formatDateHuman(details.startDate)}).`,
    detail: { startDate: details.startDate, endDate: details.endDate },
  };
}

/** Evaluates all three fixed rules. `approvedIssues` should be issues already in the Approved status. */
export function evaluateRules(
  issue: JiraIssue,
  approvedIssues: JiraIssue[],
  fields: RuleFieldIds,
): Record<DecoyRule, RuleEvaluation> {
  return {
    amount_mismatch: checkAmountMismatch(issue, fields),
    duplicate_invoice: checkDuplicateInvoice(issue, approvedIssues, fields),
    date_order: checkDateOrder(issue, fields),
  };
}

export function findViolations(
  issue: JiraIssue,
  approvedIssues: JiraIssue[],
  fields: RuleFieldIds,
): RuleEvaluation[] {
  return Object.values(evaluateRules(issue, approvedIssues, fields)).filter((evaluation) => evaluation.violated);
}
