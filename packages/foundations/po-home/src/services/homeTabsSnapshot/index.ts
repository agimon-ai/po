import type { PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';

import type { HomeTabsSnapshot } from '../../schemas/homeTabs';
import type { HomeTabsService } from '../homeTabsService/type';

const unavailable = (): HomeTabsSnapshot => ({ coverage: 'unavailable', tabs: [] });

/**
 * Home belongs to the host owner. Widgets may quote any session, so nobody else reads them. A plain browser tab
 * has no interactive channel, and the owner reads Home there too, so the channel is not checked.
 */
function ownsHome(caller: PoPluginCaller): boolean {
  return caller.hostOwner === true && !caller.signal?.aborted;
}

export async function homeTabsSnapshot(
  service: Pick<HomeTabsService, 'list'> | undefined,
  sessions: () => readonly PoHubSessionScope[],
  caller: PoPluginCaller,
): Promise<HomeTabsSnapshot> {
  if (!service || !ownsHome(caller)) return unavailable();
  const tabs = await service.list();
  if (!ownsHome(caller)) return unavailable();
  const names = new Map(
    sessions().map(({ sessionId, assistantLabel, name }) => [sessionId, assistantLabel || name] as const),
  );
  return {
    coverage: 'ready',
    tabs: tabs.map(({ id, title, requestedBy, widgets }) => ({
      id,
      title,
      requestedBy,
      widgets: widgets.map(({ sessionId, ...widget }) => {
        const updatedBy = names.get(sessionId);
        return { ...widget, ...(updatedBy ? { updatedBy } : {}) };
      }),
    })),
  };
}
