import { t } from '@agimon-ai/po-core/native';
import { Store } from '@tanstack/store';

import type { ConnectCardProps } from '../../components/ConnectCard';
import { RelayLinkError } from '../../dataTypes/relayLinkError';
import type { HostRecord } from '../../services/deviceTrust';
import type { HostRuntimes } from '../hostRuntimes';
import { messageOf } from '../messageOf';
import type { AppLifecycle } from './appLifecycle';
import { patchStore } from './patchStore';

export interface PairingState {
  readonly busy: boolean;
  /** The host is saving this phone's trust, so leaving or cancelling must wait. */
  readonly committing: boolean;
  readonly progress: ConnectCardProps['progress'];
  readonly error: string | undefined;
  readonly needsCloud: boolean;
}

export interface PairingOptions {
  readonly hosts: () => HostRuntimes | undefined;
  readonly loadHost: (hostId: string) => Promise<HostRecord | undefined>;
  readonly lifecycle: Pick<AppLifecycle, 'onChange'>;
  readonly onPaired: () => void;
  /** Neither Home nor first-run onboarding shows pairing progress or errors; the add screen does. */
  readonly screen: { shown(): boolean; open(): void; close(): void };
}

/** Pairs one scanned or linked invitation at a time. */
export function createPairing(options: PairingOptions) {
  const store = new Store<PairingState>({
    busy: false,
    committing: false,
    progress: undefined,
    error: undefined,
    needsCloud: false,
  });
  const patch = (next: Partial<PairingState>) => patchStore(store, next);
  let attempt: AbortController | undefined;
  let finishing = false;
  let activeLink: string | undefined;
  let deferredLink: string | undefined;
  let closeScreen = false;
  let settled: Promise<void> | undefined;

  const pair = (url: string): void => {
    const manager = options.hosts();
    if (!manager || finishing || activeLink === url) return;
    activeLink = url;
    attempt?.abort();
    patch({ busy: true, error: undefined, needsCloud: false, progress: { phase: 'claiming' } });
    const controller = new AbortController();
    attempt = controller;
    const previous = settled;
    const owned = () => options.hosts() === manager;
    const active = () => !controller.signal.aborted && attempt === controller && owned();
    // The QR carries a secret. Never log it or infer ownership from currentSession().
    // Cancellation does not undo a trust write already in flight. Serialize scan settlement.
    settled = (async () => {
      await previous;
      if (!active()) return;
      let startedAt: number | undefined;
      const session = await manager.rescan(url, controller.signal, {
        progress(stage, code) {
          if (!active()) return;
          if (stage === 'waiting') startedAt ??= Date.now();
          if (stage === 'finishing') finishing = true;
          patch({
            progress: { phase: stage, ...(code ? { code } : {}), ...(startedAt !== undefined ? { startedAt } : {}) },
            ...(stage === 'finishing' ? { committing: true } : {}),
          });
        },
        onForeground: (wake) =>
          options.lifecycle.onChange((foreground) => {
            if (foreground) wake();
          }),
      });
      // Trust is saved once rescan resolves, so connect even if Cancel came too late to stop it.
      if (!owned()) return;
      const host = await options.loadHost(session.hostId);
      if (!owned()) return;
      if (!host) throw new Error(t('native.app.pairingNoHost', 'Pairing did not leave a trusted host.'));
      await manager.connect(host, session, true);
      if (active()) {
        options.onPaired();
        closeScreen = true;
      }
    })()
      .catch((error: unknown) => {
        if (!active()) return;
        patch({
          needsCloud: error instanceof RelayLinkError,
          error: messageOf(error, t('native.app.pairingFailed', 'Pairing failed.')),
        });
      })
      .finally(() => {
        if (attempt !== controller || !owned()) return;
        attempt = undefined;
        activeLink = undefined;
        finishing = false;
        patch({ committing: false, busy: false });
      });
  };

  return {
    store,
    pair,
    /** An incoming pairing link. One that arrives while trust is being saved waits for it to settle. */
    openLink: (url: string): void => {
      if (activeLink === url) return;
      if (finishing) {
        deferredLink = url;
        return;
      }
      if (!options.screen.shown()) options.screen.open();
      pair(url);
    },
    cancel: (): void => {
      if (finishing) return;
      activeLink = undefined;
      attempt?.abort();
      patch({ busy: false });
    },
    /** Call once the unlocked state has rendered, so the add screen's back guard no longer refuses. */
    afterSettled: (): void => {
      if (store.state.busy || store.state.committing || attempt) return;
      const next = deferredLink;
      deferredLink = undefined;
      const close = closeScreen;
      closeScreen = false;
      if (next) pair(next);
      else if (close && options.screen.shown()) options.screen.close();
    },
    fail: (message: string): void => patch({ error: message }),
    /** Unmount. A trust write already in flight is never aborted. */
    stop: (): void => {
      if (!finishing) attempt?.abort();
    },
  };
}
