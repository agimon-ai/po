import { useLayoutEffect, useState } from 'react';

import type { CampModel } from '../_domain/campPlacement';
import { placeWorld, restoreSites, type WorldSession } from '../_domain/world';

function read(key?: string) {
  try {
    return key ? restoreSites(JSON.parse(sessionStorage.getItem(key) ?? '[]')) : [];
  } catch (error) {
    if (typeof globalThis.reportError === 'function')
      globalThis.reportError(new Error('Outback: could not restore camp locations.', { cause: error }));
    return [];
  }
}

// StudioVisualsProvider remounts this subtree on owner changes.
export function useTabWorld(world: readonly WorldSession[], key?: string) {
  const [previous, remember] = useState(() => read(key));
  const [models, setModels] = useState(() => new Map<string, CampModel>());
  const layout = placeWorld(world, previous, models);
  const changed =
    layout.sites.length !== previous.length ||
    layout.sites.some(
      (site, i) =>
        site.scenery !== previous[i]?.scenery ||
        site.seats.length !== previous[i]?.seats.length ||
        site.col !== previous[i]?.col ||
        site.row !== previous[i]?.row,
    );
  if (changed) {
    remember(layout.sites);
    setModels(layout.models);
  }
  useLayoutEffect(() => {
    if (!key || !previous.length) return;
    try {
      sessionStorage.setItem(key, JSON.stringify(previous));
    } catch (error) {
      if (typeof globalThis.reportError === 'function')
        globalThis.reportError(new Error('Outback: keeping camp locations in memory only.', { cause: error }));
    }
  }, [key, previous]);
  return layout;
}
