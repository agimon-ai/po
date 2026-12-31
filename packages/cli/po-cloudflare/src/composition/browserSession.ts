import { hasInputTemplate, parseInputTemplate, renderInputTemplate } from '@agimon-ai/po-config/inputTemplate';
import type {
  PoBrowserHandoffState,
  PoBrowserSessionService,
  PoBrowserTab,
  PoBrowserTarget,
} from '@agimon-ai/po-core/platform';
import {
  outboundHostRefusal,
  OutboundRefusedError,
  type OutboundHostPolicy,
} from '@agimon-ai/po-web-security/outboundHost';
// The session's persistent remote browser: Cloudflare Browser Run behind PO_CLOUD_WEB, bound as
// `po/browser-session`. Tabs and sign-ins live until the idle window closes the browser.
import type { ElementHandle } from '@cloudflare/puppeteer';
import { Deferred, Effect, Exit } from 'effect';

import {
  type BrowserQuota,
  exhausted,
  guardPage,
  LINKS_SCRIPT,
  MAX_FULL_PAGE_HEIGHT,
  MAX_SCREENSHOT_BYTES,
  MAX_TEXT_CHARS,
  PAGE_TIMEOUT_MS,
  raced,
  type RenderRequest,
  serialQueue,
  VIEWPORT,
} from './browser';
import { mcpBlockedHosts } from './cloudRouting';
import type { PoWorkerEnv } from './poSessionObject';
import { usageAccount } from './usageQuota';

/** Idle milliseconds before Cloudflare closes the browser; each call prepays up to this far ahead. */
export const IDLE_MS = 3 * 60_000;
/** How long a Live View link may wait to be opened. */
export const LIVE_VIEW_MS = 120_000;
const DEFAULT_HANDOFF_MS = 10 * 60_000;
const MAX_HANDOFF_MS = 30 * 60_000;
/** A click or key press that starts a navigation gets this long to load before the call returns. */
const NAVIGATION_SETTLE_MS = 1_000;
const MAX_ARIA_CHARS = 50_000;
/** JPEG quality of a frame for the person watching a tab: readable text at a fraction of a PNG. */
const FRAME_QUALITY = 60;
/** The largest single charge the org's network object accepts. */
const MAX_CHARGE_SECONDS = 3600;
const STORAGE_KEY = 'browser-session';

/** The puppeteer members this service uses, so a test can fake Browser Run. */
export interface SessionCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (event: unknown) => void): unknown;
}
export type SessionFrame = Pick<ElementHandle['frame'], 'url' | 'detached'>;

// Type-only ports for the synchronous function serialized into the element's browser realm, never read in a Worker.
declare const location: { readonly origin: string };
declare const HTMLInputElement: { readonly prototype: object };
declare const HTMLTextAreaElement: { readonly prototype: object };

export interface SessionField {
  type?: string;
  autocomplete?: string;
  value?: string;
  isConnected?: boolean;
  tagName?: string;
  disabled?: boolean;
  readOnly?: boolean;
  dispatchEvent?(event: Event): boolean;
}
export interface SessionElement {
  click(): Promise<void>;
  type(text: string): Promise<void>;
  readonly frame: SessionFrame;
  evaluate<T>(
    fn: (element: SessionField, input?: { origin: string; value: string }) => T,
    input?: { origin: string; value: string },
  ): Promise<T>;
}
export interface SessionPage {
  setRequestInterception(value: boolean): Promise<void>;
  on(event: 'request', handler: (request: RenderRequest) => void): unknown;
  setViewport(viewport: { width: number; height: number }): Promise<void>;
  goto(url: string, options: { timeout: number; waitUntil: 'load' }): Promise<{ status(): number } | null>;
  waitForNavigation(options: { timeout: number; waitUntil: 'load' }): Promise<unknown>;
  waitForSelector(selector: string, options: { timeout: number; visible: true }): Promise<SessionElement | null>;
  keyboard: { press(key: string): Promise<void> };
  accessibility: { snapshot(): Promise<unknown> };
  url(): string;
  title(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options: { encoding: 'base64'; type: 'png' | 'jpeg'; quality?: number }): Promise<string>;
  createCDPSession(): Promise<SessionCdp>;
  close(): Promise<void>;
}
export interface SessionBrowser {
  readonly connected: boolean;
  sessionId(): string;
  newPage(): Promise<SessionPage>;
  pages(): Promise<SessionPage[]>;
  on(
    event: 'targetcreated' | 'disconnected',
    handler: (target?: { page(): Promise<SessionPage | null> }) => void,
  ): unknown;
  close(): Promise<void>;
  disconnect(): void | Promise<void>;
}
export interface SessionDriver {
  launch(binding: Fetcher, keepAliveMs: number): Promise<SessionBrowser>;
  connect(binding: Fetcher, sessionId: string): Promise<SessionBrowser>;
}
/** The session Durable Object's storage. */
export interface SessionStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}
/** Records that the session holds a browser open (also a refresh) or closed it; refused past the org's limit. */
export type BrowserSlot = (open: boolean) => Promise<{ ok: boolean; open: number; limit: number }>;

