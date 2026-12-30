import type {
  WebTemplateRailActions,
  WebTemplateRailDeclaredWorkspaceResult,
  WebTemplateRailWorkspaceDiscovery,
} from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { defaultHostId, qualifyHostId } from '../lib/hostIdentity';
import { admitWorkspace } from '../lib/hubApi';
import { applyWorkspaceUpsert, selectWorkspace } from './workspacesStore';

/**
 * The add-workspace dialog's draft and its admission request. Kept apart from workspacesStore because
 * admitting goes through the sealed hub API, and workspacesStore must stay DOM-free for the native app.
 */
export interface WorkspaceAdmissionDraft {
  name: string;
  nameEdited: boolean;
  instructions: string;
  discovery?: WebTemplateRailWorkspaceDiscovery;
  discovering: boolean;
  discoveryPath?: string;
  checked: readonly string[];
  results: readonly WebTemplateRailDeclaredWorkspaceResult[];
  path?: string;
  pending: boolean;
  error: string;
}
const EMPTY_ADMISSION: WorkspaceAdmissionDraft = {
  name: '',
  nameEdited: false,
  instructions: '',
  discovering: false,
  checked: [],
  results: [],
  pending: false,
  error: '',
};
export const workspaceAdmissionStore = new Store<WorkspaceAdmissionDraft>(EMPTY_ADMISSION);

export function updateWorkspaceAdmission(
  update: Partial<Pick<WorkspaceAdmissionDraft, 'name' | 'nameEdited' | 'path' | 'instructions' | 'checked'>>,
): void {
  workspaceAdmissionStore.setState((state) => ({ ...state, ...update }));
}

export function resetWorkspaceAdmission(): void {
  if (!workspaceAdmissionStore.state.pending) workspaceAdmissionStore.setState(() => EMPTY_ADMISSION);
}

export async function admitDashboardWorkspace(input: {
  name: string;
  path?: string;
  instructions?: string;
}): Promise<{ error: string } | undefined> {
  if (workspaceAdmissionStore.state.pending) return { error: 'Workspace admission is already pending.' };
  const root = input.path?.trim();
  const name = input.name.trim();
  if (!root && !name) return { error: 'Enter a workspace name or folder.' };
  workspaceAdmissionStore.setState((state) => ({ ...state, pending: true, error: '' }));
  try {
    const outcome = await admitWorkspace({
      ...(root ? { root } : {}),
      ...(name ? { name } : {}),
      ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
    });
    if ('error' in outcome) {
      workspaceAdmissionStore.setState((state) => ({ ...state, error: outcome.error }));
      return { error: outcome.error };
    }
    const hostId = defaultHostId();
    applyWorkspaceUpsert({ workspace: outcome.workspace }, hostId);
    selectWorkspace(hostId === undefined ? outcome.workspace.id : qualifyHostId(hostId, outcome.workspace.id));
    workspaceAdmissionStore.setState(() => EMPTY_ADMISSION);
    return undefined;
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    workspaceAdmissionStore.setState((state) => ({ ...state, error }));
    return { error };
  } finally {
    workspaceAdmissionStore.setState((state) => ({ ...state, pending: false }));
  }
}

/** Debounces discovery and fences responses from a changed path or an unmounted rail. */
export function discoverWorkspaceAdmission(
  path: string,
  discover: WebTemplateRailActions['discoverWorkspaces'],
): () => void {
  let stale = false;
  const typed = path.trim();
  workspaceAdmissionStore.setState((state) => ({
    ...state,
    discoveryPath: path,
    discovery: undefined,
    discovering: typed !== '' && discover !== undefined,
    checked: [],
    results: [],
  }));
  const timer = setTimeout(async () => {
    if (!typed || discover === undefined) return;
    let discovery: WebTemplateRailWorkspaceDiscovery;
    try {
      discovery = await discover(typed);
    } catch (cause) {
      discovery = { error: cause instanceof Error ? cause.message : String(cause) };
    }
    if (stale) return;
    workspaceAdmissionStore.setState((state) => ({
      ...state,
      discovery,
      discovering: false,
      checked: 'declarations' in discovery ? discovery.declarations.map(({ name }) => name) : [],
    }));
  }, 120);
  return () => {
    stale = true;
    clearTimeout(timer);
  };
}

/** Sequential, selected-only admissions. Successful siblings stay admitted when one fails. */
export async function admitDeclaredDashboardWorkspaces(input: {
  path: string;
  names: readonly string[];
}): Promise<{ results: readonly WebTemplateRailDeclaredWorkspaceResult[] }> {
  if (workspaceAdmissionStore.state.pending)
    return { results: input.names.map((name) => ({ name, error: 'Workspace admission is already pending.' })) };
  workspaceAdmissionStore.setState((state) => ({ ...state, pending: true, error: '' }));
  const results: WebTemplateRailDeclaredWorkspaceResult[] = [];
  let firstId: string | undefined;
  try {
    for (const name of input.names) {
      const discovery = workspaceAdmissionStore.state.discovery;
      const existing =
        discovery && 'declarations' in discovery
          ? discovery.declarations.find((entry) => entry.name === name)?.workspaceId
          : undefined;
      const admitted = workspaceAdmissionStore.state.results.find((entry) => entry.name === name)?.workspaceId;
      if (existing || admitted) {
        results.push({ name, workspaceId: existing ?? admitted });
        continue;
      }
      try {
        const outcome = await admitWorkspace({ root: input.path, declaration: name });
        if ('error' in outcome) results.push({ name, error: outcome.error });
        else {
          applyWorkspaceUpsert({ workspace: outcome.workspace });
          firstId ??= outcome.workspace.id;
          results.push({ name, workspaceId: outcome.workspace.id });
        }
      } catch (cause) {
        results.push({ name, error: cause instanceof Error ? cause.message : String(cause) });
      }
      workspaceAdmissionStore.setState((state) => ({
        ...state,
        results: [
          ...state.results.filter((entry) => !results.some((result) => result.name === entry.name)),
          ...results,
        ],
      }));
    }
    if (firstId !== undefined) selectWorkspace(firstId);
    return { results };
  } finally {
    workspaceAdmissionStore.setState((state) => ({ ...state, pending: false }));
  }
}
