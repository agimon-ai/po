import type { PoAsyncContextService } from '@agimon-ai/po-contract';

import type { RemoteAccess } from '../remoteAccess';
import type { RemoteAccessRouter, RemoteTransport } from './type';

export type { RemoteAccessRouter, RemoteTransport } from './type';

/**
 * Routes one `RemoteAccess` surface to the tunnel or the relay instance. Sessions, cookies, pairing codes,
 * channels, passkeys and timers stay inside each instance; only the durable trusted-device store is shared.
 * A trusted device is removed from that store once, and its live sessions end on every transport.
 */
export function createRemoteAccessRouter(instances: {
  readonly asyncContext: PoAsyncContextService;
  tunnel: RemoteAccess;
  /** Absent when one instance serves every transport, as with a legacy env-configured listener. */
  relay?: RemoteAccess;
}): RemoteAccessRouter {
  const relay = instances.relay ?? instances.tunnel;
  const selected = instances.asyncContext.create<RemoteTransport>();
  const pick = (): RemoteAccess => (selected.current() === 'relay' ? relay : instances.tunnel);
  const all = (): RemoteAccess[] => [...new Set([instances.tunnel, relay])];
  const own: Record<string, unknown> = {
    current: pick,
    within: <T>(transport: RemoteTransport, action: () => T): T => selected.run(transport, action),
    instance: (transport: RemoteTransport) => (transport === 'relay' ? relay : instances.tunnel),
    disableAll: async () => {
      await Promise.all(all().map((access) => access.disable()));
    },
    // Settings are loaded once per instance, so a change reaches each of them.
    updateSettings: async (patch: Parameters<RemoteAccess['updateSettings']>[0]) => {
      const updated = await Promise.all(all().map((access) => access.updateSettings(patch)));
      return updated[Math.max(0, all().indexOf(pick()))];
    },
    revokeTrustedDevice: async (id: string): Promise<boolean> => {
      // Every transport runs, so none keeps a live session for a key the owner revoked.
      const results = await Promise.all(all().map((access) => access.revokeTrustedDevice(id)));
      return results.some(Boolean);
    },
    close: async () => {
      await Promise.all(all().map((access) => access.close()));
    },
  };
  // Plain own properties, so a host or a test can wrap a method on the router like on any other `RemoteAccess`.
  const routed: Record<string, unknown> = { ...own };
  for (const [name, value] of Object.entries(instances.tunnel)) {
    if (name in routed || typeof value !== 'function') continue;
    routed[name] = (...args: unknown[]) => {
      const access = pick() as unknown as Record<string, (...rest: unknown[]) => unknown>;
      return access[name]!(...args);
    };
  }
  return routed as unknown as RemoteAccessRouter;
}
