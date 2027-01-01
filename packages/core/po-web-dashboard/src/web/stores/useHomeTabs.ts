import {
  HOME_TABS_CALL,
  HOME_TABS_REVISION,
  parseHomeTabsSnapshot,
  type HomeTabsSnapshot,
} from '@agimon-ai/po-core/sessionProtocol';
import { hostRevisionTopic, subscribeHubRevision } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import { subscribeHubConnection } from '../lib/protocolHubSocket';
import { invokeServerMethod, onHostConnected, transportForHost } from '../lib/transport';
import { sessionsStore } from './sessionsStore';

const LOCAL = 'local';

/**
 * Each computer's Home tabs by id, read again when one changes or its connection returns. A failed read keeps
 * the last tabs while that computer is away. Tabs belong to the owner who read them, so a new owner starts empty.
 */
export function useHomeTabs(hostIds: readonly string[]): Readonly<Record<string, HomeTabsSnapshot>> {
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const key = JSON.stringify(
    [...new Set(hostIds)].sort().map((id) => [id, epochs?.[id === LOCAL ? 'default' : id] ?? 0]),
  );
  const [held, setHeld] = useState<{ key: string; tabs: Record<string, HomeTabsSnapshot> }>({ key, tabs: {} });
  useEffect(() => {
    const stops: (() => void)[] = [];
    for (const [id] of JSON.parse(key) as [string, number][]) {
      const hostId = id === LOCAL ? undefined : id;
      const invoke = hostId === undefined ? invokeServerMethod : transportForHost(hostId).invokeServerMethod;
      let latest: AbortController | undefined;
      const read = () => {
        latest?.abort();
        const controller = new AbortController();
        latest = controller;
        void invoke(HOME_TABS_CALL, controller.signal).then(
          (value) => {
            const snapshot = parseHomeTabsSnapshot(value);
            if (controller.signal.aborted || snapshot === null) return;
            setHeld((previous) => ({
              key,
              tabs: { ...(previous.key === key ? previous.tabs : {}), [id]: snapshot },
            }));
          },
          // An older computer has no Home tabs, and one that is away is read again when it returns.
          () => undefined,
        );
      };
      read();
      stops.push(
        subscribeHubRevision(hostRevisionTopic(HOME_TABS_REVISION, hostId), read),
        onHostConnected(hostId, read),
        subscribeHubConnection((connectedHostId, connected) => {
          if (connected && connectedHostId === hostId) read();
        }),
        () => latest?.abort(),
      );
    }
    return () => {
      for (const stop of stops) stop();
    };
  }, [key]);
  return useMemo(() => (held.key === key ? held.tabs : {}), [held, key]);
}
