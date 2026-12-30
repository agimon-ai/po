import { useSyncExternalStore } from 'react';

import { curatedLayersRevision, subscribeCuratedLayers } from '../lib/pluginMarketplaceApi';
import { subscribeWebPluginRegistry, webPluginRegistryRevision } from '../lib/pluginRegistry';

/**
 * Re-renders a host surface when the focused session's plugin composition changes, or when the
 * catalog arrives and moves a plugin's settings from Settings to its own page.
 */
export function useWebPluginRegistry(): number {
  const plugins = useSyncExternalStore(
    subscribeWebPluginRegistry,
    webPluginRegistryRevision,
    webPluginRegistryRevision,
  );
  const curated = useSyncExternalStore(subscribeCuratedLayers, curatedLayersRevision, curatedLayersRevision);
  return plugins + curated;
}
