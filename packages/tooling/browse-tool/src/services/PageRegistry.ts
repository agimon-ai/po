import { Effect } from 'effect';
import type { Browser, BrowserContext, Page } from 'playwright';

import { getCurrentOwnerId } from '../utils/ownerContext.js';
import type { BrowserMode } from './BrowserService.js';
import { makePageLifecycle, type PageLifecycleService, type PageReserveFn } from './PageLifecycle.js';
import type { ITelemetryService } from './TelemetryService.js';
import type { WebSocketHub } from './WebSocketHub.js';

/**
 * Represents a registered page with its metadata.
 */
export interface PageEntry {
  /** Unique page identifier */
  id: string;
  /** Execution mode for this page */
  mode: BrowserMode;
  /** Playwright Page instance (undefined for extension mode) */
  page?: Page;
  /** Browser instance this page belongs to (undefined for extension mode) */
  browser?: Browser;
  /** Browser context this page belongs to (undefined for extension mode) */
  context?: BrowserContext;
  /** Browser instance ID */
  browserId: string;
  /** Current URL */
  url: string;
  /** Page title */
  title: string;
  /** Profile name used for this page's browser */
  profileName?: string;
  /** Owner (MCP session) that created this page, for concurrent-agent isolation */
  ownerId?: string;
  /** Chrome extension tab ID (for extension mode) */
  extensionTabId?: number;
  /** Creation timestamp */
  createdAt: Date;
  /** Last activity timestamp (updated on tool execution) */
  lastAccessedAt: Date;
  /** Callback to notify when page is closed */
  onClose?: (pageId: string) => void;
}

export interface RegisterPageOptions {
  page: Page;
  /** Browser instance (optional for persistent context mode) */
  browser?: Browser;
  context: BrowserContext;
  browserId: string;
  profileName?: string;
  /** Owner (MCP session) that created this page */
  ownerId?: string;
  /** Execution mode - defaults to 'playwright' */
  mode?: BrowserMode;
  onClose?: (pageId: string) => void;
}

export interface IPageRegistry {
  register(options: RegisterPageOptions): Promise<string>;
  /** Register an extension mode page (virtual page without Playwright instance) */
  registerExtensionPage(browserId: string, tabId?: number, url?: string, notifyExtension?: boolean): string;
  get(id: string): PageEntry | undefined;
  remove(id: string): void;
  list(): PageEntry[];
  findByBrowser(browserId: string): PageEntry[];
  findByProfile(profileName: string): PageEntry[];
  findByOwner(ownerId: string): PageEntry[];
  updateMetadata(id: string): Promise<void>;
  /** Update lastAccessedAt timestamp for a page */
  touchPage(id: string): void;
  subscribeActivity?(ownerId: string, listener: () => void): () => void;
  clear(): void;
}

export interface PageRegistryOptions {
  /** Optional injected Effect PageLifecycle service instance. */
  readonly pageLifecycle?: PageLifecycleService;
  /** Optional synchronous reservation seam compatible with host-level admission. */
  readonly reservePage?: PageReserveFn;
  /** Optional warning emitter used when an activity subscriber throws. */
  readonly emitWarning?: (warning: string, options?: { readonly code?: string }) => void;
  /** Optional logger service used to report failed close callbacks. */
  readonly logger?: Pick<ITelemetryService, 'log'>;
}

function detachCloseListener(page: Page, handler: () => void): void {
  const removable = page as Page & {
    off?: (event: 'close', listener: () => void) => unknown;
    removeListener?: (event: 'close', listener: () => void) => unknown;
  };
  if (typeof removable.off === 'function') {
    removable.off('close', handler);
  } else if (typeof removable.removeListener === 'function') {
    removable.removeListener('close', handler);
  }
}

function isPageClosed(page: Page): boolean {
  const checkable = page as Page & { isClosed?: () => boolean };
  return typeof checkable.isClosed === 'function' && checkable.isClosed();
}

