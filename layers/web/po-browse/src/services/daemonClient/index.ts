/**
 * The live view's reader over the hub's in-process browse runtime.
 *
 * The owner is always `po-<sessionId>` from the host, never from a client, and a session
 * sees only the pages that owner holds. Reading never launches a browser.
 */
import { createSessionView } from '@agimon-ai/po-browse-tool';
import { Cause, Effect } from 'effect';

import { MANAGED_BROWSER_NAME } from '../../constants/browse';
import { runProvider } from '../browse';
import type { BrowseHost } from '../browseRuntime/type';
import type { DaemonClient } from './type';

export type { SessionViewBrowser, SessionViewFrameResult } from '@agimon-ai/po-browse-tool';
export type { DaemonClient } from './type';

export function createDaemonClient(
  host: Pick<BrowseHost, 'runtime' | 'closing' | 'contained' | 'isOwnerClosing'> &
    Partial<Pick<BrowseHost, 'call' | 'runPage'>>,
  push?: {
    readonly owner: string;
    readonly binding: () => { signal: AbortSignal; current: () => boolean } | undefined;
  },
): DaemonClient {
  const view = createSessionView(host.runtime, host.closing);
  const tracked = <T>(owner: string, pageId: string, work: () => Promise<T>) =>
    host.runPage ? host.runPage(owner, pageId, work) : work();
  // Live controls have no resource grant or generation. Keep managed pages on the authorized path only.
  const privatePage = (pageId: string) => {
    try {
      const entry = host.runtime.pageRegistry.get(pageId);
      const browser = entry && host.runtime.browserService.getBrowser(entry.browserId);
      if (!browser) return false;
      return !MANAGED_BROWSER_NAME.test(browser.profileName ?? '');
    } catch {
      return undefined;
    }
  };
  const isClosing = (owner: string) => host.closing.aborted || host.isOwnerClosing?.(owner) === true;
  // The host retains the underlying page pin. Interrupt only this reader's wait.
  function read<A, B>(work: () => Promise<A>, success: (value: A) => B, failed: B, closed: B, signal = host.closing) {
    return runProvider(
      Effect.tryPromise({ try: work, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
        Effect.match({ onSuccess: success, onFailure: () => failed }),
      ),
      signal,
    ).catch(() => closed);
  }
  return {
    contained: host.contained === true,
    ...(push &&
      ({
        subscribeFrames: async (owner, pageId, signal, offer) => {
          if (owner !== push.owner || signal.aborted || isClosing(owner)) return;
          const binding = push.binding();
          if (!binding) return;
          const active = AbortSignal.any([binding.signal, host.closing, signal]);
          const visible = () =>
            !active.aborted &&
            binding.current() &&
            !isClosing(owner) &&
            host.runtime.pageRegistry.get(pageId)?.ownerId === owner &&
            privatePage(pageId) === true;
          if (!visible()) return;
          await tracked(owner, pageId, () =>
            view.subscribeFrames(owner, pageId, active, (seq, read) => {
              if (visible()) offer(seq, () => (visible() ? read() : undefined));
            }),
          );
        },
      } satisfies Pick<DaemonClient, 'subscribeFrames'>)),
    async listBrowsers(owner, signal) {
      if (isClosing(owner) || signal?.aborted) return undefined;
      return read(
        () => view.listBrowsers(owner),
        (browsers) =>
          isClosing(owner)
            ? undefined
            : browsers?.filter((browser) => !MANAGED_BROWSER_NAME.test(browser.profileName ?? '')),
        undefined,
        undefined,
        signal && AbortSignal.any([signal, host.closing]),
      );
    },
    async fetchFrame(owner, pageId, format, since, signal) {
      if (isClosing(owner) || signal?.aborted) return { state: 'closed' };
      const visible = privatePage(pageId);
      if (visible === undefined) return { state: 'error' };
      if (!visible) return { state: 'closed' };
      return read(
        () => tracked(owner, pageId, () => view.fetchFrame(owner, pageId, format, since)),
        (frame) => (isClosing(owner) || !privatePage(pageId) ? ({ state: 'closed' } as const) : frame),
        { state: 'error' } as const,
        { state: 'closed' } as const,
        signal && AbortSignal.any([signal, host.closing]),
      );
    },
    async closePage(owner, pageId) {
      if (isClosing(owner) || !privatePage(pageId)) return false;
      if (host.call) {
        const entry = host.runtime.pageRegistry.get(pageId);
        if (entry?.ownerId !== owner || entry.mode !== 'playwright' || !entry.page) return false;
        return read(
          () => host.call!(owner, 'browser_close_page', { pageId }, host.closing),
          () => true,
          false,
          false,
        );
      }
      return read(
        () => view.closePage(owner, pageId),
        (value) => value,
        false,
        false,
      );
    },
    async interact(owner, pageId, action, signal) {
      if (isClosing(owner) || signal?.aborted || !privatePage(pageId)) return { state: 'closed' };
      return read(
        () => tracked(owner, pageId, () => view.interact(owner, pageId, action)),
        (value) => value,
        { state: 'error' } as const,
        { state: 'closed' } as const,
        signal && AbortSignal.any([signal, host.closing]),
      );
    },
    subscribeActivity(owner, listener) {
      if (isClosing(owner)) return () => undefined;
      try {
        const registry = host.runtime.pageRegistry as {
          subscribeActivity?: (ownerId: string, listener: () => void) => () => void;
        };
        const subscribe = registry.subscribeActivity;
        if (typeof subscribe !== 'function') return () => undefined;
        let active = true;
        const unsubscribe = subscribe.call(registry, owner, () => {
          if (active && !isClosing(owner)) listener();
        });
        return () => {
          if (!active) return;
          active = false;
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      } catch {
        return () => undefined;
      }
    },
  };
}
