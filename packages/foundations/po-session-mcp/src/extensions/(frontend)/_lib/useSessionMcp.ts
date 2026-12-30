import { hubRevision, subscribeHubRevision, workspaceRevisionTopic } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { SessionMcpActivitySnapshot } from '../../../types/sessionMcp';
import { readSessionMcpActivity } from './sessionMcpApi';

/**
 * Whether each session has remote MCP clients, as its last activity read said. The MCP tab and dock
 * face show only for those; the overlay watcher keeps the focused session's entry current.
 */
export const sessionMcpEnabled = new Store<Readonly<Record<string, boolean>>>({});

export function isSessionMcpEnabled(sessionId: string | null): boolean {
  return sessionId !== null && sessionMcpEnabled.state[sessionId] === true;
}

export function useSessionMcpEnabled(sessionId: string | null): boolean {
  return useStore(sessionMcpEnabled, (state) => sessionId !== null && state[sessionId] === true);
}

export interface SessionMcpViewState {
  snapshot?: SessionMcpActivitySnapshot;
  loading: boolean;
  error?: string;
  before?: number;
  showLatest: () => void;
  loadOlder: () => void;
  refresh: () => void;
}

/** One host request stream feeds both MCP surfaces. Old session responses never cross a route change. */
export function useSessionMcp(workspaceId: string | undefined, sessionId: string | undefined): SessionMcpViewState {
  const revisionTopic = workspaceRevisionTopic(workspaceId ?? '', `session-mcp:${sessionId ?? ''}`);
  const revision = useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
  const key = JSON.stringify([workspaceId, sessionId]);
  const [page, setPage] = useState<{ key: string; before?: number }>({ key });
  const before = page.key === key ? page.before : undefined;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    before?: number;
    snapshot?: SessionMcpActivitySnapshot;
    error?: string;
  }>();
  useEffect(() => {
    if (workspaceId === undefined || sessionId === undefined) return;
    let disposed = false;
    const read = async (): Promise<void> => {
      const response = await readSessionMcpActivity(workspaceId, sessionId, before);
      if (disposed) return;
      if ('activity' in response && sessionMcpEnabled.state[sessionId] !== response.activity.enabled) {
        const enabled = response.activity.enabled;
        sessionMcpEnabled.setState((state) => ({ ...state, [sessionId]: enabled }));
      }
      setResult((previous) => {
        const next =
          'activity' in response
            ? { key, before, snapshot: response.activity }
            : { key, before, snapshot: previous?.key === key ? previous.snapshot : undefined, error: response.error };
        // An unchanged answer keeps the same object, so the cockpit does not re-render.
        return previous !== undefined && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
      });
    };
    void read();
    return () => {
      disposed = true;
    };
  }, [key, workspaceId, sessionId, before, retry, revision]);
  const current = result?.key === key ? result : undefined;
  return {
    snapshot: current?.snapshot,
    loading: current === undefined || current.before !== before,
    error: current?.error,
    before,
    showLatest: () => setPage({ key }),
    loadOlder: () => {
      if (current?.snapshot?.nextBefore !== undefined) setPage({ key, before: current.snapshot.nextBefore });
    },
    refresh: () => setRetry((value) => value + 1),
  };
}
