import {
  bindSessionCommandTelemetry,
  disableBrowserTelemetry,
  installBrowserErrorReporting,
  recordBrowserSessionCommandEvent,
  recordBrowserUiTrace,
  setUiTraceSink,
} from '@agimon-ai/po-web-dashboard';
import { activeSessionId } from '@agimon-ai/po-web-dashboard';
import { applyStoredLocale, applyStoredTheme } from '@agimon-ai/po-web-dashboard';
import { configureOfflineOutboxStorage } from '@agimon-ai/po-web-dashboard';
import { pauseReconnects, resumeReconnects } from '@agimon-ai/po-web-dashboard/core';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { Providers } from './app/Providers';
import { isSelfHostPage } from './app/selfHostRuntime';
import { StartupGate } from './app/StartupGate';
import { initializeClientIdentity } from './lib/clientIdentity';
import { clientLogger } from './lib/clientLogger';
import { createIndexedDbOutboxStorage } from './lib/indexedDbOutboxStorage';
import { installStaleChunkRecovery } from './lib/installStaleChunkRecovery';

import './styles/app.css';

declare const __PO_WEB_DISABLE_STAGED_PLUGINS__: boolean;
if (typeof __PO_WEB_DISABLE_STAGED_PLUGINS__ !== 'undefined' && __PO_WEB_DISABLE_STAGED_PLUGINS__) {
  Object.assign(globalThis, { __PO_DISABLE_STAGED_PLUGINS__: true });
}

installStaleChunkRecovery();
// A self-hosted Worker has no browser telemetry route, so its shell sends none.
if (isSelfHostPage()) disableBrowserTelemetry();
// Installed before the first render so a failure during it is still reported.
installBrowserErrorReporting({ sessionId: activeSessionId });
// Store-update and render rollups ride the same batched browser telemetry queue.
setUiTraceSink(recordBrowserUiTrace);
bindSessionCommandTelemetry(recordBrowserSessionCommandEvent);

const container = document.getElementById('root');
if (!container) throw new Error('The cockpit needs a #root element.');

// Before the first paint, so the remembered theme and language never flash the defaults.
applyStoredTheme();
applyStoredLocale();

// Offline outbox items persist in IndexedDB, so a prompt queued while disconnected survives a reload (plan 7.1).
void configureOfflineOutboxStorage(createIndexedDbOutboxStorage()).catch((error: unknown) =>
  clientLogger.warn('[po-web] offline outbox storage unavailable', error),
);
// Waiting reconnects run at once when the page returns to the foreground, not at their next backoff.
function syncReconnects() {
  if (document.visibilityState === 'visible') resumeReconnects();
  else pauseReconnects();
}
syncReconnects();
document.addEventListener('visibilitychange', syncReconnects);
window.addEventListener('online', syncReconnects);

createRoot(container).render(
  <StrictMode>
    <StartupGate initialize={initializeClientIdentity}>
      <Providers />
    </StartupGate>
  </StrictMode>,
);
