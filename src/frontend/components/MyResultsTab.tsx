import type { MyResults, MyResultItem } from '@core/results';
import { formatDateTime, formatPercent, pluralize } from '../format';
import { LockIcon } from './icons';

interface MyResultsTabProps {
  results: MyResults;
  viewerName?: string;
}

function viaLabel(item: MyResultItem): string {
  if (item.outcome === 'caught') return 'Rejected by you';
  if (item.via === 'validator_block') return 'Approve blocked by Jira';
  if (item.via === 'escape') return 'Reopened after escaping';
  return 'Missed';
}

export function MyResultsTab({ results, viewerName }: MyResultsTabProps) {
  return (
    <div className="tab-panel" data-testid="my-results">
      <div className="page-head">
        <div className="page-head-main">
          <h1>My results</h1>
          <span className="page-sub">
            {viewerName ? `${viewerName} · ` : ''}Only you can see this page.
          </span>
        </div>
        <span className="meta-lock">
          <LockIcon size={13} /> Private
        </span>
      </div>

      <div className="metrics" role="group" aria-label="Your decoy totals">
        <div className="metric">
          <span className="metric-label">Decoys seen</span>
          <span className="metric-value" data-testid="my-total">{results.total}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Caught</span>
          <span className="metric-value" data-testid="my-caught">{results.caught}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Missed</span>
          <span className="metric-value" data-testid="my-missed">{results.missed}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Catch rate</span>
          <span className="metric-value" data-testid="my-rate">{formatPercent(results.catchRate)}</span>
        </div>
      </div>

      {results.total === 0 ? (
        <section className="panel empty-panel" data-testid="my-empty">
          <h2>No decoys yet</h2>
          <p className="panel-sub">
            Results appear here after you act on a decoy, whether in a practice queue or a live request. A missed decoy
            is stopped in the workflow — nothing is approved or paid.
          </p>
        </section>
      ) : (
        <section className="panel" aria-label="Your decoy results">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Issue</th>
                  <th scope="col">Result</th>
                  <th scope="col">What was wrong</th>
                  <th scope="col" className="col-when">When</th>
                </tr>
              </thead>
              <tbody>
                {results.decoys.map((item) => (
                  <tr key={item.issueKey} data-testid="my-result-item" data-outcome={item.outcome}>
                    <td className="cell-key">
                      <span className="issue-key">{item.issueKey}</span>
                      {item.practice && <span className="tag tag-fictional">Practice</span>}
                    </td>
                    <td>
                      <span className={`badge ${item.outcome === 'caught' ? 'badge-ok' : 'badge-missed'}`}>
                        {item.outcome === 'caught' ? 'Caught' : 'Missed'}
                      </span>
                      <span className="cell-sub">{viaLabel(item)}</span>
                    </td>
                    <td>
                      <span className="cell-main">{item.ruleLabel}</span>
                      <span className="cell-sub cell-explain">{item.explanation}</span>
                    </td>
                    <td className="cell-when">{formatDateTime(item.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p className="hint">
        {pluralize(results.decoys.length, 'decoy')} shown, newest first. A catch rate is a check on whether requests are
        being read — it is not a performance score and never appears on a leaderboard.
      </p>
    </div>
  );
}
