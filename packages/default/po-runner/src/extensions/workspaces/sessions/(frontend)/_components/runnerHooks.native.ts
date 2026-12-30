import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { fetchRunnerLog } from '../_lib/logApi.native';
import { runners } from '../_lib/runnersStore.native';

export function useRunners(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = runners.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => runners.select(runners.store.state, sessionId));
}

/** Pause finite reads and clocks while native is not active; entering active refreshes immediately. */
export function useRunnerForeground() {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = AppState.addEventListener('change', listener);
    return () => subscription.remove();
  }, []);
  return useSyncExternalStore(subscribe, () => AppState.currentState === 'active');
}

/** Native uses finite reads instead of browser SSE. Read a bounded tail through the host's sealed transport. */
export function useRunnerTail(sessionId: string | null, runId: string, running: boolean) {
  const foreground = useRunnerForeground();
  const [tail, setTail] = useState<{ id: string; text: string }>();
  useEffect(() => {
    if (sessionId === null || !running || !foreground) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const result = await fetchRunnerLog(sessionId, runId, { lines: 5 }, controller.signal);
        if (controller.signal.aborted) return;
        if ('slice' in result) {
          const text = result.slice.text
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1);
          if (text !== undefined) setTail({ id: `${sessionId}:${runId}`, text });
          if (!result.slice.running) return;
        }
      } catch {
        // A glance keeps the last known output when a read is unavailable.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void read(), 2_000);
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, runId, running, foreground]);
  return running && tail?.id === `${sessionId}:${runId}` ? tail.text : undefined;
}
