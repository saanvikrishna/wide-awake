import { useEffect, useMemo, useRef, useState } from 'react';
import { formatDateHuman } from '@core/details';
import { formatMoney } from '@core/money';
import type {
  ActResult,
  CreateFieldsData,
  PracticeQueueItem,
  ProjectPageData,
  SaveSetupResult,
  SetupOptionsData,
} from '@core/services';
import type { WiringOutcome } from '@core/wiring';
import { errorText, invokeBackend } from '../api';
import { cleanPracticeSummary, practiceDescriptionBlocks, pluralize } from '../format';
import { AlertIcon, ArrowRightIcon, CheckIcon, RefreshIcon, StopIcon, XIcon } from './icons';

interface QueueTabProps {
  page: ProjectPageData;
  isMock: boolean;
  onChanged: () => Promise<void>;
  onOpenSetup: () => void;
  onOpenMyResults: () => void;
}

type FeedbackKind = 'blocked' | 'caught' | 'escaped' | 'ok' | 'error';

interface Feedback {
  kind: FeedbackKind;
  message: string;
}

function feedbackTitle(kind: FeedbackKind): string {
  switch (kind) {
    case 'blocked':
      return 'Approve refused';
    case 'caught':
      return 'Decoy caught';
    case 'escaped':
      return 'Decoy reopened';
    case 'error':
      return 'Something went wrong';
    default:
      return '';
  }
}

function FeedbackBanner({ feedback }: { feedback: Feedback }) {
  const Icon =
    feedback.kind === 'blocked'
      ? StopIcon
      : feedback.kind === 'caught' || feedback.kind === 'ok'
        ? CheckIcon
        : AlertIcon;
  const title = feedbackTitle(feedback.kind);
  return (
    <div
      className={`feedback feedback-${feedback.kind}`}
      data-testid="action-feedback"
      data-kind={feedback.kind}
      role={feedback.kind === 'ok' ? 'status' : 'alert'}
    >
      <Icon size={16} />
      <div className="feedback-body">
        {title && <strong>{title}</strong>}
        <p>{feedback.message}</p>
      </div>
    </div>
  );
}

function RequestCard({
  item,
  busyAction,
  disabled,
  onAct,
}: {
  item: PracticeQueueItem;
  busyAction: 'approve' | 'reject' | null;
  disabled: boolean;
  onAct: (item: PracticeQueueItem, action: 'approve' | 'reject') => void;
}) {
  const busy = busyAction !== null;
  const blocks = practiceDescriptionBlocks(item.descriptionText);
  const rows: Array<{ label: string; value: string; testId?: string; strong?: boolean }> = [
    {
      label: 'Amount',
      value: item.amountField !== null ? formatMoney(item.amountField, 'GBP') : 'Not set',
      testId: `amount-${item.issueKey}`,
      strong: true,
    },
  ];
  if (item.supplier) rows.push({ label: 'Supplier', value: item.supplier });
  if (item.invoice) rows.push({ label: 'Invoice', value: item.invoice });
  if (item.startDate) rows.push({ label: 'Start date', value: formatDateHuman(item.startDate) });
  if (item.endDate) rows.push({ label: 'End date', value: formatDateHuman(item.endDate) });

  return (
    <article className="request" data-testid={`practice-item-${item.issueKey}`} aria-busy={busy}>
      <header className="request-head">
        <div className="request-head-main">
          <span className="issue-key">{item.issueKey}</span>
          <h3 className="request-title">{cleanPracticeSummary(item.summary)}</h3>
        </div>
        <div className="request-head-meta">
          <span className="tag tag-fictional">Fictional</span>
          <span className="status status-open">{item.statusName || 'Open'}</span>
        </div>
      </header>

      <div className="request-body">
        <div className="request-desc" data-testid={`description-${item.issueKey}`}>
          {blocks.length > 0 ? (
            blocks.map((block, index) => <p key={index}>{block}</p>)
          ) : (
            <p>{item.descriptionText}</p>
          )}
        </div>
        <aside className="request-fields" aria-label={`Request fields for ${item.issueKey}`}>
          <dl>
            {rows.map((row) => (
              <div key={row.label} className={row.strong ? 'is-strong' : undefined}>
                <dt>{row.label}</dt>
                <dd {...(row.testId ? { 'data-testid': row.testId } : {})}>{row.value}</dd>
              </div>
            ))}
          </dl>
        </aside>
      </div>

      <footer className="request-foot">
        <button
          type="button"
          className="btn btn-reject"
          data-testid={`reject-${item.issueKey}`}
          aria-label={`Reject ${item.issueKey}`}
          disabled={disabled}
          onClick={() => onAct(item, 'reject')}
        >
          <XIcon size={14} />
          {busyAction === 'reject' ? 'Rejecting…' : 'Reject'}
        </button>
        <button
          type="button"
          className="btn btn-approve"
          data-testid={`approve-${item.issueKey}`}
          aria-label={`Approve ${item.issueKey}`}
          disabled={disabled}
          onClick={() => onAct(item, 'approve')}
        >
          <CheckIcon size={14} />
          {busyAction === 'approve' ? 'Approving…' : 'Approve'}
        </button>
      </footer>
    </article>
  );
}

