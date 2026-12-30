import type { ComponentType } from 'react';

import type { SessionFrameSender, WebPluginContextItem } from './webPluginSession';
import type { WebPluginSlotProps } from './webPluginSlotProps';

export interface PluginRestoreDescriptor {
  readonly v: 1;
  readonly kind: string;
  readonly params: Readonly<Record<string, string | boolean>>;
}
export interface SessionTransientTabRequest {
  readonly version: 1;
  readonly groupId: string;
  readonly descriptor: PluginRestoreDescriptor;
  readonly returnTabId?: string;
}
export interface TransientTabResolveContext {
  readonly sessionId: string;
  readonly slotProps: WebPluginSlotProps;
  readonly signal: AbortSignal;
}
export type TransientTabResolveResult =
  | { readonly status: 'resolved'; readonly tab: TransientTab }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'stale-generation'; readonly reason: string }
  | { readonly status: 'denied'; readonly reason: string };
export interface TransientTabRetarget {
  readonly targetSessionId?: string | null;
  readonly retainComposer?: boolean;
  readonly presentation?: 'childConversation' | null;
}

/** A session-local runtime tab. Reopening its id normally focuses the retained panel. */
export interface TransientTab {
  presentation?: 'childConversation';
  /** Activity module that owns this tab, including tabs reopened by a return link. */
  activityOwner?: { name: string; factory: () => TransientTab };
  /** Detached, serializable snapshot for a replacement activity module. */
  handoffState?: () => unknown;
  /** Unique across plugins and URL-safe: '<pluginId>-<name>-<key>'. */
  id: string;
  label: string;
  /** Resolve Po-owned copy at render time; label remains the fallback. */
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  panel: ComponentType<WebPluginSlotProps>;
  /** A 1-based position the panel scrolls to and highlights when it opens or is focused again. */
  reveal?: { line: number; column?: number };
  /** Keeps the host composer below this panel. Defaults to false. */
  retainComposer?: boolean;
  /** With retainComposer, the host shows the composer beside the panel instead of below it. */
  composerAside?: boolean;
  /** The dock face the conversation sits beside, grouped, while this tab keeps its composer aside. */
  asideFace?: string;
  /** Conversation controls target this session while the owning session keeps its route and tabs. */
  targetSessionId?: string;
  /** Names what the activity panel shows while targetSessionId is open, such as a workflow step. */
  activityScope?: string;
  /**
   * Context the host adds to each message sent from the retained composer while this tab is open.
   * Read at send time. Slash commands are sent unchanged; an undefined, invalid or throwing result adds nothing.
   */
  composerContext?: (sessionId: string) => WebPluginContextItem | undefined;
  /** Both instances must opt in to replacing a stale route instead of focusing the retained panel. */
  replaceOnOpen?: boolean;
  /** Called once when this tab is first added to its owning session. */
  onOpen?: (sessionId: string) => void;
  /** Called once when the tab is closed or its owning session/page is discarded. */
  onClose?: (sessionId: string) => void;
}

/**
 * One contribution into a slot, keyed by (pluginId, id): independent plugins
 * never collide on an id. A component fill renders where the owner places the
 * slot; a data fill is what the owner's parse gate reads.
 */
export interface SlotFillContribution {
  slot: string;
  id: string;
  /** Sort position within the slot; lower first, then pluginId, then id. */
  order?: number;
  data?: unknown;
  component?: ComponentType<WebPluginSlotProps>;
}
export interface TabContribution {
  /** URL segment (/session/:id/:tabId) and testid suffix (tab-<id>, tab-<id>-count). */
  id: string;
  label: string;
  panel: ComponentType<WebPluginSlotProps>;
  /** Keeps the host composer below this panel. Defaults to false. */
  retainComposer?: boolean;
  /** Conversation controls target this session while the owning session keeps its route and tabs. */
  targetSessionId?: string;
  /** A React hook, fully typed inside the plugin; 0 hides the badge. */
  useBadge?: (sessionId: string | null) => number;
  /** A React hook, fully typed inside the plugin; false hides the tab, though its route still opens the panel. */
  useVisible?: (sessionId: string | null) => boolean;
}
export interface SurfaceContribution {
  id: string;
  component: ComponentType<WebPluginSlotProps>;
}

