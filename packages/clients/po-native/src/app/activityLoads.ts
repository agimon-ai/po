import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';

import type { ActivityLoadState } from './liveRuntime';

/** Activity loads by `host:owner`. Only a screen showing an owner subscribes to it, never the app root. */
export const activityLoadsStore = new Store<Readonly<Record<string, ActivityLoadState>>>({});

export function setActivityLoad(hostId: string, owner: string, state: ActivityLoadState): void {
  activityLoadsStore.setState((current) => ({ ...current, [`${hostId}:${owner}`]: state }));
}

export function clearHostActivityLoads(hostId: string): void {
  const prefix = `${hostId}:`;
  activityLoadsStore.setState((current) => {
    let changed = false;
    const next: Record<string, ActivityLoadState> = {};
    for (const [key, value] of Object.entries(current)) {
      if (key.startsWith(prefix)) changed = true;
      else next[key] = value;
    }
    return changed ? next : current;
  });
}

function combine(
  loads: Readonly<Record<string, ActivityLoadState>>,
  hostId: string | undefined,
  owners: readonly string[],
): ActivityLoadState {
  let loading = false;
  let error: string | undefined;
  const compatibility: NonNullable<ActivityLoadState['compatibility']>[number][] = [];
  for (const owner of owners) {
    const load = loads[`${hostId}:${owner}`];
    if (load === undefined) continue;
    if (load.loading) loading = true;
    // Per-plugin compatibility issues show inline without replacing compatible Activity cards.
    if (owner !== 'compatibility' && error === undefined && load.error) error = load.error;
    if (load.compatibility?.length) compatibility.push(...load.compatibility);
  }
  return {
    loading,
    ...(error ? { error } : {}),
    ...(compatibility.length > 0 ? { compatibility } : {}),
  };
}

const sameCompatibility = (
  left: ActivityLoadState['compatibility'],
  right: ActivityLoadState['compatibility'],
): boolean => {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every(
    (item, index) =>
      item.pluginId === right[index]?.pluginId &&
      item.module === right[index]?.module &&
      item.export === right[index]?.export &&
      item.reason === right[index]?.reason &&
      item.requiredRange === right[index]?.requiredRange &&
      item.hostVersion === right[index]?.hostVersion,
  );
};

const sameLoad = (left: ActivityLoadState, right: ActivityLoadState) =>
  left.loading === right.loading &&
  left.error === right.error &&
  sameCompatibility(left.compatibility, right.compatibility);

/** The owners' combined load on one computer; it re-renders only when that combination changes. */
export function useActivityLoad(hostId: string | undefined, owners: readonly string[]): ActivityLoadState {
  return useStore(activityLoadsStore, (loads) => combine(loads, hostId, owners), sameLoad);
}
