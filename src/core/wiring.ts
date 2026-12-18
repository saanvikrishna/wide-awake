/**
 * "Test the block" wiring check.
 *
 * Creates a temporary probe issue labelled wide-awake-probe, stores a probe decoy record
 * (so the real workflow validator is exercised), finds the configured Approve and Reject
 * transitions, tries to approve the probe and expects Jira to refuse with our message.
 * The probe issue and probe record are then deleted.
 */

import { plainToAdf } from './adf';
import { buildBlockMessage } from './decoy-rules';
import { errorMessage, isDecoyBlockError } from './errors';
import type { JiraGateway, JiraIssue, JiraTransition } from './jira';
import { KEY } from './keys';
import type { Clock, IdGenerator, KvStore, Logger } from './store';
import { isoNow } from './store';
import {
  DECOY_VERSION,
  emptySideEffects,
  PROBE_LABEL,
  WIRING_VERSION,
  type DecoyRecord,
  type SetupConfig,
  type StatusRef,
  type TransitionRef,
  type WiringResult,
  type WiringStep,
  type WorkflowSnapshot,
} from './types';
import { configHash, findTransitionByName } from './workflow';

export interface WiringDeps {
  store: KvStore;
  jira: JiraGateway;
  clock: Clock;
  ids: IdGenerator;
  logger?: Logger;
}

export interface WiringOutcome {
  result: WiringResult;
  setup: SetupConfig;
}

const PROBE_SUMMARY = '[Wide Awake wiring check] Temporary test issue - safe to ignore';
const PROBE_TEXT_AMOUNT = '£1,680';
const PROBE_FIELD_AMOUNT = 16800;
const PROBE_EXPLANATION = `The text says ${PROBE_TEXT_AMOUNT} but the amount says £16,800.`;
const PROBE_BLOCK_MESSAGE = buildBlockMessage(PROBE_EXPLANATION);
const PROBE_DESCRIPTION = [
  'This is a temporary Wide Awake wiring check. It is deleted automatically as soon as the check finishes.',
  '',
  `If the workflow validator is wired correctly, approving this probe is refused with: "${PROBE_BLOCK_MESSAGE}"`,
  '',
  `For the check the text says ${PROBE_TEXT_AMOUNT}.`,
].join('\n');

function statusRef(transition: JiraTransition | undefined): StatusRef | undefined {
  if (!transition) return undefined;
  return {
    id: transition.to.id,
    name: transition.to.name,
    ...(transition.to.statusCategory?.key ? { categoryKey: transition.to.statusCategory.key } : {}),
  };
}

function transitionRef(transition: JiraTransition): TransitionRef {
  return {
    id: transition.id,
    name: transition.name,
    toStatus: {
      id: transition.to.id,
      name: transition.to.name,
      ...(transition.to.statusCategory?.key ? { categoryKey: transition.to.statusCategory.key } : {}),
    },
  };
}

function step(id: string, label: string, ok: boolean, detail: string): WiringStep {
  return { id, label, ok, detail };
}

