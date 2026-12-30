import { useEffect, useState, useSyncExternalStore } from 'react';

import { artifactPreviewState } from '../_lib/artifactPreviewState';
import { fetchArtifacts } from '../_lib/artifactsApi.native';
import { artifactActivitySource, artifacts } from '../_lib/artifactsStore.native';
import type { ArtifactView } from '../_lib/artifactView';

/** A fresh grid read complements the live session channel and seeds a newly attached rail; a new `attempt` reads again. */
export function useArtifacts(sessionId: string | null, refreshOnMount = false, attempt = 0) {
  const snapshot = useSyncExternalStore(artifactActivitySource.subscribe, () =>
    artifacts.select(artifacts.store.state, sessionId),
  );
  useEffect(() => {
    if (sessionId === null) return;
    const before = artifacts.select(artifacts.store.state, sessionId);
    if (before.loaded && !refreshOnMount) return;
    const controller = new AbortController();
    void fetchArtifacts(sessionId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted)
          artifacts.update(sessionId, (current) => (current === before ? { ...next, loaded: true } : current));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          artifacts.update(sessionId, (current) =>
            current === before ? { ...current, loaded: true, errorState: artifactPreviewState(error) } : current,
          );
      });
    return () => controller.abort();
  }, [sessionId, refreshOnMount, attempt]);
  return snapshot;
}

/**
 * The files of the sessions this one started, read again whenever this session's own list changes.
 * A failed read lists none and keeps its `errorState`; the session's own files stay usable. `retry` reads again.
 */
export function useLinkedArtifacts(sessionId: string | null): { linked: ArtifactView | undefined; retry: () => void } {
  const snapshot = useSyncExternalStore(artifactActivitySource.subscribe, () =>
    artifacts.select(artifacts.store.state, sessionId),
  );
  const [linked, setLinked] = useState<ArtifactView & { sessionId: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (sessionId === null) return;
    const controller = new AbortController();
    void fetchArtifacts(sessionId, controller.signal, 'linked')
      .then((next) => {
        if (!controller.signal.aborted) setLinked({ ...next, sessionId });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLinked({ items: [], errorState: artifactPreviewState(error), sessionId });
      });
    return () => controller.abort();
  }, [sessionId, snapshot, attempt]);
  return {
    linked: linked?.sessionId === sessionId ? linked : undefined,
    retry: () => setAttempt((value) => value + 1),
  };
}

/**
 * Session temporary files, read only when an installed `artifacts.source` fill opts in with `temporary: true`.
 * A missing host temp folder resolves to an empty list without disturbing session artifacts.
 */
export function useTemporaryArtifacts(sessionId: string | null, enabled: boolean): ArtifactView | undefined {
  const snapshot = useSyncExternalStore(artifactActivitySource.subscribe, () =>
    artifacts.select(artifacts.store.state, sessionId),
  );
  const [temporary, setTemporary] = useState<ArtifactView & { sessionId: string }>();
  useEffect(() => {
    if (sessionId === null || !enabled) return;
    const controller = new AbortController();
    void fetchArtifacts(sessionId, controller.signal, 'temporary')
      .then((next) => {
        if (!controller.signal.aborted) setTemporary({ ...next, sessionId });
      })
      .catch(() => {
        // Temporary files are optional scratch; missing capability or trimmed folder yields an empty list.
        if (!controller.signal.aborted) setTemporary({ items: [], sessionId });
      });
    return () => controller.abort();
  }, [sessionId, enabled, snapshot]);
  return enabled && temporary?.sessionId === sessionId ? temporary : undefined;
}
