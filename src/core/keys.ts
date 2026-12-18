/**
 * KVS key scheme.
 *
 * Forge KVS keys allow: letters, digits, colon, dot, underscore, hyphen, hash and spaces.
 * Account IDs are hex-encoded (UTF-8) so they can never contain a colon that would make
 * one approver's prefix match another approver's keys.
 */

export function normalizeProjectKey(projectKey: string): string {
  return String(projectKey ?? '').trim().toUpperCase();
}

export function normalizeIssueKey(issueKey: string): string {
  return String(issueKey ?? '').trim().toUpperCase();
}

export function projectKeyFromIssueKey(issueKey: string): string | null {
  const key = normalizeIssueKey(issueKey);
  const match = /^([A-Z][A-Z0-9_]*)-(\d+)$/.exec(key);
  return match ? (match[1] ?? null) : null;
}

export function isIssueKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]*-\d+$/.test(normalizeIssueKey(value));
}

/** UTF-8 hex encoding. Safe for KVS keys and injective for all strings. */
export function encodeKeyPart(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out || '00';
}

export function decodeKeyPart(hex: string): string {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) return '';
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}

export const KEY = {
  setupPrefix: (): string => 'v1:setup:',
  setup: (projectKey: string): string => `v1:setup:${normalizeProjectKey(projectKey)}`,
  decoyPrefix: (projectKey: string): string => `v1:decoy:${normalizeProjectKey(projectKey)}:`,
  decoy: (projectKey: string, issueKey: string): string =>
    `v1:decoy:${normalizeProjectKey(projectKey)}:${normalizeIssueKey(issueKey)}`,
  claim: (projectKey: string, issueKey: string): string =>
    `v1:claim:${normalizeProjectKey(projectKey)}:${normalizeIssueKey(issueKey)}`,
  teamEventPrefix: (projectKey: string): string => `v1:evt:${normalizeProjectKey(projectKey)}:`,
  teamEvent: (projectKey: string, issueKey: string): string =>
    `v1:evt:${normalizeProjectKey(projectKey)}:${normalizeIssueKey(issueKey)}`,
  myEventPrefix: (projectKey: string, accountId: string): string =>
    `v1:my:${normalizeProjectKey(projectKey)}:${encodeKeyPart(accountId)}:`,
  myEvent: (projectKey: string, accountId: string, issueKey: string): string =>
    `v1:my:${normalizeProjectKey(projectKey)}:${encodeKeyPart(accountId)}:${normalizeIssueKey(issueKey)}`,
  alertPrefix: (projectKey: string): string => `v1:alert:${normalizeProjectKey(projectKey)}:`,
  alert: (projectKey: string, dedupeKey: string): string =>
    `v1:alert:${normalizeProjectKey(projectKey)}:${dedupeKey}`,
  lease: (projectKey: string): string => `v1:lease:${normalizeProjectKey(projectKey)}`,
  practiceLock: (projectKey: string, accountId: string): string =>
    `v1:practice-lock:${normalizeProjectKey(projectKey)}:${encodeKeyPart(accountId)}`,
  /** Each person's own practice queue: which practice requests belong to them. */
  practiceBatch: (projectKey: string, accountId: string): string =>
    `v1:practice-batch:${normalizeProjectKey(projectKey)}:${encodeKeyPart(accountId)}`,
  practiceBatchPrefix: (projectKey: string): string => `v1:practice-batch:${normalizeProjectKey(projectKey)}:`,
  revealLock: (projectKey: string, issueKey: string): string =>
    `v1:lock:${normalizeProjectKey(projectKey)}:${normalizeIssueKey(issueKey)}`,
  workerStatus: (projectKey: string): string => `v1:worker:${normalizeProjectKey(projectKey)}`,
};
