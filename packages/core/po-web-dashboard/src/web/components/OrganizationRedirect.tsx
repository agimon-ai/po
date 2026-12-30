import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState } from '@agimon-ai/po-web-components';
import { Link, Navigate, useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useContext } from 'react';

import { qualifyHostId } from '../lib/hostIdentity';
import { organizationBindings, organizationNavigation } from '../lib/organizationNavigation';
import { resolveOrgChartDestination } from '../lib/orgChartDestination';
import { CoordinationHostInventory, useCoordinationHosts } from '../stores/coordinationStore';
import { OrganizationBindings } from '../stores/organizationBindingsStore';
import { sessionsStore } from '../stores/sessionsStore';
import { workspacesStore } from '../stores/workspacesStore';

export function OrganizationNavigation({ children }: { children: ReactNode }) {
  const hosts = useCoordinationHosts();
  const sessions = useStore(sessionsStore, (state) => state.byId);
  const hydrated = useStore(sessionsStore, (state) => state.hydrated);
  const ready = hydrated && !hosts.some((host) => host.coverage === 'loading');
  return (
    <OrganizationBindings value={ready ? organizationBindings(hosts, sessions) : undefined}>
      {children}
    </OrganizationBindings>
  );
}

export interface OrganizationRedirectProps {
  /** Draws one host's whole chart when the link names nobody in particular. */
  renderChart: (hostId: string) => ReactNode;
}

export function OrganizationRedirect({ renderChart }: OrganizationRedirectProps) {
  const t = useT();
  const chart = useSearch({ from: '/org-chart' });
  const bindings = useContext(OrganizationBindings);
  const inventory = useContext(CoordinationHostInventory);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  if (!bindings) return <LoadingState label={t('webDashboard.orgChart.loadingDestination', 'Finding profile')} />;
  const untargeted =
    chart.workspace === undefined && chart.session === undefined && chart.review === undefined && bindings.length > 0;
  const hosts = [...new Set(bindings.map((binding) => binding.host))].filter(
    (host) => chart.host === undefined || chart.host === host,
  );
  if (untargeted && hosts.length > 0)
    return (
      <main className="h-full min-w-0 overflow-auto">
        <div className="mx-auto grid w-full max-w-6xl min-w-0 gap-4 p-4">
          <h1
            data-po-window-drag
            className="pl-[max(0px,calc(var(--po-window-inset-left,0px)-1rem))] text-xl font-semibold text-po-hi"
          >
            {t('webDashboard.orgChart.title', 'Organization chart')}
          </h1>
          {hosts.map((host) => (
            <section key={host} className="grid min-w-0 gap-2">
              {hosts.length > 1 ? (
                <h2 className="text-base font-semibold text-po-hi">
                  {inventory?.find((row) => row.id === host)?.name ?? host}
                </h2>
              ) : null}
              {renderChart(host)}
            </section>
          ))}
        </div>
      </main>
    );
  const target = organizationNavigation(chart, bindings);
  if (target.to === '/page/$pageId') return <Navigate {...target} replace />;
  const empty =
    bindings.length === 0 &&
    chart.host === undefined &&
    chart.workspace === undefined &&
    chart.session === undefined &&
    chart.review === undefined;
  const hostNames = new Map((inventory ?? []).map(({ id, name }) => [id, name]));
  const workspaceName = (host: string, id: string | undefined) =>
    id === undefined ? undefined : workspaces[host === 'local' ? id : qualifyHostId(host, id)]?.name;
  const choices = new Map<string, ReactNode>();
  for (const binding of bindings) {
    const destination = resolveOrgChartDestination(chart, [binding]);
    if (destination.kind !== 'resolved') continue;
    const key = JSON.stringify(binding.profile);
    const place = [
      hostNames.size > 1 ? hostNames.get(binding.host) : undefined,
      workspaceName(binding.host, binding.workspace),
    ].filter(Boolean);
    choices.set(
      key,
      <li key={key}>
        <Link
          to="/page/$pageId"
          params={{ pageId: destination.pageId }}
          search={destination.search}
          replace
          className="underline"
        >
          {[destination.search.item, ...place].join(' · ')}
        </Link>
      </li>,
    );
  }
  return (
    <main data-po-window-drag className="flex h-full flex-col items-center justify-center gap-3 overflow-auto">
      {choices.size ? (
        <>
          <h1>{t('webDashboard.orgChart.chooseProfile', 'Choose a profile')}</h1>
          <ul>{[...choices.values()]}</ul>
        </>
      ) : empty ? (
        <>
          <EmptyState
            title={t('webDashboard.orgChart.emptyTitle', 'No assistants to show yet')}
            description={t(
              'webDashboard.orgChart.emptyDescription',
              'Create or choose a profile, then use it to start an assistant.',
            )}
          />
          <Link to="/page/$pageId" params={{ pageId: 'profiles' }} className="underline">
            {t('webDashboard.orgChart.openProfiles', 'Open Profiles')}
          </Link>
        </>
      ) : (
        <EmptyState title={t('webDashboard.orgChart.noProfile', 'No accessible profile for this selection')} />
      )}
      <Link to="/" replace className="underline">
        {t('webDashboard.orgChart.goHome', 'Go Home')}
      </Link>
    </main>
  );
}