/** One optional face inside the host-owned right dock. */
export interface DockFaceContribution {
  /** Unique across plugins. The host reserves `activity` and `context`. */
  id: string;
  label: string;
  /** Resolve Po-owned copy at render time; label remains the fallback. */
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  /** Web only: the tab shows this mark with the label on hover; without one the tab shows the label. */
  icon?: ComponentType<{ className?: string }>;
  /** Lower values appear first after the host faces, then id breaks ties. */
  order?: number;
  /** Hide this face unless the session's named mode is active. */
  requiredMode?: string;
  panel: ComponentType<WebPluginSlotProps>;
  /**
   * Native only: the panel renders its own embedded SheetList, so the sheet adds no
   * scroll view around it and hands it the tab strip as `dockHeader`.
   */
  ownsScroll?: boolean;
  /** Optional reactive visibility owned by the contributing plugin. */
  visibility?: {
    subscribe(listener: () => void): () => void;
    isVisible(sessionId: string | null): boolean;
  };
  /**
   * Optional count of items on this face that want the person's eye, such as
   * files they have not opened yet. The tab shows it; zero shows nothing.
   */
  badge?: {
    subscribe(listener: () => void): () => void;
    count(sessionId: string | null): number;
  };
}
export interface PaletteCommandContext {
  sessionId: string | null;
  /** Host navigation; null returns to the conversation tab. */
  openTab(tabId: string | null): void;
  /** Opens a runtime tab for the focused session, or focuses it when its id is already open. */
  openTransientTab(tab: TransientTab): void;
  sendSessionFrame: SessionFrameSender;
}
export interface PaletteCommandContribution {
  id: string;
  title: string;
  description?: string;
  run(context: PaletteCommandContext): void;
}

/** Host actions and the item handed to one independent plugin's contextual action. */
export interface ContextActionRunContext extends PaletteCommandContext {
  item: WebPluginContextItem;
}

/** A contextual action a plugin contributes for semantic item kinds it understands. */
export interface ContextActionContribution {
  /** Unique inside this plugin. */
  id: string;
  label: string;
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  detail?: string;
  translateDetail?: (t: (key: string, fallback: string) => string) => string;
  /** Semantic kinds this action accepts, such as `work-item`. */
  kinds: readonly string[];
  /** Lower values appear first, then plugin id and action id. */
  order?: number;
  run(context: ContextActionRunContext): void;
}
/**
 * One step of a Leader Space key path: the key pressed and the label the
 * menu shows beside it. Keys are one lowercase letter or digit, the same
 * alphabet the TUI's leader registry accepts.
 */
export interface LeaderKeyContribution {
  key: string;
  label: string;
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  detail?: string;
  translateDetail?: (t: (key: string, fallback: string) => string) => string;
}
export interface LeaderBindingBase {
  id: string;
  /** The SPC path, group segments first; the last segment is the key that fires. */
  path: LeaderKeyContribution[];
}
/**
 * A Leader Space binding, the cockpit's half of the TUI's leader contract.
 *
 * The session's own leader tree never reaches an RPC client, so each package
 * declares here the paths its TUI documents that a browser can honor: a slash
 * command line the host sends through the prompt channel (without the leading
 * slash), or a client action such as opening the plugin's tab. Plugins that
 * share a group prefix (SPC w) word it the same way; the first to register a
 * segment names it, and a later binding on an already-bound leaf takes it
 * over. Either disagreement between two plugins is an install diagnostic.
 */
export type LeaderBindingContribution =
  | (LeaderBindingBase & {
      command: string;
    })
  | (LeaderBindingBase & {
      run(context: PaletteCommandContext): void;
    });
/**
 * A mode's presence in the cockpit, declared as data rather than a
 * component: the host's selection bar renders the list, folding in what the
 * session reports. A mode with neither signal key shows as unavailable until
 * its package publishes one.
 */
