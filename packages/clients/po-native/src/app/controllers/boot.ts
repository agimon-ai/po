import { t } from '@agimon-ai/po-core/native';
import { Store } from '@tanstack/store';

import type { CloudHostRecord } from '../../services/cloudHosts';
import type { HostRecord } from '../../services/deviceTrust';
import { nativeLogger } from '../../services/nativeLogger';
import type { HostRuntimes, HostRuntimeState } from '../hostRuntimes';
import { messageOf } from '../messageOf';
import type { HostConnection } from './hostConnection';
import { patchStore } from './patchStore';

/** The longest the first frame waits for installed host UI and templates to come back from disk. */
export const BOOT_HOLD_MS = 1500;

export interface BootState {
  /**
   * The tree mounts once each computer's last installed host UI and templates are back from disk, so it does
   * not draw the phone's default and then swap; a slow disk waits no longer than BOOT_HOLD_MS. Workspace
   * and session plugins keep loading behind it.
   */
  readonly booted: boolean;
  /** Every saved host is known to the manager, so links and taps can be checked against it. */
  readonly trustLoaded: boolean;
  /** Every saved host has answered or failed. */
  readonly hydrated: boolean;
}

export interface BootOptions {
  readonly connection: HostConnection;
  readonly loadHosts: () => Promise<HostRecord[]>;
  readonly loadCloudHosts: () => Promise<CloudHostRecord[]>;
  readonly restoreChoice: (scopeFor: (hostId: string) => string | undefined) => Promise<string | undefined>;
  readonly namespace: (host: HostRuntimeState['host']) => string;
  readonly onHydrated: (manager: HostRuntimes) => void;
  readonly onFailure: (message: string) => void;
}

/** Loads the saved hosts and connects each one independently. */
export function createBoot(options: BootOptions) {
  const { connection } = options;
  const store = new Store<BootState>({ booted: false, trustLoaded: false, hydrated: false });

  const hydrate = async (manager: HostRuntimes, running: () => boolean): Promise<void> => {
    // Po Cloud records live under their own key; a damaged one never blocks paired computers.
    const [saved, cloud] = await Promise.all([
      options.loadHosts(),
      options.loadCloudHosts().catch((error: unknown) => {
        nativeLogger.warn('Saved Po Cloud hosts unavailable:', messageOf(error, 'unreadable'));
        return [];
      }),
    ]);
    if (!running()) return;
    const restored = await options
      .restoreChoice((id) => {
        const host = [...saved, ...cloud].find((item) => item.id === id);
        return host && options.namespace(host);
      })
      .catch(() => undefined);
    if (!running()) return;
    connection.restoreChoice(restored);
    // The Cloud account re-discovers its computers after its first successful signed-in poll.
    for (const host of cloud.filter((candidate) => !candidate.computer))
      void manager.connect(host).catch((error: unknown) => {
        // One Po Cloud host failing must not stop the others or the paired computers.
        nativeLogger.warn('Po Cloud host did not connect:', messageOf(error, 'unreachable'));
      });
    // Start every host independently. One failure must not prevent a sibling from hydrating.
    const connecting = saved.map((host) => manager.connect(host));
    const cached = manager.snapshot().flatMap(({ runtime }) => (runtime?.cached ? [runtime.cached] : []));
    void Promise.allSettled(cached).then(() => {
      if (running()) patchStore(store, { booted: true });
    });
    // Every saved host is now known to the manager, so a notification tap can route while an
    // unreachable sibling is still retrying its reconnect.
    patchStore(store, { trustLoaded: true });
    await Promise.allSettled(connecting);
    if (!running()) return;
    connection.finishHydration();
    patchStore(store, { hydrated: true });
    options.onHydrated(manager);
  };

  return {
    store,
    /** `running` turns false on stop, before the manager closes. */
    start: (createManager: (running: () => boolean) => HostRuntimes): { readonly stop: () => void } => {
      let stopped = false;
      const running = () => !stopped;
      const manager = createManager(running);
      connection.attach(manager);
      const hold = setTimeout(() => patchStore(store, { booted: true }), BOOT_HOLD_MS);
      void hydrate(manager, running).catch((error: unknown) => {
        if (stopped) return;
        // A failed migration is not an empty trust list. Do not route pushes against it.
        const message = messageOf(error, t('native.app.hostsLoadFailed', 'Could not load saved hosts.'));
        options.onFailure(message);
        connection.fail(message);
        patchStore(store, { booted: true });
      });
      return {
        stop: () => {
          if (stopped) return;
          stopped = true;
          clearTimeout(hold);
          connection.detach(manager);
          manager.close();
        },
      };
    },
  };
}
