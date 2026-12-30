import type { Store } from '@tanstack/store';

/** Keeps the same state object when nothing changed, so a repeated report never re-renders the app. */
export function patchStore<S extends object>(store: Store<S>, patch: Partial<S>): void {
  store.setState((current) =>
    (Object.keys(patch) as (keyof S)[]).every((key) => Object.is(current[key], patch[key]))
      ? current
      : { ...current, ...patch },
  );
}
