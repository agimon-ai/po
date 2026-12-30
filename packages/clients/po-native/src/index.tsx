import './unistyles';
import { registerRootComponent } from 'expo';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { installAbortSignalExtensions } from './adapters/abortSignal';
import { installNativeCrypto } from './adapters/crypto';
import { StartupBootstrap, startupErrorMessage } from './app/StartupRecovery';
import { installNativeLogCapture } from './services/logExport';
import { nativeLogger } from './services/nativeLogger';

// First, so bootstrap failures are queued for the host's log sink too.
installNativeLogCapture();
installAbortSignalExtensions();

// Install independent rollback switches before loading the dashboard and bundled plugins.
const extra = Constants.expoConfig?.extra;
if (extra?.disableSurfaceFreeze === true) Object.assign(globalThis, { __PO_DISABLE_SURFACE_FREEZE__: true });
if (extra?.disableStagedPlugins === true) Object.assign(globalThis, { __PO_DISABLE_STAGED_PLUGINS__: true });
let cryptoInstalled = false;
let bootstrapFailure: string | undefined;
function ensureNativeCrypto(): void {
  if (cryptoInstalled) return;
  installNativeCrypto();
  cryptoInstalled = true;
}

try {
  ensureNativeCrypto();
} catch (error) {
  nativeLogger.error('Native startup crypto initialization failed:', error);
  bootstrapFailure = startupErrorMessage(error, 'Native crypto initialization failed.');
}

// Loaded lazily so protocol and trust modules evaluate only after crypto is installed.
async function loadApp() {
  ensureNativeCrypto();
  const { initializeClientIdentity } = await import('./services/clientIdentity');
  const key = 'po.client.installation.v1';
  const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  await initializeClientIdentity({
    randomId: () => crypto.randomUUID(),
    clientKind: Platform.OS === 'ios' ? 'ios' : 'android',
    defaultName: Constants.deviceName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android'),
    now: Date.now,
    read: () => SecureStore.getItemAsync(key, options),
    write: (value) => SecureStore.setItemAsync(key, value, options),
  });
  // Before App, so the app's own plugins fill the first-run and account regions before any pairing.
  const [{ installBundledWebPlugins }, { bundledPlugins }] = await Promise.all([
    import('@agimon-ai/po-web-dashboard/core'),
    import('./app/bundledPlugins'),
  ]);
  installBundledWebPlugins(bundledPlugins);
  const module = await import('./app/App');
  return module.App;
}

function reportStartupError(error: unknown): void {
  nativeLogger.error('Native startup failed:', error);
}

function Root() {
  return <StartupBootstrap load={loadApp} initialError={bootstrapFailure} onError={reportStartupError} />;
}

registerRootComponent(Root);
