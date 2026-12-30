import { t } from '@agimon-ai/po-core/native';
import { Store } from '@tanstack/store';

import { nativeLogger } from '../../services/nativeLogger';
import type { HostRuntimes, HostRuntimeState } from '../hostRuntimes';
import { messageOf } from '../messageOf';
import { patchStore } from './patchStore';

export interface HostConnectionState {
  readonly states: readonly HostRuntimeState[];
  readonly phase: 'reconnecting' | 'pairing' | 'ready';
  /** The drawer's scope: one host, or all of them when absent or forgotten. */
  readonly choice: string | undefined;
  readonly restoreReason: string | undefined;
  readonly settingsError: string | undefined;
  readonly restoring: boolean;
}

export interface HostConnectionOptions {
  /** Remembers the drawer's scope between launches. */
  readonly select: (hostId?: string, scopeNamespace?: string) => Promise<unknown>;
  readonly namespace: (host: HostRuntimeState['host']) => string;
  /** Sees each reported list before the app renders it. */
  readonly onStates?: (states: readonly HostRuntimeState[]) => void;
}

export type HostConnection = ReturnType<typeof createHostConnection>;

/** Owns the running host manager and what the app shows about its connections. */
export function createHostConnection(options: HostConnectionOptions) {
  const store = new Store<HostConnectionState>({
    states: [],
    phase: 'reconnecting',
    choice: undefined,
    restoreReason: undefined,
    settingsError: undefined,
    restoring: false,
  });
  const patch = (next: Partial<HostConnectionState>) => patchStore(store, next);
  let manager: HostRuntimes | undefined;
  let hydrated = false;
  let previousHosts = new Set<string>();

  const choose = (id?: string): void => {
    const state = manager?.snapshot().find((entry) => entry.host.id === id && !entry.admissionLost);
    patch({ choice: state?.host.id });
    void options
      .select(state?.host.id, state && options.namespace(state.host))
      .catch(() => nativeLogger.warn('Host preference unavailable.'));
  };

  const report = (states: readonly HostRuntimeState[]): void => {
    if (manager === undefined) return;
    const selected = store.state.choice;
    const current = states.find((state) => state.host.id === selected);
    if (current?.admissionLost || (selected && previousHosts.has(selected) && !current)) choose();
    previousHosts = new Set(states.map((state) => state.host.id));
    options.onStates?.(states);
    const errors = states.flatMap((state) => (state.error ? [state.error] : [])).join('\n') || undefined;
    let { phase } = store.state;
    if (hydrated) phase = states.length === 0 || (states.length === 1 && !states[0]?.runtime) ? 'pairing' : 'ready';
    else if (states.some((state) => state.runtime)) phase = 'ready';
    patch({ states, phase, restoreReason: errors, settingsError: errors });
  };

  return {
    store,
    current: () => manager,
    attach: (next: HostRuntimes): void => {
      manager = next;
      hydrated = false;
      previousHosts = new Set();
    },
    /** Later reports from a detached manager are dropped. */
    detach: (previous: HostRuntimes): void => {
      if (manager === previous) manager = undefined;
    },
    report,
    /** Every saved host has settled, so an empty or stopped list now means pairing. */
    finishHydration: (): void => {
      if (manager === undefined) return;
      hydrated = true;
      report(manager.snapshot());
    },
    hasHost: (hostRef: string): boolean =>
      manager?.snapshot().some(({ host, admissionLost }) => host.id === hostRef && !admissionLost) ?? false,
    choose,
    /** Shows a remembered choice without writing it back. */
    restoreChoice: (id: string | undefined): void => patch({ choice: id }),
    clearRestoreReason: (): void => patch({ restoreReason: undefined }),
    paired: (): void => patch({ phase: 'ready' }),
    fail: (message: string): void => patch({ settingsError: message, phase: 'pairing' }),
    /** Reconnects a sole saved host and shows the outcome on its restore card. */
    restore: (host: HostRuntimeState['host']): void => {
      const owner = manager;
      if (!owner) return;
      patch({ restoreReason: undefined, restoring: true });
      void owner
        .connect(host)
        .catch((error: unknown) => {
          if (manager === owner)
            patch({ restoreReason: messageOf(error, t('native.app.reconnectFailed', 'Could not reconnect.')) });
        })
        .finally(() => {
          if (manager === owner) patch({ restoring: false });
        });
    },
    /** Reconnects one host from its own row or session. */
    retry: (host: HostRuntimeState['host']): void => {
      void manager
        ?.connect(host)
        .catch((error: unknown) =>
          patch({ settingsError: messageOf(error, t('native.app.reconnectFailed', 'Could not reconnect.')) }),
        );
    },
  };
}
