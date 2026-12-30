/**
 * Wire types shared by the hub channel, the session methods and the web
 * plugin. JSON only, no node types, so the cockpit bundle can carry them.
 */

/** The frame type the hub publishes and the web plugin claims. */
export const browseActivityChannelType = 'browse_activity';

export type BrowseIdentityState = 'active' | 'idle' | 'asleep' | 'crashed';

export interface BrowseTabWire {
  /** `<daemon port>.<page id>`: page ids are only unique within one daemon. */
  id: string;
  title: string;
  /** Origin plus path; the daemon strips query and fragment. */
  url: string;
  /** The tab Po is working in. */
  current: boolean;
  /** Epoch ms. */
  lastAccessedAt: number;
}

export interface BrowseIdentityWire {
  /** Profile name, or `<daemon port>.<browser id>` for a temporary browser. */
  id: string;
  name: string;
  state: BrowseIdentityState;
  window: 'headed' | 'headless';
  /** False for a temporary browser, which has no profile to sleep, wake or reopen. */
  profile?: boolean;
  /** Epoch ms. */
  lastUsedAt: number;
  tabs: BrowseTabWire[];
}

export interface BrowseActivityPayload {
  identities: BrowseIdentityWire[];
  /** True in a container workspace, where a browser can never show a window. */
  contained?: boolean;
  /** True while the hub's polls go unanswered; the list is the last one it had. */
  stale?: boolean;
}

/** Session-scoped plugin service the live tab calls; see src/schemas/browseMethods.ts. */
export const browseMethodService = 'browse';

export interface BrowseFrameInput {
  tabId: string;
  /** Number of the frame the view already shows. */
  since?: number;
}

export type BrowseFrameOutput =
  | { state: 'ok'; src: string; seq?: number }
  | { state: 'unchanged'; seq: number }
  | { state: 'closed' }
  | { state: 'timeout' }
  | { state: 'error' };

/** One input from the person on a tab, with points as 0..1 of the page's viewport. */
export type BrowseInteractAction =
  | { kind: 'click' | 'dblclick'; x: number; y: number }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'key'; key: string }
  | { kind: 'type'; text: string }
  | { kind: 'back' | 'forward' | 'reload' };

export type BrowseInteractState = 'ok' | 'closed' | 'unsupported' | 'locked' | 'invalid' | 'error';

export interface BrowseSnapshotInput {
  tabId: string;
  /** Identity id; names the snapshot folder after sanitizing. */
  identity: string;
  /** Page host; names the snapshot file after sanitizing. */
  host: string;
}

export type BrowseSnapshotOutput = { ok: true; path: string } | { ok: false; message: string };
