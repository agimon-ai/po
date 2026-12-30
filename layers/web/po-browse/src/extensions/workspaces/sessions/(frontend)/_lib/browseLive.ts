import type { runBrowserCallback, t as translate } from '@agimon-ai/po-core/web';
import { useCallback, useRef, useState } from 'react';

import type {
  BrowseFrameOutput,
  BrowseIdentityWire,
  BrowseInteractAction,
  BrowseInteractState,
  BrowseSnapshotInput,
  BrowseSnapshotOutput,
  BrowseTabWire,
} from '../../../../../types/webBrowseActivity';
import { hostOf } from './browseView';

/** About 2 frames per second; the next request starts only after the last reply. */
export const FRAME_INTERVAL_MS = 500;
/** The longest wait between frames while the browser keeps failing to answer. */
export const FRAME_BACKOFF_MAX_MS = 8_000;

/**
 * Asks for a frame, waits for the reply, waits FRAME_INTERVAL_MS, and repeats
 * until stopped or the tab closes. One request in flight at a time, so a slow
 * browser or link is never asked twice. Each request names the frame already
 * shown, so an unchanged page answers `unchanged` without the image.
 * Each `timeout` or `error` doubles the wait up to FRAME_BACKOFF_MAX_MS; any frame resets it.
 * `fetchFrame` is the host store's call, so web and native poll alike.
 */
export function pollFrames(
  fetchFrame: (since: number | undefined, signal: AbortSignal) => Promise<BrowseFrameOutput>,
  onReply: (reply: BrowseFrameOutput) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  let shown: number | undefined;
  let wait = FRAME_INTERVAL_MS;
  const tick = async () => {
    const reply = await fetchFrame(shown, controller.signal);
    if (stopped) return;
    if (reply.state === 'ok') shown = reply.seq;
    onReply(reply);
    if (stopped) return;
    if (reply.state === 'closed') return;
    const failed = reply.state === 'timeout' || reply.state === 'error';
    wait = failed ? Math.min(wait * 2, FRAME_BACKOFF_MAX_MS) : FRAME_INTERVAL_MS;
    timer = setTimeout(() => void tick(), wait);
  };
  void tick();
  return () => {
    stopped = true;
    controller.abort();
    clearTimeout(timer);
  };
}

/** Ephemeral targeted hub channel carrying live JPEG frames for one viewer subscription. */
export const browseLiveFrameChannelType = 'browse_live_frame';
/** Fallback to bounded HTTP/method polling if no first live frame arrives within this window. */
export const LIVE_STREAM_FALLBACK_MS = 2_000;
/** Server-enforced ceiling for URL-safe per-subscription viewer IDs. */
export const VIEWER_ID_MAX_LENGTH = 80;

const VIEWER_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export type BrowseLiveFrameAction = 'subscribe' | 'unsubscribe' | 'ack' | 'interact';

export interface BrowseLiveFrameClientPayload {
  v: 1;
  action: BrowseLiveFrameAction;
  pageId: string;
  viewerId: string;
  seq?: number;
}

export type BrowseLiveFrameServerPayload =
  | {
      v: 1;
      kind: 'frame';
      viewerId: string;
      pageId: string;
      seq: number;
      jpeg: string;
    }
  | {
      v: 1;
      kind: 'end';
      viewerId: string;
      pageId: string;
      seq?: number;
    };

const MAX_JPEG_BASE64_CHARS = 4 * Math.ceil((2 * 1024 * 1024) / 3);

/**
 * Generates a unique URL-safe viewer ID (<= 80 chars) for one live frame subscription.
 */
export function createViewerId(prefix = 'v'): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'v';
  const random =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '')
      : Math.random().toString(36).slice(2, 14);
  return `${safePrefix}_${random}`.slice(0, VIEWER_ID_MAX_LENGTH);
}