export interface CloudBrowserSessionOptions {
  readonly binding: Fetcher;
  /** Hosts refused with their subdomains: the service's own zone. */
  readonly blockedHosts: readonly string[];
  readonly quota: BrowserQuota;
  readonly slot: BrowserSlot;
  readonly storage: SessionStore;
  readonly driver?: SessionDriver;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Host-only delivery against the target element's actual origin and the originating invocation. */
  readonly resolveSecret?: (
    name: string,
    origin: string,
    signal: AbortSignal,
    operationSignal: AbortSignal,
  ) => Promise<string>;
}

/** What the session keeps across Durable Object restarts. The Browser Run id never leaves the host. */
interface Stored {
  readonly id: string;
  /** Epoch ms the org has already been charged up to. */
  readonly paidUntil: number;
  /** The tab the last call used, so the next call after a restart continues in it. */
  readonly current?: string;
  /** The tabs as the last call left them, shown while no call holds the browser. */
  readonly tabs?: readonly PoBrowserTab[];
  /** Persists across reconnects. Never persist a credential value or an unredacted post-secret title/URL. */
  readonly sensitive?: true;
  /** Legacy sessions cannot establish whether an untracked control link remains valid. */
  readonly capabilityTracking?: 1;
  /** Never infer provider link revocation from elapsed time. Only closing the browser clears this fence. */
  readonly controlExposed?: true;
}

interface Attached {
  readonly id: string;
  readonly cdp: SessionCdp;
  readonly guard: { takeBlocked(): string | undefined };
}

const puppeteerDriver: SessionDriver = {
  // Loaded on first use, so sessions that never browse never evaluate puppeteer.
  launch: async (binding, keepAliveMs) => {
    if (typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__)
      throw new Error('Browser not included in personal builds');
    const { default: puppeteer } = await import('@cloudflare/puppeteer');
    return (await puppeteer.launch(binding as unknown as { fetch: typeof fetch }, {
      keep_alive: keepAliveMs,
    })) as unknown as SessionBrowser;
  },
  connect: async (binding, sessionId) => {
    if (typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__)
      throw new Error('Browser not included in personal builds');
    const { default: puppeteer } = await import('@cloudflare/puppeteer');
    return (await puppeteer.connect(
      binding as unknown as { fetch: typeof fetch },
      sessionId,
    )) as unknown as SessionBrowser;
  },
};

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(describe(error)));
/** Puppeteer's wording for a tab that closed before a command reached it. */
const CLOSED_TARGET = /target closed|session closed|no target with given id/iu;

const quoted = (value: string): string => JSON.stringify(value);

/** Puppeteer selector for a target: CSS as given, `::-p-text` for visible text, `::-p-aria` for role and name. */
export function targetSelector(target: PoBrowserTarget): string {
  if ('selector' in target) return target.selector;
  if ('text' in target) return `::-p-text(${quoted(target.text)})`;
  return target.name === undefined
    ? `::-p-aria([role=${quoted(target.role)}])`
    : `::-p-aria([name=${quoted(target.name)}][role=${quoted(target.role)}])`;
}

/**
 * One Browser Run browser per session. Calls run one at a time with a hard deadline; every page, popups
 * included, routes its requests through the outbound policy; the Browser Run id lives only in the
 * session's own storage, so a restarted session reconnects to its browser and no other session can.
 *
 * Billing is prepaid: each call charges the org up to `now + IDLE_MS`, and Cloudflare closes the browser
 * once that idle window passes, so the org is never charged less than Cloudflare bills. A browser found
 * still open after a gap (a person working in a handoff) is charged for the gap too.
 */
