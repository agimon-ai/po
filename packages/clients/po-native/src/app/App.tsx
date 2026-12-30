import type { NativeSlotHost } from '@agimon-ai/po-native-dashboard';
import { useRenderTrace } from '@agimon-ai/po-web-dashboard/core';
import { createNavigationContainerRef } from '@react-navigation/native';
import { useState } from 'react';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { BootstrapBoundary } from './boundaries/BootstrapBoundary';
import { GlobalOverlays } from './boundaries/GlobalOverlays';
import { IdentityProvider } from './boundaries/IdentityProvider';
import { NavigationRoot } from './boundaries/NavigationRoot';
import { PairingController } from './boundaries/PairingController';
import { RuntimeProvider } from './boundaries/RuntimeProvider';
import type { Routes } from './routes/types';

/**
 * Composition only. Nothing here reads host state, so a host update never re-renders this tree.
 * Native nesting stays SafeAreaProvider, KeyboardProvider, NavigationContainer, HostPluginProviders, PoNativeProvider,
 * then the navigators; the last four live in NavigationRoot.
 */
export function App({ nativeHost }: { nativeHost?: (sessionId: string) => NativeSlotHost } = {}) {
  useRenderTrace('App');
  const [navigation] = useState(() => createNavigationContainerRef<Routes>());
  return (
    <SafeAreaProvider>
      <IdentityProvider navigation={navigation}>
        <PairingController navigation={navigation}>
          <RuntimeProvider navigation={navigation}>
            <BootstrapBoundary>
              <KeyboardProvider>
                <NavigationRoot navigation={navigation} nativeHost={nativeHost} />
                <GlobalOverlays />
              </KeyboardProvider>
            </BootstrapBoundary>
          </RuntimeProvider>
        </PairingController>
      </IdentityProvider>
    </SafeAreaProvider>
  );
}
