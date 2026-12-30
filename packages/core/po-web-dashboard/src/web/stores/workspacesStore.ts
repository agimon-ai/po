import { Store } from '@tanstack/store';

import type { WorkspaceSummary } from '../../types/hub';
import { defaultHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { traceStore } from '../lib/uiTrace';
import { asWorkspace } from '../lib/workspaceSummary';

export interface WorkspacesState {
  order: string[];
  byId: Record<string, WorkspaceSummary>;
  selectedId: string | null;
  hydrated: boolean;
}

const initialState: WorkspacesState = { order: [], byId: {}, selectedId: null, hydrated: false };

export const workspacesStore = traceStore('workspaces', new Store<WorkspacesState>(initialState));

/** Display names supplied by each browser host's composition root. IDs still own routing. */
export const workspaceHostLabelsStore = new Store<Readonly<Record<string, string>>>({});
export function setWorkspaceHostLabel(hostId: string, label: string | undefined): void {
  workspaceHostLabelsStore.setState((state) => {
    const next = { ...state };
    if (label === undefined) delete next[hostId];
    else next[hostId] = label;
    return next;
  });
}
function sameWorkspace(left: WorkspaceSummary | undefined, right: WorkspaceSummary): boolean {
  if (left === undefined) return false;
  if (left === right) return true;
  const leftKeys = Object.keys(left) as (keyof WorkspaceSummary)[];
  const rightKeys = Object.keys(right) as (keyof WorkspaceSummary)[];
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.is(left[key], right[key])) return false;
  }
  return true;
}

/** A host-less frame belongs to the default host: the local hub, or a Worker shell's only host. */
export function applyWorkspacesSnapshot(frame: Record<string, unknown>, hostId = defaultHostId()): void {
  if (!Array.isArray(frame.workspaces)) return;
  const workspaces = frame.workspaces
    .map(asWorkspace)
    .filter((entry): entry is WorkspaceSummary => entry !== undefined)
    .map((workspace) => (hostId === undefined ? workspace : { ...workspace, id: qualifyHostId(hostId, workspace.id) }));
  workspacesStore.setState((state) => {
    const retainedEntries = Object.entries(state.byId).filter(([id]) => splitHostId(id)?.hostId !== hostId);
    const nextOrder = [
      ...state.order.filter((id) => splitHostId(id)?.hostId !== hostId),
      ...workspaces.map((workspace) => workspace.id),
    ];
    let byIdChanged = retainedEntries.length + workspaces.length !== Object.keys(state.byId).length;
    const nextById: Record<string, WorkspaceSummary> = {};
    for (const [id, existing] of retainedEntries) nextById[id] = existing;
    for (const workspace of workspaces) {
      const existing = state.byId[workspace.id];
      const merged: WorkspaceSummary = {
        ...(existing?.instructions === undefined ? {} : { instructions: existing.instructions }),
        ...workspace,
      };
      if (sameWorkspace(existing, merged)) {
        nextById[workspace.id] = existing!;
      } else {
        nextById[workspace.id] = merged;
        byIdChanged = true;
      }
    }
    const orderChanged =
      nextOrder.length !== state.order.length || nextOrder.some((id, index) => state.order[index] !== id);
    const selectedId =
      state.selectedId !== null && nextById[state.selectedId] !== undefined
        ? state.selectedId
        : (workspaces[0]?.id ?? null);
    if (!orderChanged && !byIdChanged && state.selectedId === selectedId && state.hydrated) {
      return state;
    }
    return {
      order: orderChanged ? nextOrder : state.order,
      byId: byIdChanged ? nextById : state.byId,
      selectedId,
      hydrated: true,
    };
  });
}

export function applyWorkspaceUpsert(frame: Record<string, unknown>, hostId = defaultHostId()): void {
  const parsed = asWorkspace(frame.workspace);
  if (parsed === undefined) return;
  const workspace = hostId === undefined ? parsed : { ...parsed, id: qualifyHostId(hostId, parsed.id) };
  workspacesStore.setState((state) => ({
    ...state,
    order: state.byId[workspace.id] === undefined ? [...state.order, workspace.id] : state.order,
    byId: {
      ...state.byId,
      [workspace.id]: {
        ...(state.byId[workspace.id]?.instructions === undefined
          ? {}
          : { instructions: state.byId[workspace.id]!.instructions }),
        ...workspace,
      },
    },
    selectedId: state.selectedId ?? workspace.id,
    hydrated: true,
  }));
}

export function applyWorkspaceRemoved(frame: Record<string, unknown>, hostId = defaultHostId()): void {
  if (typeof frame.workspaceId !== 'string') return;
  const workspaceId = hostId === undefined ? frame.workspaceId : qualifyHostId(hostId, frame.workspaceId);
  workspacesStore.setState((state) => {
    if (state.byId[workspaceId] === undefined) return state;
    const byId = { ...state.byId };
    delete byId[workspaceId];
    return {
      ...state,
      order: state.order.filter((id) => id !== workspaceId),
      byId,
      selectedId: state.selectedId === workspaceId ? null : state.selectedId,
    };
  });
}

export function selectWorkspace(workspaceId: string | null): void {
  workspacesStore.setState((state) =>
    state.selectedId === workspaceId ? state : { ...state, selectedId: workspaceId },
  );
}

export function resetWorkspaces(): void {
  workspacesStore.setState(() => initialState);
}