/** Validates an incoming `browse_live_frame` server payload; returns null on malformed input. */
export function parseBrowseLiveFrame(input: unknown): BrowseLiveFrameServerPayload | null {
  if (typeof input !== 'object' || input === null) return null;
  const raw = input as Record<string, unknown>;
  if (raw.v !== 1) return null;
  if (typeof raw.viewerId !== 'string' || !VIEWER_ID_PATTERN.test(raw.viewerId)) return null;
  if (typeof raw.pageId !== 'string' || raw.pageId.length === 0) return null;
  if (raw.kind === 'frame') {
    if (typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq) || raw.seq < 0) return null;
    if (typeof raw.jpeg !== 'string' || raw.jpeg.length === 0 || raw.jpeg.length > MAX_JPEG_BASE64_CHARS) return null;
    return { v: 1, kind: 'frame', viewerId: raw.viewerId, pageId: raw.pageId, seq: raw.seq, jpeg: raw.jpeg };
  }
  if (raw.kind === 'end') {
    if (raw.seq !== undefined && (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0)) {
      return null;
    }
    return {
      v: 1,
      kind: 'end',
      viewerId: raw.viewerId,
      pageId: raw.pageId,
      ...(raw.seq === undefined ? {} : { seq: raw.seq }),
    };
  }
  return null;
}

export interface LiveFrameRegistry {
  subscribe(sessionId: string, viewerId: string, listener: (payload: BrowseLiveFrameServerPayload) => void): () => void;
  dispatch(sessionId: string, payload: BrowseLiveFrameServerPayload): void;
  drop(sessionId: string): void;
  size(): number;
}

/**
 * Per-viewer targeted dispatcher for `browse_live_frame`, shared by web and native stores.
 * Never broadcasts across viewers or sessions; dropping a session clears only its viewers.
 */
export function createLiveFrameRegistry(): LiveFrameRegistry {
  const entries = new Map<
    string,
    { sessionId: string; pageId?: string; listener: (payload: BrowseLiveFrameServerPayload) => void }
  >();
  return {
    subscribe(sessionId, viewerId, listener) {
      const entry = { sessionId, listener };
      entries.set(viewerId, entry);
      return () => {
        if (entries.get(viewerId) === entry) entries.delete(viewerId);
      };
    },
    dispatch(sessionId, payload) {
      const entry = entries.get(payload.viewerId);
      if (!entry || entry.sessionId !== sessionId) return;
      entry.pageId = payload.pageId;
      entry.listener(payload);
    },
    drop(sessionId) {
      for (const [viewerId, entry] of entries) {
        if (entry.sessionId !== sessionId) continue;
        entries.delete(viewerId);
        // Before the first frame the capability timer still owns fallback.
        if (entry.pageId) entry.listener({ v: 1, kind: 'end', viewerId, pageId: entry.pageId });
      }
    },
    size() {
      return entries.size;
    },
  };
}

export interface SubscribeLiveFramesOptions {
  pageId: string;
  /** Sends a client control frame. Returning false falls back to polling immediately. */
  send: (payload: BrowseLiveFrameClientPayload) => boolean;
  /** Registers a listener for server frames matching `viewerId`. Returns an unsubscribe callback. */
  listen: (viewerId: string, onPayload: (payload: BrowseLiveFrameServerPayload) => void) => () => void;
  /** Polling fallback called when live push is unavailable, times out before first frame, or ends. */
  fetchFrame: (since: number | undefined, signal: AbortSignal) => Promise<BrowseFrameOutput>;
  onFrame: (frame: { src: string; seq?: number; live: boolean }) => void;
  onUnchanged?: () => void;
  onClosed?: () => void;
  onProblem?: (state: 'timeout' | 'error') => void;
  /** Converts base64 JPEG to a renderable src. Defaults to a data URI for web and native compatibility. */
  toSrc?: (jpeg: string) => string;
  /** Optional cleanup hook called when a frame src is replaced or the subscription stops (e.g. revokeObjectURL). */
  revokeSrc?: (src: string) => void;
  fallbackMs?: number;
  viewerId?: string;
}

export interface LiveFrameSubscription {
  readonly viewerId: string;
  /** Acknowledges decode/paint of the currently displayed frame for 1-frame credit flow control. */
  ack(): void;
  /** Notifies the server of viewer interaction while live streaming is active. */
  notifyInteract(): void;
  /** Cancels timers, stops polling fallback, revokes active frame src, detaches listener, and unsubscribes. */
  stop(): void;
}