export async function performWiringCheck(
  deps: WiringDeps,
  setupInput: SetupConfig,
  actorAccountId: string,
): Promise<WiringOutcome> {
  const { store, jira, clock, logger } = deps;
  const setup = setupInput;
  const projectKey = setup.projectKey;
  const hash = configHash(setup);
  const steps: WiringStep[] = [];
  let probeKey: string | undefined;
  let cleanupWarning: string | undefined;
  let openStatus: StatusRef | undefined;
  let approve: JiraTransition | undefined;
  let reject: JiraTransition | undefined;
  let errorText: string | undefined;

  try {
    // 1. Create the probe issue.
    let probe: JiraIssue | undefined;
    try {
      const created = await jira.createIssue({
        project: { key: setup.projectKey },
        summary: PROBE_SUMMARY,
        description: plainToAdf(PROBE_DESCRIPTION),
        labels: [PROBE_LABEL],
        [setup.amountFieldId]: PROBE_FIELD_AMOUNT,
      });
      probeKey = created.key;
      probe = created.fields?.status ? created : (await jira.getIssue(created.key)) ?? created;
      steps.push(
        step(
          'create',
          'Create a temporary probe request',
          true,
          `Created ${probeKey}. It is deleted at the end of this check.`,
        ),
      );
    } catch (error) {
      errorText = `Could not create the probe issue: ${errorMessage(error)}`;
      steps.push(step('create', 'Create a temporary probe request', false, errorText));
      return await finish(deps, setup, actorAccountId, hash, steps, false, probeKey, undefined, undefined, undefined, errorText);
    }

    if (!probeKey) {
      errorText = 'Jira did not return an issue key for the probe.';
      steps.push(step('create', 'Create a temporary probe request', false, errorText));
      return await finish(deps, setup, actorAccountId, hash, steps, false, probeKey, undefined, undefined, undefined, errorText);
    }

    if (probe.fields?.status?.name) {
      openStatus = {
        id: probe.fields.status.id,
        name: probe.fields.status.name,
        ...(probe.fields.status.statusCategory?.key ? { categoryKey: probe.fields.status.statusCategory.key } : {}),
      };
    }

    // 2. Find the configured transitions on the probe.
    let transitions: JiraTransition[] = [];
    try {
      transitions = await jira.getTransitions(probeKey);
    } catch (error) {
      errorText = `Could not read workflow transitions: ${errorMessage(error)}`;
      steps.push(step('transitions', 'Read available workflow steps', false, errorText));
    }

    if (transitions.length > 0) {
      approve = findTransitionByName(transitions, setup.approveTransitionName);
      reject = findTransitionByName(transitions, setup.rejectTransitionName);
      steps.push(
        step(
          'approve-transition',
          `Approve step "${setup.approveTransitionName}" exists`,
          Boolean(approve),
          approve
            ? `Found "${approve.name}" moving to "${approve.to.name}".`
            : `No transition named "${setup.approveTransitionName}" is available from the new request's status. Available: ${transitions.map((t) => t.name).join(', ') || 'none'}.`,
        ),
      );
      steps.push(
        step(
          'reject-transition',
          `Reject step "${setup.rejectTransitionName}" exists`,
          Boolean(reject),
          reject
            ? `Found "${reject.name}" moving to "${reject.to.name}".`
            : `No transition named "${setup.rejectTransitionName}" is available from the new request's status. Available: ${transitions.map((t) => t.name).join(', ') || 'none'}.`,
        ),
      );
    } else if (!errorText) {
      errorText = 'No workflow transitions were returned for the probe.';
      steps.push(step('transitions', 'Read available workflow steps', false, errorText));
    }

    // 3. Store the probe decoy record so the real validator can recognise it.
    const workflow: WorkflowSnapshot = {
      ...(openStatus?.name ? { openStatusName: openStatus.name } : {}),
      approveStatusName: approve?.to?.name ?? '',
      rejectStatusName: reject?.to?.name ?? '',
      approveTransitionName: setup.approveTransitionName,
      rejectTransitionName: setup.rejectTransitionName,
      reopenTransitionName: setup.reopenTransitionName,
    };
    const now = isoNow(clock);
    const probeRecord: DecoyRecord = {
      version: DECOY_VERSION,
      issueKey: probeKey,
      issueId: probe.id,
      projectKey,
      createdAt: now,
      createdBy: 'wiring',
      isProbe: true,
      practice: false,
      rule: 'amount_mismatch',
      explanation: PROBE_EXPLANATION,
      blockMessage: PROBE_BLOCK_MESSAGE,
      workflow,
      status: 'pending',
      sideEffects: emptySideEffects(),
    };

    let recordSaved = false;
    try {
      await store.set(KEY.decoy(projectKey, probeKey), probeRecord);
      recordSaved = true;
      steps.push(step('probe-record', 'Stage the probe for the validator', true, 'Probe record stored in Forge storage.'));
    } catch (error) {
      errorText = `Could not store the probe record: ${errorMessage(error)}`;
      steps.push(step('probe-record', 'Stage the probe for the validator', false, errorText));
    }

    // 4. Try to approve. The only acceptable result is Jira refusing with Wide Awake's message.
    let blocked = false;
    if (!recordSaved) {
      steps.push(step('block', 'Approve is blocked by Wide Awake', false, 'Skipped because the probe could not be staged.'));
    } else if (!approve) {
      steps.push(step('block', 'Approve is blocked by Wide Awake', false, 'Skipped because the Approve step was not found.'));
    } else {
      try {
        await jira.transitionIssue(probeKey, approve.id, { actorAccountId });
        steps.push(
          step(
            'block',
            'Approve is blocked by Wide Awake',
            false,
            `The Approve transition succeeded instead of being refused. Add the "Wide Awake decoy check" validator to the "${approve.name}" transition in the workflow editor, publish the workflow, then run this check again.`,
          ),
        );
      } catch (error) {
        const message = errorMessage(error);
        const matched = isDecoyBlockError(error) && /16,800/.test(message);
        if (matched) {
          blocked = true;
          steps.push(
            step(
              'block',
              'Approve is blocked by Wide Awake',
              true,
              `Jira refused the Approve step with: "${message}"`,
            ),
          );
        } else {
          steps.push(
            step(
              'block',
              'Approve is blocked by Wide Awake',
              false,
              `The Approve transition failed, but not with Wide Awake's decoy message: ${message}`,
            ),
          );
        }
      }
    }

    const requiredOk = Boolean(recordSaved && approve && reject && blocked);
    return await finish(
      deps,
      setup,
      actorAccountId,
      hash,
      steps,
      requiredOk,
      probeKey,
      openStatus,
      approve,
      reject,
      requiredOk ? undefined : errorText ?? 'One or more checks failed. See the steps above.',
    );
  } catch (error) {
    logger?.error('Wiring check failed unexpectedly', { projectKey, error: errorMessage(error) });
    errorText = `Wiring check failed unexpectedly: ${errorMessage(error)}`;
    steps.push(step('unexpected', 'Wiring check completed', false, errorText));
    return await finish(deps, setup, actorAccountId, hash, steps, false, probeKey, openStatus, approve, reject, errorText);
  } finally {
    // The finally block in finish() does cleanup; this guard covers exceptions during finish itself.
    void cleanupWarning;
  }
}

