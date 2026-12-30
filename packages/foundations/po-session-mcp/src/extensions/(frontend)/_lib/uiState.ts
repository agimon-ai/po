import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useCallback, type Dispatch, type SetStateAction } from 'react';

/**
 * Form drafts that outlive a remount, such as a template switch, the way the
 * dashboard's own keyed state does. Web plugins may not import the dashboard.
 */
const states = new Map<string, unknown>();

/** Memory only. Keys include the form and its resource, never the selected template. */
export function uiStateFor<T>(key: string, initial: T | (() => T)): Store<T> {
  let store = states.get(key) as Store<T> | undefined;
  if (store === undefined) {
    store = new Store(typeof initial === 'function' ? (initial as () => T)() : initial);
    states.set(key, store);
  }
  return store;
}

/** The store is also exposed for synchronous admission checks in event handlers. */
export function useUiState<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>, Store<T>] {
  const store = uiStateFor(key, initial);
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
export function resetUiState(): void {
  states.clear();
}