const jpegToDataUri = (jpeg: string) => `data:image/jpeg;base64,${jpeg}`;

/**
 * Shared web/native live frame subscription lifecycle with:
 * - targeted `browse_live_frame` subscribe/unsubscribe (no session broadcast),
 * - first-frame capability detection with automatic `pollFrames` fallback after `fallbackMs` (2 s default),
 * - per-viewer 1-frame credit flow control (1 in-flight awaiting decode ACK + 1 sliding latest-only pending),
 * - eager cleanup of timers, listeners, pending frames, and frame URLs on stop.
 */
export function subscribeLiveFrames(options: SubscribeLiveFramesOptions): LiveFrameSubscription {
  const {
    pageId,
    send,
    listen,
    fetchFrame,
    onFrame,
    onUnchanged,
    onClosed,
    onProblem,
    toSrc = jpegToDataUri,
    revokeSrc,
    fallbackMs = LIVE_STREAM_FALLBACK_MS,
    viewerId = createViewerId('v'),
  } = options;

  let stopped = false;
  let subscribed = false;
  let liveActive = false;
  let fellBack = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let stopPolling: (() => void) | undefined;
  let unlisten: (() => void) | undefined;
  let activeSrc: string | undefined;
  let inFlightSeq: number | undefined;
  let lastAckedSeq: number | undefined;
  let pendingFrame: { seq: number; jpeg: string } | undefined;

  const replaceSrc = (nextSrc: string | undefined) => {
    const previous = activeSrc;
    activeSrc = nextSrc;
    if (previous !== undefined && previous !== nextSrc) revokeSrc?.(previous);
  };

  const clearFallbackTimer = () => {
    if (fallbackTimer === undefined) return;
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
  };

  const detachChannel = (sendUnsubscribe: boolean) => {
    const detach = unlisten;
    unlisten = undefined;
    detach?.();
    if (sendUnsubscribe && subscribed) {
      subscribed = false;
      send({ v: 1, action: 'unsubscribe', pageId, viewerId });
    } else {
      subscribed = false;
    }
  };

  const presentLiveFrame = (seq: number, jpeg: string) => {
    const nextSrc = toSrc(jpeg);
    inFlightSeq = seq;
    replaceSrc(nextSrc);
    onFrame({ src: nextSrc, seq, live: true });
  };

  const startFallback = (sendUnsubscribe: boolean) => {
    if (stopped || fellBack) return;
    fellBack = true;
    liveActive = false;
    pendingFrame = undefined;
    inFlightSeq = undefined;
    clearFallbackTimer();
    detachChannel(sendUnsubscribe);
    stopPolling = pollFrames(fetchFrame, (reply) => {
      if (stopped) return;
      if (reply.state === 'ok') {
        replaceSrc(reply.src);
        onFrame({ src: reply.src, seq: reply.seq, live: false });
      } else if (reply.state === 'unchanged') onUnchanged?.();
      else if (reply.state === 'closed') onClosed?.();
      else onProblem?.(reply.state);
    });
  };

  unlisten = listen(viewerId, (payload) => {
    if (stopped || fellBack || payload.viewerId !== viewerId || payload.pageId !== pageId) return;
    if (payload.kind === 'end') {
      startFallback(false);
      return;
    }
    if (!liveActive) {
      liveActive = true;
      clearFallbackTimer();
    }
    if (inFlightSeq === undefined) {
      presentLiveFrame(payload.seq, payload.jpeg);
    } else {
      // Sliding latest-only replacement keeps memory bounded at 1 in-flight + 1 pending.
      pendingFrame = { seq: payload.seq, jpeg: payload.jpeg };
    }
  });

  if (!send({ v: 1, action: 'subscribe', pageId, viewerId })) {
    startFallback(false);
  } else if (!fellBack) {
    subscribed = true;
    if (!liveActive) fallbackTimer = setTimeout(() => startFallback(true), fallbackMs);
  }

  return {
    viewerId,
    ack() {
      if (stopped || !liveActive || inFlightSeq === undefined) return;
      const seq = inFlightSeq;
      inFlightSeq = undefined;
      if (lastAckedSeq === undefined || seq > lastAckedSeq) {
        lastAckedSeq = seq;
        if (!send({ v: 1, action: 'ack', pageId, viewerId, seq })) {
          startFallback(true);
          return;
        }
      }
      if (pendingFrame !== undefined) {
        const next = pendingFrame;
        pendingFrame = undefined;
        presentLiveFrame(next.seq, next.jpeg);
      }
    },
    notifyInteract() {
      if (stopped || !liveActive) return;
      send({ v: 1, action: 'interact', pageId, viewerId });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      liveActive = false;
      pendingFrame = undefined;
      inFlightSeq = undefined;
      clearFallbackTimer();
      stopPolling?.();
      stopPolling = undefined;
      detachChannel(true);
      replaceSrc(undefined);
    },
  };
}

