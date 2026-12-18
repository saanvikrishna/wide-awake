/** Workflow helpers, config hashing and readiness checks. */

import type { JiraStatus, JiraTransition } from './jira';
import type { SetupConfig, WiringResult } from './types';

export function normalizeName(value: string): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function findTransitionByName(transitions: JiraTransition[], name: string): JiraTransition | undefined {
  const wanted = normalizeName(name);
  if (!wanted) return undefined;
  return transitions.find((transition) => normalizeName(transition.name) === wanted);
}

/**
 * Finds a transition that moves an Approved issue back to an active state.
 * Prefers the configured name, then common "Reopen" variants.
 */
export function findReopenTransition(
  transitions: JiraTransition[],
  configuredName: string,
): JiraTransition | undefined {
  const exact = findTransitionByName(transitions, configuredName);
  if (exact) return exact;
  const candidates = transitions.filter((transition) => {
    const name = normalizeName(transition.name);
    return name === 'reopen' || name === 're-open' || name === 'reopen issue' || name === 'return to open' || name === 'back to open';
  });
  return candidates.find((t) => normalizeName(t.to.name) === 'open') ?? candidates[0];
}

export function statusNameMatches(statusName: string | undefined | null, wanted: string | undefined | null): boolean {
  if (!statusName || !wanted) return false;
  return normalizeName(statusName) === normalizeName(wanted);
}

export function statusMatches(status: Pick<JiraStatus, 'name' | 'id'> | undefined | null, wanted: string | undefined | null): boolean {
  if (!status || !wanted) return false;
  const w = String(wanted).trim();
  return normalizeName(status.name) === normalizeName(w) || String(status.id) === w;
}

export interface CriticalConfig {
  projectId: string;
  approveTransitionName: string;
  rejectTransitionName: string;
  amountFieldId: string;
  supplierFieldId: string;
  invoiceFieldId: string;
  startDateFieldId: string;
  endDateFieldId: string;
}

export function criticalConfig(setup: {
  projectId?: string;
  approveTransitionName?: string;
  rejectTransitionName?: string;
  amountFieldId?: string;
  supplierFieldId?: string;
  invoiceFieldId?: string;
  startDateFieldId?: string;
  endDateFieldId?: string;
}): CriticalConfig {
  return {
    projectId: String(setup.projectId ?? '').trim(),
    approveTransitionName: normalizeName(String(setup.approveTransitionName ?? '')),
    rejectTransitionName: normalizeName(String(setup.rejectTransitionName ?? '')),
    amountFieldId: String(setup.amountFieldId ?? '').trim(),
    supplierFieldId: String(setup.supplierFieldId ?? '').trim(),
    invoiceFieldId: String(setup.invoiceFieldId ?? '').trim(),
    startDateFieldId: String(setup.startDateFieldId ?? '').trim(),
    endDateFieldId: String(setup.endDateFieldId ?? '').trim(),
  };
}

/** Stable 64-bit-ish FNV-1a hash (two 32-bit lanes, hex string). */
export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function configHash(setup: Parameters<typeof criticalConfig>[0]): string {
  return hashString(JSON.stringify(criticalConfig(setup)));
}

export function isWiringCurrent(setup: SetupConfig | null | undefined): boolean {
  if (!setup?.wiring) return false;
  return setup.wiring.ok === true && setup.wiring.configHash === configHash(setup);
}

/** Decoys may only be created when the team was told AND the block was proven on the current config. */
export function isSetupReady(setup: SetupConfig | null | undefined): boolean {
  if (!setup) return false;
  return Boolean(setup.teamNoticeConfirmedAt) && isWiringCurrent(setup);
}

export function wiringSucceeded(setup: SetupConfig): WiringResult | undefined {
  return isWiringCurrent(setup) ? setup.wiring : undefined;
}
