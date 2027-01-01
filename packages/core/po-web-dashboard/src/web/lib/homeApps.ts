import { HOME_GRID_SLOT } from '@agimon-ai/po-core/web';

import { qualifyHostId, splitHostId } from './hostIdentity';

interface HomeHost {
  id: string;
  person?: { issuer: string; subject: string };
  connected?: boolean;
}

type FillScope = { combinesComputers?: unknown; dataScope?: unknown } | undefined;

/** A plugin may use one id in both `dashboard-tiles` and `po-home.grid`; each is its own tile. */
export function homeFillId(fill: { id: string; slot?: string }): string {
  return fill.slot === HOME_GRID_SLOT ? `grid:${fill.id}` : fill.id;
}

/**
 * One card per computer, except for a plugin whose page joins every computer (its fill sets
 * `data.combinesComputers`, as the calendar does): that one shows once per person. Unlinked
 * computers join the phone's one account, or share a card of their own when it holds several.
 * A fill with `data.dataScope: 'global'` reads a shared backend, so it also shows once per person,
 * from that person's first connected computer, and is marked `global` so it reads only that one.
 */
export function homeAppEntries<T extends { pluginId: string; id: string; slot?: string; data?: unknown }>(
  hosts: readonly HomeHost[],
  read: (hostId: string) => readonly T[],
) {
  const people = new Set(hosts.flatMap((host) => (host.person ? [JSON.stringify(host.person)] : [])));
  const unlinked = people.size === 1 ? [...people][0]! : 'unlinked';
  const fills = hosts.map((host) => ({ host, fills: read(host.id) }));
  const keyOf = (host: HomeHost, fill: T) => {
    const scope = fill.data as FillScope;
    const perPerson =
      scope?.dataScope === 'global' || (scope?.dataScope !== 'host' && scope?.combinesComputers === true);
    const owner = perPerson ? (host.person ? JSON.stringify(host.person) : unlinked) : host.id;
    return JSON.stringify([owner, splitHostId(fill.pluginId)?.localId ?? fill.pluginId, homeFillId(fill)]);
  };
  // A global fill is served by the first connected computer that has it, else the first one.
  const globalHost = new Map<string, string>();
  for (const connectedPass of [true, false])
    for (const { host, fills: hostFills } of fills)
      if ((host.connected !== false) === connectedPass)
        for (const fill of hostFills)
          if ((fill.data as FillScope)?.dataScope === 'global') {
            const key = keyOf(host, fill);
            if (!globalHost.has(key)) globalHost.set(key, host.id);
          }
  const seen = new Set<string>();
  return fills.flatMap(({ host, fills: hostFills }) =>
    hostFills.flatMap((fill) => {
      const key = keyOf(host, fill);
      const chosen = globalHost.get(key);
      if (seen.has(key) || (chosen !== undefined && chosen !== host.id)) return [];
      seen.add(key);
      return [{ hostId: host.id, fill, key, global: chosen !== undefined }];
    }),
  );
}

/** Page ids retain the supplying host, independent of focus and connection order. */
export function homePageRoute(hostId: string, pageId: string) {
  const qualified = splitHostId(pageId);
  const localId = qualified?.localId ?? pageId;
  return {
    pageId: qualified ? pageId : qualifyHostId(hostId, pageId),
    title: localId.charAt(0).toUpperCase() + localId.slice(1).replace(/-/g, ' '),
  };
}