export interface AuthorOpener<Tab> {
  createTab(input: { sessionId: string; path: string }): Tab;
}

/** Saves the tab as a PNG, then opens it in an Author canvas. Answers with the button's next state. */
export async function snapshotToAuthor<Tab>(
  t: typeof translate,
  takeSnapshot: (sessionId: string, input: BrowseSnapshotInput) => Promise<BrowseSnapshotOutput>,
  target: { sessionId: string; tabId: string; identity: string; url: string },
  author: AuthorOpener<Tab>,
  openTransientTab: (tab: Tab) => void,
): Promise<'idle' | { error: string }> {
  const reply = await takeSnapshot(target.sessionId, {
    tabId: target.tabId,
    identity: target.identity,
    host: hostOf(target.url),
  });
  if (!reply.ok) return { error: reply.message };
  try {
    openTransientTab(author.createTab({ sessionId: target.sessionId, path: reply.path }));
    return 'idle';
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : t('browse.ui.authorCouldNotOpenTheSnapshot', 'Author could not open the snapshot.'),
    };
  }
}

/** How long a woken browser has to bring the watched page back before the view settles for another tab. */
export const WAKE_REBIND_TIMEOUT_MS = 15_000;

/** The relaunch that wakes a profile browser with the pages it kept. */
export function wakeRequest(identity: BrowseIdentityWire): {
  method: 'relaunch';
  profileName: string;
  headless: boolean;
  urls: string[];
} {
  return {
    method: 'relaunch',
    profileName: identity.id,
    headless: identity.window === 'headless',
    urls: identity.tabs.map((tab) => tab.url).filter((url) => /^https?:\/\//.test(url)),
  };
}

/**
 * The tab to watch once a woken browser is running: the watched URL if it came back, otherwise,
 * when `fallback` is set, Po's current tab or the first one. Undefined while it is still asleep.
 */
export function rebindTab(identity: BrowseIdentityWire, url: string, fallback: boolean): BrowseTabWire | undefined {
  if (identity.state === 'asleep' || identity.state === 'crashed') return undefined;
  const same = identity.tabs.find((tab) => tab.url === url);
  if (same || !fallback) return same;
  return identity.tabs.find((tab) => tab.current) ?? identity.tabs[0];
}

/**
 * Wakes a browser, then waits for the hub to list it running and picks the tab to watch: the same
 * page as soon as it appears, or after `timeoutMs` whatever `find(true)` offers. A failed wake or a
 * browser with no tab answers with the sentence to show; the caller keeps its tab open either way.
 */
export async function wakeAndWatch<Target>(
  t: typeof translate,
  runCallback: typeof runBrowserCallback,
  wake: () => Promise<{ ok: boolean; error?: string }>,
  find: (fallback: boolean) => Target | undefined,
  subscribe: (listener: () => void) => () => void,
  timeoutMs = WAKE_REBIND_TIMEOUT_MS,
): Promise<{ target: Target } | { error: string }> {
  const result = await wake();
  if (!result.ok)
    return { error: result.error ?? t('browse.manage.relaunchFailed', 'Po could not reopen this browser.') };
  return runCallback<{ target: Target } | { error: string }>(({ resolve }) => {
    const timer = setTimeout(() => {
      const target = find(true);
      resolve(
        target === undefined
          ? { error: t('browse.live.wokeWithoutTabs', 'The browser woke up, but this page did not come back.') }
          : { target },
      );
    }, timeoutMs);
    const check = () => {
      const target = find(false);
      if (target !== undefined) resolve({ target });
    };
    const unsubscribe = subscribe(check);
    check();
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  });
}

export interface Size {
  width: number;
  height: number;
}

/**
 * Where a point on a frame drawn to fit its box (`object-contain`) lands on the page, as 0..1 of
 * its viewport. `align` is where the fitted frame sits vertically: the web pins it to the top, a
 * native Image centres it. Undefined in the letterbox around the frame, or before it has a size.
 */
export function framePoint(
  box: Size,
  frame: Size,
  point: { x: number; y: number },
  align: 'top' | 'center',
): { x: number; y: number } | undefined {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) return undefined;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  const x = (point.x - (box.width - width) / 2) / width;
  const y = (point.y - (align === 'top' ? 0 : (box.height - height) / 2)) / height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : undefined;
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Unidentified', 'Process']);

/**
 * The input a key press sends: a printable character types, a named key presses. Shortcuts with
 * Ctrl, Alt or Cmd stay with the person's own browser, so copy, close tab and the like still work.
 * Shift+Tab stays too, so keyboard focus can always leave the frame.
 * browse-tool takes only the named keys it allows and answers `invalid` for the rest.
 */
export function keyAction(event: {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): BrowseInteractAction | undefined {
  if (event.ctrlKey || event.altKey || event.metaKey || MODIFIER_KEYS.has(event.key)) return undefined;
  if (event.key === 'Tab' && event.shiftKey) return undefined;
  if (event.key.length === 1) return { kind: 'type', text: event.key };
  return event.key.length <= 32 ? { kind: 'key', key: event.key } : undefined;
}

/** The sentence for an input the page refused, and whether control ends. Undefined when nothing needs saying. */
export function interactRefusal(
  t: typeof translate,
  state: BrowseInteractState,
): { message: string; release: boolean } | undefined {
  switch (state) {
    case 'closed':
      return { release: true, message: t('browse.live.controlClosed', 'This tab is gone, so control ended.') };
    case 'unsupported':
      return {
        release: true,
        message: t('browse.live.controlUnsupported', 'This page runs in your own browser, so it stays view only.'),
      };
    case 'locked':
      return {
        release: true,
        message: t(
          'browse.live.controlLocked',
          'Control paused because a password or code is on screen. It stays view only until the page moves on.',
        ),
      };
    case 'error':
      return { release: false, message: t('browse.live.controlFailed', 'Po could not reach the page. Try again.') };
    default:
      return undefined;
  }
}

/**
 * The person's control of a live tab: off until they take it, and dropped when the tab stops being
 * live or the page refuses input. Inputs go one at a time in the order made, so typed text arrives
 * in order; any left in the queue when control ends are dropped.
 */
export function useTakeover(
  t: typeof translate,
  interact: (action: BrowseInteractAction) => Promise<BrowseInteractState>,
  available: boolean,
): {
  control: boolean;
  notice?: string;
  onToggle?: () => void;
  onAction: (action: BrowseInteractAction) => void;
} {
  const [on, setOn] = useState(false);
  const [notice, setNotice] = useState<string>();
  const control = on && available;
  const live = useRef({ control, interact });
  live.current = { control, interact };
  const queue = useRef(Promise.resolve());
  const onAction = useCallback(
    (action: BrowseInteractAction) => {
      queue.current = queue.current.then(async () => {
        if (!live.current.control) return;
        const refusal = interactRefusal(t, await live.current.interact(action));
        setNotice(refusal?.message);
        if (refusal?.release) {
          live.current.control = false;
          setOn(false);
        }
      });
    },
    [t],
  );
  const onToggle = () => {
    setNotice(undefined);
    setOn(!control);
  };
  return { control, notice, onToggle: available ? onToggle : undefined, onAction };
}
