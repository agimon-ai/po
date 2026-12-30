/**
 * TabRegistry - Manages open tabs for browser automation
 *
 * Equivalent to PageRegistry in browse-tool, but uses Chrome tabs API.
 */

import { browseLog } from '../../utils/logger.js';
import type { TabInfo } from '../types/index.js';
import { markPoDrivenTab } from '../utils/pickerGuardMark.js';

/** Versioned so a future shape change ignores old data instead of misreading it. */
const TAB_REGISTRY_STORAGE_KEY = 'browseTool.tabRegistry.v1';

interface PersistedTabRegistry {
  tabs: TabInfo[];
  pageIdCounter: number;
  activePageId: string | null;
}

export interface ITabRegistry {
  register(tabId: number): Promise<string>;
  registerPage(pageId: string, url?: string): void;
  unregisterPage(pageId: string): void;
  mapPageToTab(pageId: string, tabId: number): void;
  get(id: string): TabInfo | undefined;
  getByTabId(tabId: number): TabInfo | undefined;
  getActive(): TabInfo | undefined;
  setActive(id: string): void;
  remove(id: string): void;
  list(): TabInfo[];
  updateMetadata(id: string): Promise<void>;
  updateFromChrome(): Promise<void>;
  clear(): void;
}

export class TabRegistry implements ITabRegistry {
  private tabs: Map<string, TabInfo> = new Map();
  private tabIdToPageId: Map<number, string> = new Map();
  private pageIdCounter = 0;
  private activePageId: string | null = null;

  async register(tabId: number): Promise<string> {
    const existingPageId = this.tabIdToPageId.get(tabId);
    if (existingPageId) {
      return existingPageId;
    }

    const tab = await globalThis.chrome.tabs.get(tabId);
    const id = `page-${++this.pageIdCounter}`;

    const entry: TabInfo = {
      id,
      tabId,
      url: tab.url || '',
      title: tab.title || '',
      active: tab.active,
      windowId: tab.windowId,
    };

    this.tabs.set(id, entry);
    this.tabIdToPageId.set(tabId, id);
    markPoDrivenTab(tabId);
    this.persist();

    return id;
  }

  /**
   * Register a page from the server (page:created event).
   * Creates a placeholder entry until it's mapped to a real Chrome tab.
   */
  registerPage(pageId: string, url?: string): void {
    if (this.tabs.has(pageId)) {
      // Update URL if provided
      if (url) {
        const entry = this.tabs.get(pageId)!;
        entry.url = url;
      }
      return;
    }

    // Create placeholder entry - tabId will be set when mapped
    const entry: TabInfo = {
      id: pageId,
      tabId: -1, // Placeholder, will be updated when mapped to real tab
      url: url || '',
      title: '',
      active: false,
      windowId: -1,
    };

    this.tabs.set(pageId, entry);
    this.persist();
  }

  /**
   * Unregister a page that was removed on the server (page:removed event).
   */
  unregisterPage(pageId: string): void {
    const entry = this.tabs.get(pageId);
    if (entry) {
      // Clean up tabId mapping if it exists
      if (entry.tabId !== -1) {
        this.tabIdToPageId.delete(entry.tabId);
      }
      this.tabs.delete(pageId);

      // Clear active if this was the active page
      if (this.activePageId === pageId) {
        this.activePageId = null;
      }
      this.persist();
    }
  }

  /**
   * Map a server pageId to a Chrome tabId.
   * Called when extension opens a tab for a server-created page.
   */
  mapPageToTab(pageId: string, tabId: number): void {
    const entry = this.tabs.get(pageId);
    if (entry) {
      // Remove old tabId mapping if exists
      if (entry.tabId !== -1) {
        this.tabIdToPageId.delete(entry.tabId);
      }

      // Update entry with new tabId
      entry.tabId = tabId;
      this.tabIdToPageId.set(tabId, pageId);
      markPoDrivenTab(tabId);
      this.persist();

      // Update metadata from Chrome
      this.updateMetadata(pageId).catch((error: unknown) => {
        // The tab may not be ready yet; the next onUpdated event refreshes its metadata.
        browseLog.warn('[po-browse] Could not refresh tab metadata', { pageId, tabId, error: String(error) });
      });
    } else {
      // Page doesn't exist yet - register it with the tabId
      globalThis.chrome.tabs
        .get(tabId)
        .then((tab) => {
          const newEntry: TabInfo = {
            id: pageId,
            tabId,
            url: tab.url || '',
            title: tab.title || '',
            active: tab.active,
            windowId: tab.windowId,
          };
          this.tabs.set(pageId, newEntry);
          this.tabIdToPageId.set(tabId, pageId);
          markPoDrivenTab(tabId);
          this.persist();
        })
        .catch(() => {
          // Tab doesn't exist - create placeholder
          const newEntry: TabInfo = {
            id: pageId,
            tabId,
            url: '',
            title: '',
            active: false,
            windowId: -1,
          };
          this.tabs.set(pageId, newEntry);
          this.tabIdToPageId.set(tabId, pageId);
          this.persist();
        });
    }
  }

