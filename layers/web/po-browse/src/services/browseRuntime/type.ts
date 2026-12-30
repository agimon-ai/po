import type {
  BrowseRuntime,
  BrowseShutdownOptions,
  BrowseToolOutput,
  QualifiedLiveExtension,
  SensitiveInputPolicy,
} from '@agimon-ai/po-browse-tool';
import type { Scope } from 'effect';

/** The hub's one browse-tool runtime, shared by the global root and every session namespace. */
export interface BrowseHost {
  readonly runtime: BrowseRuntime;
  /** Local synchronous capability only. Neither stock backend provides it. */
  qualifiedLiveExtension?(
    pageId: string,
    tabId: number,
    windowId: number,
    retention: 'ephemeral' | 'record',
  ): QualifiedLiveExtension | undefined;
  /** Cleanup observers may outlive a retiring session, but never its host. */
  readonly observers: Scope.Scope;
  /** Observe confirmed tab removals outside an explicit close, for this owner only. */
  observeCleanup?(ownerId: string, listener: (message: string) => void): () => void;
  /** True inside a container workspace: launches are headless playwright with the baked cloak binary. */
  readonly contained?: boolean;
  /** Rejects once shutdown starts, so no new work reaches a closing runtime. */
  readonly closing: AbortSignal;
  /** True while this owner's old pages are being drained or still need a cleanup retry. */
  isOwnerClosing?(ownerId: string): boolean;
  /**
   * Runs one tool as `ownerId`. Rejects when `signal` aborts or shutdown starts. `policy` admits input templates.
   * `unattended` marks a run nobody watches, whose anonymous launches share one browser.
   */
  call(
    ownerId: string,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    policy?: SensitiveInputPolicy,
    unattended?: boolean,
    environmentId?: string,
  ): Promise<BrowseToolOutput>;
  /** Pins a validated live page until the execution disposes. Release is idempotent. */
  pinPage(ownerId: string, pageId: string): () => void;
  /** Protects a live operation until its underlying promise settles, even after execution cancellation. */
  runPage<T>(ownerId: string, pageId: string, work: () => T): T;
  /**
   * The session lets go: closes its pages after underlying operations settle, then closes each profile
   * browser it launched into that no other session uses. Other sessions retain their tabs.
   * External browsers are detached, never terminated. Retirement keeps the owner fenced on failure until a retry succeeds.
   */
  closeOwnedPages(sessionId: string, retiring?: boolean): Promise<void>;
  /** Retry only the failed retirement observed by this mount, never a later generation. */
  recoverRetirement?(sessionId: string): Promise<void>;
  /** Stops accepting work, aborts calls in flight, and closes every browser within the hub budget. */
  shutdown(): Promise<void>;
}

export interface BrowseHostOptions {
  readonly onCleanupFailure?: () => void;
  readonly shutdown?: BrowseShutdownOptions;
  /** Set inside a container workspace. */
  readonly contained?: ContainedBrowse;
}

/** A runtime inside a container workspace, where the cloak binary is baked into the image. */
export interface ContainedBrowse {
  /** Checked before every launch, so a missing binary fails instead of starting a download. */
  binaryExists(path: string): Promise<boolean>;
}
