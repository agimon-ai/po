import type { WebPluginMount } from '@agimon-ai/po-core/web';
import {
  sessionsStore,
  setActiveSession,
  webPluginCompositionStore,
  webPluginMountState,
} from '@agimon-ai/po-web-dashboard';
import { QuickChat, useQuickChatSessions } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useLayoutEffect, useState } from 'react';

import { focusWebPluginStyles } from '../lib/pluginRuntime';

const HOST_MOUNT: WebPluginMount = { scope: 'host' };

/**
 * The desktop menu bar's quick chat, outside the template: it owns which session is open, keeps that choice while
 * newer activity arrives, and shows that session's plugin styles.
 */
export function QuickChatPage() {
  const [picked, setPicked] = useState<string | null>(null);
  const known = useStore(sessionsStore, (state) => picked !== null && picked in state.byId);
  const sessions = useQuickChatSessions(known ? picked : null);
  const selected = known ? picked : (sessions[0] ?? null);
  // Pin the first pick, or the replacement for a removed one, so newer activity elsewhere never switches it.
  if (selected !== picked) setPicked(selected);
  const workspaceId = useStore(sessionsStore, (state) =>
    selected === null ? undefined : state.byId[selected]?.summary.workspaceId,
  );
  const appMount = useStore(webPluginCompositionStore, (state) => state.template?.mount) ?? HOST_MOUNT;
  const ready = useStore(
    webPluginCompositionStore,
    (state) =>
      webPluginMountState(
        selected === null || workspaceId === undefined
          ? HOST_MOUNT
          : { scope: 'session', workspaceId, sessionId: selected },
        state,
      ).phase === 'ready',
  );
  useLayoutEffect(() => {
    setActiveSession(selected);
  }, [selected]);

  useLayoutEffect(() => {
    const mount: WebPluginMount =
      selected === null || workspaceId === undefined
        ? HOST_MOUNT
        : { scope: 'session', workspaceId, sessionId: selected };
    if (ready) focusWebPluginStyles(mount, appMount);
  }, [selected, workspaceId, ready, appMount]);

  return (
    <div className="h-screen w-screen">
      <QuickChat
        sessions={sessions}
        selectedId={selected}
        onSelect={setPicked}
        onOpenPo={() => window.location.assign('/')}
      />
    </div>
  );
}
