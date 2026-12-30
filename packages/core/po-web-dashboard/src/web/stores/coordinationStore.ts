import { hostRevisionTopic, PO_CLOUD_HOST_ID, subscribeHubRevision } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { createContext, useContext, useEffect, useRef } from 'react';

import { sessionDisplayName } from '../lib/assistantIdentity';
import { defaultHostId, splitHostId } from '../lib/hostIdentity';
import {
  getWorkspaceCoordination,
  setWorkspaceCoordination,
  setWorkspaceDecisionBoundary,
  setWorkspaceDelegationAuthority,
  type WorkspaceCoordinationRead,
} from '../lib/hubApi';
import type { OrgChartHost } from '../lib/orgChartModel';
import { onPairedHostsChanged, pairedHosts } from '../lib/pairedHosts';
import { subscribeHubConnection } from '../lib/protocolHubSocket';
import { accountStore } from './accountStore';
import { sessionsStore } from './sessionsStore';
import { workspaceHostLabelsStore, workspacesStore } from './workspacesStore';

type Read = Pick<OrgChartHost, 'coverage' | 'coordination'> & { busy?: boolean };
type WriteResult = { ok: true; refreshed: boolean } | { status?: number; error: string };
type Entry = {
  refresh(): Promise<Read | undefined>;
  write(workspace: string, token: string, action: 'approve' | 'clear'): Promise<WriteResult>;
  release(): void;
};
const initial: Read = { coverage: 'loading' };
const store = new Store<Readonly<Record<string, Read>>>({});
const entries = new Map<string, { entry: Entry; refs: number }>();

export const CoordinationHostInventory = createContext<readonly { id: string; name: string }[] | undefined>(undefined);

export const LOCAL_CHART_HOST = 'local';

export function chartAddress(workspaceId: string, sessionId?: string) {
  const workspace = splitHostId(workspaceId);
  return {
    host: workspace?.hostId ?? defaultHostId() ?? LOCAL_CHART_HOST,
    workspace: workspace?.localId ?? workspaceId,
    ...(sessionId === undefined ? {} : { session: splitHostId(sessionId)?.localId ?? sessionId }),
  };
}

export function coordinationHostId(host: string): string | undefined {
  return host === LOCAL_CHART_HOST ? undefined : host;
}

function retain(host: string): () => void {
  const existing = entries.get(host);
  if (existing) {
    existing.refs++;
  } else {
    const hostId = coordinationHostId(host);
    const set = (read: Read) => store.setState((previous) => ({ ...previous, [host]: read }));
    let request: AbortController | undefined;
    let disposed = false;
    let writeRequest: AbortController | undefined;
    const pairing = () => pairedHosts().find(({ grant }) => grant.hostId === hostId);
    let identity = pairing();
    let account = accountStore.state.status;
    let latestRead: Promise<Read | undefined>;
    const fetchRead = async (): Promise<Read | undefined> => {
      if (disposed) return undefined;
      request?.abort();
      if (host === PO_CLOUD_HOST_ID) {
        const unsupported = { coverage: 'unsupported' } as const;
        set(unsupported);
        return unsupported;
      }
      const controller = new AbortController();
      request = controller;
      const previous = store.state[host];
      set(previous?.coordination ? { ...previous, coverage: 'stale', busy: true } : { ...initial, busy: true });
      let read: WorkspaceCoordinationRead;
      try {
        read = await getWorkspaceCoordination(hostId, controller.signal);
      } catch {
        return undefined;
      }
      if (controller.signal.aborted || disposed || identity !== pairing() || account !== accountStore.state.status)
        return undefined;
      if (read.coverage === 'denied') writeRequest?.abort();
      const next: Read =
        read.coverage === 'offline' && previous?.coordination
          ? { coverage: 'stale', coordination: previous.coordination }
          : read;
      set(next);
      return next;
    };
    const refresh = () => (latestRead = fetchRead());
    const reload = () => void refresh();
    const identityChanged = () => {
      const next = pairing();
      const status = accountStore.state.status;
      if (identity === next && account === status) return;
      request?.abort();
      writeRequest?.abort();
      identity = next;
      account = status;
      set(initial);
      // A pairing replacement can bind its new transport after notifying this subscriber.
      queueMicrotask(reload);
    };
    const stopIdentity = onPairedHostsChanged(identityChanged);
    const { unsubscribe: stopAccount } = accountStore.subscribe(identityChanged);
    const stopRevision = subscribeHubRevision(hostRevisionTopic('workspace-coordination', hostId), reload);
    const stopConnection = subscribeHubConnection((id, connected) => {
      if (id !== hostId || host === PO_CLOUD_HOST_ID) return;
      if (connected) reload();
      else {
        request?.abort();
        const previous = store.state[host];
        set(previous?.coordination ? { ...previous, coverage: 'stale', busy: false } : { coverage: 'offline' });
      }
    });
    window.addEventListener('focus', reload);
    const write: Entry['write'] = async (workspace, token, action) => {
      const current = store.state[host];
      const reviewed =
        current?.coverage === 'live'
          ? current.coordination?.reviews.find(
              ({ coordinatorWorkspaceId, reviewToken }) =>
                coordinatorWorkspaceId === workspace && reviewToken === token,
            )
          : undefined;
      if (writeRequest || !reviewed?.permittedActions[action])
        return { status: 412, error: 'The reviewed outcome changed. Refresh before submitting.' };
      if (hostId !== undefined && identity === undefined)
        return { status: 403, error: 'Repository approval is read-only on this connection.' };
      const controller = new AbortController();
      writeRequest = controller;
      try {
        const result = await setWorkspaceCoordination(
          hostId,
          workspace,
          token,
          action === 'clear' ? null : { members: reviewed.proposedMemberIds },
          controller.signal,
        );
        if (controller.signal.aborted) return { error: 'Access changed. Refresh before continuing.' };
        if ('ok' in result) {
          // A revision from this write can supersede its readback. Use the newest read, not the aborted one.
          let pending = refresh();
          let read = await pending;
          while (!controller.signal.aborted && pending !== latestRead) {
            pending = latestRead;
            read = await pending;
          }
          return {
            ok: true,
            refreshed: !controller.signal.aborted && read?.coverage === 'live' && store.state[host] === read,
          };
        }
        if (result.status === 401 || result.status === 403) {
          request?.abort();
          set({ coverage: 'denied' });
        }
        return result;
      } catch {
        if (!controller.signal.aborted) await refresh();
        return { error: 'Could not confirm the change. Review the current outcome before trying again.' };
      } finally {
        writeRequest = undefined;
      }
    };
    entries.set(host, {
      entry: {
        refresh,
        write,
        release() {
          disposed = true;
          request?.abort();
          writeRequest?.abort();
          stopRevision();
          stopConnection();
          stopIdentity();
          stopAccount();
          window.removeEventListener('focus', reload);
          store.setState((state) => {
            const others = { ...state };
            delete others[host];
            return others;
          });
        },
      },
      refs: 1,
    });
    reload();
  }
  return () => {
    const current = entries.get(host);
    if (!current || --current.refs > 0) return;
    queueMicrotask(() => {
      if (entries.get(host) !== current || current.refs > 0) return;
      entries.delete(host);
      current.entry.release();
    });
  };
}

