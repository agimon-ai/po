import { useCallback, useSyncExternalStore } from 'react';

/**
 * Whether the media query matches, re-rendering when it starts or stops matching.
 * False where `matchMedia` is missing (server render, jsdom), so callers treat
 * an unknown screen as the default layout.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (typeof globalThis.matchMedia !== 'function') return () => undefined;
      const list = globalThis.matchMedia(query);
      list.addEventListener('change', notify);
      return () => list.removeEventListener('change', notify);
    },
    [query],
  );
  const matches = useCallback(
    () => typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches,
    [query],
  );
  return useSyncExternalStore(subscribe, matches, () => false);
}