async function finish(
  deps: WiringDeps,
  setup: SetupConfig,
  actorAccountId: string,
  hash: string,
  stepsInput: WiringStep[],
  requiredOk: boolean,
  probeKey: string | undefined,
  openStatus: StatusRef | undefined,
  approve: JiraTransition | undefined,
  reject: JiraTransition | undefined,
  errorText: string | undefined,
): Promise<WiringOutcome> {
  const { store, jira, clock, logger } = deps;
  const steps = [...stepsInput];
  const warnings: string[] = [];

  if (probeKey) {
    try {
      await jira.deleteIssue(probeKey);
      steps.push(step('cleanup-issue', 'Delete the probe issue', true, `Deleted ${probeKey}.`));
    } catch (error) {
      const warning = `Could not delete the probe issue ${probeKey}: ${errorMessage(error)}`;
      warnings.push(warning);
      steps.push(step('cleanup-issue', 'Delete the probe issue', false, warning));
    }
    try {
      await store.delete(KEY.decoy(setup.projectKey, probeKey));
      steps.push(step('cleanup-record', 'Delete the hidden probe record', true, 'Probe record removed.'));
    } catch (error) {
      const warning = `Could not delete the probe record for ${probeKey}: ${errorMessage(error)}`;
      warnings.push(warning);
      steps.push(step('cleanup-record', 'Delete the hidden probe record', false, warning));
    }
  }

  const cleanupWarning = warnings.length > 0 ? warnings.join(' ') : undefined;
  const result: WiringResult = {
    version: WIRING_VERSION,
    ok: requiredOk,
    checkedAt: isoNow(clock),
    checkedBy: actorAccountId,
    configHash: hash,
    ...(probeKey ? { probeIssueKey: probeKey } : {}),
    ...(openStatus ? { openStatus } : {}),
    ...(approve ? { approve: transitionRef(approve) } : {}),
    ...(reject ? { reject: transitionRef(reject) } : {}),
    steps,
    ...(errorText ? { error: errorText } : {}),
    ...(cleanupWarning ? { cleanupWarning } : {}),
  };

  const updatedSetup: SetupConfig = { ...setup, wiring: result };
  try {
    await store.set(KEY.setup(setup.projectKey), updatedSetup);
  } catch (error) {
    logger?.error('Could not save wiring result', { projectKey: setup.projectKey, error: errorMessage(error) });
    result.ok = false;
    result.error = `The check ran but its result could not be saved: ${errorMessage(error)}`;
    return { result, setup };
  }
  return { result, setup: updatedSetup };
}
