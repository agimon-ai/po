import type { WebTemplateContribution } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useCallback, type ComponentProps, type Dispatch, type SetStateAction } from 'react';

const states = new Map<string, unknown>();

/** Memory only. Keys include the form and its resource, never the selected template. */
export function dashboardStateFor<T>(key: string, initial: T | (() => T)): Store<T> {
  let store = states.get(key) as Store<T> | undefined;
  if (store === undefined) {
    store = new Store(typeof initial === 'function' ? (initial as () => T)() : initial);
    states.set(key, store);
  }
  return store;
}

/** The store is also exposed for synchronous admission checks in event handlers. */
export function useDashboardState<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>, Store<T>] {
  const store = dashboardStateFor(key, initial);
  const value = useStore(store);
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      store.setState((previous) => (typeof next === 'function' ? (next as (value: T) => T)(previous) : next));
    },
    [store],
  );
  return [value, set, store];
}

/** Test seam. Existing subscribers must be unmounted before resetting. */
export function resetDashboardState(): void {
  states.clear();
}

export type DashboardHostInventory = ComponentProps<WebTemplateContribution['app']>['hostInventory'];

export function useHostInventory(): DashboardHostInventory {
  return useDashboardState<DashboardHostInventory>('hosts/inventory', undefined)[0];
}
