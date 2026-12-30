import {
  DESTINATION_ROUTES,
  type DestinationKind,
  destinationKindFromWebPath,
} from '@agimon-ai/po-contract/destination';
import { rootRouteId, useRouterState } from '@tanstack/react-router';

export const ORG_CHART_ROUTE = DESTINATION_ROUTES.orgChart;
export const PLUGINS_ROUTE = DESTINATION_ROUTES.plugins;
export const PLUGINS_PAGE_ID = 'plugins';
/** Po Cloud's Team pages: `/organization`, `/organization/members` and `/organization/invitations`. */
export const TEAM_ROUTE = DESTINATION_ROUTES.organization;
export const TEAM_PAGE_ID = 'organization';
/** Canonical URL state, available anywhere in a dashboard's application tree. */
export interface DashboardRoute {
  /** `home` is `/`: the Home screen of plugin cards, shown with no session focused. */
  kind: 'home' | 'session' | 'settings' | 'page' | 'workspace';
  sessionId?: string;
  tabId?: string;
  /** The Settings section, or the Team page's (`members`, `invitations`; none for its overview). */
  section?: string;
  /** The plugin page at `/page/<pageId>`; the host's own Plugins and Team pages are `plugins` and `organization`. */
  pageId?: string;
  /** The one plugin `/plugins/<pluginId>` opens. */
  pluginId?: string;
  workspaceId?: string;
}

/** Templates draw the host's own pages as plugin pages, so several destinations share the `page` kind. */
function dashboardKind(kind: DestinationKind | undefined, path: string): DashboardRoute['kind'] {
  switch (kind) {
    case 'home':
    case 'session':
    case 'settings':
    case 'workspace':
      return kind;
    case 'page':
    case 'orgChart':
    case 'plugins':
    case 'organization':
      return 'page';
    default:
      // An unmatched path such as `/settings-old` has always read as Settings, and any other as a session.
      return path.startsWith(DESTINATION_ROUTES.settings) ? 'settings' : 'session';
  }
}

interface DashboardRouteMatch {
  routeId: string;
  fullPath: string;
  params?: unknown;
  search?: unknown;
}

/**
 * Every field comes from the leaf match. During a transition `location.pathname` already
 * names the next route while the matches (and their params) still describe the current one,
 * so mixing them yields impossible states such as a session route without a session id.
 */
export function dashboardRouteFrom(state: {
  location: { pathname: string };
  matches: readonly DashboardRouteMatch[];
}): DashboardRoute {
  const match = state.matches.at(-1);
  const params = (match?.params ?? {}) as Record<string, unknown>;
  const search = (match?.search ?? {}) as Record<string, unknown>;
  const path = match !== undefined && match.routeId !== rootRouteId ? match.fullPath : state.location.pathname;
  // `/plugins` is drawn wherever a template draws a plugin page, so templates need no route of their own.
  const destination = destinationKindFromWebPath(path);
  const plugins = destination === 'plugins';
  const orgChart = destination === 'orgChart';
  const team = destination === 'organization';
  return {
    kind: dashboardKind(destination, path),
    sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
    tabId: typeof params.tabId === 'string' ? params.tabId : undefined,
    section: team
      ? path.slice(TEAM_ROUTE.length + 1) || undefined
      : typeof params.section === 'string'
        ? params.section
        : undefined,
    pageId: plugins
      ? PLUGINS_PAGE_ID
      : team
        ? TEAM_PAGE_ID
        : typeof params.pageId === 'string'
          ? params.pageId
          : undefined,
    pluginId: plugins && typeof params.pluginId === 'string' ? params.pluginId : undefined,
    workspaceId:
      typeof params.workspaceId === 'string'
        ? params.workspaceId
        : !orgChart && typeof search.workspace === 'string'
          ? search.workspace
          : undefined,
  };
}

export function useDashboardRoute(): DashboardRoute {
  return useRouterState({ select: dashboardRouteFrom });
}