export function createCloudBrowserSession(options: CloudBrowserSessionOptions): PoBrowserSessionService & {
  /** Observes only the connected browser, without launching it or extending its idle window. */
  peekPages(): Promise<(PoBrowserTab & { current: boolean })[] | undefined>;
  /**
   * One JPEG of a tab for the person watching it, as a data URL; no `src` when the frame the caller holds
   * (`since`) is still current. Undefined when the tab or the browser is gone. Never launches or charges.
   */
  peekFrame(pageId: string, since?: number): Promise<{ seq: number; src?: string } | undefined>;
  /** Lets go of the connection without closing the browser, so the next call reconnects to the same tabs. */
  detach(): Promise<void>;
  withEnvironment<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
  ownsEnvironment(signal: AbortSignal): boolean;
} {
  const policy: OutboundHostPolicy = { protocols: ['https:', 'http:'], blockedHosts: options.blockedHosts };
  const driver = options.driver ?? puppeteerDriver;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? PAGE_TIMEOUT_MS;
  const exclusive = serialQueue();
  const attached = new WeakMap<SessionPage, Promise<Attached>>();
  const handoffs = new Map<string, { pageId: string; state: PoBrowserHandoffState }>();
  let browser: SessionBrowser | undefined;
  let paidUntil = 0;
  let current: string | undefined;
  let sensitive = false;
  let capabilityTracking = false;
  let controlExposed = false;
  const controlRefusal = new Error(
    'This browser may still be shared for viewing or control. Close it and open a new one before using saved credentials.',
  );
  const controlState = () => ({
    ...(capabilityTracking ? { capabilityTracking: 1 as const } : {}),
    ...(controlExposed ? { controlExposed: true as const } : {}),
  });
  const restoreControl = (stored: Stored) => {
    capabilityTracking = stored.capabilityTracking === 1;
    controlExposed ||= stored.controlExposed === true;
  };
  const refuseRead = () => {
    if (sensitive)
      throw new Error('Page content and images are unavailable after secret input. Close the browser first.');
  };
  /** Why the previous browser was lost; reported once by the next `navigate`. */
  let lost: string | undefined;
  /** The last frame sent to a watcher, so an unchanged tab answers without its image. */
  let frame: { pageId: string; data: string; seq: number } | undefined;

  const attach = (page: SessionPage): Promise<Attached> => {
    let entry = attached.get(page);
    if (entry === undefined) {
      entry = (async () => {
        const guard = await guardPage(page, policy);
        await page.setViewport(VIEWPORT);
        const cdp = await page.createCDPSession();
        cdp.on('Cloudflare.handoffComplete', (event) => {
          const { handoffId, success, reason } = event as { handoffId?: string; success?: boolean; reason?: string };
          const handoff = handoffId === undefined ? undefined : handoffs.get(handoffId);
          if (!handoff) return;
          // ponytail: Cloudflare reports a timeout as an unsuccessful completion; its reason text is the only tell.
          handoff.state = success ? 'done' : /time/iu.test(reason ?? '') ? 'timedOut' : 'failed';
        });
        const info = (await cdp.send('Target.getTargetInfo')) as { targetInfo?: { targetId?: string } };
        const id = info.targetInfo?.targetId;
        if (!id) throw new Error('The browser did not name the tab.');
        return { id, cdp, guard };
      })();
      attached.set(page, entry);
      entry.catch(() => attached.delete(page));
    }
    return entry;
  };

  // Internal blank and error documents are tab state, not outbound navigation targets.
  const pageRefusal = (page: SessionPage): string | undefined => {
    const url = page.url();
    return /^https?:/iu.test(url) ? outboundHostRefusal(url, policy) : undefined;
  };

  /** Closes any tab that ended up on a refused host, such as one a person navigated to while unguarded. */
  const sweep = async (pages: readonly SessionPage[]): Promise<void> => {
    for (const page of pages) if (pageRefusal(page)) await page.close();
  };

  const adopt = async (next: SessionBrowser): Promise<void> => {
    browser = next;
    next.on('targetcreated', (target) => {
      // A popup is guarded as it opens; one that closed before then needs nothing.
      void (async () => {
        const page = await target?.page();
        if (page) await attach(page);
      })().catch((error: unknown) => {
        if (CLOSED_TARGET.test(describe(error))) return;
        // An unguarded popup could reach refused hosts. Drop the connection so the next call reconnects and
        // guards and sweeps every tab; a failed disconnect means the connection is already gone.
        if (browser === next) browser = undefined;
        return Promise.resolve(next.disconnect()).catch(() => undefined);
      });
    });
    next.on('disconnected', () => {
      if (browser === next) browser = undefined;
    });
    const pages = await next.pages();
    await Promise.all(pages.map(attach));
    await sweep(pages);
  };

  /** The session's browser, reconnected or launched, with the org charged through the next idle window. */
  const ready = async (): Promise<SessionBrowser> => {
    const before = await options.quota(0);
    if (before.used >= before.limit) throw exhausted(before);
    let alive = browser?.connected === true;
    if (!alive) {
      const stored = await options.storage.get<Stored>(STORAGE_KEY);
      if (stored) {
        sensitive ||= stored.sensitive === true;
        restoreControl(stored);
        try {
          await adopt(await driver.connect(options.binding, stored.id));
          paidUntil = stored.paidUntil;
          current ??= stored.current;
          alive = true;
        } catch (error) {
          await options.storage.delete(STORAGE_KEY);
          lost = sensitive
            ? 'The previous protected browser closed; its tabs and sign-ins are gone.'
            : `The previous browser closed (${describe(error)}); its tabs and sign-ins are gone.`;
          current = undefined;
        }
      }
    }
    if (!alive) {
      sensitive = false;
      capabilityTracking = true;
      controlExposed = false;
      const slot = await options.slot(true);
      if (!slot.ok)
        throw new Error(
          `${slot.open} of ${slot.limit} browsers are already open on this account. Try again once one closes.`,
        );
      await adopt(await driver.launch(options.binding, IDLE_MS));
    } else await options.slot(true);
    const target = now() + IDLE_MS;
    const from = alive ? paidUntil : now();
    const seconds = Math.min(MAX_CHARGE_SECONDS, Math.max(0, Math.ceil((target - from) / 1000)));
    if (seconds > 0) await options.quota(seconds);
    paidUntil = target;
    await options.storage.put(STORAGE_KEY, {
      id: browser!.sessionId(),
      paidUntil,
      current,
      ...(sensitive ? { sensitive: true as const } : {}),
      ...controlState(),
    } satisfies Stored);
    return browser!;
  };

  const tabOf = async (page: SessionPage): Promise<PoBrowserTab> => {
    const pageId = (await attach(page)).id;
    const protectedTab = { pageId, url: '[protected]', title: 'Protected page' };
    if (sensitive) return protectedTab;
    const url = page.url();
    // A tab caught mid-navigation has no document to ask yet; it is listed with an empty title.
    const title = (await page.title().catch(() => '')).slice(0, 500);
    return sensitive ? protectedTab : { pageId, url, title };
  };

  /** The tab named by `pageId`, else the last one used, else a new one. */
  const pageOf = async (open: SessionBrowser, pageId: string | undefined): Promise<SessionPage> => {
    const wanted = pageId ?? current;
    if (wanted !== undefined) {
      for (const page of await open.pages()) {
        if ((await attach(page)).id !== wanted) continue;
        current = wanted;
        return page;
      }
      if (pageId !== undefined)
        throw new Error(`No open tab has pageId ${pageId}. listPages() shows the open tabs.${lost ? ` ${lost}` : ''}`);
    }
    // A launched browser starts with one blank tab: use it before opening a second.
    const blank = (await open.pages()).find((candidate) => candidate.url() === 'about:blank');
    const page = blank ?? (await open.newPage());
    current = (await attach(page)).id;
    return page;
  };

  /** Refuses the call when the page navigated somewhere the policy forbids, closing that tab. */
  const settle = async (page: SessionPage): Promise<PoBrowserTab> => {
    const blocked = (await attach(page)).guard.takeBlocked();
    if (blocked) throw new OutboundRefusedError({ message: blocked });
    const refusal = pageRefusal(page);
    if (refusal) {
      await page.close();
      throw new OutboundRefusedError({ message: refusal });
    }
    return tabOf(page);
  };

  /** Records where the call left the browser. A browser that closed meanwhile has nothing to record. */
  const remember = async (open: SessionBrowser): Promise<void> => {
    if (browser !== open || !open.connected) return;
    const tabs = await Promise.all((await open.pages()).map(tabOf)).catch(() => undefined);
    if (browser !== open) return;
    await options.storage.put(STORAGE_KEY, {
      id: open.sessionId(),
      paidUntil,
      ...(current === undefined ? {} : { current }),
      ...(tabs ? { tabs } : {}),
      ...(sensitive ? { sensitive: true as const } : {}),
      ...controlState(),
    } satisfies Stored);
  };

  const run = <T>(
    signal: AbortSignal | undefined,
    work: (open: SessionBrowser, signal: AbortSignal) => Promise<T>,
    retainUntilSettled = false,
  ): Promise<T> => {
    const callerDeferred = retainUntilSettled ? Deferred.makeUnsafe<T, unknown>() : undefined;
    const reportToCaller = callerDeferred
      ? (result: Promise<T>) => {
          void result.then(
            (value) => Deferred.doneUnsafe(callerDeferred, Exit.succeed(value)),
            (error) => Deferred.doneUnsafe(callerDeferred, Exit.fail(error)),
          );
        }
      : undefined;
    const caller = callerDeferred ? Effect.runPromise(Deferred.await(callerDeferred)) : undefined;
    const queued = exclusive(() => {
      const timeout = AbortSignal.timeout(timeoutMs);
      const deadline = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
      const pending = tracked(async () => {
        const open = await ready();
        try {
          deadline.throwIfAborted();
          return await work(open, deadline);
        } finally {
          await remember(open);
        }
      });
      const reported = raced(pending, deadline, () =>
        signal?.aborted
          ? 'The browser call was cancelled.'
          : `The browser did not finish within ${timeoutMs / 1000} seconds.`,
      ).catch((error: unknown) => {
        // Page or provider diagnostics can contain a typed credential after input. Never return those diagnostics.
        if (error === controlRefusal) throw error;
        if (sensitive)
          throw new Error('Protected browser operation failed. Close the browser before reading content or images.');
        throw asError(error);
      });
      if (!reportToCaller) return reported;
      // Reject the caller on abort, but do not admit another browser operation while its command is in flight.
      reportToCaller(reported);
      return raced(pending, timeout, () => 'Protected browser operation timed out.')
        .finally(async () => {
          // A hung renderer must not pin the queue or be reconnected by the next operation.
          if (timeout.aborted) await close(false);
        })
        .then(
          () => reported,
          () => reported,
        );
    });
    if (!caller) return queued;
    reportToCaller?.(queued);
    return caller;
  };

  const requirePrivateDelivery = (signal: AbortSignal): void => {
    if (!capabilityTracking || controlExposed) throw controlRefusal;
    signal.throwIfAborted();
  };

  const element = async (page: SessionPage, target: PoBrowserTarget): Promise<SessionElement> => {
    const found = await page.waitForSelector(targetSelector(target), { timeout: timeoutMs, visible: true });
    if (!found) throw new Error('No visible element matches that target. Take a snapshot to see the page.');
    return found;
  };

  /** Runs an input that may start a navigation, and waits briefly for it to load. */
  const interact = async (page: SessionPage, input: () => Promise<void>): Promise<PoBrowserTab> => {
    // No navigation within the window is the common case, not an error.
    const navigation = page.waitForNavigation({ timeout: NAVIGATION_SETTLE_MS, waitUntil: 'load' }).catch(() => null);
    await input().catch((error: unknown) => {
      // An input that starts a navigation can lose its page context before it returns. The navigation is the result.
      if (!/Execution context was destroyed/iu.test(describe(error))) throw asError(error);
    });
    await navigation;
    return settle(page);
  };

  const close = async (waitForProvider = true): Promise<void> => {
    const protectedBeforeClose = sensitive;
    const open = browser;
    browser = undefined;
    current = undefined;
    handoffs.clear();
    sensitive = false;
    capabilityTracking = false;
    controlExposed = false;
    frame = undefined;
    const stored = await options.storage.get<Stored>(STORAGE_KEY);
    await options.storage.delete(STORAGE_KEY);
    const closing = (async () => {
      try {
        if (open) await open.close();
        else if (stored) {
          // Connecting fails exactly when Cloudflare already closed the browser idle: nothing is left to close.
          const leftover = await driver.connect(options.binding, stored.id).catch(() => undefined);
          await leftover?.close();
        }
      } catch (error) {
        if (protectedBeforeClose || stored?.sensitive) throw new Error('Protected browser close failed.');
        throw asError(error);
      } finally {
        // Explicit close frees the slot even on failure. Retirement releases it before another call can launch.
        if (waitForProvider) await options.slot(false);
      }
    })();
    if (waitForProvider) await closing;
    // The record is already deleted and the connection retired. A stalled provider close cannot hold the queue.
    else {
      void closing.catch(() => {
        lost = 'Protected browser close failed.';
      });
      await options.slot(false);
    }
  };

  const detach = async (): Promise<void> => {
    const open = browser;
    // A handoff reports its outcome on this connection: keep it until the person finishes.
    if (!open || [...handoffs.values()].some((handoff) => handoff.state === 'pending')) return;
    browser = undefined;
    await open.disconnect();
  };

  // One live browser per session. A new provider or generation must never inherit cookies,
  // handoffs or cached frames, even after eviction when the previous binding is unknown.
  const environmentQueue = serialQueue();
  let owner: AbortSignal | undefined;
  // A deadline can return to the caller before a launch or screenshot finishes.
  let pendingOperations = 0;
  const tracked = async <T>(operation: () => Promise<T>) => {
    pendingOperations++;
    try {
      return await operation();
    } finally {
      pendingOperations--;
    }
  };
  return {
    abiVersion: 1,
    ownsEnvironment: (signal) => owner === signal && !signal.aborted,
    withEnvironment: (signal, work) =>
      environmentQueue(async () => {
        signal.throwIfAborted();
        if (owner !== signal) {
          owner = undefined;
          await exclusive(async () => {
            if (pendingOperations) throw new Error('Previous browser operations are still settling. Retry shortly.');
            if (browser || current || (await options.storage.get(STORAGE_KEY))) await close();
            lost = undefined;
          });
          signal.throwIfAborted();
          owner = signal;
        }
        const result = await work();
        signal.throwIfAborted();
        return result;
      }),
    detach: () => exclusive(detach),
    peekPages: () =>
      exclusive(async () => {
        const open = browser;
        if (!open?.connected) {
          // A restarted session object holds no connection, and connecting only to look would keep the browser
          // alive. Until the next call the tabs are the ones the last call recorded, while its paid window lasts.
          const stored = await options.storage.get<Stored>(STORAGE_KEY);
          if (!stored || now() >= stored.paidUntil) return undefined;
          sensitive ||= stored.sensitive === true;
          return (stored.tabs ?? []).map((tab) => ({
            ...(sensitive ? { pageId: tab.pageId, url: '[protected]', title: 'Protected page' } : tab),
            current: tab.pageId === stored.current,
          }));
        }
        // ponytail: activity polling is capped at the prepaid idle window, including during handoff.
        // Reading titles sends browser commands, so do not let observation keep Browser Run alive for free.
        if (now() >= paidUntil) {
          await close();
          return undefined;
        }
        const deadline = AbortSignal.timeout(timeoutMs);
        return raced(
          (async () => {
            const tabs = await Promise.all(
              (await open.pages()).map(async (page) => {
                const tab = await tabOf(page);
                return { ...tab, current: tab.pageId === current };
              }),
            );
            return open.connected ? tabs : undefined;
          })(),
          deadline,
          () => 'The browser activity read timed out.',
        );
      }),
    peekFrame: (pageId, since) =>
      exclusive(async () => {
        if (sensitive) return undefined;
        let open = browser?.connected ? browser : undefined;
        if (open) {
          if (now() >= paidUntil) return undefined;
        } else {
          // A restarted session object holds no connection. Watching reconnects inside the paid window, and
          // never launches a browser.
          const stored = await options.storage.get<Stored>(STORAGE_KEY);
          if (!stored || now() >= stored.paidUntil) return undefined;
          sensitive ||= stored.sensitive === true;
          restoreControl(stored);
          if (sensitive) return undefined;
          open = await driver.connect(options.binding, stored.id).catch(() => undefined);
          if (!open) return undefined;
          await adopt(open);
          paidUntil = stored.paidUntil;
          current ??= stored.current;
        }
        // ponytail: frames stop when the paid idle window ends, and watching does not extend or charge it.
        // Ceiling: frame reads are browser commands, so Browser Run may idle out up to IDLE_MS after the last
        // frame instead of the last agent call. Charge watched time if that gap starts to matter.
        const watched = open;
        return raced(
          tracked(async () => {
            for (const page of await watched.pages()) {
              if ((await attach(page)).id !== pageId) continue;
              if (pageRefusal(page)) return undefined;
              const data = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: FRAME_QUALITY });
              if (sensitive) return undefined;
              if (frame?.pageId !== pageId || frame.data !== data)
                frame = { pageId, data, seq: Math.max(now(), (frame?.seq ?? 0) + 1) };
              return frame.seq === since
                ? { seq: frame.seq }
                : { seq: frame.seq, src: `data:image/jpeg;base64,${data}` };
            }
            return undefined;
          }),
          AbortSignal.timeout(timeoutMs),
          () => 'The browser frame read timed out.',
        );
      }),
    navigate: (input, signal) => {
      const refusal = outboundHostRefusal(input.url, policy);
      if (refusal) return Promise.reject(new OutboundRefusedError({ message: refusal }));
      return run(signal, async (open) => {
        const page = input.newPage ? await open.newPage() : await pageOf(open, input.pageId);
        if (input.newPage) current = (await attach(page)).id;
        let response: { status(): number } | null;
        try {
          response = await page.goto(input.url, { timeout: timeoutMs, waitUntil: 'load' });
        } catch (error) {
          const blocked = (await attach(page)).guard.takeBlocked();
          throw blocked ? new OutboundRefusedError({ message: blocked }) : asError(error);
        }
        const tab = await settle(page);
        const report = lost;
        lost = undefined;
        return {
          ...tab,
          ...(response ? { status: response.status() } : {}),
          ...(report ? { reconnected: false as const, reason: report } : {}),
        };
      });
    },
    snapshot: (input, signal) =>
      run(signal, async (open) => {
        refuseRead();
        const page = await pageOf(open, input.pageId);
        const value = await page.evaluate('document.body ? document.body.innerText : ""');
        const text = typeof value === 'string' ? value : '';
        const links = await page.evaluate(LINKS_SCRIPT);
        const aria = JSON.stringify((await page.accessibility.snapshot()) ?? null);
        const tab = await settle(page);
        refuseRead();
        return {
          ...tab,
          text: text.slice(0, MAX_TEXT_CHARS),
          aria: aria.slice(0, MAX_ARIA_CHARS),
          links: Array.isArray(links) ? (links as { text: string; href: string }[]) : [],
          truncated: text.length > MAX_TEXT_CHARS || aria.length > MAX_ARIA_CHARS,
        };
      }),
    click: (input, signal) =>
      run(signal, async (open) => {
        const page = await pageOf(open, input.pageId);
        const target = await element(page, input.target);
        return interact(page, () => target.click());
      }),
    fill: (input, signal, operationSignal) => {
      const templated = hasInputTemplate(input.value);
      return run(
        signal,
        async (open, deadline) => {
          const page = await pageOf(open, input.pageId);
          const target = await element(page, input.target);
          if (templated) {
            requirePrivateDelivery(deadline);
            if (!operationSignal || !options.resolveSecret) throw new Error('Profile secret input unavailable');
            const parts = parseInputTemplate(input.value);
            // One credential per field keeps the final current-grant check adjacent to that credential's effect.
            if (
              parts.some((part) => part.kind === 'env') ||
              new Set(parts.flatMap((part) => (part.kind === 'secret' ? [part.name] : []))).size !== 1
            )
              throw new Error('Profile secret input unavailable');
            // Frame identity and URL come from the browser protocol, never spoofable page properties or tool input.
            const targetFrame = target.frame;
            if (!targetFrame || targetFrame.detached) throw new Error('Profile secret input unavailable');
            const origin = new URL(targetFrame.url()).origin;
            if (!/^https?:\/\//u.test(origin)) throw new Error('Profile secret input unavailable');
            const resolved = new Map<string, string>();
            const value = await renderInputTemplate(parts, {
              signal: deadline,
              readEnv: () => undefined,
              resolveSecret: async (name) => {
                const value = await options.resolveSecret!(name, origin, deadline, operationSignal);
                resolved.set(name, value);
                return value;
              },
              onResolved: () => {
                sensitive = true;
                frame = undefined;
              },
            });
            // Persist the lock before a value can reach the page, so eviction never restores raw reads.
            await remember(open);
            deadline.throwIfAborted();
            if (target.frame !== targetFrame || targetFrame.detached || new URL(targetFrame.url()).origin !== origin)
              throw new Error('Profile secret input target changed');
            // Page preparation awaited after the first lookup. Revoke, rotate, or end the originating tool in that
            // interval and no value reaches the element. Never expose the comparison or a resolved field to tools.
            for (const [name, expected] of resolved) {
              if ((await options.resolveSecret!(name, origin, deadline, operationSignal)) !== expected)
                throw new Error('Profile secret input changed');
            }
            if (targetFrame.detached || new URL(targetFrame.url()).origin !== origin)
              throw new Error('Profile secret input target changed');
            deadline.throwIfAborted();
            // One synchronous, element-bound command. No focus(), page-wide keyboard or awaited character stream.
            const delivered = await target.evaluate(
              (field, input) => {
                if (
                  !input ||
                  location.origin !== input.origin ||
                  field.isConnected !== true ||
                  field.disabled ||
                  field.readOnly ||
                  typeof field.dispatchEvent !== 'function'
                )
                  return false;
                const prototype =
                  field.tagName === 'INPUT'
                    ? HTMLInputElement.prototype
                    : field.tagName === 'TEXTAREA'
                      ? HTMLTextAreaElement.prototype
                      : undefined;
                const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');
                if (!descriptor?.set) return false;
                descriptor.set.call(field, input.value);
                if (field.value !== input.value) return false;
                field.dispatchEvent(new Event('input', { bubbles: true }));
                field.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              },
              { origin, value },
            );
            if (!delivered) throw new Error('Profile secret input target changed');
            deadline.throwIfAborted();
            return settle(page);
          }
          const password = await target.evaluate((field) => {
            if (field.type === 'password' || /password/iu.test(field.autocomplete ?? '')) return true;
            field.value = '';
            return false;
          });
          if (password)
            throw new Error(
              'That is a password field. Ask the person to type it with handoff(), so the credential never reaches the agent.',
            );
          await target.type(input.value);
          return settle(page);
        },
        templated,
      ).catch((error: unknown) => {
        if (error === controlRefusal) throw new Error(controlRefusal.message);
        if (templated) throw new Error('Profile secret fill failed. Check the reference and allowed site.');
        throw asError(error);
      });
    },
    pressKey: (input, signal) =>
      run(signal, async (open) => {
        const page = await pageOf(open, input.pageId);
        return interact(page, () => page.keyboard.press(input.key));
      }),
    screenshot: (input, signal) =>
      run(signal, async (open) => {
        refuseRead();
        const page = await pageOf(open, input.pageId);
        if (input.fullPage) {
          const height = Number(await page.evaluate('document.documentElement.scrollHeight')) || VIEWPORT.height;
          await page.setViewport({ width: VIEWPORT.width, height: Math.min(height, MAX_FULL_PAGE_HEIGHT) });
        }
        try {
          const data = await page.screenshot({ encoding: 'base64', type: 'png' });
          const bytes = Math.floor((data.length * 3) / 4);
          if (bytes > MAX_SCREENSHOT_BYTES)
            throw new Error(
              `The screenshot is ${bytes} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte cap. Retry without fullPage.`,
            );
          const tab = await settle(page);
          refuseRead();
          return { ...tab, data, mimeType: 'image/png' as const };
        } finally {
          if (input.fullPage) await page.setViewport(VIEWPORT);
        }
      }),
    listPages: (signal) =>
      run(signal, async (open) => {
        const pages = await open.pages();
        await sweep(pages);
        return Promise.all((await open.pages()).map(tabOf));
      }),
    closePage: (input, signal) =>
      run(signal, async (open) => {
        if (input.pageId === undefined && current === undefined) return;
        const page = await pageOf(open, input.pageId);
        if ((await attach(page)).id === current) current = undefined;
        await page.close();
      }),
    close: () => exclusive(close),
    liveView: (input, signal) =>
      run(signal, async (open, deadline) => {
        refuseRead();
        const page = await pageOf(open, input.pageId);
        const { id, cdp } = await attach(page);
        controlExposed = true;
        await remember(open);
        deadline.throwIfAborted();
        const view = (await cdp.send('Cloudflare.getLiveView', {
          targetId: id,
          mode: 'tab',
          expiresInMs: LIVE_VIEW_MS,
        })) as { devtoolsFrontendUrl?: string };
        if (!view.devtoolsFrontendUrl) throw new Error('The browser did not return a Live View link.');
        if (browser !== open) throw new Error('The browser changed.');
        return { url: view.devtoolsFrontendUrl, expiresAt: new Date(now() + LIVE_VIEW_MS).toISOString() };
      }),
    handoff: (input, signal) =>
      run(signal, async (open, deadline) => {
        refuseRead();
        const page = await pageOf(open, input.pageId);
        const { id, cdp } = await attach(page);
        const timeout = Math.min(MAX_HANDOFF_MS, Math.max(60_000, input.timeoutMs ?? DEFAULT_HANDOFF_MS));
        controlExposed = true;
        await remember(open);
        deadline.throwIfAborted();
        const view = (await cdp.send('Cloudflare.getLiveView', {
          targetId: id,
          mode: 'tab',
          expiresInMs: LIVE_VIEW_MS,
        })) as { devtoolsFrontendUrl?: string };
        if (!view.devtoolsFrontendUrl) throw new Error('The browser did not return a Live View link.');
        const started = (await cdp.send('Cloudflare.handoff', {
          targetId: id,
          instructions: input.instructions,
          timeout,
        })) as { handoffId?: string };
        if (!started.handoffId) throw new Error('The browser did not start the handoff.');
        if (browser !== open) throw new Error('The browser changed.');
        handoffs.set(started.handoffId, { pageId: id, state: 'pending' });
        return {
          handoffId: started.handoffId,
          liveViewUrl: view.devtoolsFrontendUrl,
          expiresAt: new Date(now() + LIVE_VIEW_MS).toISOString(),
        };
      }),
    handoffStatus: (input, signal) =>
      run(signal, async (open) => {
        const known = handoffs.get(input.handoffId);
        if (!known) {
          // ponytail: handoff results live in memory; after a restart only "still active" is knowable.
          // Upgrade path: persist handoff ids with the stored session if agents need the outcome.
          for (const page of await open.pages()) {
            const state = (await (await attach(page)).cdp.send('Cloudflare.getHandoffState')) as {
              active?: boolean;
              handoffId?: string;
            };
            if (state.active && state.handoffId === input.handoffId) return { state: 'pending' as const };
          }
          return { state: 'failed' as const };
        }
        if (known.state === 'pending') return { state: known.state };
        handoffs.delete(input.handoffId);
        const pages = await open.pages();
        await sweep(pages);
        for (const page of await open.pages())
          if ((await attach(page)).id === known.pageId) return { state: known.state, tab: await tabOf(page) };
        return { state: known.state };
      }),
  };
}

