import type { ToolInlineRetentionSource } from '@agimon-ai/po-core/web';
import { useMemo, useSyncExternalStore } from 'react';

import { pluginToolRenderer } from '../lib/pluginRegistry';
import type { TimelineEntry, ToolEntry } from '../lib/sessionModel';
import { useWebPluginRegistry } from './useWebPluginRegistry';

/** One subscription per source, never one per tool call. Values identify navigable requests. */
export function useInlineRetention(
  sessionId: string | null,
  entries: readonly TimelineEntry[],
  statuses: Readonly<Record<string, string>>,
): ReadonlyMap<string, string | undefined> {
  const registry = useWebPluginRegistry();
  const store = useMemo(() => {
    const sources = new Map<ToolInlineRetentionSource, ToolEntry[]>();
    for (const entry of entries) {
      if (entry.kind !== 'tool') continue;
      const source = pluginToolRenderer(entry.name, statuses, entry.result?.details)?.inlineRetentionSource;
      if (!source) continue;
      const group = sources.get(source) ?? [];
      group.push(entry);
      sources.set(source, group);
    }
    const read = () => {
      const retained = new Map<string, string | undefined>();
      if (sessionId)
        for (const [source, tools] of sources)
          for (const tool of tools) {
            if (source.shouldRetainInline(sessionId, tool)) retained.set(tool.id, source.requestId?.(sessionId, tool));
          }
      return JSON.stringify([...retained]);
    };
    let snapshot = read();
    return {
      snapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        if (!sessionId || !sources.size) return () => {};
        const update = () => {
          const next = read();
          if (next === snapshot) return;
          snapshot = next;
          listener();
        };
        const stops = [...sources.keys()].map((source) => source.subscribe(sessionId, update));
        update();
        return () => stops.forEach((stop) => stop());
      },
    };
  }, [sessionId, entries, statuses, registry]);
  // Streaming replaces entries on every token. Keep observers and memoized turns stable until membership changes.
  const key = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return useMemo(
    () =>
      new Map<string, string | undefined>(
        (JSON.parse(key) as [string, string | null][]).map(([id, request]) => [id, request ?? undefined]),
      ),
    [key],
  );
}
