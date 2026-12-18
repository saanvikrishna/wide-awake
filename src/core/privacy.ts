/**
 * Personal data reporting.
 *
 * Wide Awake stores Atlassian account IDs (who configured a project, who approved or rejected
 * a decoy). Atlassian requires apps that store account IDs to report them regularly and to
 * erase the data of accounts that have been closed. This module finds every stored account ID,
 * reports them in batches, and erases closed accounts.
 */

import { decodeKeyPart, encodeKeyPart, KEY } from './keys';
import type { Clock, KvStore, Logger } from './store';
import { isoNow } from './store';

/** Atlassian's limit per report call. */
export const REPORT_BATCH_LIMIT = 90;

/** Replaces the account ID of a closed account everywhere it was stored. */
export const CLOSED_ACCOUNT = 'closed-account';

export interface ReportedAccount {
  accountId: string;
  updatedAt: string;
}

export interface AccountStatus {
  accountId: string;
  status: 'updated' | 'closed';
}

export type ReportFn = (accounts: ReportedAccount[]) => Promise<AccountStatus[]>;

export interface PrivacyDeps {
  store: KvStore;
  clock: Clock;
  report: ReportFn;
  logger?: Logger;
}

export interface PrivacyRunResult {
  reported: number;
  batches: number;
  closed: string[];
  erasedEntries: number;
  errors: string[];
}

/** Every key prefix that can hold an account ID. */
const SCANNED_PREFIXES = ['v1:setup:', 'v1:decoy:', 'v1:claim:', 'v1:evt:', 'v1:my:', 'v1:alert:'];

/** Atlassian account IDs: 24 hex characters, or a numeric prefix with a UUID. */
const ACCOUNT_ID = /^(?:[0-9a-f]{24}|\d{1,10}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Record fields that hold an account ID. */
const ACCOUNT_FIELDS = new Set([
  'actorAccountId',
  'accountId',
  'intakeAccountId',
  'configuredBy',
  'teamNoticeConfirmedBy',
  'checkedBy',
  'createdBy',
]);

const TIME_FIELDS = ['at', 'revealedAt', 'updatedAt', 'checkedAt', 'configuredAt', 'createdAt'];

export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

function recordTime(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const field of TIME_FIELDS) {
    const time = record[field];
    if (typeof time === 'string' && !Number.isNaN(Date.parse(time))) return new Date(time).toISOString();
  }
  return undefined;
}

/** Collects account IDs from a stored value, walking nested objects and arrays. */
function collectFromValue(value: unknown, found: Set<string>, depth = 0): void {
  if (depth > 6 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectFromValue(item, found, depth + 1);
    return;
  }
  for (const [field, inner] of Object.entries(value as Record<string, unknown>)) {
    if (ACCOUNT_FIELDS.has(field) && isAccountId(inner)) found.add(inner);
    else if (inner && typeof inner === 'object') collectFromValue(inner, found, depth + 1);
  }
}

/** The account ID encoded in a per-approver key, if this is one. */
function accountFromKey(key: string): string | undefined {
  if (!key.startsWith('v1:my:')) return undefined;
  const parts = key.split(':');
  // v1:my:<PROJECT>:<hex account>:<ISSUE>
  const decoded = parts.length >= 5 ? decodeKeyPart(parts[3] ?? '') : '';
  return isAccountId(decoded) ? decoded : undefined;
}

interface ScannedEntry {
  key: string;
  value: unknown;
}

async function scan(store: KvStore): Promise<ScannedEntry[]> {
  const entries: ScannedEntry[] = [];
  for (const prefix of SCANNED_PREFIXES) {
    const listed = await store.list<unknown>(prefix);
    for (const entry of listed) entries.push({ key: entry.key, value: entry.value });
  }
  return entries;
}

/** Every stored account ID with the latest time it was written. */
export async function collectAccounts(store: KvStore, fallbackTime: string): Promise<ReportedAccount[]> {
  const latest = new Map<string, string>();
  for (const entry of await scan(store)) {
    const found = new Set<string>();
    collectFromValue(entry.value, found);
    const fromKey = accountFromKey(entry.key);
    if (fromKey) found.add(fromKey);
    if (found.size === 0) continue;
    const time = recordTime(entry.value) ?? fallbackTime;
    for (const accountId of found) {
      const previous = latest.get(accountId);
      if (!previous || previous < time) latest.set(accountId, time);
    }
  }
  return [...latest.entries()]
    .map(([accountId, updatedAt]) => ({ accountId, updatedAt }))
    .sort((a, b) => a.accountId.localeCompare(b.accountId));
}

function redact(value: unknown, closed: Set<string>, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 6 || value === null || typeof value !== 'object') {
    if (typeof value === 'string' && closed.has(value)) return { value: CLOSED_ACCOUNT, changed: true };
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = redact(item, closed, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { value: next, changed };
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [field, inner] of Object.entries(value as Record<string, unknown>)) {
    const result = redact(inner, closed, depth + 1);
    changed ||= result.changed;
    next[field] = result.value;
  }
  return { value: next, changed };
}

/**
 * Erases closed accounts. A closed account's private results are deleted; elsewhere its account
 * ID is replaced, so team counts stay correct without identifying anyone.
 */
export async function eraseAccounts(store: KvStore, closedIds: string[]): Promise<number> {
  if (closedIds.length === 0) return 0;
  const closed = new Set(closedIds);
  const encoded = new Set(closedIds.map((id) => encodeKeyPart(id)));
  let erased = 0;
  for (const entry of await scan(store)) {
    if (entry.key.startsWith('v1:my:')) {
      const part = entry.key.split(':')[3] ?? '';
      if (encoded.has(part)) {
        await store.delete(entry.key);
        erased += 1;
        continue;
      }
    }
    const result = redact(entry.value, closed);
    if (result.changed) {
      await store.set(entry.key, result.value);
      erased += 1;
    }
  }
  return erased;
}

/** Reports every stored account ID and erases the ones Atlassian says are closed. Never throws. */
export async function runPersonalDataReport(deps: PrivacyDeps): Promise<PrivacyRunResult> {
  const result: PrivacyRunResult = { reported: 0, batches: 0, closed: [], erasedEntries: 0, errors: [] };
  let accounts: ReportedAccount[];
  try {
    accounts = await collectAccounts(deps.store, isoNow(deps.clock));
  } catch (error) {
    result.errors.push(`Could not read stored accounts: ${String(error)}`);
    return result;
  }

  const closed = new Set<string>();
  for (let start = 0; start < accounts.length; start += REPORT_BATCH_LIMIT) {
    const batch = accounts.slice(start, start + REPORT_BATCH_LIMIT);
    try {
      const statuses = await deps.report(batch);
      result.batches += 1;
      result.reported += batch.length;
      for (const status of statuses ?? []) {
        if (status?.status === 'closed' && isAccountId(status.accountId)) closed.add(status.accountId);
      }
    } catch (error) {
      result.errors.push(`Report batch ${result.batches + 1} failed: ${String(error)}`);
    }
  }

  result.closed = [...closed].sort();
  if (result.closed.length > 0) {
    try {
      result.erasedEntries = await eraseAccounts(deps.store, result.closed);
    } catch (error) {
      result.errors.push(`Could not erase closed accounts: ${String(error)}`);
    }
  }
  deps.logger?.info('Personal data report finished', {
    reported: result.reported,
    batches: result.batches,
    closed: result.closed.length,
    erasedEntries: result.erasedEntries,
    errors: result.errors.length,
  });
  return result;
}

export { KEY as PRIVACY_KEYS };
