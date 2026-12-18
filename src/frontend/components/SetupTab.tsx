import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  CreateFieldsData,
  ProjectPageData,
  SaveSetupResult,
  SettingsPageData,
  SetupOptionsData,
} from '@core/services';
import { buildNoticeText } from '@core/setup';
import type { AdminAlert } from '@core/types';
import type { WiringOutcome } from '@core/wiring';
import { errorText, invokeBackend } from '../api';
import { formatDateTime } from '../format';
import { AlertIcon, ArrowRightIcon, CheckIcon, CopyIcon, RefreshIcon, WrenchIcon, XIcon } from './icons';

interface SetupTabProps {
  page: ProjectPageData;
  settings: SettingsPageData | null;
  options: SetupOptionsData | null;
  adminError: string | null;
  isMock: boolean;
  onChanged: () => Promise<void>;
  onReloadAdmin: () => Promise<void>;
  onOpenQueue: () => void;
}

interface FormState {
  approveTransitionName: string;
  rejectTransitionName: string;
  reopenTransitionName: string;
  amountFieldId: string;
  supplierFieldId: string;
  invoiceFieldId: string;
  startDateFieldId: string;
  endDateFieldId: string;
  rateN: string;
  intakeAccountId: string;
  confirmTeamNotice: boolean;
}

function pickTransition(
  transitions: SetupOptionsData['transitions'],
  exact: RegExp,
  loose: RegExp,
  fallback: string,
): string {
  return (
    transitions.find((transition) => exact.test(transition.name.trim()))?.name ??
    transitions.find((transition) => loose.test(transition.name.trim()))?.name ??
    fallback
  );
}

function buildInitialForm(options: SetupOptionsData | null, settings: SettingsPageData | null): FormState {
  const setup = settings?.setup ?? options?.existingSetup ?? null;
  const transitions = options?.transitions ?? [];
  const suggestions = options?.suggestions;
  if (setup) {
    return {
      approveTransitionName: setup.approveTransitionName,
      rejectTransitionName: setup.rejectTransitionName,
      reopenTransitionName: setup.reopenTransitionName,
      amountFieldId: setup.amountFieldId,
      supplierFieldId: setup.supplierFieldId ?? '',
      invoiceFieldId: setup.invoiceFieldId ?? '',
      startDateFieldId: setup.startDateFieldId ?? '',
      endDateFieldId: setup.endDateFieldId ?? '',
      rateN: String(setup.rateN),
      intakeAccountId: setup.intakeAccountId ?? '',
      confirmTeamNotice: Boolean(setup.teamNoticeConfirmedAt),
    };
  }
  return {
    approveTransitionName: pickTransition(transitions, /^approve$/i, /approve/i, 'Approve'),
    rejectTransitionName: pickTransition(transitions, /^reject$/i, /reject/i, 'Reject'),
    reopenTransitionName: pickTransition(transitions, /^reopen$/i, /reopen/i, 'Reopen'),
    amountFieldId: suggestions?.amountFieldId ?? '',
    supplierFieldId: suggestions?.supplierFieldId ?? '',
    invoiceFieldId: suggestions?.invoiceFieldId ?? '',
    startDateFieldId: suggestions?.startDateFieldId ?? '',
    endDateFieldId: suggestions?.endDateFieldId ?? '',
    rateN: '20',
    intakeAccountId: '',
    confirmTeamNotice: false,
  };
}

const ALERT_LABELS: Record<AdminAlert['kind'], string> = {
  escape: 'Decoy reached Approved',
  reveal_failed: 'Reveal could not finish',
  orphan_decoy: 'Unrecorded decoy copy',
  worker_error: 'Worker problem',
};

function FieldError({ message, testId }: { message?: string; testId?: string }) {
  if (!message) return null;
  return (
    <p className="field-error" role="alert" data-testid={testId}>
      {message}
    </p>
  );
}

