import { nativeLogger } from '../../services/nativeLogger';
import type { HostRuntimes } from '../hostRuntimes';

/** The part of React Native's AppState this app reads. */
export interface AppStateSource {
  readonly currentState: string | null | undefined;
  addEventListener(type: 'change' | 'blur' | 'focus', listener: (state?: string) => void): { remove(): void };
}

export interface AppLifecycle {
  readonly active: () => boolean;
  /** Reports each app state change as active or not. Returns its unsubscribe. */
  readonly onChange: (listener: (active: boolean) => void) => () => void;
  /** Android can lose window focus without changing AppState (for example, the notification shade). */
  readonly onWindowFocus: (listener: (focused: boolean) => void) => () => void;
}

/** One native subscription for any number of listeners, taken with the first and removed with the last. */
function shared<T>(start: (emit: (value: T) => void) => { remove(): void }[]) {
  const listeners = new Set<{ notify: (value: T) => void }>();
  let subscriptions: { remove(): void }[] = [];
  return (notify: (value: T) => void): (() => void) => {
    const entry = { notify };
    listeners.add(entry);
    if (listeners.size === 1)
      subscriptions = start((value) => {
        // A listener added while one is being told waits for the next change.
        for (const listener of Array.from(listeners)) if (listeners.has(listener)) listener.notify(value);
      });
    return () => {
      if (!listeners.delete(entry) || listeners.size > 0) return;
      for (const subscription of subscriptions) subscription.remove();
      subscriptions = [];
    };
  };
}

/** The app's screens and controllers share these listeners instead of each registering its own. */
export function createAppLifecycle(source: AppStateSource): AppLifecycle {
  return {
    active: () => source.currentState === 'active',
    onChange: shared<boolean>((emit) => [source.addEventListener('change', (state) => emit(state === 'active'))]),
    onWindowFocus: shared<boolean>((emit) => [
      source.addEventListener('blur', () => emit(false)),
      source.addEventListener('focus', () => emit(true)),
    ]),
  };
}

export interface ForegroundTimeout {
  /** Foreground milliseconds left, for a replacement attempt that continues the same wait. */
  readonly remaining: () => number;
  readonly stop: () => void;
}

/**
 * A timeout that counts only the time Po is on screen. A phone suspends timers in the background and runs the overdue
 * ones on return, which would otherwise end a wait the person never saw. Without a lifecycle it always counts.
 */
export function startForegroundTimeout(
  ms: number,
  expire: () => void,
  lifecycle?: Pick<AppLifecycle, 'active' | 'onChange'>,
): ForegroundTimeout {
  let left = ms;
  let since: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = () => (since === undefined ? left : Math.max(0, left - (Date.now() - since)));
  const pause = () => {
    clearTimeout(timer);
    left = remaining();
    since = undefined;
  };
  const resume = () => {
    if (since !== undefined) return;
    since = Date.now();
    timer = setTimeout(() => {
      stop();
      expire();
    }, left);
  };
  const unsubscribe = lifecycle?.onChange((active) => (active ? resume() : pause()));
  const stop = () => {
    pause();
    unsubscribe?.();
  };
  if (lifecycle?.active() ?? true) resume();
  return { remaining, stop };
}

export interface StartAppResumeOptions {
  readonly lifecycle: AppLifecycle;
  /** The app launched straight into the background, so nothing should reconnect yet. */
  readonly launchedInBackground: boolean;
  readonly onNetworkChange: (listener: (state: { isConnected?: boolean }) => void) => { remove(): void };
  readonly hosts: () => Pick<HostRuntimes, 'retryDisconnectedComputers'> | undefined;
  readonly pauseReconnects: () => void;
  readonly resumeReconnects: () => void;
  /** Optional account renewal, tried on open and on every return. */
  readonly renewGrants: () => Promise<unknown>;
  /** Runs before reconnects pause when the app stops being active. */
  readonly onInactive: () => void;
  /** Runs last when the app is active again. */
  readonly onActive: () => void;
}

/** Pauses reconnects while the app is away and retries computers when it or the network returns. */
export function startAppResume(options: StartAppResumeOptions): { readonly stop: () => void } {
  const { lifecycle } = options;
  const renew = () => {
    void options.renewGrants().catch((error: unknown) => {
      // Optional account renewal never prevents local work or host reconnects.
      nativeLogger.warn(
        'Shared work permission renewal deferred:',
        error instanceof Error ? error.message : String(error),
      );
    });
  };
  renew();
  if (options.launchedInBackground) options.pauseReconnects();
  const stopChanges = lifecycle.onChange((active) => {
    if (!active) {
      options.onInactive();
      options.pauseReconnects();
      return;
    }
    options.resumeReconnects();
    options.hosts()?.retryDisconnectedComputers();
    renew();
    options.onActive();
  });
  const network = options.onNetworkChange(({ isConnected }) => {
    if (isConnected && lifecycle.active()) options.hosts()?.retryDisconnectedComputers();
  });
  return {
    stop: () => {
      stopChanges();
      network.remove();
    },
  };
}