  get(id: string): TabInfo | undefined {
    return this.tabs.get(id);
  }

  getByTabId(tabId: number): TabInfo | undefined {
    const pageId = this.tabIdToPageId.get(tabId);
    return pageId ? this.tabs.get(pageId) : undefined;
  }

  remove(id: string): void {
    const entry = this.tabs.get(id);
    if (entry) {
      this.tabIdToPageId.delete(entry.tabId);
      this.tabs.delete(id);
      this.persist();
    }
  }

  list(): TabInfo[] {
    return Array.from(this.tabs.values());
  }

  async updateMetadata(id: string): Promise<void> {
    const entry = this.get(id);
    if (entry) {
      try {
        const tab = await globalThis.chrome.tabs.get(entry.tabId);
        entry.url = tab.url || '';
        entry.title = tab.title || '';
        entry.active = tab.active;
      } catch {
        // Tab may have been closed
        this.remove(id);
      }
    }
  }

  getActive(): TabInfo | undefined {
    if (this.activePageId) {
      return this.tabs.get(this.activePageId);
    }
    // Fallback to first active tab
    for (const tab of this.tabs.values()) {
      if (tab.active) {
        return tab;
      }
    }
    // Return first tab if none active
    return this.tabs.values().next().value;
  }

  setActive(id: string): void {
    if (this.tabs.has(id)) {
      this.activePageId = id;
      for (const tab of this.tabs.values()) {
        tab.active = tab.id === id;
      }
      this.persist();
    }
  }

  async updateFromChrome(): Promise<void> {
    for (const entry of this.tabs.values()) {
      await this.updateMetadata(entry.id);
    }
  }

  clear(): void {
    this.tabs.clear();
    this.tabIdToPageId.clear();
    this.pageIdCounter = 0;
    this.activePageId = null;
    this.persist();
  }

  /**
   * MV3 suspends the service worker and drops in-memory state. Mirror the pageId to
   * tab map into chrome.storage.session (cleared with the browser session) so a
   * restarted worker still resolves server pageIds. Pattern from playwriter
   * extension/src/background.ts.
   */
  private persist(): void {
    const storage = globalThis.chrome?.storage?.session;
    if (!storage) return;
    const snapshot: PersistedTabRegistry = {
      tabs: Array.from(this.tabs.values()),
      pageIdCounter: this.pageIdCounter,
      activePageId: this.activePageId,
    };
    void storage.set({ [TAB_REGISTRY_STORAGE_KEY]: snapshot }).catch((error: unknown) => {
      // Losing the mirror only costs a remap after a worker restart; the in-memory registry stays correct.
      browseLog.warn('[po-browse] Could not persist the tab registry', { error: String(error) });
    });
  }

  /** Rehydrate after a worker restart. Never overwrites state built since startup. */
  async restore(): Promise<void> {
    const storage = globalThis.chrome?.storage?.session;
    if (!storage || this.tabs.size > 0) return;
    const stored = (await storage.get(TAB_REGISTRY_STORAGE_KEY))[TAB_REGISTRY_STORAGE_KEY] as
      | PersistedTabRegistry
      | undefined;
    if (!stored || this.tabs.size > 0) return;
    for (const entry of stored.tabs) {
      this.tabs.set(entry.id, entry);
      if (entry.tabId !== -1) this.tabIdToPageId.set(entry.tabId, entry.id);
    }
    this.pageIdCounter = stored.pageIdCounter;
    this.activePageId = stored.activePageId;
  }
}

export const tabRegistry = new TabRegistry();
