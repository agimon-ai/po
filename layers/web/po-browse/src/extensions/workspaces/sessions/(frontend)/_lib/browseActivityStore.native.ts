import { t } from '@agimon-ai/po-core/native';
/**
 * The dock's view of this session's browser identities, and the two calls the
 * live tab makes.
 *
 * DESIGN PATTERNS:
 * - Session store fed by the hub's `browse_activity` channel. The hub is
 *   authoritative; the page never talks to a browse-tool daemon.
 * - Live frames use a targeted channel. Polling and snapshots remain session methods.
 * - The method caller lives in a store rather than a module variable, because a
 *   web plugin keeps no mutable module state and the page may reconnect.
 */
import {
  defineHostStore,
  defineSessionStore,
  type SessionChannelContribution,
  type WebPluginRuntime,
} from '@agimon-ai/po-core/native';
import { useCallback, useSyncExternalStore } from 'react';

import {
  browseActivityChannelType,
  browseMethodService,
  type BrowseActivityPayload,
  type BrowseFrameOutput,
  type BrowseIdentityWire,
  type BrowseInteractAction,
  type BrowseInteractState,
  type BrowseSnapshotInput,
  type BrowseSnapshotOutput,
  type BrowseTabWire,
} from '../../../../../types/webBrowseActivity';
import {
  browseLiveFrameChannelType,
  createLiveFrameRegistry,
  parseBrowseLiveFrame,
  type BrowseLiveFrameClientPayload,
  type BrowseLiveFrameServerPayload,
} from './browseLive';
import {
  browseManageFailure,
  closeFailure,
  parseBrowseActivity,
  parseFrameReply,
  parseSnapshotReply,
} from './browseModel';

export interface BrowseActivitySession {
  /** False until the hub's first list, so no browser is not claimed before it is known. */
  loaded: boolean;
  identities: BrowseIdentityWire[];
  /** True in a container workspace, where a browser can never show a window. */
  contained?: boolean;
  /** True while the hub's list is not updating; it shows the last one it had. */
  stale?: boolean;
  /** `tab:<id>` and `identity:<id>` a person closed, hidden until the hub's word on them. */
  hidden: readonly string[];
  /** Closes still waiting on the hub; a publish mid-close must not revive what they hide. */
  pending: number;
  /** The last close that failed, in plain words. */
  error?: string;
  /** Identity id to the sleep, wake or window switch still running, in plain words. */
  busy?: Readonly<Record<string, string>>;
}

export const browseActivity = defineSessionStore<BrowseActivitySession>({
  loaded: false,
  identities: [],
  hidden: [],
  pending: 0,
});

export function useBrowseActivity(sessionId: string | null): BrowseActivitySession {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = browseActivity.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => browseActivity.select(browseActivity.store.state, sessionId));
}

/** The identity and tab as the hub last reported them, or undefined once they are gone. */
export function findBrowseTab(
  sessionId: string | null,
  identityId: string,
  tabId: string,
): { identity: BrowseIdentityWire; tab: BrowseTabWire | undefined } | undefined {
  const identity = browseActivity
    .select(browseActivity.store.state, sessionId)
    .identities.find((item) => item.id === identityId);
  return identity && { identity, tab: identity.tabs.find((item) => item.id === tabId) };
}

