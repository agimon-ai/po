import {
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applySessionsSnapshot,
  applyWorkspacesSnapshot,
  bindHostTransport,
  createProtocolHubSocket,
  createProtocolLink,
  dispatchChannelFrame,
  dispatchHeldSessionChannel,
  dropHostThreads,
  dropSessionStore,
  dropTransientTabs,
  localHostId,
  markSocketClosed,
  sessionsStore,
  splitHostId,
  applyThreadTranscriptFrame,
  applyThreadFrame,
  threadStoreKey,
} from '@agimon-ai/po-web-dashboard';

import type { StartRelay } from '../lib/accountRelay';
import { passThroughTransport } from './cloudRuntime';
import { startProtocolRuntime, type ProtocolRuntime } from './protocolRuntime';

/** Keep the restricted directory on the hub and attach only the selected session. */
export const startRelayRuntime: StartRelay = (hostId, open, signal) => {
  const connect = (path: string) =>
    startProtocolRuntime(window.location, undefined, undefined, {
      hostId,
      openLink: createProtocolLink(location.origin, passThroughTransport, undefined, () => open(path)),
      restore: async () => !signal.aborted,
      onSignInRequired: () => () => undefined,
    });
  const hub = connect('/api/ws');
  const socket = createProtocolHubSocket(
    hub.client,
    {
      onAccess: (rights) => applySessionInteractions(rights, hostId),
      onLifecycle: (snapshots) => applySessionLifecycleSnapshot(snapshots, hostId),
      onSessions: (sessions) => applySessionsSnapshot({ sessions }, hostId),
      onWorkspaces: (workspaces) => applyWorkspacesSnapshot({ workspaces }, hostId),
      onNotice: () => undefined,
      onChannel(frame) {
        dispatchChannelFrame(frame);
        dispatchHeldSessionChannel(frame);
      },
      onThreadFrame(sessionId, threadId, frame) {
        if (!applyThreadTranscriptFrame(sessionId, threadId, frame))
          applyThreadFrame(threadStoreKey(sessionId, threadId), frame);
      },
      onOpen: () => undefined,
      onClose: () => markSocketClosed(hostId),
    },
    hostId,
  );
  const unbind = bindHostTransport(
    hostId,
    (frame) => socket.send(frame),
    (...args) => socket.invokePlugin(...args),
    (sessionId, threadId) => socket.watchThread(sessionId, threadId),
    (request, abort) => socket.readHome(request, abort),
  );
  // The dashboard removes its directory synchronously on revocation, before
  // our abort listener runs. Remember which transcripts we actually opened.
  const attached = new Set<string>();
  let focused: { id: string; workspace: string; runtime: ProtocolRuntime } | undefined;
  const sync = () => {
    const { activeId, byId } = sessionsStore.state;
    const id = activeId && splitHostId(activeId)?.hostId === hostId ? activeId : undefined;
    const workspace = id && byId[id]?.summary.workspaceId;
    if (focused && focused.id === id && focused.workspace === workspace) return;
    const previous = focused;
    focused = undefined;
    previous?.runtime.stop();
    if (!id || !workspace || signal.aborted) return;
    const runtime = connect(
      '/api/workspaces/' + localHostId(hostId, workspace) + '/sessions/' + localHostId(hostId, id) + '/ws',
    );
    attached.add(id);
    focused = { id, workspace, runtime };
    runtime.focus(id);
  };
  const subscription = sessionsStore.subscribe(sync);
  signal.addEventListener(
    'abort',
    () => {
      subscription.unsubscribe();
      focused?.runtime.stop();
      unbind();
      socket.close();
      hub.stop();
      for (const id of attached) {
        dropSessionStore(id);
        dropTransientTabs(id);
      }
      dropHostThreads(hostId);
      applySessionInteractions({}, hostId);
      applySessionLifecycleSnapshot({}, hostId);
      applySessionsSnapshot({ sessions: [] }, hostId);
      applyWorkspacesSnapshot({ workspaces: [] }, hostId);
    },
    { once: true },
  );
  sync();
};
