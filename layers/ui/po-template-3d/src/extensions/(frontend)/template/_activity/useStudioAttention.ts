import {
  menuStore,
  pluginActivityGroups,
  railRestartStore,
  sessionsStore,
  useActiveSession,
  useToolPrompt,
  useWebPluginRegistry,
  type SessionMeta,
} from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { classifyAttention } from '../_domain/attention';
import type { StudioStation } from '../_views/StudioTwoDFloorView';

type Summary = SessionMeta['summary'];

// Subscribe to individual group counts. A change from approval to feedback can leave the total unchanged.
function useSources(sessions: readonly Summary[]) {
  const revision = useWebPluginRegistry();
  const sourceKey = JSON.stringify({ revision, ids: sessions.map(({ id }) => id) });
  const sources = useMemo(() => {
    return (JSON.parse(sourceKey) as { ids: string[] }).ids.map((id) =>
      pluginActivityGroups(id).flatMap(({ name, attentionCountSource }) =>
        attentionCountSource ? [{ id, name, source: attentionCountSource }] : [],
      ),
    );
  }, [sourceKey]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const stops = sources.flatMap((items) => items.map(({ source, id }) => source.subscribe(id, notify)));
      return () => stops.forEach((stop) => stop());
    },
    [sources],
  );
  const snapshot = () => sources.flatMap((items) => items.map(({ source, id }) => source.getSnapshot(id))).join(':');
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return sources;
}

export function useStudioAttention(sessions: readonly Summary[]) {
  const sources = useSources(sessions);
  const { activeId, byId } = useStore(sessionsStore);
  const restarts = useStore(railRestartStore);
  const dialog = useActiveSession((state) => state.dialog);
  const claimed = useStore(menuStore, (state) => state.claimed);
  const prompt = useToolPrompt();

  return new Map(
    sessions.map((summary, index) => {
      const sessionId = summary.id;
      const meta = byId[sessionId];
      const contributedCounts = new Map<string, number>();
      for (const { source, name } of sources[index]!) {
        const count = source.getSnapshot(sessionId);
        if (Number.isSafeInteger(count) && count > (contributedCounts.get(name) ?? 0))
          contributedCounts.set(name, count);
      }
      const restarting = restarts[sessionId]?.restarting === true;
      const card = classifyAttention({
        sessionId,
        activeId,
        attach: meta?.attach ?? 'detached',
        canInteract: meta?.canInteract === true,
        summary,
        restarting,
        contributedCounts,
        dialog: dialog && {
          method: dialog.method,
          menuClaimed: claimed?.dialogId === dialog.id,
          toolClaimed: prompt?.dialog.id === dialog.id,
        },
      });
      const working =
        !summary.dormant &&
        (summary.phase !== 'idle' || summary.backgroundWorkActive === true || summary.activity?.tone === 'running');
      const tone: StudioStation['tone'] = card.failed
        ? 'failure'
        : card.offline || restarting
          ? 'neutral'
          : card.waiting
            ? 'attention'
            : working
              ? 'working'
              : 'neutral';
      const status = card.offline
        ? 'Offline (cached)'
        : restarting
          ? 'Restarting…'
          : card.failed
            ? 'Failed'
            : card.waiting
              ? card.waiting + (card.waiting === 1 ? ' needs attention' : ' need attention')
              : (summary.activity?.label ?? (working ? 'Working' : 'Idle'));
      return [
        sessionId,
        { ...card, tone, status, cached: card.offline, canApprove: card.groups.has('approval') },
      ] as const;
    }),
  );
}
