import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { subscribeWebPluginRegistry, hostPluginProviders } from '@agimon-ai/po-web-dashboard/core';
import { type ReactNode, useSyncExternalStore } from 'react';

type HostProviders = ReturnType<typeof hostPluginProviders>;
let providerList: HostProviders = [];
/** The same list until a provider really changes, so unrelated registry changes never re-render the app root. */
function currentHostProviders(): HostProviders {
  const next = hostPluginProviders();
  const same =
    next.length === providerList.length &&
    next.every(
      (entry, index) =>
        entry.pluginId === providerList[index]?.pluginId && entry.provider === providerList[index]?.provider,
    );
  if (!same) providerList = next;
  return providerList;
}

/**
 * Plugin providers sit above the sheet host so sheet content sees them, and below the navigation and keyboard
 * containers so a provider arriving re-mounts the navigators without losing navigation state or keyboard tracking.
 */
export function HostPluginProviders({ children }: { children: ReactNode }) {
  const providers = useSyncExternalStore(subscribeWebPluginRegistry, currentHostProviders);
  return providers.reduceRight<ReactNode>(
    (content, { pluginId, provider: Provider }) => <Provider key={pluginId}>{content}</Provider>,
    <PoNativeProvider>{children}</PoNativeProvider>,
  );
}
