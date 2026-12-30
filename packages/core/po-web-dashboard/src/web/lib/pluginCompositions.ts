import type { WebPluginMount } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { traceStore } from './uiTrace';

export type WebPluginCompositionPhase = 'idle' | 'loading' | 'ready' | 'error';
export interface WebPluginMountState {
  phase: WebPluginCompositionPhase;
  error?: string;
}
/** The server's launch-context template choice; it survives navigation and reconnects. */
export interface WebTemplateDecision {
  id?: string;
  /** `web.backdrop`: `none` or `<pluginId>/<fillId>`; unset means Po's default background. */
  backdrop?: string;
  mount: Extract<WebPluginMount, { scope: 'host' | 'workspace' }>;
}
export interface WebPluginCompositionState extends WebPluginMountState {
  mounts: Record<string, WebPluginMountState>;
  template?: WebTemplateDecision;
  templateError?: string;
  /** The host staged a newer build that this person may apply. */
  stagedUpdate?: boolean;
}

/** Readiness belongs to the verified host, not a mounted dashboard. */
export const webPluginCompositionStore = traceStore(
  'pluginCompositions',
  new Store<WebPluginCompositionState>({ phase: 'idle', mounts: {} }),
);

let refresh: (() => Promise<void>) | undefined;
let retry: (() => Promise<void>) | undefined;
let focusWorkspace: ((workspaceId: string | null) => Promise<void>) | undefined;
let reloadTemplate: (() => Promise<void>) | undefined;

/** The client binds its verified composition loader once at bootstrap. */
export function bindWebPluginCompositions(actions: {
  refresh: () => Promise<void>;
  retry: () => Promise<void>;
  focusWorkspace: (workspaceId: string | null) => Promise<void>;
  reloadTemplate: () => Promise<void>;
}): void {
  refresh = actions.refresh;
  retry = actions.retry;
  focusWorkspace = actions.focusWorkspace;
  reloadTemplate = actions.reloadTemplate;
}

export function refreshWebPluginCompositions(): Promise<void> {
  return refresh?.() ?? Promise.reject(new Error('The dashboard runtime has not started.'));
}

export function retryWebPluginCompositions(): Promise<void> {
  return retry?.() ?? Promise.reject(new Error('The dashboard runtime has not started.'));
}

export function focusWorkspaceWebPlugins(workspaceId: string | null): Promise<void> {
  return focusWorkspace?.(workspaceId) ?? Promise.reject(new Error('The dashboard runtime has not started.'));
}

/** Only explicit Settings actions re-read the server's launch-context choice. */
export function reloadWebTemplateDecision(): Promise<void> {
  return reloadTemplate?.() ?? Promise.reject(new Error('The dashboard runtime has not started.'));
}

export function webPluginMountState(
  mount: WebPluginMount,
  state: WebPluginCompositionState = webPluginCompositionStore.state,
): WebPluginMountState {
  const host = state.mounts.host ?? { phase: state.phase, error: state.error };
  if (mount.scope === 'host' || host.phase !== 'ready') return host;
  const workspace = state.mounts[`workspace:${mount.workspaceId}`];
  if (workspace === undefined) {
    if (state.phase === 'idle' || state.phase === 'loading') return { phase: 'loading' };
    return { phase: 'error', error: `No synchronized web composition exists for workspace:${mount.workspaceId}.` };
  }
  if (mount.scope === 'workspace' || workspace.phase !== 'ready') return workspace;
  return state.mounts[`session:${mount.sessionId}`] ?? { phase: 'loading' };
}
