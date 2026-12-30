import {
  createApiClient,
  sessionApiAddress,
  useT,
  type BrainServicesSnapshot,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { api } from '../../../../../generated/client';
import { routes } from '../../../../types/apiRoutes';
import {
  BRAIN_SESSION_GRAPH_KINDS,
  type BrainGraphKind,
  type BrainMcpNodeDetail,
  type BrainPeersGraph,
  type BrainSessionGraph,
  type BrainSessionGraphKind,
} from '../../../../types/brainGraph';
import { helpBrainNodeActionsSlot } from '../../../../types/brainNodeActions';
import { BrainView, type PromptTextQuery } from '../../../workspaces/sessions/(frontend)/fill/_components/BrainView';

// One Brain tab per session. Asking for a view while it is open moves the open tab to that view.
const BRAIN_TAB_ID = 'help-brain-map';
export type BrainTabRequest = { graph: BrainGraphKind; selection?: string };
const tabRequests = new Map<string, BrainTabRequest>();
const tabListeners = new Set<() => void>();
const subscribeTabRequests = (listener: () => void) => {
  tabListeners.add(listener);
  return () => tabListeners.delete(listener);
};

function BrainTabPanel(props: WebPluginSlotProps) {
  const initialGraph = tabRequests.get(props.sessionId ?? '')?.graph;
  return <BrainPage {...props} chrome="tab" {...(initialGraph ? { initialGraph } : {})} />;
}

export function openBrainTab(
  { sessionId, openTransientTab }: Pick<WebPluginSlotProps, 'sessionId' | 'openTransientTab'>,
  target?: 'prompt' | BrainTabRequest,
) {
  if (target) {
    const request: BrainTabRequest = typeof target === 'string' ? { graph: target } : { ...target };
    tabRequests.set(sessionId ?? '', request);
    for (const listener of tabListeners) listener();
  }
  openTransientTab({
    id: BRAIN_TAB_ID,
    label: 'Brain',
    translateLabel: (translate) => translate('help.brain.title', 'Brain'),
    panel: BrainTabPanel,
  });
}

const pendingScope = { id: 'pending', level: 'host' } as const;
const emptyServices: BrainServicesSnapshot = {
  scope: pendingScope,
  scopes: [],
  packages: [],
  services: [],
  consumers: [],
  edges: [],
  diagnostics: [],
};

type Snapshot = {
  target: string;
  client: typeof api.host;
  services: BrainServicesSnapshot;
  state: 'populated' | 'loading' | 'empty' | 'error';
};

type SessionGraphs = {
  client: typeof api.host;
  revision: number;
  data: Partial<Record<BrainSessionGraphKind, BrainSessionGraph | 'error'>>;
  peers?: BrainPeersGraph | 'error';
};
type SimulationSnapshot = { target: string; enabled?: boolean; pending: boolean; error?: 'read' | 'change' };
export function BrainPage(
  props: Partial<WebPluginSlotProps> &
    Pick<WebPluginSlotProps, 'sessionId'> & {
      initialGraph?: BrainGraphKind;
      chrome?: 'page' | 'tab';
    },
) {
  const {
    sessionId,
    workspaceId,
    dashboardApi,
    listSessions,
    openSession,
    slotData,
    initialGraph,
    chrome = 'page',
  } = props;
  const t = useT();
  const hostRequest = dashboardApi?.request;
  const target = sessionId
    ? `session:${sessionId}`
    : workspaceId
      ? `workspace:${workspaceId}`
      : `host:${dashboardApi?.key ?? 'unbound'}`;
  const scoped = Boolean(sessionId || workspaceId);
  const readTabRequest = () => tabRequests.get(sessionId ?? '');
  const tabRequest = useSyncExternalStore(subscribeTabRequests, readTabRequest, readTabRequest);
  const client = useMemo(() => {
    if (sessionId) return api.session(sessionId);
    if (workspaceId) return api.workspace(workspaceId);
    // Host paths name no host on the wire. Only the shell's page-bound request may send them.
    return (
      hostRequest &&
      createApiClient(routes, {
        scopes: ['host'],
        basePath: 'brain',
        transport: hostRequest,
        sessionAddress: sessionApiAddress,
      }).host
    );
  }, [sessionId, workspaceId, hostRequest, target]);
  const [revision, refresh] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [simulation, setSimulation] = useState<SimulationSnapshot>();
  const [sessionGraphs, setSessionGraphs] = useState<SessionGraphs>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    lifetime.current = controller;
    if (scoped) {
      setSimulation({ target, pending: true });
      void client
        .simulation({ signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          if (!result.ok || typeof result.data?.enabled !== 'boolean') throw new Error('Simulation unavailable.');
          setSimulation({ target, enabled: result.data.enabled, pending: false });
        })
        .catch(() => {
          if (!controller.signal.aborted) setSimulation({ target, pending: false, error: 'read' });
        });
    } else setSimulation(undefined);
    setSnapshot((previous) =>
      previous?.target === target && previous.client === client ? { ...previous, state: 'loading' } : undefined,
    );
    void client
      .services({ signal: controller.signal })
      .then((services) => {
        if (!services.ok) throw new Error('Brain snapshot unavailable.');
        if (controller.signal.aborted) return;
        setSnapshot({
          target,
          client,
          services: services.data,
          state:
            services.data.services.length ||
            services.data.consumers.length ||
            services.data.packages.length ||
            services.data.clientPackages?.length
              ? 'populated'
              : 'empty',
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSnapshot({ target, client, services: emptyServices, state: 'error' });
      });
    return () => {
      controller.abort();
      if (lifetime.current === controller) lifetime.current = undefined;
    };
  }, [client, scoped, target, revision]);
  useEffect(() => {
    if (!sessionId || !client) {
      setSessionGraphs(undefined);
      return;
    }
    const controller = new AbortController();
    // Each map reads independently, so one failing read never hides the others.
    const settle = (patch: Partial<Pick<SessionGraphs, 'data' | 'peers'>>) => {
      if (controller.signal.aborted) return;
      setSessionGraphs((previous) => {
        const current = previous?.client === client && previous.revision === revision ? previous : undefined;
        return { ...current, ...patch, client, revision, data: { ...current?.data, ...patch.data } };
      });
    };
    void client
      .peers({ signal: controller.signal })
      .then((result) => {
        if (!result.ok || !result.data) throw new Error('Peer information unavailable.');
        settle({ peers: result.data });
      })
      .catch(() => settle({ peers: 'error' }));
    for (const kind of BRAIN_SESSION_GRAPH_KINDS)
      void client[kind]({ signal: controller.signal })
        .then((result) => {
          if (!result.ok || !result.data) throw new Error('Session graph unavailable.');
          settle({ data: { [kind]: result.data } });
        })
        .catch(() => settle({ data: { [kind]: 'error' } }));
    return () => controller.abort();
  }, [client, revision, sessionId]);
  const currentRead =
    sessionGraphs && sessionGraphs.client === client && sessionGraphs.revision === revision ? sessionGraphs : undefined;
  const sessionRead = (kind: BrainSessionGraphKind) => (sessionId ? (currentRead?.data[kind] ?? 'loading') : undefined);
  const current = snapshot?.target === target && snapshot.client === client ? snapshot : undefined;
  const state = current?.state ?? 'loading';
  const currentSimulation = simulation?.target === target ? simulation : undefined;
  async function changeSimulation(enabled: boolean) {
    const controller = lifetime.current;
    if (
      !client ||
      !scoped ||
      !controller ||
      controller.signal.aborted ||
      !currentSimulation ||
      currentSimulation.enabled === undefined ||
      currentSimulation.pending
    )
      return;
    setSimulation({ ...currentSimulation, pending: true, error: undefined });
    try {
      const result = await client.setSimulation({ body: { enabled }, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!result.ok || typeof result.data?.enabled !== 'boolean') throw new Error('Simulation unavailable.');
      setSimulation({ target, enabled: result.data.enabled, pending: false });
    } catch {
      if (!controller.signal.aborted)
        setSimulation({
          ...currentSimulation,
          pending: false,
          error: 'change',
        });
    }
  }
  // The peer endpoint returns host-local ids. Reachability alone does not grant navigation.
  const hostPrefix = sessionId?.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu)?.[0] ?? '';
  const peerSessionAction = (peerId: string) => {
    if (!sessionId || !openSession || !listSessions || !peerId || peerId.includes('/')) return;
    const targetId = `${hostPrefix}${peerId}`;
    const allowed = () => targetId !== sessionId && listSessions().some(({ id }) => id === targetId);
    return allowed()
      ? () => {
          if (allowed()) openSession(targetId);
        }
      : undefined;
  };
  const nodeActions = useMemo(
    () =>
      (slotData?.(helpBrainNodeActionsSlot) ?? []).map((fill) => ({
        id: fill.data.id,
        label: fill.data.label,
        matches: (node: Parameters<typeof fill.data.matches>[0]) => fill.data.matches(node),
        run: (node: Parameters<typeof fill.data.run>[0]) => fill.data.run(node, props as WebPluginSlotProps),
      })),
    [slotData, props],
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <BrainView
        key={target}
        chrome={chrome}
        scope={sessionId ? 'session' : workspaceId ? 'workspace' : 'host'}
        {...(initialGraph ? { initialGraph } : {})}
        graphRequest={tabRequest}
        services={current?.services ?? emptyServices}
        state={client ? state : 'error'}
        lifecycle={sessionRead('lifecycle')}
        prompt={sessionRead('prompt')}
        skills={sessionRead('skills')}
        peers={sessionId ? (currentRead?.peers ?? 'loading') : undefined}
        peerSessionAction={peerSessionAction}
        nodeActions={nodeActions}
        refreshing={state === 'loading'}
        onRefresh={client ? () => refresh((value) => value + 1) : undefined}
        {...(sessionId && client
          ? {
              onReadPromptText: async (query: PromptTextQuery, signal: AbortSignal) => {
                const result = await client.promptText({ query, signal });
                if (!result.ok || !result.data) throw new Error('Prompt text unavailable.');
                return result.data.text;
              },
              onReadMcpNodeDetail: async (
                query: { nodeId: string; revision: number },
                signal: AbortSignal,
              ): Promise<BrainMcpNodeDetail> => {
                const result = await client.nodeDetail({ query, signal });
                if (!result.ok || !result.data) {
                  throw new Error(`Node detail unavailable (${result.status}).`);
                }
                return result.data;
              },
            }
          : {})}
        simulation={
          scoped
            ? {
                enabled: currentSimulation?.enabled ?? false,
                pending: currentSimulation?.pending !== false || currentSimulation.enabled === undefined,
                error:
                  currentSimulation?.error === 'read'
                    ? t('help.brain.simulationReadFailed', 'Simulation could not be read. Refresh to try again.')
                    : currentSimulation?.error === 'change'
                      ? t(
                          'help.brain.simulationChangeFailed',
                          'Simulation could not be changed. Your graph is unchanged.',
                        )
                      : undefined,
                onChange: changeSimulation,
              }
            : undefined
        }
      />
    </div>
  );
}
