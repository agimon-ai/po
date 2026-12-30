import { useStore } from '@tanstack/react-store';

import { canonicalSettingsSection } from '../lib/settingsNavigation';
import { dashboardStateFor } from './dashboardStateStore';
import { sessionsStore } from './sessionsStore';
import { workspacesStore } from './workspacesStore';

interface ReturnLocation {
  pathname: string;
  search?: Record<string, unknown>;
  hash?: string;
}

function workspaceSearch(search: Record<string, unknown>): { workspace?: string } {
  return typeof search.workspace === 'string' && search.workspace !== '' ? { workspace: search.workspace } : {};
}

const PLUGINS_TABS = new Set(['installed', 'discover', 'presets', 'library']);
const PLUGIN_SCOPES = new Set(['host', 'workspace']);

export function pluginsSearch(search: Record<string, unknown>): {
  workspace?: string;
  tab?: 'installed' | 'discover' | 'presets' | 'library';
  q?: string;
  category?: string;
  preset?: string;
  scope?: 'host' | 'workspace';
} {
  return {
    ...workspaceSearch(search),
    ...(typeof search.tab === 'string' && PLUGINS_TABS.has(search.tab)
      ? { tab: search.tab as 'installed' | 'discover' | 'presets' | 'library' }
      : {}),
    ...(typeof search.q === 'string' && search.q !== '' ? { q: search.q } : {}),
    ...(typeof search.category === 'string' && search.category !== '' ? { category: search.category } : {}),
    ...(typeof search.preset === 'string' && search.preset !== '' ? { preset: search.preset } : {}),
    ...(typeof search.scope === 'string' && PLUGIN_SCOPES.has(search.scope)
      ? { scope: search.scope as 'host' | 'workspace' }
      : {}),
  };
}

export type SettingsReturnTarget =
  | { readonly kind: 'home' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'session'; readonly sessionId: string; readonly tab?: string }
  | {
      readonly kind: 'plugins';
      readonly pluginId?: string;
      readonly search: ReturnType<typeof pluginsSearch>;
      readonly hash?: string;
    };

interface PreviousSettingsSection {
  section: string;
  label?: string;
  workspaceId?: string;
}

interface SettingsReturnState {
  readonly origin?: SettingsReturnTarget;
  readonly previousSettingsSection?: PreviousSettingsSection;
}

export const settingsReturnStore = dashboardStateFor<SettingsReturnState>('settings.return', {});

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function locationOf(location: string | ReturnLocation): ReturnLocation {
  return typeof location === 'string' ? { pathname: location } : location;
}

