import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ImageIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import type { ArtifactItem, ArtifactScope } from '../../../../../types/artifacts';
import { artifactPreviewState } from '../_lib/artifactPreviewState';
import { artifactBlob, fetchArtifacts } from '../_lib/artifactsApi';
import { artifacts } from '../_lib/artifactsStore';
import type { ArtifactView } from '../_lib/artifactView';
import { openArtifact as openArtifactWith } from '../_lib/openArtifact';
import { artifactTab } from './ArtifactPreviewPanel';

/** Open supported artifacts in Author when installed. */
export function openArtifact(props: WebPluginSlotProps, path: string, scope: ArtifactScope = 'artifacts'): void {
  openArtifactWith(props, path, scope, artifactTab);
}

/**
 * Files outside the pushed list (temporary, or linked) fetch on open and whenever the artifact channel pushes a snapshot.
 * A failed read keeps the last files and its `errorState`; `retry` reads this scope again.
 */
export function useTemporaryFiles(
  sessionId: string | null,
  enabled: boolean,
  scope: ArtifactScope = 'temporary',
): { snapshot: ArtifactView | undefined; retry: () => void } {
  const snapshot = useStore(artifacts.store, (state) => artifacts.select(state, sessionId));
  const [temporary, setTemporary] = useState<ArtifactView & { sessionId: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (sessionId === null || !enabled) return;
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const result = await fetchArtifacts(sessionId, controller.signal, scope);
        if (!controller.signal.aborted) setTemporary({ ...result, sessionId });
      } catch (error) {
        if (!controller.signal.aborted)
          setTemporary((before) => ({
            ...(before?.sessionId === sessionId ? before : { items: [] }),
            sessionId,
            errorState: artifactPreviewState(error),
          }));
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [sessionId, enabled, scope, snapshot, attempt]);
  return {
    snapshot: temporary?.sessionId === sessionId ? temporary : undefined,
    retry: () => setAttempt((value) => value + 1),
  };
}

/** No thumbnail request until its image cell intersects the scrolling inventory. */
export function ArtifactThumbnail({
  sessionId,
  item,
  scope = 'artifacts',
}: {
  sessionId: string;
  item: ArtifactItem;
  scope?: ArtifactScope;
}) {
  const cell = useRef<HTMLSpanElement>(null);
  const [loaded, setLoaded] = useState<{ revision: string; url: string }>();
  const revision = `${scope}:${sessionId}:${item.path}:${item.modifiedAt}:${item.size}`;
  useEffect(() => {
    const element = cell.current;
    if (!element) return;
    const controller = new AbortController();
    let url: string | undefined;
    const load = () => {
      void artifactBlob(sessionId, item.path, controller.signal, scope)
        .catch(() => null)
        .then((blob) => {
          if (!blob || controller.signal.aborted || blob.size > 5 * 1024 * 1024 || !blob.type.startsWith('image/')) {
            return;
          }
          url = URL.createObjectURL(blob);
          setLoaded({ revision, url });
        });
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              observer?.disconnect();
              load();
            }
          });
    if (observer) observer.observe(element);
    else load();
    return () => {
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sessionId, item.path, revision, scope]);
  return (
    <span ref={cell} className="flex h-full w-full items-center justify-center">
      {loaded?.revision === revision ? (
        <img src={loaded.url} alt="" className="h-full w-full object-cover" />
      ) : (
        <ImageIcon aria-hidden className="size-8" />
      )}
    </span>
  );
}
