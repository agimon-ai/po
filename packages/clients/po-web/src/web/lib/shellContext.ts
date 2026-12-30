import { setShellBridge, setWebPluginHostPlatform } from '@agimon-ai/po-web-dashboard';

import type { PoDesktopCloud } from '../../types/cloud';

export interface ShellContext {
  platform?: string;
  cloud?: PoDesktopCloud;
}

let currentShellContext: ShellContext | undefined;

function readEntrypointBridge(): ShellContext {
  if (typeof window === 'undefined') return {};
  const bridge = window.poDesktop;
  return {
    ...(bridge?.platform === undefined ? {} : { platform: bridge.platform }),
    ...(bridge?.cloud === undefined ? {} : { cloud: bridge.cloud }),
  };
}

/**
 * Captures the shell platform and cloud bridge once at the web shell entrypoint,
 * forwarding platform identity to the plugin registry and document dataset so
 * shared components and templates never sniff writable `window.poDesktop`.
 */
export function initShellContext(override?: ShellContext): ShellContext {
  const base = readEntrypointBridge();
  const next: ShellContext = override ? { ...base, ...override } : base;
  currentShellContext = next;
  setWebPluginHostPlatform(next.platform);
  setShellBridge(next);
  if (typeof document !== 'undefined' && document.documentElement) {
    if (next.platform === undefined) delete document.documentElement.dataset.poPlatform;
    else document.documentElement.dataset.poPlatform = next.platform;
    if (next.cloud === undefined) delete document.documentElement.dataset.poCloud;
    else document.documentElement.dataset.poCloud = 'true';
  }
  return next;
}

export function getShellPlatform(): string | undefined {
  return currentShellContext?.platform;
}

export function getShellCloud(): PoDesktopCloud | undefined {
  return currentShellContext?.cloud;
}

export function resetShellContext(): void {
  currentShellContext = undefined;
  setWebPluginHostPlatform(undefined);
  setShellBridge(undefined);
  if (typeof document !== 'undefined' && document.documentElement) {
    delete document.documentElement.dataset.poPlatform;
    delete document.documentElement.dataset.poCloud;
  }
}
