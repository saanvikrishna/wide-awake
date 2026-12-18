import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MyResults, TeamResults } from '@core/results';
import type { ProjectPageData, SettingsPageData, SetupOptionsData } from '@core/services';
import { errorText, getAppContext, invokeBackend, isMockMode, type AppContext } from './api';
import { MyResultsTab } from './components/MyResultsTab';
import { QueueTab } from './components/QueueTab';
import { SetupTab } from './components/SetupTab';
import { TeamResultsTab } from './components/TeamResultsTab';
import { AlertIcon, CheckIcon, Logo, RefreshIcon } from './components/icons';

interface MockActorInfo {
  accountId: string;
  name: string;
  role: string;
  isAdmin: boolean;
}

interface MockInfo {
  actor: string;
  actors: MockActorInfo[];
  projectKey: string;
}

type Tab = 'queue' | 'my' | 'team' | 'setup';

interface Toast {
  kind: 'ok' | 'error';
  text: string;
}

interface TabDefinition {
  id: Tab;
  label: string;
  badge?: number;
}

export function App() {
  const [ctx, setCtx] = useState<AppContext | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [page, setPage] = useState<ProjectPageData | null>(null);
  const [my, setMy] = useState<MyResults | null>(null);
  const [team, setTeam] = useState<TeamResults | null>(null);
  const [settings, setSettings] = useState<SettingsPageData | null>(null);
  const [options, setOptions] = useState<SetupOptionsData | null>(null);
  const [adminError, setAdminError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('queue');
  const [mockInfo, setMockInfo] = useState<MockInfo | null>(null);
  const [actorBusy, setActorBusy] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);

  const loadAdmin = useCallback(async () => {
    try {
      const [settingsData, optionsData] = await Promise.all([
        invokeBackend<SettingsPageData>('getSettingsPage'),
        invokeBackend<SetupOptionsData>('getSetupOptions'),
      ]);
      setSettings(settingsData);
      setOptions(optionsData);
      setAdminError(null);
    } catch (error) {
      setAdminError(errorText(error));
    }
  }, []);

  /**
   * My Results first: the resolver reconciles unfinished reveals before returning, so the
   * project page that loads next already shows a just-blocked decoy as closed and labelled.
   */
  const refreshAll = useCallback(async () => {
    const myData = await invokeBackend<MyResults>('getMyResults');
    const [pageData, teamData] = await Promise.all([
      invokeBackend<ProjectPageData>('getProjectPage'),
      invokeBackend<TeamResults>('getTeamResults'),
    ]);
    setMy(myData);
    setPage(pageData);
    setTeam(teamData);
    if (pageData.isAdmin) {
      await loadAdmin();
    } else {
      setSettings(null);
      setOptions(null);
      setAdminError(null);
    }
  }, [loadAdmin]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const appCtx = await getAppContext();
        if (cancelled) return;
        if (!appCtx.projectKey) {
          throw new Error('Open Wide Awake from a Jira project page or project settings.');
        }
        setCtx(appCtx);
        if (isMockMode) {
          try {
            const info = await invokeBackend<MockInfo>('mockGetInfo');
            if (!cancelled) setMockInfo(info);
          } catch {
            // The demo bar is optional; the app still works without it.
          }
        }
        await refreshAll();
        if (!cancelled && appCtx.isSettingsView) setTab('setup');
      } catch (error) {
        if (!cancelled) setBootError(errorText(error));
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshAll]);

  useEffect(() => {
    if (page && !page.isAdmin && tab === 'setup') setTab('queue');
  }, [page, tab]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const handleChanged = useCallback(async () => {
    try {
      await refreshAll();
    } catch (error) {
      setToast({ kind: 'error', text: `Couldn't refresh: ${errorText(error)}` });
    }
  }, [refreshAll]);

  const handleReloadAdmin = useCallback(async () => {
    await loadAdmin();
  }, [loadAdmin]);

  async function handleActorChange(accountId: string): Promise<void> {
    if (!isMockMode || !mockInfo || accountId === mockInfo.actor || actorBusy) return;
    setActorBusy(true);
    try {
      await invokeBackend('mockSetActor', { accountId });
      const info = await invokeBackend<MockInfo>('mockGetInfo');
      setMockInfo(info);
      await refreshAll();
      const actor = info.actors.find((item) => item.accountId === accountId);
      setToast({ kind: 'ok', text: `Viewing as ${actor?.name ?? accountId}` });
    } catch (error) {
      setToast({ kind: 'error', text: errorText(error) });
    } finally {
      setActorBusy(false);
    }
  }

  const activePracticeCount = useMemo(() => {
    if (!page) return 0;
    const finalNames = new Set<string>();
    if (page.approveStatusName) finalNames.add(page.approveStatusName.trim().toLowerCase());
    if (page.rejectStatusName) finalNames.add(page.rejectStatusName.trim().toLowerCase());
    return page.practice.filter(
      (item) =>
        !item.labels.some((label) => label.toLowerCase() === 'decoy') &&
        !finalNames.has(item.statusName.trim().toLowerCase()),
    ).length;
  }, [page]);

  const tabs = useMemo<TabDefinition[]>(() => {
    const list: TabDefinition[] = [
      { id: 'queue', label: 'Queue', ...(activePracticeCount > 0 ? { badge: activePracticeCount } : {}) },
      { id: 'my', label: 'My results' },
      { id: 'team', label: 'Team results' },
    ];
    if (page?.isAdmin) list.push({ id: 'setup', label: 'Setup' });
    return list;
  }, [activePracticeCount, page?.isAdmin]);

  if (booting) {
    return (
      <div className="app">
        <TopBar page={null} tabs={[]} tab={tab} onTab={() => undefined} mockInfo={null} actorBusy={false} onActor={() => undefined} />
        <main className="page">
          <div className="boot" role="status" data-testid="loading">
            <span className="spinner" aria-hidden="true" />
            <span>Loading…</span>
          </div>
        </main>
      </div>
    );
  }

  if (bootError || !ctx || !page || !my || !team) {
    return (
      <div className="app">
        <TopBar page={null} tabs={[]} tab={tab} onTab={() => undefined} mockInfo={null} actorBusy={false} onActor={() => undefined} />
        <main className="page">
          <div className="boot boot-error" role="alert" data-testid="boot-error">
            <AlertIcon size={18} />
            <div>
              <strong>Wide Awake couldn&rsquo;t start</strong>
              <p>{bootError ?? 'The project or user context was missing.'}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.location.reload()}>
                <RefreshIcon size={14} /> Reload
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const currentActor = mockInfo?.actors.find((actor) => actor.accountId === mockInfo.actor);

  return (
    <div className="app">
      <TopBar
        page={page}
        tabs={tabs}
        tab={tab}
        onTab={setTab}
        mockInfo={mockInfo}
        actorBusy={actorBusy}
        onActor={(accountId) => void handleActorChange(accountId)}
      />

      {isMockMode && (
        <div className="demo-bar" data-testid="demo-bar">
          <div className="demo-bar-inner">
            <span className="demo-label">Demo</span>
            <span className="demo-text">
              Browser sandbox with the real rules and validator. State stays in this tab.
            </span>
            <span className="demo-links">
              <a href="?mock=1">Project view</a>
              <a href="?mock=1&view=settings">Settings view</a>
            </span>
          </div>
        </div>
      )}

      <main className="page">
        <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === 'queue' && (
            <QueueTab
              page={page}
              isMock={isMockMode}
              onChanged={handleChanged}
              onOpenSetup={() => setTab('setup')}
              onOpenMyResults={() => setTab('my')}
            />
          )}
          {tab === 'my' && <MyResultsTab results={my} viewerName={currentActor?.name} />}
          {tab === 'team' && <TeamResultsTab results={team} />}
          {tab === 'setup' && page.isAdmin && (
            <SetupTab
              page={page}
              settings={settings}
              options={options}
              adminError={adminError}
              isMock={isMockMode}
              onChanged={handleChanged}
              onReloadAdmin={handleReloadAdmin}
              onOpenQueue={() => setTab('queue')}
            />
          )}
        </div>
      </main>

      {toast && (
        <div className={`toast toast-${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'} data-testid="toast">
          {toast.kind === 'ok' ? <CheckIcon size={14} /> : <AlertIcon size={14} />}
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
}

interface TopBarProps {
  page: ProjectPageData | null;
  tabs: TabDefinition[];
  tab: Tab;
  onTab: (tab: Tab) => void;
  mockInfo: MockInfo | null;
  actorBusy: boolean;
  onActor: (accountId: string) => void;
}

function TopBar({ page, tabs, tab, onTab, mockInfo, actorBusy, onActor }: TopBarProps) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <Logo size={22} />
          <span className="brand-name">Wide Awake</span>
        </div>

        {page && (
          <>
            <span className="topbar-divider" aria-hidden="true" />
            <div className="project-ref" title={page.project.name}>
              <span className="project-name">{page.project.name}</span>
              <span className="project-key">{page.project.key}</span>
            </div>
          </>
        )}

        {tabs.length > 0 && (
          <nav className="tabs" aria-label="Wide Awake sections" role="tablist">
            {tabs.map(({ id, label, badge }) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`tab-${id}`}
                aria-selected={tab === id}
                aria-controls={`panel-${id}`}
                className={`tab ${tab === id ? 'is-active' : ''}`}
                data-testid={`tab-${id}`}
                onClick={() => onTab(id)}
              >
                <span>{label}</span>
                {badge !== undefined && (
                  <span className="tab-badge" data-testid={`tab-${id}-badge`}>
                    {badge}
                  </span>
                )}
              </button>
            ))}
          </nav>
        )}

        <div className="topbar-right">
          {mockInfo && (
            <label className="actor-switch" htmlFor="mock-actor">
              <span className="actor-label">Viewing as</span>
              <select
                id="mock-actor"
                data-testid="mock-actor"
                value={mockInfo.actor}
                disabled={actorBusy}
                onChange={(event) => onActor(event.target.value)}
              >
                {mockInfo.actors.map((actor) => (
                  <option key={actor.accountId} value={actor.accountId}>
                    {actor.name}
                    {actor.isAdmin ? ' · admin' : ' · approver'}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>
    </header>
  );
}