/** The rail icon lights while Po is using any browser in this session. */
export const browseActivitySource = {
  subscribe(listener: () => void) {
    const subscription = browseActivity.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  isActive(sessionId: string | null) {
    return browseActivity
      .select(browseActivity.store.state, sessionId)
      .identities.some((identity) => identity.state === 'active');
  },
};

export const browseActivityChannel = browseActivity.channel<BrowseActivityPayload>({
  channel: browseActivityChannelType,
  parse: parseBrowseActivity,
  // A list published after every close has answered is the hub's word on what is left.
  reduce: (current, { identities, contained, stale }) => ({
    ...current,
    loaded: true,
    identities,
    contained: contained === true,
    stale: stale === true,
    ...(current.pending === 0 ? { hidden: [] } : {}),
  }),
});

/**
 * The page's typed method caller, held for as long as the plugin runs.
 * Undefined before `startBrowseRuntime` and after it disposes.
 */
const browseInvoker = defineHostStore<WebPluginRuntime['invokeServerMethod'] | undefined>(undefined);
/**
 * The page's session frame sender, held for as long as the plugin runs.
 * Undefined before `startBrowseRuntime`, on hosts without push, and after dispose.
 */
const browseFrameSender = defineHostStore<WebPluginRuntime['sendSessionFrame'] | undefined>(undefined);
const liveFrameRegistry = createLiveFrameRegistry();

export const browseLiveFrameChannel: SessionChannelContribution<BrowseLiveFrameServerPayload> = {
  ephemeral: true,
  channel: browseLiveFrameChannelType,
  parse: parseBrowseLiveFrame,
  apply: (sessionId, payload) => {
    liveFrameRegistry.dispatch(sessionId, payload);
  },
  drop: (sessionId) => {
    liveFrameRegistry.drop(sessionId);
  },
};

/** Registers a viewer listener for `browse_live_frame` payloads matching `sessionId` and `viewerId`. */
export function listenBrowseLiveFrames(
  sessionId: string,
  viewerId: string,
  listener: (payload: BrowseLiveFrameServerPayload) => void,
): () => void {
  return liveFrameRegistry.subscribe(sessionId, viewerId, listener);
}

/** Sends a `browse_live_frame` control payload; returns false when the host transport is unavailable. */
export function sendBrowseLiveFrame(sessionId: string, payload: BrowseLiveFrameClientPayload): boolean {
  const send = browseFrameSender.store.state;
  if (!send) return false;
  try {
    send(sessionId, { type: browseLiveFrameChannelType, payload });
  } catch {
    // A closed transport cannot accept controls. The viewer can still poll.
    return false;
  }
  return true;
}

/** Binds the page's method caller and frame sender. The plugin host calls this once per page. */
export function startBrowseRuntime(runtime: WebPluginRuntime): () => void {
  // Wrapped rather than referenced: an unbound method would lose its runtime.
  const invoke: WebPluginRuntime['invokeServerMethod'] = (...args) => runtime.invokeServerMethod(...args);
  const send: WebPluginRuntime['sendSessionFrame'] | undefined =
    typeof runtime.sendSessionFrame === 'function'
      ? (sessionId, frame) => runtime.sendSessionFrame(sessionId, frame)
      : undefined;
  browseInvoker.update(() => invoke);
  browseFrameSender.update(() => send);
  return () => {
    browseInvoker.update((current) => (current === invoke ? undefined : current));
    if (send) browseFrameSender.update((current) => (current === send ? undefined : current));
  };
}

function callBrowse(
  sessionId: string,
  method: 'frame' | 'snapshot' | 'close' | 'sleep' | 'relaunch' | 'interact',
  input: unknown,
  ...options: [signal?: AbortSignal]
): Promise<unknown> {
  const invoke = browseInvoker.store.state;
  if (!invoke)
    return Promise.reject(new Error(t('browse.ui.theBrowserViewIsNotConnected', 'The browser view is not connected.')));
  return invoke({ mount: { scope: 'session', sessionId }, service: browseMethodService, method, input }, ...options);
}

/** One frame of a tab. Any transport failure or malformed reply reads as `error`. */
export async function fetchBrowseFrame(
  sessionId: string,
  tabId: string,
  since?: number,
  ...options: [signal?: AbortSignal]
): Promise<BrowseFrameOutput> {
  try {
    return parseFrameReply(
      await callBrowse(sessionId, 'frame', since === undefined ? { tabId } : { tabId, since }, ...options),
    );
  } catch {
    // The view shows "could not reach the browser" and keeps polling; nothing to report beyond that.
    return { state: 'error' };
  }
}

const INTERACT_STATES: ReadonlySet<unknown> = new Set(['ok', 'closed', 'unsupported', 'locked', 'invalid', 'error']);

/** Sends one input to a tab this session owns. Any transport failure or malformed reply reads as `error`. */
export async function interactBrowse(
  sessionId: string,
  tabId: string,
  action: BrowseInteractAction,
): Promise<BrowseInteractState> {
  try {
    const state = ((await callBrowse(sessionId, 'interact', { tabId, action })) as { state?: unknown } | null)?.state;
    return INTERACT_STATES.has(state) ? (state as BrowseInteractState) : 'error';
  } catch {
    // The view says Po could not reach the page and keeps control on; nothing more to report.
    return 'error';
  }
}

/** Saves a PNG of a tab in the session's working directory and answers with its relative path. */
export async function takeBrowseSnapshot(sessionId: string, input: BrowseSnapshotInput): Promise<BrowseSnapshotOutput> {
  try {
    return parseSnapshotReply(t, await callBrowse(sessionId, 'snapshot', input));
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error
          ? error.message
          : t('browse.ui.poCouldNotTakeTheSnapshot', 'Po could not take the snapshot.'),
    };
  }
}

