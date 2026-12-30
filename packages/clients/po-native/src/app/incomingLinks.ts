import { NATIVE_PAIRING_LINK_PREFIX } from '@agimon-ai/po-remote/remoteContract';

import { sessionActivityTarget, type SessionTapTarget } from '../services/sessionTap';

const HTTPS_PAIRING_LINK = /^https:\/\/[^/?#]+\/pair#/iu;

export type IncomingLink =
  | { readonly kind: 'pairing'; readonly url: string }
  | { readonly kind: 'invitation'; readonly url: string }
  | { readonly kind: 'session'; readonly target: SessionTapTarget };

export interface ClassifyIncomingLinkOptions {
  readonly sharedAccessEnabled: boolean;
  readonly hasHost: (id: string) => boolean;
}

export function classifyIncomingLink(
  url: string | null | undefined,
  options: ClassifyIncomingLinkOptions,
): IncomingLink | undefined {
  if (!url) return undefined;
  if (url.startsWith(NATIVE_PAIRING_LINK_PREFIX) || HTTPS_PAIRING_LINK.test(url)) {
    return { kind: 'pairing', url };
  }
  if (options.sharedAccessEnabled && (url.startsWith('po://invitation?') || url.includes('/api/owner/invitations/'))) {
    return { kind: 'invitation', url };
  }
  const target = sessionActivityTarget(url, options.hasHost);
  if (target) return { kind: 'session', target };
  return undefined;
}

export interface InitialUrlGuard {
  consumed: boolean;
}

export function createInitialUrlGuard(): InitialUrlGuard {
  return { consumed: false };
}

export interface IncomingLinkSource {
  getInitialURL(): Promise<string | null | undefined>;
  addEventListener(type: 'url', listener: (event: { url: string }) => void): { remove(): void };
}

export interface IncomingLinkSubscription {
  stop(): void;
}

export interface StartIncomingLinksOptions {
  readonly source: IncomingLinkSource;
  readonly guard: InitialUrlGuard;
  readonly dispatch: (url: string) => void;
  readonly onInitialUrlError?: (error: unknown) => void;
}

/**
 * Registers a single listener for incoming app links and consumes the launch URL at most once
 * so re-running effects, remounts, or a live link racing ahead of getInitialURL() never replay
 * a stale initial URL.
 */
export function startIncomingLinks({
  source,
  guard,
  dispatch,
  onInitialUrlError,
}: StartIncomingLinksOptions): IncomingLinkSubscription {
  let stopped = false;
  let liveReceived = false;
  const subscription = source.addEventListener('url', ({ url }) => {
    if (stopped || !url) return;
    liveReceived = true;
    guard.consumed = true;
    dispatch(url);
  });
  if (!guard.consumed) {
    void source
      .getInitialURL()
      .then((url) => {
        if (stopped || guard.consumed || liveReceived) return;
        guard.consumed = true;
        if (url) dispatch(url);
      })
      .catch((error: unknown) => {
        if (!stopped) onInitialUrlError?.(error);
      });
  }
  return {
    stop() {
      stopped = true;
      subscription.remove();
    },
  };
}