export function classifySettingsOrigin(location: string | ReturnLocation): SettingsReturnTarget | undefined {
  const { pathname, search = {}, hash } = locationOf(location);
  if (pathname === '/' || pathname === '') return { kind: 'home' };
  const [, route, id, tab] = pathname.split('/');
  if (route === 'plugins') {
    const anchor = hash?.replace(/^#/, '');
    return {
      kind: 'plugins',
      ...(id ? { pluginId: decodeSegment(id) } : {}),
      search: pluginsSearch(search),
      ...(anchor ? { hash: anchor } : {}),
    };
  }
  if (!id) return undefined;
  if (route === 'workspace') return { kind: 'workspace', workspaceId: decodeSegment(id) };
  if (route === 'session')
    return { kind: 'session', sessionId: decodeSegment(id), ...(tab ? { tab: decodeSegment(tab) } : {}) };
  return undefined;
}

function settingsPath(pathname: string): boolean {
  return pathname === '/settings' || pathname.startsWith('/settings/');
}

function sectionOf(location: ReturnLocation): string | undefined {
  const encoded = location.pathname.slice('/settings/'.length).replace(/\/$/, '');
  return encoded ? canonicalSettingsSection(decodeSegment(encoded)) : undefined;
}

export function usePreviousSettingsSection(currentSection: string | undefined): PreviousSettingsSection | undefined {
  return useStore(settingsReturnStore, ({ previousSettingsSection }) =>
    previousSettingsSection?.section === currentSection ? undefined : previousSettingsSection,
  );
}

export function consumePreviousSettingsSection(): PreviousSettingsSection | undefined {
  const { previousSettingsSection, origin } = settingsReturnStore.state;
  if (previousSettingsSection !== undefined) settingsReturnStore.setState(() => ({ origin }));
  return previousSettingsSection;
}

export function recordSettingsTransition(from: string | ReturnLocation | undefined, to: string | ReturnLocation): void {
  if (from === undefined) return;
  const fromLocation = locationOf(from);
  const toLocation = locationOf(to);
  if (!settingsPath(toLocation.pathname)) {
    if (settingsPath(fromLocation.pathname)) consumePreviousSettingsSection();
    return;
  }
  if (!settingsPath(fromLocation.pathname)) {
    settingsReturnStore.setState(() => ({ origin: classifySettingsOrigin(fromLocation) }));
    return;
  }
  const section = sectionOf(fromLocation);
  const nextSection = sectionOf(toLocation);
  if (section === nextSection || section === undefined) return;
  const { workspace: workspaceId } = workspaceSearch(fromLocation.search ?? {});
  const previous = settingsReturnStore.state.previousSettingsSection;
  if (
    previous !== undefined &&
    previous.section === nextSection &&
    previous.workspaceId === workspaceSearch(toLocation.search ?? {}).workspace
  ) {
    consumePreviousSettingsSection();
    return;
  }
  settingsReturnStore.setState((state) => ({
    ...state,
    previousSettingsSection: { section, ...(workspaceId === undefined ? {} : { workspaceId }) },
  }));
}

export function resetSettingsReturn(): void {
  settingsReturnStore.setState(() => ({}));
}

interface SubscribableRouter {
  subscribe(
    event: 'onBeforeNavigate',
    fn: (event: { fromLocation?: ReturnLocation; toLocation: ReturnLocation }) => void,
  ): () => void;
}

export function installSettingsReturnObserver(router: SubscribableRouter): () => void {
  return router.subscribe('onBeforeNavigate', ({ fromLocation, toLocation }) => {
    recordSettingsTransition(fromLocation, toLocation);
  });
}

export function settingsReturnLink(target: SettingsReturnTarget) {
  switch (target.kind) {
    case 'session':
      return target.tab === undefined
        ? ({ to: '/session/$sessionId', params: { sessionId: target.sessionId } } as const)
        : ({ to: '/session/$sessionId/$tabId', params: { sessionId: target.sessionId, tabId: target.tab } } as const);
    case 'workspace':
      return { to: '/workspace/$workspaceId', params: { workspaceId: target.workspaceId } } as const;
    case 'plugins':
      return target.pluginId === undefined
        ? ({ to: '/plugins', search: target.search, hash: target.hash } as const)
        : ({
            to: '/plugins/$pluginId',
            params: { pluginId: target.pluginId },
            search: target.search,
            hash: target.hash,
          } as const);
    case 'home':
      return { to: '/' } as const;
  }
}

export function resolveSettingsReturnTarget(
  origin: SettingsReturnTarget | undefined,
  activeSessionId: string | null,
  hasSession: (id: string) => boolean,
  hasWorkspace: (id: string) => boolean,
): SettingsReturnTarget {
  if (origin !== undefined) {
    if (origin.kind === 'home' || origin.kind === 'plugins') return origin;
    if (origin.kind === 'workspace' && hasWorkspace(origin.workspaceId)) return origin;
    if (origin.kind === 'session' && hasSession(origin.sessionId)) return origin;
  }
  if (activeSessionId !== null) return { kind: 'session', sessionId: activeSessionId };
  return { kind: 'home' };
}

export function useSettingsReturn(activeSessionId: string | null): SettingsReturnTarget {
  const origin = useStore(settingsReturnStore, (state) => state.origin);
  const sessionsById = useStore(sessionsStore, (state) => state.byId);
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  return resolveSettingsReturnTarget(
    origin,
    activeSessionId,
    (id) => sessionsById[id] !== undefined,
    (id) => workspacesById[id] !== undefined,
  );
}