/**
 * The persistent browser for one session, or undefined while `PO_CLOUD_WEB` is not `on` or the Worker has no
 * `BROWSER` binding. Without it no `browser` namespace is registered. Time and open browsers are charged to the
 * session's account (`usageAccount`): the org in signed-in mode, the owner otherwise.
 */
export function cloudBrowserSession(
  env: Pick<PoWorkerEnv, 'PO_CLOUD_WEB' | 'BROWSER' | 'PO_IDENTITY_ISSUER' | 'PO_NETWORKS' | 'PO_OWNER'>,
  tenant: { org: string; workspaceId: string } | undefined,
  sessionId: string,
  storage: SessionStore,
  driver?: SessionDriver,
  resolveSecret?: CloudBrowserSessionOptions['resolveSecret'],
  enabled = env.PO_CLOUD_WEB === 'on',
): ReturnType<typeof createCloudBrowserSession> | undefined {
  if (!enabled || !env.BROWSER) return undefined;
  const account = usageAccount(env, tenant, sessionId, 'browser');
  return createCloudBrowserSession({
    binding: env.BROWSER,
    blockedHosts: mcpBlockedHosts(env),
    quota: (seconds) => account.seconds(seconds),
    slot: (open) => account.slot(open),
    storage,
    ...(driver ? { driver } : {}),
    ...(resolveSecret ? { resolveSecret } : {}),
  });
}

declare const __PO_PERSONAL__: boolean;
