/**
 * Pure decoy mutation planner.
 *
 * Takes an approved issue and changes exactly one thing so that one of the three fixed
 * rules is broken. No AI, no randomness beyond the caller's rule rotation.
 */

import {
  checkAmountMismatch,
  checkDateOrder,
  checkDuplicateInvoice,
} from './decoy-rules';
import {
  addDaysIso,
  extractRequestDetails,
  parseIsoDate,
  updateDetailLines,
} from './details';
import type { JiraIssue } from './jira';
import { roundMoney } from './money';
import {
  RULE_ORDER,
  type DecoyRule,
  type RequestDetails,
  type RuleEvaluation,
  type RuleFieldIds,
} from './types';
import { buildBlockMessage } from './decoy-rules';

export interface DecoyMutation {
  rule: DecoyRule;
  sourceIssueKey: string;
  explanation: string;
  blockMessage: string;
  duplicateOfKey?: string;
  /** Custom field values to set on the copy. */
  fieldPatch: Record<string, unknown>;
  /** Present only when the description text must change (duplicate invoice / date order). */
  descriptionText?: string;
}

interface Candidate {
  rule: DecoyRule;
  fieldPatch: Record<string, unknown>;
  descriptionText?: string;
  syntheticFields: Record<string, unknown>;
}

function syntheticIssue(source: JiraIssue, candidate: Candidate): JiraIssue {
  const fields: Record<string, unknown> = { ...source.fields, ...candidate.fieldPatch };
  if (candidate.descriptionText !== undefined) fields.description = candidate.descriptionText;
  return { id: source.id, key: 'NEW-DECOY-0', fields };
}

