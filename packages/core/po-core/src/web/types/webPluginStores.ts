import type { Store } from '@tanstack/store';
import type { ComponentType } from 'react';

/**
 * A named colour theme a package contributes, listed beside the built-in themes in Appearance.
 * The same shape as a built-in theme config: `tokens` maps each palette token (`bg`, `text`,
 * `green` and so on) to a CSS colour. Hex values let the phone app use it too. The registry
 * validates it and publishes it as `<pluginId>-<name>`.
 */
export interface ThemeContribution {
  /** Kebab-case; `theme/<name>.web.ts` supplies it from the filename. */
  name: string;
  label: string;
  scheme: 'dark' | 'light';
  tokens: Readonly<Record<string, string>>;
}
export interface ModeContribution {
  /** Presentation only. Native authority is enforced by the server. */
  desktopOnly?: boolean;
  name: string;
  /**
   * The catalog mode this row drives, when the runtime registers it under a
   * different id than the row shows. A package whose leader key drives one of
   * several modes it owns needs this: the row must reach the same mode the
   * key does, not the one that happens to share the row's label.
   */
  modeId?: string;
  /** Leader Space key path, as the TUI documents it. */
  keys: string;
  /** Footer status key whose presence and content report availability and detail. */
  statusKey?: string;
  /** Widget key whose presence reports the mode as installed but off. */
  widgetKey?: string;
  /** Omit the row when the active session does not register this opt-in mode. */
  hideWhenMissing?: boolean;
  /** Activity group to focus instead of invoking the mode command from the cockpit. */
  activityGroup?: string;
  /** The mode's mark beside its name. The host draws a generic one when it is absent. */
  icon?: ComponentType<{ 'aria-hidden'?: boolean; className?: string }>;
  /**
   * Turns the mode on from this window when it needs something only the window has, such as its
   * microphone. Resolve false to run the mode's own action on the server instead.
   */
  activate?: (sessionId: string) => Promise<boolean>;
  /** Sort position in the selection bar list; lower first, name breaks ties. */
  order?: number;
}
/**
 * A selection-bar axis, declared as data: the host renders the chip and
 * routes its click through the axis's slash command. The axis shows only
 * while the session publishes the status key; the content is the current
 * selection, and emptyLabel shows while it is published empty.
 */
export interface SelectionAxisContribution {
  /** Chip identity: testid axis-<name> and the popover menu it claims. */
  name: string;
  /** Slash command the host runs when the chip is clicked. */
  command: string;
  /** Footer status key: absent hides the axis, content is the selection. */
  statusKey: string;
  /** Shown while the status is published with nothing selected. */
  emptyLabel: string;
  translateEmptyLabel?: (t: (key: string, fallback: string) => string) => string;
  /** The status content is a comma-separated list: several selections can be active at once. */
  multi?: boolean;
  /** Sort position in the bar; lower first, name breaks ties. */
  order?: number;
}
/** Page-wide plugin state shared by its runtime, channels, and every rendered contribution. */
export interface HostStore<T> {
  readonly store: Store<T>;
  /** Replaces the value; an updater returning the current value publishes nothing. */
  update(updater: (current: T) => T): void;
  reset(): void;
}

/** One record per workspace id; a missing key means the workspace has reported nothing. */
export type WorkspaceRecords<T> = Partial<Record<string, T>>;

/**
 * Per-workspace plugin state, for a surface that outlives any one session but
 * is not page-wide: a repository picker, a workspace settings page, a cached
 * branch list. It takes the shape SessionStore gives per session, minus the
 * channel helper, because the hub addresses channel frames to a session id and
 * never to a workspace.
 */
export interface WorkspaceStore<T> {
  readonly store: Store<WorkspaceRecords<T>>;
  /**
   * The workspace's record, or the one shared empty record for null and
   * unknown workspaces: a stable reference, so a useStore selector over it
   * never re-renders on an unchanged workspace.
   */
  select(state: WorkspaceRecords<T>, workspaceId: string | null): T;
  /** Replaces the workspace's record; an updater returning the current record publishes nothing. */
  update(workspaceId: string, updater: (current: T) => T): void;
  drop(workspaceId: string): void;
  reset(): void;
}

/**
 * One session-scoped data channel: the hub pushes ChannelFrame payloads whose
 * frame type equals `channel`; parse is the validation gate at the boundary
 * (null rejects); drop clears the plugin's per-session state.
 */
export interface SessionChannelContribution<Payload = unknown> {
  /** Live delivery only, never replay on install or a later hold. */
  readonly ephemeral?: boolean;
  channel: string;
  parse(input: unknown): Payload | null;
  apply(sessionId: string, payload: Payload): void;
  drop(sessionId: string): void;
}
/** One record per session id; a missing key means the session has reported nothing. */
export type SessionRecords<T> = Partial<Record<string, T>>;
/** A channel folded straight into a session store: parse gates the wire, reduce folds one payload into the record. */
export interface SessionStoreChannel<T, Payload> {
  channel: string;
  parse(input: unknown): Payload | null;
  /**
   * Folds one payload into the session's record; ephemeral fields (stop requests, dismissals) reconcile here.
   * `sessionId` is the host's key for the session, which a multi-host client qualifies with its host id.
   */
  reduce(current: T, payload: Payload, sessionId: string): T;
}
/**
 * Per-session plugin state, the shape every plugin's store takes: one record
 * per session, shared by the plugin's tab, badge, sections, and channels.
 * Records are immutable values; updaters and reducers return new ones.
 */
export interface SessionStore<T> {
  readonly store: Store<SessionRecords<T>>;
  /**
   * The session's record, or the one shared empty record for null and unknown
   * sessions: a stable reference, so a useStore selector over it never
   * re-renders on an unchanged session.
   */
  select(state: SessionRecords<T>, sessionId: string | null): T;
  /** Replaces the session's record; an updater returning the current record publishes nothing. */
  update(sessionId: string, updater: (current: T) => T): void;
  drop(sessionId: string): void;
  reset(): void;
  /** A session channel whose apply and drop are already wired to this store. */
  channel<Payload>(options: SessionStoreChannel<T, Payload>): SessionChannelContribution;
}