function FieldSelect({
  id,
  testId,
  label,
  required,
  value,
  placeholder,
  fields,
  error,
  errorTestId,
  onChange,
}: {
  id: string;
  testId: string;
  label: string;
  required?: boolean;
  value: string;
  placeholder: string;
  fields: SetupOptionsData['fields'];
  error?: string;
  errorTestId?: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        {required && <span className="req">Required</span>}
      </label>
      <select
        id={id}
        data-testid={testId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={Boolean(error)}
      >
        <option value="">{placeholder}</option>
        {fields.map((field) => (
          <option key={field.id} value={field.id}>
            {field.name} ({field.id})
          </option>
        ))}
      </select>
      <FieldError message={error} testId={errorTestId} />
    </div>
  );
}

export function SetupTab({
  page,
  settings,
  options,
  adminError,
  isMock,
  onChanged,
  onReloadAdmin,
  onOpenQueue,
}: SetupTabProps) {
  const [form, setForm] = useState<FormState>(() => buildInitialForm(options, settings));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [fieldsResult, setFieldsResult] = useState<CreateFieldsData | null>(null);
  const [fieldsBusy, setFieldsBusy] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [wiringBusy, setWiringBusy] = useState(false);
  const [wiringError, setWiringError] = useState<string | null>(null);
  const [alertBusy, setAlertBusy] = useState<string | null>(null);
  const [workerBusy, setWorkerBusy] = useState(false);
  const [workerError, setWorkerError] = useState<string | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const lastSetupStamp = useRef<string>('');

  const setupStamp = settings?.setup?.updatedAt ?? 'none';
  const optionsKey = options ? `${options.project.key}:${options.fields.map((field) => field.id).join(',')}:${setupStamp}` : '';

  useEffect(() => {
    if (!options) return;
    setForm(buildInitialForm(options, settings));
    setErrors({});
    // Only rebuild when the option list or saved setup actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey]);

  useEffect(() => {
    if (lastSetupStamp.current && lastSetupStamp.current !== setupStamp) {
      setFormError(null);
    }
    lastSetupStamp.current = setupStamp;
  }, [setupStamp]);

  const baseForm = useMemo(() => buildInitialForm(options, settings), [options, settings]);
  const dirty = JSON.stringify(form) !== JSON.stringify(baseForm);

  const projectName = settings?.project.name ?? options?.project.name ?? page.project.name;
  const parsedRate = Number(form.rateN);
  const previewRate = Number.isInteger(parsedRate) && parsedRate >= 2 && parsedRate <= 100 ? parsedRate : settings?.setup?.rateN ?? 20;
  const noticeText = buildNoticeText(projectName, previewRate);

  const noticeConfirmed = Boolean(settings?.setup?.teamNoticeConfirmedAt);
  const wiring = settings?.setup?.wiring;
  const wiringPassed = page.setup.wiringOk;
  const ready = page.setup.ready;
  const alerts = settings?.alerts ?? [];
  const workerStatus = settings?.workerStatus ?? page.workerStatus;
  const fieldList = options?.fields ?? [];

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
    setSavedMessage(null);
  }

  async function handleCreateFields(): Promise<void> {
    setFieldsBusy(true);
    setFormError(null);
    try {
      const result = await invokeBackend<CreateFieldsData>('createWideAwakeFields');
      setFieldsResult(result);
      setForm((current) => ({
        ...current,
        amountFieldId: result.fields.amount ?? current.amountFieldId,
        supplierFieldId: result.fields.supplier ?? current.supplierFieldId,
        invoiceFieldId: result.fields.invoice ?? current.invoiceFieldId,
        startDateFieldId: result.fields.startDate ?? current.startDateFieldId,
        endDateFieldId: result.fields.endDate ?? current.endDateFieldId,
      }));
      await onReloadAdmin();
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setFieldsBusy(false);
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);
    setSavedMessage(null);
    setErrors({});

    const rawRate = form.rateN.trim();
    const rateValue = rawRate === '' ? 20 : Number(rawRate);
    if (!Number.isFinite(rateValue)) {
      setErrors({ rateN: 'Enter a whole number from 2 to 100.' });
      setFormError('Fix the highlighted fields and save again.');
      return;
    }

    setSaveBusy(true);
    try {
      const draft = {
        approveTransitionName: form.approveTransitionName,
        rejectTransitionName: form.rejectTransitionName,
        reopenTransitionName: form.reopenTransitionName,
        amountFieldId: form.amountFieldId,
        supplierFieldId: form.supplierFieldId,
        invoiceFieldId: form.invoiceFieldId,
        startDateFieldId: form.startDateFieldId,
        endDateFieldId: form.endDateFieldId,
        rateN: rateValue,
        intakeAccountId: form.intakeAccountId,
        confirmTeamNotice: form.confirmTeamNotice,
      };
      const result = await invokeBackend<SaveSetupResult>('saveSetup', draft);
      if (!result.ok) {
        setErrors(result.errors);
        setFormError('Fix the highlighted fields and save again.');
        return;
      }
      await onChanged();
      if (result.data.ready) {
        setSavedMessage('Saved. Wide Awake is ready.');
      } else if (result.data.setup?.teamNoticeConfirmedAt) {
        setSavedMessage('Saved. Run the block test next.');
      } else {
        setSavedMessage('Saved. Confirm the team notice and run the block test.');
      }
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setSaveBusy(false);
    }
  }

  async function handleWiring(): Promise<void> {
    setWiringBusy(true);
    setWiringError(null);
    setFormError(null);
    try {
      const outcome = await invokeBackend<WiringOutcome>('runWiringCheck');
      await onChanged();
      if (!outcome.result.ok) {
        setWiringError(outcome.result.error ?? 'The block test did not pass. See the steps below.');
      }
    } catch (error) {
      setWiringError(errorText(error));
    } finally {
      setWiringBusy(false);
    }
  }

  async function handleCopyNotice(): Promise<void> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(noticeText);
        setCopyMessage('Copied.');
      } else {
        setCopyMessage('Select the text and copy it manually.');
      }
    } catch {
      setCopyMessage('Copy failed — select the text and copy it manually.');
    }
  }

  async function handleDismiss(dedupeKey: string): Promise<void> {
    setAlertBusy(dedupeKey);
    try {
      await invokeBackend('dismissAlert', { dedupeKey });
      await onChanged();
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setAlertBusy(null);
    }
  }

  async function handleRunWorker(): Promise<void> {
    setWorkerBusy(true);
    setWorkerError(null);
    try {
      await invokeBackend('mockRunWorker');
      await onChanged();
    } catch (error) {
      setWorkerError(errorText(error));
    } finally {
      setWorkerBusy(false);
    }
  }

  if (adminError && (!settings || !options)) {
    return (
      <div className="tab-panel" data-testid="setup-tab">
        <div className="page-head">
          <div className="page-head-main">
            <h1>Setup</h1>
          </div>
        </div>
        <section className="panel empty-panel" role="alert">
          <h2>Setup couldn&rsquo;t load</h2>
          <p className="panel-sub">{adminError}</p>
          <div className="panel-actions">
            <button type="button" className="btn btn-secondary" onClick={() => void onReloadAdmin()}>
              <RefreshIcon size={14} /> Try again
            </button>
          </div>
        </section>
      </div>
    );
  }

  if (!settings || !options) {
    return (
      <div className="tab-panel" data-testid="setup-tab">
        <div className="page-head">
          <div className="page-head-main">
            <h1>Setup</h1>
          </div>
        </div>
        <div className="boot" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>Loading setup…</span>
        </div>
      </div>
    );
  }

  const transitionHint =
    options.transitions.length > 0
      ? options.transitions.map((transition) => `${transition.name} → ${transition.toStatusName}`).join(' · ')
      : 'No workflow steps found — type the exact transition names from your workflow.';

  return (
    <div className="tab-panel" data-testid="setup-tab">
      <div className="page-head">
        <div className="page-head-main">
          <h1>Setup</h1>
          <span
            className={`state-pill ${ready ? 'is-ok' : 'is-idle'}`}
            data-testid="setup-status"
            data-ready={ready ? 'true' : 'false'}
          >
            <span className="state-dot" aria-hidden="true" />
            {ready ? 'Ready — decoys can run' : 'Not ready — decoys paused'}
          </span>
        </div>
        {ready && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenQueue} data-testid="go-to-queue">
            Open practice queue <ArrowRightIcon size={13} />
          </button>
        )}
      </div>

      <div className="setup-grid">
        <form className="panel setup-form" onSubmit={handleSave} data-testid="setup-form" noValidate>
          {formError && (
            <div className="inline-alert is-error setup-error" role="alert" data-testid="setup-error">
              <AlertIcon size={15} />
              <span>{formError}</span>
            </div>
          )}

          <section className="form-section">
            <div className="section-head">
              <h2>Request fields</h2>
              <p>Amount comes from a Jira number field. Unmapped fields fall back to labelled lines in the description.</p>
            </div>
            <div className="section-tools">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="create-fields"
                onClick={() => void handleCreateFields()}
                disabled={fieldsBusy}
              >
                <WrenchIcon size={14} />
                {fieldsBusy ? 'Creating fields…' : 'Create fields'}
              </button>
              <span className="hint">Needs Jira admin. Existing fields with the same names are reused.</span>
            </div>
            {fieldsResult && (
              <div className="inline-note is-good" data-testid="create-fields-result" role="status">
                <CheckIcon size={14} />
                <div>
                  <p>{fieldsResult.message}</p>
                  {fieldsResult.attach.some((item) => item.attached) && (
                    <p className="hint">Added to the project screens used by new requests.</p>
                  )}
                  {fieldsResult.warning && <p className="hint hint-warn">{fieldsResult.warning}</p>}
                </div>
              </div>
            )}
            <div className="field-grid">
              <FieldSelect
                id="amountFieldId"
                testId="amount-field-select"
                label="Amount field"
                required
                value={form.amountFieldId}
                placeholder="Choose a number field…"
                fields={fieldList}
                error={errors.amountFieldId}
                errorTestId="error-amountFieldId"
                onChange={(value) => update('amountFieldId', value)}
              />
              <FieldSelect
                id="supplierFieldId"
                testId="supplier-field-select"
                label="Supplier field"
                value={form.supplierFieldId}
                placeholder="Not mapped — read from description"
                fields={fieldList}
                error={errors.supplierFieldId}
                errorTestId="error-supplierFieldId"
                onChange={(value) => update('supplierFieldId', value)}
              />
              <FieldSelect
                id="invoiceFieldId"
                testId="invoice-field-select"
                label="Invoice number field"
                value={form.invoiceFieldId}
                placeholder="Not mapped — read from description"
                fields={fieldList}
                error={errors.invoiceFieldId}
                errorTestId="error-invoiceFieldId"
                onChange={(value) => update('invoiceFieldId', value)}
              />
              <FieldSelect
                id="startDateFieldId"
                testId="start-date-field-select"
                label="Start date field"
                value={form.startDateFieldId}
                placeholder="Not mapped — read from description"
                fields={fieldList}
                error={errors.startDateFieldId}
                errorTestId="error-startDateFieldId"
                onChange={(value) => update('startDateFieldId', value)}
              />
              <FieldSelect
                id="endDateFieldId"
                testId="end-date-field-select"
                label="End date field"
                value={form.endDateFieldId}
                placeholder="Not mapped — read from description"
                fields={fieldList}
                error={errors.endDateFieldId}
                errorTestId="error-endDateFieldId"
                onChange={(value) => update('endDateFieldId', value)}
              />
            </div>
          </section>

          <section className="form-section">
            <div className="section-head">
              <h2>Workflow steps</h2>
              <p>Exact transition names from this project&rsquo;s approval workflow.</p>
            </div>
            <div className="field-grid field-grid-3">
              <div className="field">
                <label htmlFor="approveTransitionName">
                  Approve step <span className="req">Required</span>
                </label>
                <input
                  id="approveTransitionName"
                  data-testid="approve-transition"
                  list="wa-transition-options"
                  value={form.approveTransitionName}
                  onChange={(event) => update('approveTransitionName', event.target.value)}
                  aria-invalid={Boolean(errors.approveTransitionName)}
                  autoComplete="off"
                />
                <FieldError message={errors.approveTransitionName} testId="error-approveTransitionName" />
              </div>
              <div className="field">
                <label htmlFor="rejectTransitionName">
                  Reject step <span className="req">Required</span>
                </label>
                <input
                  id="rejectTransitionName"
                  data-testid="reject-transition"
                  list="wa-transition-options"
                  value={form.rejectTransitionName}
                  onChange={(event) => update('rejectTransitionName', event.target.value)}
                  aria-invalid={Boolean(errors.rejectTransitionName)}
                  autoComplete="off"
                />
                <FieldError message={errors.rejectTransitionName} testId="error-rejectTransitionName" />
              </div>
              <div className="field">
                <label htmlFor="reopenTransitionName">Reopen step</label>
                <input
                  id="reopenTransitionName"
                  data-testid="reopen-transition"
                  list="wa-transition-options"
                  value={form.reopenTransitionName}
                  onChange={(event) => update('reopenTransitionName', event.target.value)}
                  aria-invalid={Boolean(errors.reopenTransitionName)}
                  autoComplete="off"
                />
                <FieldError message={errors.reopenTransitionName} testId="error-reopenTransitionName" />
              </div>
            </div>
            <datalist id="wa-transition-options">
              {options.transitions.map((transition) => (
                <option key={`${transition.name}::${transition.toStatusName}`} value={transition.name}>
                  {`Moves to ${transition.toStatusName}`}
                </option>
              ))}
            </datalist>
            <p className="hint" data-testid="transition-hint">
              Transitions found: {transitionHint}
            </p>
          </section>

          <section className="form-section">
            <div className="section-head">
              <h2>Frequency</h2>
              <p>How many open requests waiting for approval include one decoy. Default 1 in 20.</p>
            </div>
            <div className="inline-field">
              <label htmlFor="rateN">Plant 1 decoy per</label>
              <input
                id="rateN"
                data-testid="rate-n"
                type="number"
                min={2}
                max={100}
                step={1}
                inputMode="numeric"
                className="input-narrow"
                value={form.rateN}
                onChange={(event) => update('rateN', event.target.value)}
                aria-invalid={Boolean(errors.rateN)}
              />
              <span className="inline-suffix">open requests</span>
            </div>
            <FieldError message={errors.rateN} testId="error-rateN" />
            <p className="hint">
              Whole number from 2 to 100. The worker runs every 5 minutes and plants at most 5 decoys per run.
            </p>

            <details className="advanced">
              <summary>Intake account (optional)</summary>
              <div className="advanced-body">
                <div className="field">
                  <label htmlFor="intakeAccountId">Intake account ID</label>
                  <input
                    id="intakeAccountId"
                    data-testid="intake-account"
                    value={form.intakeAccountId}
                    onChange={(event) => update('intakeAccountId', event.target.value)}
                    placeholder="e.g. 5b10ac8d82e05b22cc7d4ef5"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <p className="hint">
                    Reporter used on new decoy copies, so the app account is not a giveaway. Leave empty to use the app
                    account; if Jira rejects it, Wide Awake retries without it.
                  </p>
                  <FieldError message={errors.intakeAccountId} testId="error-intakeAccountId" />
                </div>
              </div>
            </details>
          </section>

          <section className="form-section">
            <div className="section-head">
              <h2>Team notice</h2>
              <p>Send this to everyone who approves requests in {projectName}, then confirm below.</p>
            </div>
            <div className="notice-box">
              <div className="notice-toolbar">
                <span className="notice-label">Ready to send</span>
                <button type="button" className="btn btn-secondary btn-sm" data-testid="copy-notice" onClick={() => void handleCopyNotice()}>
                  <CopyIcon size={13} /> Copy
                </button>
              </div>
              <pre className="notice-text" data-testid="notice-text" tabIndex={0}>
                {noticeText}
              </pre>
              {copyMessage && (
                <p className="copy-message" role="status" data-testid="copy-message">
                  {copyMessage}
                </p>
              )}
            </div>

            <label className={`confirm-row ${noticeConfirmed ? 'is-locked' : ''}`} htmlFor="confirmTeamNotice">
              <input
                id="confirmTeamNotice"
                type="checkbox"
                data-testid="confirm-notice"
                checked={form.confirmTeamNotice}
                disabled={noticeConfirmed}
                onChange={(event) => update('confirmTeamNotice', event.target.checked)}
              />
              <span>
                <strong>I have told the team that decoys are used for approval requests in {projectName}.</strong>
                <span className="confirm-sub">
                  {noticeConfirmed
                    ? `Confirmed ${formatDateTime(settings.setup?.teamNoticeConfirmedAt)}. Kept even if settings change.`
                    : 'Required before decoys can start.'}
                </span>
              </span>
            </label>
            <FieldError message={errors.confirmTeamNotice} testId="error-confirmTeamNotice" />

            <p className="automation-note">
              <AlertIcon size={14} />
              <span>Pause any Jira automation that reacts to new issues before decoys start.</span>
            </p>
          </section>

          <div className="form-bar">
            <button type="submit" className="btn btn-primary" data-testid="save-setup" disabled={saveBusy}>
              {saveBusy ? 'Saving…' : 'Save setup'}
            </button>
            {dirty && !saveBusy && (
              <span className="dirty-hint" data-testid="dirty-hint">
                Unsaved changes
              </span>
            )}
            {savedMessage && (
              <span className="save-ok" role="status" data-testid="save-status">
                <CheckIcon size={14} />
                {savedMessage}
              </span>
            )}
          </div>
        </form>

        <aside className="setup-side">
          {alerts.length > 0 && (
            <section className="panel side-card alerts-card" data-testid="alerts-card" aria-label="Admin alerts">
              <header className="side-head">
                <h2>
                  <AlertIcon size={14} /> Alerts
                </h2>
                <span className="count-badge">{alerts.length}</span>
              </header>
              <ul className="alert-list">
                {alerts.map((alert) => (
                  <li key={alert.dedupeKey} className="alert-item" data-testid={`alert-${alert.dedupeKey}`}>
                    <div className="alert-copy">
                      <strong>
                        {ALERT_LABELS[alert.kind] ?? 'Alert'} · {alert.issueKey}
                      </strong>
                      <p>{alert.message}</p>
                      <span className="alert-time">{formatDateTime(alert.createdAt)}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      data-testid={`dismiss-alert-${alert.dedupeKey}`}
                      disabled={alertBusy === alert.dedupeKey}
                      onClick={() => void handleDismiss(alert.dedupeKey)}
                    >
                      {alertBusy === alert.dedupeKey ? '…' : 'Dismiss'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="panel side-card">
            <header className="side-head">
              <h2>Readiness</h2>
              <span className="side-meta">1 in {settings.setup?.rateN ?? 20}</span>
            </header>
            <ul className="readiness-list">
              <li data-testid="status-notice" data-done={noticeConfirmed ? 'true' : 'false'}>
                <span className={`check-mark ${noticeConfirmed ? 'is-on' : ''}`} aria-hidden="true">
                  {noticeConfirmed && <CheckIcon size={11} />}
                </span>
                <span className="readiness-label">Team told</span>
                <span className={noticeConfirmed ? 'is-ok-text' : 'is-idle-text'}>{noticeConfirmed ? 'Confirmed' : 'Pending'}</span>
              </li>
              <li data-testid="status-wiring" data-done={wiringPassed ? 'true' : 'false'}>
                <span className={`check-mark ${wiringPassed ? 'is-on' : ''}`} aria-hidden="true">
                  {wiringPassed && <CheckIcon size={11} />}
                </span>
                <span className="readiness-label">Block test</span>
                <span className={wiringPassed ? 'is-ok-text' : 'is-idle-text'}>{wiringPassed ? 'Passed' : 'Not passed'}</span>
              </li>
            </ul>
          </section>

          <section className="panel side-card" data-testid="block-test-section">
            <header className="side-head">
              <h2>Block test</h2>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="run-wiring-check"
                onClick={() => void handleWiring()}
                disabled={wiringBusy || dirty || !settings.setup}
              >
                {wiringBusy ? 'Testing…' : wiring ? 'Run again' : 'Run test'}
              </button>
            </header>
            <p className="hint">
              Creates a temporary probe, tries to approve it through the real workflow, and deletes it. Passes only if
              Jira refuses with Wide Awake&rsquo;s message citing £16,800.
            </p>
            {!settings.setup && <p className="hint">Save setup first.</p>}
            {settings.setup && dirty && (
              <p className="hint hint-warn" data-testid="wiring-dirty-hint">
                Save changes first — the test uses the saved setup.
              </p>
            )}

            {wiringError && (
              <div className="inline-alert is-error" role="alert" data-testid="wiring-error">
                <AlertIcon size={14} />
                <span>{wiringError}</span>
              </div>
            )}

            {!wiring && !wiringError && (
              <p className="side-empty" data-testid="wiring-status" data-ok="none">
                Not run yet
              </p>
            )}

            {wiring && (
              <div className="wiring-result" data-testid="wiring-status" data-ok={wiringPassed ? 'true' : 'false'}>
                <div className={`wiring-banner ${wiringPassed ? 'is-ok' : 'is-fail'}`}>
                  {wiringPassed ? <CheckIcon size={14} /> : <XIcon size={14} />}
                  <div>
                    <strong>
                      {wiringPassed
                        ? 'Passed — Jira refuses the approval'
                        : wiring.ok
                          ? 'Configuration changed — run again'
                          : 'Failed — decoys stay paused'}
                    </strong>
                    <span>
                      {formatDateTime(wiring.checkedAt)}
                      {wiring.checkedBy ? ` · ${wiring.checkedBy}` : ''}
                    </span>
                  </div>
                </div>
                <ol className="wiring-steps">
                  {wiring.steps.map((step, index) => (
                    <li
                      key={`${step.id}-${index}`}
                      className={step.ok ? 'is-ok' : 'is-fail'}
                      data-testid={`wiring-step-${step.id}`}
                      data-ok={step.ok ? 'true' : 'false'}
                    >
                      <span className="wiring-step-icon">{step.ok ? <CheckIcon size={12} /> : <XIcon size={12} />}</span>
                      <div>
                        <strong>{step.label}</strong>
                        <p>{step.detail}</p>
                      </div>
                    </li>
                  ))}
                </ol>
                {wiring.cleanupWarning && (
                  <p className="hint hint-warn" data-testid="wiring-cleanup-warning">
                    {wiring.cleanupWarning}
                  </p>
                )}
              </div>
            )}
          </section>

          <section className="panel side-card" data-testid="worker-card">
            <header className="side-head">
              <h2>Decoy worker</h2>
              {isMock && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="run-worker"
                  onClick={() => void handleRunWorker()}
                  disabled={workerBusy || !ready}
                >
                  <RefreshIcon size={13} />
                  {workerBusy ? 'Running…' : 'Run now'}
                </button>
              )}
            </header>
            <p className="hint">Runs every 5 minutes: finishes pending reveals, then tops up decoys towards the target.</p>
            {workerError && (
              <div className="inline-alert is-error" role="alert">
                <AlertIcon size={14} />
                <span>{workerError}</span>
              </div>
            )}
            {!workerStatus && (
              <p className="side-empty" data-testid="worker-empty">
                Has not run yet.
              </p>
            )}
            {workerStatus && (
              <div className="worker-status" data-testid="worker-status">
                <div className="worker-summary">
                  <strong>{workerStatus.summary}</strong>
                  <span>
                    {formatDateTime(workerStatus.lastRunAt)} · {workerStatus.lastRunBy}
                  </span>
                </div>
                <div className="worker-metrics">
                  <div>
                    <span>Open</span>
                    <strong data-testid="worker-open-requests">{workerStatus.openRequests}</strong>
                  </div>
                  <div>
                    <span>Pending</span>
                    <strong>{workerStatus.pendingDecoys}</strong>
                  </div>
                  <div>
                    <span>Target</span>
                    <strong>{workerStatus.targetDecoys}</strong>
                  </div>
                  <div>
                    <span>Planted</span>
                    <strong>{workerStatus.created}</strong>
                  </div>
                  <div>
                    <span>Repaired</span>
                    <strong>{workerStatus.reconciled}</strong>
                  </div>
                </div>
                {workerStatus.notes.length > 0 && (
                  <ul className="worker-notes">
                    {workerStatus.notes.map((note, index) => (
                      <li key={index}>{note}</li>
                    ))}
                  </ul>
                )}
                {workerStatus.errors.length > 0 && (
                  <ul className="worker-notes worker-errors" role="alert">
                    {workerStatus.errors.map((error, index) => (
                      <li key={index}>{error}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {isMock && ready && (
              <p className="hint">
                With few open requests and 1 in 20, target stays 0 until 20+ are open or the rate is lowered.
              </p>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