function hasLabelLine(text: string, kind: 'supplier' | 'invoice' | 'start' | 'end'): boolean {
  if (kind === 'supplier') return /^\s*Supplier\s*:/im.test(text);
  if (kind === 'invoice') return /^\s*Invoice(?:\s*(?:number|no\.?|#))?\s*:/im.test(text) || /\bInvoice(?:\s*(?:number|no\.?|#))?\s+[A-Z]{1,12}-[A-Z0-9]{1,24}\b/i.test(text);
  if (kind === 'start') return /^\s*Start date\s*:/im.test(text) || /\b\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+(?:to|until|through|-)\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\b/.test(text);
  return /^\s*End date\s*:/im.test(text) || /\b\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+(?:to|until|through|-)\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\b/.test(text);
}

function planAmount(source: JiraIssue, details: RequestDetails, fields: RuleFieldIds): Candidate | null {
  if (!details.textAmount) return null;
  if (!(details.textAmount.amount > 0)) return null;
  const newAmount = roundMoney(details.textAmount.amount * 10);
  if (!Number.isFinite(newAmount) || newAmount > 1_000_000_000_000) return null;
  const fieldPatch: Record<string, unknown> = { [fields.amountFieldId]: newAmount };
  const candidate: Candidate = {
    rule: 'amount_mismatch',
    fieldPatch,
    syntheticFields: { [fields.amountFieldId]: newAmount },
  };
  const evaluation = checkAmountMismatch(syntheticIssue(source, candidate), fields);
  return evaluation.violated ? candidate : null;
}

function planDuplicate(
  source: JiraIssue,
  details: RequestDetails,
  approvedIssues: JiraIssue[],
  fields: RuleFieldIds,
): Candidate | null {
  if (!details.supplier || !details.invoice) return null;
  const selfKey = String(source.key).toUpperCase();
  const sourcePair = `${details.supplier.toLowerCase()}::${details.invoice.toUpperCase()}`;

  const candidates = approvedIssues
    .filter((other) => String(other.key).toUpperCase() !== selfKey)
    .map((other) => ({ other, otherDetails: extractRequestDetails(other, fields) }))
    .filter((entry) => entry.otherDetails.supplier && entry.otherDetails.invoice)
    .sort((a, b) => a.other.key.localeCompare(b.other.key));

  for (const { other, otherDetails } of candidates) {
    const newSupplier = otherDetails.supplier ?? '';
    const newInvoice = otherDetails.invoice ?? '';
    if (!newSupplier || !newInvoice) continue;
    const newPair = `${newSupplier.toLowerCase()}::${newInvoice.toUpperCase()}`;
    if (newPair === sourcePair) continue; // must change something

    const fieldPatch: Record<string, unknown> = {};
    if (fields.supplierFieldId) fieldPatch[fields.supplierFieldId] = newSupplier;
    if (fields.invoiceFieldId) fieldPatch[fields.invoiceFieldId] = newInvoice;

    const fieldsCarryBoth = Boolean(fields.supplierFieldId && fields.invoiceFieldId);
    const desc = details.descriptionText;
    const descRelevant =
      !fieldsCarryBoth ||
      hasLabelLine(desc, 'supplier') ||
      hasLabelLine(desc, 'invoice') ||
      /Invoice(?:\s*(?:number|no\.?|#))?\s+[A-Z]{1,12}-[A-Z0-9]{1,24}\b/i.test(desc);
    let descriptionText: string | undefined;
    if (descRelevant && (hasLabelLine(desc, 'supplier') || hasLabelLine(desc, 'invoice') || !fieldsCarryBoth)) {
      const updated = updateDetailLines(desc, { supplier: newSupplier, invoice: newInvoice });
      if (updated !== desc) descriptionText = updated;
    }

    const candidate: Candidate = {
      rule: 'duplicate_invoice',
      fieldPatch,
      ...(descriptionText !== undefined ? { descriptionText } : {}),
      syntheticFields: { ...fieldPatch },
    };
    // Make sure the mutated issue really duplicates an already approved request.
    const evaluation = checkDuplicateInvoice(syntheticIssue(source, candidate), approvedIssues, fields);
    if (
      evaluation.violated &&
      evaluation.detail &&
      String(evaluation.detail.duplicateOfKey ?? '') !== selfKey
    ) {
      return candidate;
    }
  }
  return null;
}

function planDate(
  source: JiraIssue,
  details: RequestDetails,
  fields: RuleFieldIds,
): Candidate | null {
  if (!details.startDate || !details.endDate) return null;
  const startMs = parseIsoDate(details.startDate);
  const endMs = parseIsoDate(details.endDate);
  if (startMs === null || endMs === null) return null;
  if (endMs < startMs) return null; // an approved source should not already break this rule

  let newStart: string;
  let newEnd: string;
  if (endMs > startMs) {
    // Swap the dates: end is now before start.
    newStart = details.endDate;
    newEnd = details.startDate;
  } else {
    // Same day: move the end date one day earlier.
    newStart = details.startDate;
    const previous = addDaysIso(details.startDate, -1);
    if (!previous) return null;
    newEnd = previous;
  }
  if (newStart === details.startDate && newEnd === details.endDate) return null;

  const fieldPatch: Record<string, unknown> = {};
  if (fields.startDateFieldId) fieldPatch[fields.startDateFieldId] = newStart;
  if (fields.endDateFieldId) fieldPatch[fields.endDateFieldId] = newEnd;

  const fieldsCarryBoth = Boolean(fields.startDateFieldId && fields.endDateFieldId);
  const desc = details.descriptionText;
  const descRelevant = !fieldsCarryBoth || hasLabelLine(desc, 'start') || hasLabelLine(desc, 'end');
  let descriptionText: string | undefined;
  if (descRelevant) {
    const updated = updateDetailLines(desc, { startDate: newStart, endDate: newEnd });
    if (updated !== desc) descriptionText = updated;
  }

  const candidate: Candidate = {
    rule: 'date_order',
    fieldPatch,
    ...(descriptionText !== undefined ? { descriptionText } : {}),
    syntheticFields: { ...fieldPatch },
  };
  const evaluation = checkDateOrder(syntheticIssue(source, candidate), fields);
  return evaluation.violated ? candidate : null;
}

/** Rotates rule preference so decoys don't all use the same rule. */
export function orderedRules(preferredRuleOffset: number): DecoyRule[] {
  const size = RULE_ORDER.length;
  const offset = ((Math.trunc(preferredRuleOffset) % size) + size) % size;
  return [...RULE_ORDER.slice(offset), ...RULE_ORDER.slice(0, offset)];
}

/**
 * Plans one mutation for `source`. `approvedIssues` should include source and the other
 * approved requests that a duplicate-invoice decoy could copy.
 */
export function planDecoyMutation(
  source: JiraIssue,
  approvedIssues: JiraIssue[],
  fields: RuleFieldIds,
  preferredRuleOffset = 0,
): DecoyMutation | null {
  const details = extractRequestDetails(source, fields);
  for (const rule of orderedRules(preferredRuleOffset)) {
    let candidate: Candidate | null = null;
    let evaluation: RuleEvaluation | null = null;

    if (rule === 'amount_mismatch') {
      candidate = planAmount(source, details, fields);
      if (candidate) evaluation = checkAmountMismatch(syntheticIssue(source, candidate), fields);
    } else if (rule === 'duplicate_invoice') {
      candidate = planDuplicate(source, details, approvedIssues, fields);
      if (candidate) evaluation = checkDuplicateInvoice(syntheticIssue(source, candidate), approvedIssues, fields);
    } else {
      candidate = planDate(source, details, fields);
      if (candidate) evaluation = checkDateOrder(syntheticIssue(source, candidate), fields);
    }

    if (!candidate || !evaluation || !evaluation.violated) continue;
    return {
      rule: rule,
      sourceIssueKey: source.key,
      explanation: evaluation.explanation,
      blockMessage: buildBlockMessage(evaluation.explanation),
      ...(candidate.rule === 'duplicate_invoice' && evaluation.detail?.duplicateOfKey
        ? { duplicateOfKey: String(evaluation.detail.duplicateOfKey) }
        : {}),
      fieldPatch: candidate.fieldPatch,
      ...(candidate.descriptionText !== undefined ? { descriptionText: candidate.descriptionText } : {}),
    };
  }
  return null;
}