export function refreshCoordination(host: string): Promise<Read | undefined> {
  return entries.get(host)?.entry.refresh() ?? Promise.resolve(undefined);
}

export function submitCoordination(
  host: string,
  workspace: string,
  token: string,
  action: 'approve' | 'clear',
): Promise<WriteResult> {
  return (
    entries.get(host)?.entry.write(workspace, token, action) ?? Promise.resolve({ error: 'The host is not available.' })
  );
}

export async function submitDecisionBoundary(
  host: string,
  workspace: string,
  token: string,
  decisionBoundary: string | null,
): Promise<WriteResult> {
  const hostId = coordinationHostId(host);
  const controller = new AbortController();
  try {
    const result = await setWorkspaceDecisionBoundary(hostId, workspace, token, decisionBoundary, controller.signal);
    if ('ok' in result) {
      const read = await refreshCoordination(host);
      return { ok: true, refreshed: read?.coverage === 'live' };
    }
    return result;
  } catch {
    await refreshCoordination(host);
    return { error: 'Could not confirm the decision boundary change. Refresh before trying again.' };
  }
}

export async function submitDelegationAuthority(
  host: string,
  workspace: string,
  token: string,
  delegationAuthorityWorkspaceId: string | null,
): Promise<WriteResult> {
  const hostId = coordinationHostId(host);
  const controller = new AbortController();
  try {
    const result = await setWorkspaceDelegationAuthority(
      hostId,
      workspace,
      token,
      delegationAuthorityWorkspaceId,
      controller.signal,
    );
    if ('ok' in result) {
      const read = await refreshCoordination(host);
      return { ok: true, refreshed: read?.coverage === 'live' };
    }
    return result;
  } catch {
    await refreshCoordination(host);
    return { error: 'Could not confirm the delegation authority change. Refresh before trying again.' };
  }
}

export function useCoordinationHosts(
  suppliedInventory?: readonly { id: string; name: string }[],
  selectedHost?: string,
) {
  const inherited = useContext(CoordinationHostInventory);
  const inventory = suppliedInventory ?? inherited ?? [];
  const labels = useStore(workspaceHostLabelsStore, (state) => state);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  const sessions = useStore(sessionsStore, (state) => state.byId);
  const reads = useStore(store, (state) => state);
  const local = defaultHostId() ?? LOCAL_CHART_HOST;
  const names = {
    [local]: 'This host',
    ...labels,
    ...Object.fromEntries(inventory.map(({ id, name }) => [id === LOCAL_CHART_HOST ? local : id, name])),
  };
  const key = JSON.stringify(selectedHost === undefined ? Object.keys(names) : [selectedHost]);
  const retained = useRef(new Map<string, () => void>());
  useEffect(() => {
    const ids = new Set(JSON.parse(key) as string[]);
    const current = retained.current;
    for (const [id, release] of current)
      if (!ids.has(id)) {
        release();
        current.delete(id);
      }
    for (const id of ids) if (!current.has(id)) current.set(id, retain(id));
  }, [key]);
  useEffect(() => {
    const current = retained.current;
    return () => {
      for (const release of current.values()) release();
      current.clear();
    };
  }, []);
  return (JSON.parse(key) as string[]).map((id): OrgChartHost & { busy?: boolean } => ({
    id,
    name: names[id] ?? id,
    ...(reads[id] ?? initial),
    workspaces: Object.entries(workspaces).flatMap(([key, workspace]) => {
      const address = chartAddress(key);
      return address.host === id ? [{ id: address.workspace, name: workspace.name }] : [];
    }),
    sessions: Object.entries(sessions).flatMap(([key, { summary }]) => {
      if (summary.workspaceId === undefined) return [];
      const address = chartAddress(summary.workspaceId, key);
      return address.host === id && address.session !== undefined
        ? [
            {
              id: address.session,
              workspaceId: address.workspace,
              name: sessionDisplayName(summary) || address.session,
              dormant: summary.dormant,
              assistant: summary.bot !== undefined,
            },
          ]
        : [];
    }),
  }));
}
