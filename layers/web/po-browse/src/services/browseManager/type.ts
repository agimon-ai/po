// @scaffold-generated
import type {
  BoundBrowserBacking,
  BoundBrowserBackingOptions,
  BoundBrowserRuntime,
  BoundBrowserRuntimeOptions,
} from '@agimon-ai/po-browse-tool';

/** One bound browser the manager owns. */
export interface BrowseManagerEntry {
  readonly profileName: string;
  readonly profilesDirectory: string;
  readonly environmentId?: string;
  /** Sessions holding a view. Independent of how many tabs they have open. */
  readonly sessions: number;
  readonly tabs: number;
  /** `close_failed` is a browser no session holds that did not close. The manager retries it. */
  readonly state: 'open' | 'closing' | 'close_failed';
}

/** Owns one bound browser per profile directory and counts the sessions holding it. */
export interface BrowseManager {
  /**
   * A restricted runtime for `sessionId` on the one browser of this profile directory and name.
   * Sessions on the same directory share the browser and never see each other's tabs. The browser
   * closes when the last runtime is disposed. The host requires the generation from mountSession.
   * Rejects with a `reason` that is safe to log.
   */
  createBoundBrowser(
    sessionId: string,
    options: BoundBrowserRuntimeOptions,
    generation?: symbol,
  ): Promise<BoundBrowserRuntime>;
  /** Pin acquisitions and retirement to one mount, not a reusable session name. */
  mountSession(sessionId: string): symbol;
  /** Disposes every runtime the session still holds. */
  releaseSession(sessionId: string, generation?: symbol): Promise<void>;
  snapshot(): readonly BrowseManagerEntry[];
  /** Refuses new runtimes and closes every browser the manager owns. */
  dispose(): Promise<void>;
}

export interface BrowseManagerOptions {
  /** Session hosts require a mount token. Standalone managers can own a single lifetime per caller. */
  readonly requireGeneration?: boolean;
  /** Creates the storage directory if absent, then resolves symlinks through the host filesystem. */
  readonly canonicalDirectory: (directory: string) => Promise<string>;
  /** The hub's own profile storage. A bound browser there would be reachable through hub page access. */
  readonly hubProfilesDirectory: () => string;
  readonly createBacking?: (options: BoundBrowserBackingOptions) => Promise<BoundBrowserBacking>;
  /** How long a browser that failed to close waits for its next attempt. */
  readonly closeRetryMs?: number;
}