export class PageRegistry implements IPageRegistry {
  private readonly activity = new Map<string, Set<{ notify: () => void; queued: boolean }>>();
  subscribeActivity(ownerId: string, listener: () => void): () => void {
    const subscribers = this.activity.get(ownerId) ?? new Set<{ notify: () => void; queued: boolean }>();
    this.activity.set(ownerId, subscribers);
    const subscription = { notify: listener, queued: false };
    subscribers.add(subscription);
    return () => {
      if (subscribers.delete(subscription) && !subscribers.size) this.activity.delete(ownerId);
    };
  }
  private invalidateActivity(entry: PageEntry): void {
    const subscribers = entry.ownerId && this.activity.get(entry.ownerId);
    if (!subscribers) return;
    for (const subscription of subscribers) {
      if (subscription.queued) continue;
      subscription.queued = true;
      queueMicrotask(() => {
        subscription.queued = false;
        if (!subscribers.has(subscription)) return;
        try {
          subscription.notify();
        } catch {
          if (this.emitWarning) {
            this.emitWarning('Browser activity subscriber failed.', { code: 'BROWSE_ACTIVITY_FAILED' });
          } else {
            this.logger?.log('warn', 'Browser activity subscriber failed.');
          }
        }
      });
    }
  }
  private pages: Map<string, PageEntry> = new Map();
  private readonly entryGenerations = new WeakMap<PageEntry, number>();
  private readonly pageLifecycle: PageLifecycleService;
  /** A host can reconcile ownership even for tabs closed outside its namespace. */
  onRemoved?: (entry: PageEntry) => void;
  /** A mounted host must arbitrate context teardown with sibling launches. */
  holdsContext?: (id: string) => boolean;
  /** Optional synchronous reservation seam compatible with host-level admission. */
  reservePage?: PageReserveFn;
  private readonly emitWarning?: (warning: string, options?: { readonly code?: string }) => void;
  private readonly logger?: Pick<ITelemetryService, 'log'>;
  private pageIdCounter = 0;

  constructor(
    private webSocketHub?: WebSocketHub,
    options?: PageRegistryOptions,
  ) {
    this.pageLifecycle = options?.pageLifecycle ?? Effect.runSync(makePageLifecycle());
    this.reservePage = options?.reservePage;
    this.emitWarning = options?.emitWarning;
    this.logger = options?.logger;
  }

  /**
   * Registers a new page in the registry.
   */
  async register(options: RegisterPageOptions): Promise<string> {
    const { page, browser, context, browserId, profileName, ownerId, mode, onClose } = options;
    const id = `page-${++this.pageIdCounter}`;
    const resolvedOwnerId = ownerId ?? getCurrentOwnerId();

    const handle = this.pageLifecycle.reserveSync({
      id,
      browserId,
      ownerId: resolvedOwnerId,
      mode: mode ?? 'playwright',
      reservePage: this.reservePage,
    });

    let closeFired = false;
    const closeHandler = () => {
      if (closeFired || !handle.isCurrent()) return;
      closeFired = true;
      try {
        onClose?.(id);
      } catch (error) {
        this.logger?.log('warn', `[PageRegistry] onClose failed for ${id}`, { exception: error });
      } finally {
        this.remove(id, handle.generation);
        handle.close();
      }
    };

    handle.registerCleanup(() => {
      detachCloseListener(page, closeHandler);
    });
    page.once('close', closeHandler);

    if (isPageClosed(page)) {
      closeHandler();
      return id;
    }

    try {
      const url = page.url();
      const title = await page.title();

      if (!handle.isCurrent() || isPageClosed(page)) {
        if (handle.isCurrent()) {
          closeHandler();
        }
        return id;
      }

      const entry: PageEntry = {
        id,
        mode: mode ?? 'playwright',
        page,
        browser,
        context,
        browserId,
        url,
        title,
        profileName,
        ownerId: resolvedOwnerId,
        createdAt: new Date(),
        lastAccessedAt: new Date(),
        onClose,
      };

      if (!handle.activate()) {
        return id;
      }

      this.entryGenerations.set(entry, handle.generation);
      this.pages.set(id, entry);
      this.invalidateActivity(entry);
      return id;
    } catch (error) {
      handle.close();
      throw error;
    }
  }