export function QueueTab({ page, isMock, onChanged, onOpenSetup, onOpenMyResults }: QueueTabProps) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [queueBusy, setQueueBusy] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);

  // A new practice queue gets a fresh result banner.
  const practiceSignature = page.practice.map((item) => item.issueKey).join(',');
  useEffect(() => {
    setFeedback(null);
  }, [practiceSignature]);

  useEffect(() => {
    if (!feedback || feedback.kind === 'ok') return;
    feedbackRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [feedback]);

  useEffect(() => {
    if (!feedback || feedback.kind !== 'ok') return;
    const timer = window.setTimeout(() => {
      setFeedback((current) => (current === feedback ? null : current));
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const finalNames = useMemo(() => {
    const names = new Set<string>();
    if (page.approveStatusName) names.add(page.approveStatusName.trim().toLowerCase());
    if (page.rejectStatusName) names.add(page.rejectStatusName.trim().toLowerCase());
    return names;
  }, [page.approveStatusName, page.rejectStatusName]);

  const isRevealed = (item: PracticeQueueItem): boolean =>
    item.labels.some((label) => label.toLowerCase() === 'decoy') || finalNames.has(item.statusName.trim().toLowerCase());

  const active = page.practice.filter((item) => !isRevealed(item));
  const handled = page.practice.filter((item) => isRevealed(item));
  const revealedDecoys = handled.filter((item) => item.labels.some((label) => label.toLowerCase() === 'decoy'));
  const ready = page.setup.ready;

  async function act(item: PracticeQueueItem, action: 'approve' | 'reject') {
    setBusy(`${item.issueKey}:${action}`);
    try {
      const result = await invokeBackend<ActResult>('actOnIssue', { issueKey: item.issueKey, action });
      if (result.blocked) {
        setFeedback({ kind: 'blocked', message: result.message });
      } else if (result.caught) {
        setFeedback({ kind: 'caught', message: result.message });
      } else if (result.escaped) {
        setFeedback({ kind: 'escaped', message: result.message });
      } else if (!result.ok) {
        setFeedback({ kind: 'error', message: result.message });
      } else {
        setFeedback({ kind: 'ok', message: result.message });
      }
      await onChanged();
    } catch (error) {
      setFeedback({ kind: 'error', message: errorText(error) });
    } finally {
      setBusy(null);
    }
  }

  async function createQueue() {
    setQueueBusy(true);
    setFeedback(null);
    try {
      await invokeBackend('createPracticeQueue');
      await onChanged();
      setFeedback({
        kind: 'ok',
        message: 'Practice queue ready. Approve or reject each request below.',
      });
      topRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (error) {
      setFeedback({ kind: 'error', message: errorText(error) });
    } finally {
      setQueueBusy(false);
    }
  }

  // Approvers who are not admins get their practice queue automatically on their first visit, so all
  // they need to do is approve or reject. Admins keep the button, so their visits create nothing.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || isMock) return;
    if (!ready || page.isAdmin || page.practice.length > 0 || queueBusy) return;
    autoStarted.current = true;
    void createQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, page.isAdmin, page.practice.length, queueBusy, isMock]);

  async function runQuickDemoSetup() {
    setQuickBusy(true);
    setFeedback(null);
    try {
      const options = await invokeBackend<SetupOptionsData>('getSetupOptions');
      const created = await invokeBackend<CreateFieldsData>('createWideAwakeFields');
      const pick = (exact: RegExp, loose: RegExp, fallback: string): string => {
        const list = options.transitions;
        return (
          list.find((transition) => exact.test(transition.name))?.name ??
          list.find((transition) => loose.test(transition.name))?.name ??
          fallback
        );
      };
      const draft = {
        approveTransitionName: pick(/^approve$/i, /approve/i, 'Approve'),
        rejectTransitionName: pick(/^reject$/i, /reject/i, 'Reject'),
        reopenTransitionName: pick(/^reopen$/i, /reopen/i, 'Reopen'),
        amountFieldId: created.fields.amount ?? options.suggestions.amountFieldId,
        supplierFieldId: created.fields.supplier ?? options.suggestions.supplierFieldId,
        invoiceFieldId: created.fields.invoice ?? options.suggestions.invoiceFieldId,
        startDateFieldId: created.fields.startDate ?? options.suggestions.startDateFieldId,
        endDateFieldId: created.fields.endDate ?? options.suggestions.endDateFieldId,
        rateN: 20,
        confirmTeamNotice: true,
      };
      const saved = await invokeBackend<SaveSetupResult>('saveSetup', draft);
      if (!saved.ok) throw new Error(Object.values(saved.errors).join(' '));
      const wiring = await invokeBackend<WiringOutcome>('runWiringCheck');
      if (!wiring.result.ok) {
        throw new Error(wiring.result.error ?? 'The block test did not pass. Open Setup to see which step failed.');
      }
      await invokeBackend('createPracticeQueue');
      await onChanged();
      setFeedback({
        kind: 'ok',
        message: 'Demo setup complete. Eight practice requests are ready below.',
      });
    } catch (error) {
      setFeedback({ kind: 'error', message: errorText(error) });
    } finally {
      setQuickBusy(false);
    }
  }

  const pageHead = (
    <div className="page-head">
      <div className="page-head-main">
        <h1>Practice queue</h1>
        {ready && page.practice.length > 0 && (
          <span className="page-meta" aria-live="polite">
            {handled.length} of {page.practice.length} handled
          </span>
        )}
      </div>
      {ready && page.practice.length > 0 && (
        <div
          className="progress-inline"
          role="progressbar"
          aria-label="Practice queue progress"
          aria-valuemin={0}
          aria-valuemax={page.practice.length}
          aria-valuenow={handled.length}
        >
          <span style={{ width: `${(handled.length / page.practice.length) * 100}%` }} />
        </div>
      )}
    </div>
  );

  if (!ready) {
    const noticeDone = page.setup.noticeConfirmed;
    const wiringDone = page.setup.wiringOk;
    return (
      <div className="tab-panel" data-testid="queue-tab" ref={topRef}>
        {pageHead}
        {feedback && (
          <div ref={feedbackRef} className="feedback-anchor">
            <FeedbackBanner feedback={feedback} />
          </div>
        )}
        <section className="panel gate-panel">
          <div className="panel-head">
            <h2>Finish setup first</h2>
            <p className="panel-sub">Decoys stay off until both checks are complete.</p>
          </div>
          <ul className="check-list">
            <li className={noticeDone ? 'is-done' : ''} data-testid="check-notice" data-done={noticeDone ? 'true' : 'false'}>
              <span className="check-mark" aria-hidden="true">
                {noticeDone ? <CheckIcon size={12} /> : null}
              </span>
              <div className="check-copy">
                <strong>Tell the team</strong>
                <span>Share the notice in Setup, then confirm it.</span>
              </div>
              <span className={`badge ${noticeDone ? 'badge-ok' : 'badge-idle'}`}>{noticeDone ? 'Done' : 'Pending'}</span>
            </li>
            <li className={wiringDone ? 'is-done' : ''} data-testid="check-wiring" data-done={wiringDone ? 'true' : 'false'}>
              <span className="check-mark" aria-hidden="true">
                {wiringDone ? <CheckIcon size={12} /> : null}
              </span>
              <div className="check-copy">
                <strong>Pass the block test</strong>
                <span>A temporary probe is approved in Jira and must be refused.</span>
              </div>
              <span className={`badge ${wiringDone ? 'badge-ok' : 'badge-idle'}`}>{wiringDone ? 'Done' : 'Pending'}</span>
            </li>
          </ul>
          {page.isAdmin ? (
            <div className="panel-actions">
              {isMock && (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="quick-demo-setup"
                  onClick={runQuickDemoSetup}
                  disabled={quickBusy}
                >
                  {quickBusy ? 'Setting up…' : 'Run quick demo setup'}
                  {!quickBusy && <ArrowRightIcon size={14} />}
                </button>
              )}
              <button type="button" className="btn btn-secondary" data-testid="open-setup" onClick={onOpenSetup}>
                Open setup
              </button>
              {isMock && (
                <span className="hint">Creates fields, saves setup, runs the block test and queues 8 requests.</span>
              )}
            </div>
          ) : (
            <p className="panel-foot hint">A project admin needs to finish setup. Practice requests appear here once decoys are on.</p>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="tab-panel" data-testid="queue-tab" ref={topRef}>
      {pageHead}

      {feedback && (
        <div ref={feedbackRef} className="feedback-anchor">
          <FeedbackBanner feedback={feedback} />
        </div>
      )}

      {page.practice.length === 0 && (
        <section className="panel gate-panel" data-testid="practice-cta">
          <div className="panel-head">
            <h2>Eight fictional requests. One hidden decoy.</h2>
            <p className="panel-sub">Approve or reject each as you would in Jira. Seven are ordinary; one detail is wrong in one of them.</p>
          </div>
          <ul className="fact-list">
            <li>Fictional requests — no real money, supplier or invoice</li>
            <li>Approving the decoy is refused; rejecting it is recorded as a catch</li>
            <li>Results stay private; team totals unlock at 5 approvers and 20 decoys</li>
          </ul>
          <div className="panel-actions">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="create-practice-queue"
              onClick={createQueue}
              disabled={queueBusy}
            >
              {queueBusy ? 'Creating queue…' : 'Create my practice queue'}
              {!queueBusy && <ArrowRightIcon size={14} />}
            </button>
          </div>
          <p className="panel-foot hint">Your queue is yours alone. Other people get their own.</p>
        </section>
      )}

      {active.length > 0 && (
        <div className="request-list" data-testid="active-practice-list">
          {active.map((item) => {
            const busyAction =
              busy && busy.startsWith(`${item.issueKey}:`)
                ? (busy.split(':')[1] as 'approve' | 'reject')
                : null;
            return (
              <RequestCard
                key={item.issueKey}
                item={item}
                busyAction={busyAction}
                disabled={busy !== null || queueBusy}
                onAct={act}
              />
            );
          })}
        </div>
      )}

      {page.practice.length > 0 && active.length === 0 && (
        <section className="panel done-panel" data-testid="queue-complete">
          <span className="done-mark" aria-hidden="true">
            <CheckIcon size={14} />
          </span>
          <div className="done-copy">
            <h2>Practice queue complete</h2>
            <p>
              {revealedDecoys.length === 1
                ? `${revealedDecoys[0]?.issueKey} was the hidden decoy and is now closed and labelled "decoy".`
                : 'Every request in this practice queue has been handled.'}{' '}
              Your results are ready.
            </p>
          </div>
          <div className="done-actions">
            <button type="button" className="btn btn-secondary" data-testid="view-my-results" onClick={onOpenMyResults}>
              View my results
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="create-queue-again"
              onClick={createQueue}
              disabled={queueBusy}
            >
              <RefreshIcon size={14} />
              {queueBusy ? 'Creating…' : 'New practice queue'}
            </button>
          </div>
        </section>
      )}

      {handled.length > 0 && (
        <section className="handled" aria-label="Handled practice requests">
          <h2 className="section-label">Handled</h2>
          <div className="panel">
            <ul className="handled-list">
              {handled.map((item) => {
                const isDecoy = item.labels.some((label) => label.toLowerCase() === 'decoy');
                return (
                  <li key={item.issueKey} data-testid={`history-${item.issueKey}`}>
                    <span className="issue-key">{item.issueKey}</span>
                    <span className="handled-title">{cleanPracticeSummary(item.summary)}</span>
                    <span className="handled-tags">
                      {isDecoy && <span className="badge badge-decoy">decoy</span>}
                      <span
                        className={`status ${
                          item.statusName.trim().toLowerCase() === 'approved' ? 'status-approved' : 'status-rejected'
                        }`}
                      >
                        {item.statusName}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="hint">
            {pluralize(handled.length, 'request')} handled. Only revealed decoys carry the <code>decoy</code> label.
          </p>
        </section>
      )}
    </div>
  );
}
