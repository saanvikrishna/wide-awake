import type { TeamResults } from '@core/results';
import { formatPercent } from '../format';
import { LockIcon } from './icons';

interface TeamResultsTabProps {
  results: TeamResults;
}

function GateRow({
  label,
  value,
  min,
  testId,
}: {
  label: string;
  value: number;
  min: number;
  testId: string;
}) {
  const capped = Math.min(value, min);
  const percent = Math.round((capped / min) * 100);
  return (
    <div className="gate-row">
      <div className="gate-row-head">
        <span>{label}</span>
        <span className="gate-count" data-testid={testId}>
          {capped} of {min}
        </span>
      </div>
      <div
        className="progress-inline progress-inline-wide"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={min}
        aria-valuenow={capped}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

export function TeamResultsTab({ results }: TeamResultsTabProps) {
  const { progress } = results;

  if (results.locked) {
    return (
      <div className="tab-panel" data-testid="team-results">
        <div className="page-head">
          <div className="page-head-main">
            <h1>Team results</h1>
            <span className="page-sub">Counts only.</span>
          </div>
          <span className="meta-lock">
            <LockIcon size={13} /> Locked
          </span>
        </div>

        <section className="panel gate-panel" data-testid="team-locked">
          <div className="panel-head">
            <h2>Not enough data yet</h2>
            <p className="panel-sub">
              Totals unlock at {progress.minApprovers} approvers and {progress.minDecoys} decoys, so no individual
              result can be inferred from them.
            </p>
          </div>
          <div className="gate-list">
            <GateRow
              label="Approvers who have met a decoy"
              value={progress.approvers}
              min={progress.minApprovers}
              testId="team-progress-approvers"
            />
            <GateRow
              label="Revealed decoys"
              value={progress.decoys}
              min={progress.minDecoys}
              testId="team-progress-decoys"
            />
          </div>
          <p className="panel-foot hint">No names, issue keys or individual results are shown, before or after unlocking.</p>
        </section>
      </div>
    );
  }

  const { team } = results;
  return (
    <div className="tab-panel" data-testid="team-results">
      <div className="page-head">
        <div className="page-head-main">
          <h1>Team results</h1>
          <span className="page-sub">Totals only — never who caught what.</span>
        </div>
        <span className="meta-unlocked">Unlocked</span>
      </div>

      <div className="metrics metrics-5" data-testid="team-unlocked" role="group" aria-label="Team decoy totals">
        <div className="metric">
          <span className="metric-label">Approvers</span>
          <span className="metric-value" data-testid="team-approvers">{team.approvers}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Decoys</span>
          <span className="metric-value" data-testid="team-decoys">{team.decoys}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Caught</span>
          <span className="metric-value" data-testid="team-caught">{team.caught}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Missed</span>
          <span className="metric-value" data-testid="team-missed">{team.missed}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Catch rate</span>
          <span className="metric-value" data-testid="team-rate">{formatPercent(team.catchRate)}</span>
        </div>
      </div>

      <p className="hint">
        The catch rate is a team signal for whether requests are still being read, not a score of individuals. Real
        mistakes are still caught by normal finance controls.
      </p>
    </div>
  );
}