export interface BrowseCloseInput {
  /** Live tabs to close; a browser closes by sending all of its tabs. */
  tabIds: readonly string[];
  /** Browsers to drop from the dock until Po uses them again. */
  identityIds?: readonly string[];
}

/**
 * Closes what a person asked to close, hiding it at once and showing it again with
 * an error if the close fails. Undefined on success, otherwise the sentence shown.
 */
export async function closeBrowse(
  sessionId: string,
  { tabIds, identityIds = [] }: BrowseCloseInput,
): Promise<string | undefined> {
  if (tabIds.length === 0 && identityIds.length === 0) return undefined;
  const ids = [...tabIds.map((id) => `tab:${id}`), ...identityIds.map((id) => `identity:${id}`)];
  const current = browseActivity.select(browseActivity.store.state, sessionId);
  if (ids.some((id) => current.hidden.includes(id)) || identityIds.some((id) => current.busy?.[id] !== undefined))
    return undefined;
  browseActivity.update(sessionId, (current) => ({
    ...current,
    hidden: [...current.hidden, ...ids],
    pending: current.pending + 1,
    error: undefined,
  }));
  const error = await requestClose(sessionId, tabIds, identityIds);
  browseActivity.update(sessionId, (current) => ({
    ...current,
    pending: current.pending - 1,
    ...(error === undefined ? {} : { error, hidden: current.hidden.filter((id) => !ids.includes(id)) }),
  }));
  return error;
}

async function requestClose(
  sessionId: string,
  tabIds: readonly string[],
  identityIds: readonly string[],
): Promise<string | undefined> {
  let reply: unknown;
  try {
    const input =
      identityIds.length > 0 ? { tabIds: [...tabIds], identityIds: [...identityIds] } : { tabIds: [...tabIds] };
    reply = await callBrowse(sessionId, 'close', input);
  } catch {
    // The outcome is unknown. Keep the tab visible until the hub confirms closure.
    return closeFailure(t, undefined, tabIds, identityIds);
  }
  return closeFailure(t, reply, tabIds, identityIds);
}

export type BrowseManageRequest =
  | { method: 'sleep'; profileName: string }
  | { method: 'relaunch'; profileName: string; headless: boolean; urls: readonly string[] };

/**
 * Sleeps, wakes or switches the window of a profile browser, marking it busy until the server
 * answers. The hub's next list shows the result; a failure shows its sentence and is returned too,
 * so a caller waiting on the result can show it where the person acted.
 */
export async function manageBrowse(
  sessionId: string,
  request: BrowseManageRequest,
  label: string,
): Promise<{ ok: boolean; error?: string }> {
  const { method, profileName } = request;
  const current = browseActivity.select(browseActivity.store.state, sessionId);
  if (current.busy?.[profileName] !== undefined || current.hidden.includes(`identity:${profileName}`))
    return { ok: false };
  const setBusy = (value: string | undefined) =>
    browseActivity.update(sessionId, (current) => {
      const { [profileName]: _, ...rest } = current.busy ?? {};
      return { ...current, busy: value === undefined ? rest : { ...rest, [profileName]: value } };
    });
  setBusy(label);
  browseActivity.update(sessionId, (current) => ({ ...current, error: undefined }));
  let reply: unknown;
  try {
    reply = await callBrowse(
      sessionId,
      method,
      method === 'sleep' ? { profileName } : { profileName, headless: request.headless, urls: [...request.urls] },
    );
  } catch {
    // Reconcile via the next activity update rather than replaying a mutation.
    reply = { ok: false, message: browseManageFailure(t, undefined) };
  }
  const ok = typeof reply === 'object' && reply !== null && (reply as { ok?: unknown }).ok === true;
  setBusy(undefined);
  if (ok) return { ok };
  const error = browseManageFailure(t, (reply as { message?: unknown } | undefined)?.message);
  browseActivity.update(sessionId, (current) => ({ ...current, error }));
  return { ok, error };
}
