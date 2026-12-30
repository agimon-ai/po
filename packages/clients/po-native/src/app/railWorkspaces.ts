import { t, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/native';
import {
  buildRailWorkspaces,
  reuseRailWorkspaces,
  splitHostId,
  railParentIds,
  sessionPortraits,
  sessionsStore,
  useRailEntries,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useMemo, useRef } from 'react';

import { useSessionAvatars } from './sessionAvatars';
const NO_RESTARTS = {};
const NO_HOSTS: readonly { host: { id: string }; status: string }[] = [];

/**
 * The cockpit rail's workspaces and session cards, built by the same model.
 *
 * Built once per change that the cards show; each card's LiveDuration ages its own clock.
 *
 * ponytail: no restart state, since the phone cannot restart a session yet. Add it with that feature.
 */
export function useRailWorkspaces(
  hosts: readonly { host: { id: string }; status: string }[] = NO_HOSTS,
  pinnedIds?: ReadonlySet<string>,
): readonly WebTemplateRailWorkspace[] {
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useRailEntries();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const workspaceOrder = useStore(workspacesStore, (state) => state.order);
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  const avatarUrls = useSessionAvatars(order, byId);
  const portraits = useStore(sessionPortraits, (state) => state);

  const previousRef = useRef<readonly WebTemplateRailWorkspace[]>([]);

  return useMemo(() => {
    const next = retainLastKnown(
      buildRailWorkspaces({
        order,
        byId,
        activeId,
        workspaceOrder,
        workspacesById,
        nested: railParentIds(byId, order),
        now: Date.now(),
        restarts: NO_RESTARTS,
        avatarUrls,
        portraits,
        ...(pinnedIds === undefined ? {} : { pinnedIds }),
      }),
      hosts,
    );
    const reused = reuseRailWorkspaces(previousRef.current, next);
    previousRef.current = reused;
    return reused;
  }, [order, byId, activeId, workspaceOrder, workspacesById, hosts, avatarUrls, portraits, pinnedIds]);
}

/** Offline summaries remain in memory but no longer promise live activity. */
export function retainLastKnown(
  workspaces: readonly WebTemplateRailWorkspace[],
  hosts: readonly { host: { id: string }; status: string }[],
): readonly WebTemplateRailWorkspace[] {
  if (hosts.length === 0) return workspaces;
  const statusByHost = new Map<string, string>();
  for (const entry of hosts) statusByHost.set(entry.host.id, entry.status);
  let anyWorkspaceChanged = false;
  const mapped = workspaces.map((workspace) => {
    let anySessionChanged = false;
    const sessions = workspace.sessions.map((session) => {
      const hostId = splitHostId(session.id)?.hostId;
      const status = hostId === undefined ? undefined : statusByHost.get(hostId);
      if (status === undefined || status === 'connected') return session;
      anySessionChanged = true;
      const { clock: _clock, waitingCount: _waiting, workflows: _runs, ...snapshot } = session;
      return {
        ...snapshot,
        status: t('native.sessionList.lastKnown', 'Last known'),
        active: false,
        awaitingInput: false,
        restarting: false,
      };
    });
    if (!anySessionChanged) return workspace;
    anyWorkspaceChanged = true;
    return { ...workspace, sessions };
  });
  return anyWorkspaceChanged ? mapped : workspaces;
}
