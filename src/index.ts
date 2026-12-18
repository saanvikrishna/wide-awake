/** Forge runtime entry points referenced by manifest.yml. */

export { onIssueUpdatedHandler as onIssueUpdated, validatorHandler as validator, workerHandler as worker } from './forge/handlers';
export { resolverHandler as resolver } from './forge/resolver';