  /**
   * Registers a virtual page for extension mode.
   * Creates a page entry without Playwright instances and notifies connected extensions.
   */
  registerExtensionPage(browserId: string, tabId?: number, url?: string, notifyExtension = true): string {
    const id = `page-${++this.pageIdCounter}`;
    const resolvedOwnerId = getCurrentOwnerId();

    const handle = this.pageLifecycle.reserveSync({
      id,
      browserId,
      ownerId: resolvedOwnerId,
      mode: 'extension',
      reservePage: this.reservePage,
    });

    const entry: PageEntry = {
      id,
      mode: 'extension',
      page: undefined,
      browser: undefined,
      context: undefined,
      browserId,
      url: url ?? 'about:blank',
      title: 'Extension Tab',
      ownerId: resolvedOwnerId,
      extensionTabId: tabId,
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    };

    handle.activate();
    this.entryGenerations.set(entry, handle.generation);
    this.pages.set(id, entry);
    this.invalidateActivity(entry);

    // Notify connected extensions about the new page
    if (notifyExtension) {
      this.webSocketHub?.broadcastPageCreated(browserId, id, url);
    }

    return id;
  }

  /**
   * Gets a page by ID.
   */
  get(id: string): PageEntry | undefined {
    return this.pages.get(id);
  }

  /**
   * Removes a page from the registry and notifies connected extensions.
   */
  remove(id: string, generation?: number): void {
    const entry = this.pages.get(id);
    if (!entry) {
      if (generation !== undefined) {
        this.pageLifecycle.closeSync(id, generation);
      }
      return;
    }

    const entryGeneration = this.entryGenerations.get(entry);
    if (generation !== undefined && entryGeneration !== generation) {
      return;
    }

    this.pages.delete(id);
    this.pageLifecycle.closeSync(id, entryGeneration);
    this.invalidateActivity(entry);
    this.onRemoved?.(entry);
    // Notify connected extensions about page removal for extension mode pages
    if (entry.mode === 'extension') {
      this.webSocketHub?.broadcastPageRemoved(entry.browserId, id);
    }
  }

  /**
   * Lists all registered pages.
   */
  list(): PageEntry[] {
    return Array.from(this.pages.values());
  }

  /**
   * Finds all pages belonging to a browser instance.
   */
  findByBrowser(browserId: string): PageEntry[] {
    return this.list().filter((entry) => entry.browserId === browserId);
  }

  /**
   * Finds all pages using a specific profile.
   */
  findByProfile(profileName: string): PageEntry[] {
    return this.list().filter((entry) => entry.profileName === profileName);
  }

  /**
   * Finds all pages created by a specific owner (MCP session).
   */
  findByOwner(ownerId: string): PageEntry[] {
    return this.list().filter((entry) => entry.ownerId === ownerId);
  }

  /**
   * Updates lastAccessedAt timestamp for a page to track idle state.
   */
  touchPage(id: string): void {
    const entry = this.pages.get(id);
    if (entry) {
      entry.lastAccessedAt = new Date();
      this.invalidateActivity(entry);
    }
  }

  /**
   * Updates a page's URL and title metadata.
   * Only works for playwright mode pages.
   */
  async updateMetadata(id: string): Promise<void> {
    const entry = this.get(id);
    if (entry && entry.page) {
      const generation = this.entryGenerations.get(entry);
      const url = entry.page.url();
      const title = await entry.page.title();
      if (
        this.pages.get(id) !== entry ||
        (generation !== undefined && !this.pageLifecycle.isCurrentSync(id, generation))
      ) {
        return;
      }
      if (entry.url !== url || entry.title !== title) this.invalidateActivity(entry);
      entry.url = url;
      entry.title = title;
    }
  }

  /**
   * Clears all pages from the registry.
   *
   * The id counter deliberately keeps counting: ids that are never reused cannot
   * inherit state left behind for a long-dead page of the same name, such as an
   * extension task circuit breaker.
   */
  clear(): void {
    for (const id of Array.from(this.pages.keys())) this.remove(id);
  }
}
