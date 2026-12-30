/**
 * Targeted, ephemeral live frame channel for Po Browse.
 *
 * Publishes base64 JPEG frames only to the verified, subscribed connection via
 * `publishToConnection`. Never broadcasts to a session, never retains frame
 * bytes across ticks, and enforces per-page/host viewer ceilings, aggregate
 * in-flight byte budgets, adaptive 2-10 FPS pacing, and 1-frame ACK credit.
 */
import type {
  PoHubChannel,
  PoHubChannelConnection,
  PoHubChannelHost,
  PoHubChannelSource,
  PoHubMediaRegistration,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import { Base64 } from 'effect/encoding';

import { LIVE_VIEW_CLIENT_EVENT } from '../../../../../../constants/poBrowse';
import type { DaemonClient } from '../../../../../../services/daemonClient';

export const browseLiveFrameChannelType = 'browse_live_frame';

export const MAX_VIEWERS_PER_PAGE = 4;
export const MAX_VIEWERS_PER_HOST = 32;
export const MAX_JPEG_BYTES = 2 * 1024 * 1024;
export const MAX_IN_FLIGHT_BYTES = 64 * 1024 * 1024;
export const IDLE_INTERVAL_MS = 500;
export const ACTIVE_INTERVAL_MS = 100;
export const INTERACT_BOOST_MS = 2_000;
export const ACK_TIMEOUT_MS = 5_000;

const MAX_PAGE_ID_LENGTH = 256;
const VIEWER_ID_PATTERN = /^[A-Za-z0-9._~-]{1,80}$/;

export type BrowseLiveFrameClientAction = 'subscribe' | 'unsubscribe' | 'ack' | 'interact';

export interface BrowseLiveFrameClientPayload {
  readonly v: 1;
  readonly action: BrowseLiveFrameClientAction;
  readonly pageId: string;
  readonly viewerId: string;
  readonly seq?: number;
}

export type BrowseLiveFrameServerPayload =
  | {
      readonly v: 1;
      readonly kind: 'frame';
      readonly viewerId: string;
      readonly pageId: string;
      readonly seq: number;
      readonly jpeg: string;
    }
  | {
      readonly v: 1;
      readonly kind: 'end';
      readonly viewerId: string;
      readonly pageId: string;
    };

export interface BrowseLiveFrameChannelOptions {
  /** One reader for every session; without it each session's root publishes its own. */
  readonly client?: DaemonClient;
  readonly now?: () => number;
  readonly maxViewersPerPage?: number;
  readonly maxViewersPerHost?: number;
  readonly maxJpegBytes?: number;
  readonly maxInFlightBytes?: number;
  readonly idleIntervalMs?: number;
  readonly activeIntervalMs?: number;
  readonly interactBoostMs?: number;
  readonly ackTimeoutMs?: number;
}

interface PendingOffer {
  readonly seq: number;
  readonly read: () => Uint8Array | undefined;
}

interface ViewerSubscription {
  readonly key: string;
  readonly sessionId: string;
  readonly pageId: string;
  readonly pageKey: string;
  readonly viewerId: string;
  readonly registration: PoHubMediaRegistration;
  readonly controller: AbortController;
  pending: PendingOffer | undefined;
  inFlightSeq: number | undefined;
  inFlightBytes: number;
  lastSentAt: number;
  boostUntil: number;
  ackTimer: ReturnType<typeof setTimeout> | undefined;
  paceTimer: ReturnType<typeof setTimeout> | undefined;
  ended: boolean;
}

interface SessionState {
  readonly scope: PoHubSessionScope;
  client: DaemonClient | undefined;
  unsubscribe: () => void;
  readonly viewers: Set<ViewerSubscription>;
}

function isDaemonClient(value: unknown): value is DaemonClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as DaemonClient).listBrowsers === 'function' &&
    typeof (value as DaemonClient).fetchFrame === 'function'
  );
}

function isValidPageId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PAGE_ID_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function parseClientPayload(value: unknown): BrowseLiveFrameClientPayload | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  const action = record.action;
  if (action !== 'subscribe' && action !== 'unsubscribe' && action !== 'ack' && action !== 'interact') {
    return undefined;
  }
  if (!isValidPageId(record.pageId)) return undefined;
  if (typeof record.viewerId !== 'string' || !VIEWER_ID_PATTERN.test(record.viewerId)) return undefined;
  if (action === 'ack') {
    if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 0) return undefined;
    return { v: 1, action, pageId: record.pageId, viewerId: record.viewerId, seq: record.seq };
  }
  return { v: 1, action, pageId: record.pageId, viewerId: record.viewerId };
}

function sameRegistration(a: PoHubMediaRegistration, b: PoHubMediaRegistration | undefined): boolean {
  return (
    b !== undefined &&
    a.hubConnectionId === b.hubConnectionId &&
    a.registrationId === b.registrationId &&
    a.registrationGeneration === b.registrationGeneration &&
    a.verifiedPrincipal === b.verifiedPrincipal &&
    a.originHostId === b.originHostId &&
    a.instanceId === b.instanceId &&
    a.logicalDeviceId === b.logicalDeviceId &&
    a.mediaConnectionId === b.mediaConnectionId
  );
}

function trustedRegistration(connection: PoHubChannelConnection): PoHubMediaRegistration | undefined {
  const registration = connection.mediaRegistration;
  if (!registration || registration.hubConnectionId !== connection.connectionId) return undefined;
  return registration;
}

function isAuthorized(host: PoHubChannelHost, sessionId: string, registration: PoHubMediaRegistration): boolean {
  const live = host.mediaConnection?.(registration);
  if (!live) return false;
  if (!sameRegistration(registration, live.mediaRegistration)) return false;
  return live.canInteract?.(sessionId) === true;
}

function subscriptionKey(connectionId: string, sessionId: string, viewerId: string): string {
  return connectionId + '\0' + sessionId + '\0' + viewerId;
}

function pageSlotKey(sessionId: string, pageId: string): string {
  return sessionId + '\0' + pageId;
}

export function createBrowseLiveFrameChannel(options: BrowseLiveFrameChannelOptions = {}): PoHubChannel {
  const now = options.now ?? Date.now;
  const maxViewersPerPage = options.maxViewersPerPage ?? MAX_VIEWERS_PER_PAGE;
  const maxViewersPerHost = options.maxViewersPerHost ?? MAX_VIEWERS_PER_HOST;
  const maxJpegBytes = options.maxJpegBytes ?? MAX_JPEG_BYTES;
  const maxInFlightBytes = options.maxInFlightBytes ?? MAX_IN_FLIGHT_BYTES;
  const idleIntervalMs = options.idleIntervalMs ?? IDLE_INTERVAL_MS;
  const activeIntervalMs = options.activeIntervalMs ?? ACTIVE_INTERVAL_MS;
  const interactBoostMs = options.interactBoostMs ?? INTERACT_BOOST_MS;
  const ackTimeoutMs = options.ackTimeoutMs ?? ACK_TIMEOUT_MS;

  let hostRef: PoHubChannelHost | undefined;
  let closed = false;
  let totalInFlightBytes = 0;

  const sessions = new Map<string, SessionState>();
  const subscriptions = new Map<string, ViewerSubscription>();
  const pageCounts = new Map<string, number>();

  const clearTimers = (sub: ViewerSubscription): void => {
    if (sub.ackTimer !== undefined) {
      clearTimeout(sub.ackTimer);
      sub.ackTimer = undefined;
    }
    if (sub.paceTimer !== undefined) {
      clearTimeout(sub.paceTimer);
      sub.paceTimer = undefined;
    }
  };

  const releaseInFlight = (sub: ViewerSubscription): void => {
    if (sub.inFlightBytes > 0) {
      totalInFlightBytes = Math.max(0, totalInFlightBytes - sub.inFlightBytes);
      sub.inFlightBytes = 0;
    }
    sub.inFlightSeq = undefined;
  };

  const sendEnd = (
    host: PoHubChannelHost,
    sessionId: string,
    registration: PoHubMediaRegistration,
    viewerId: string,
    pageId: string,
  ): void => {
    if (closed || !isAuthorized(host, sessionId, registration)) return;
    host.publishToConnection?.(
      registration.hubConnectionId,
      sessionId,
      { v: 1, kind: 'end', viewerId, pageId } satisfies BrowseLiveFrameServerPayload,
      registration,
    );
  };

  const endSub = (sub: ViewerSubscription, notify: boolean): void => {
    if (sub.ended) return;
    sub.ended = true;
    sub.pending = undefined;
    clearTimers(sub);
    releaseInFlight(sub);
    subscriptions.delete(sub.key);
    const session = sessions.get(sub.sessionId);
    session?.viewers.delete(sub);
    const count = (pageCounts.get(sub.pageKey) ?? 1) - 1;
    if (count <= 0) pageCounts.delete(sub.pageKey);
    else pageCounts.set(sub.pageKey, count);
    sub.controller.abort();
    if (notify && hostRef) {
      sendEnd(hostRef, sub.sessionId, sub.registration, sub.viewerId, sub.pageId);
    }
  };

  const currentIntervalMs = (sub: ViewerSubscription, timestamp: number): number =>
    timestamp < sub.boostUntil ? activeIntervalMs : idleIntervalMs;

  const flushPending = (sub: ViewerSubscription): void => {
    if (closed || sub.ended || sub.inFlightSeq !== undefined || !sub.pending) return;
    const host = hostRef;
    if (!host || !isAuthorized(host, sub.sessionId, sub.registration)) {
      endSub(sub, false);
      return;
    }

    const timestamp = now();
    const interval = currentIntervalMs(sub, timestamp);
    const elapsed = sub.lastSentAt === 0 ? interval : timestamp - sub.lastSentAt;
    if (elapsed < interval) {
      if (sub.paceTimer === undefined) {
        const delay = Math.max(1, interval - elapsed);
        sub.paceTimer = setTimeout(() => {
          sub.paceTimer = undefined;
          flushPending(sub);
        }, delay);
      }
      return;
    }

    const candidate = sub.pending;
    sub.pending = undefined;

    // Read bytes only synchronously immediately before publish.
    let bytes: Uint8Array | undefined;
    try {
      bytes = candidate.read();
    } catch {
      endSub(sub, true);
      host.onNotice('Browse live frame read failed; returning to polling.');
      return;
    }
    if (!bytes || bytes.byteLength === 0) return;

    if (bytes.byteLength > maxJpegBytes) {
      host.onNotice('browse live frame dropped: exceeds max JPEG bytes for ' + sub.sessionId);
      return;
    }

    if (totalInFlightBytes + bytes.byteLength > maxInFlightBytes) {
      host.onNotice('browse live frame dropped: runtime in-flight byte ceiling reached for ' + sub.sessionId);
      return;
    }

    const jpeg = Base64.encode(bytes);
    const payload: BrowseLiveFrameServerPayload = {
      v: 1,
      kind: 'frame',
      viewerId: sub.viewerId,
      pageId: sub.pageId,
      seq: candidate.seq,
      jpeg,
    };

    const sent = host.publishToConnection?.(sub.registration.hubConnectionId, sub.sessionId, payload, sub.registration);
    if (!sent) {
      endSub(sub, false);
      return;
    }

    sub.inFlightSeq = candidate.seq;
    sub.inFlightBytes = bytes.byteLength;
    totalInFlightBytes += bytes.byteLength;
    sub.lastSentAt = timestamp;
    sub.ackTimer = setTimeout(() => {
      endSub(sub, true);
    }, ackTimeoutMs);
  };

  const endSessionViewers = (session: SessionState, notify: boolean): void => {
    for (const sub of session.viewers) {
      endSub(sub, notify);
    }
  };

  const handleSubscribe = (
    host: PoHubChannelHost,
    scope: PoHubSessionScope,
    registration: PoHubMediaRegistration,
    payload: BrowseLiveFrameClientPayload,
  ): void => {
    const session = sessions.get(scope.sessionId);
    if (!session) return;

    if (!isAuthorized(host, scope.sessionId, registration)) return;

    const key = subscriptionKey(registration.hubConnectionId, scope.sessionId, payload.viewerId);
    if (subscriptions.has(key)) {
      sendEnd(host, scope.sessionId, registration, payload.viewerId, payload.pageId);
      return;
    }

    const client = session.client;
    if (!client?.subscribeFrames) {
      sendEnd(host, scope.sessionId, registration, payload.viewerId, payload.pageId);
      return;
    }

    const pKey = pageSlotKey(scope.sessionId, payload.pageId);
    const pageViewerCount = pageCounts.get(pKey) ?? 0;
    if (subscriptions.size >= maxViewersPerHost || pageViewerCount >= maxViewersPerPage) {
      sendEnd(host, scope.sessionId, registration, payload.viewerId, payload.pageId);
      return;
    }

    const sub: ViewerSubscription = {
      key,
      sessionId: scope.sessionId,
      pageId: payload.pageId,
      pageKey: pKey,
      viewerId: payload.viewerId,
      registration,
      controller: new AbortController(),
      pending: undefined,
      inFlightSeq: undefined,
      inFlightBytes: 0,
      lastSentAt: 0,
      boostUntil: 0,
      ackTimer: undefined,
      paceTimer: undefined,
      ended: false,
    };

    subscriptions.set(key, sub);
    session.viewers.add(sub);
    pageCounts.set(pKey, pageViewerCount + 1);

    const startCapture = (): void => {
      if (closed || sub.ended) return;
      if (!isAuthorized(host, sub.sessionId, sub.registration)) {
        endSub(sub, false);
        return;
      }
      const owner = 'po-' + sub.sessionId;
      let promise: Promise<void>;
      try {
        promise = client.subscribeFrames!(owner, sub.pageId, sub.controller.signal, (seq, read) => {
          if (closed || sub.ended) return;
          if (!isAuthorized(host, sub.sessionId, sub.registration)) {
            endSub(sub, false);
            return;
          }
          sub.pending = { seq, read };
          flushPending(sub);
        });
      } catch {
        endSub(sub, true);
        return;
      }
      promise.then(
        () => endSub(sub, true),
        () => endSub(sub, true),
      );
    };

    if (registration.authorizeSessionOwner) {
      registration.authorizeSessionOwner().then(
        (allowed) => {
          if (closed || sub.ended) return;
          if (!allowed) {
            endSub(sub, false);
            return;
          }
          startCapture();
        },
        () => endSub(sub, false),
      );
      return;
    }

    startCapture();
  };

  return {
    frameType: browseLiveFrameChannelType,
    deliveryMode: 'targeted_ephemeral',
    perConnection: true,
    start(host) {
      hostRef = host;
      closed = false;

      const source: PoHubChannelSource = {
        payloadFor: () => undefined,
        sessionAdded(scope) {
          if (sessions.has(scope.sessionId)) return;
          const session: SessionState = {
            scope,
            client: options.client,
            unsubscribe: () => undefined,
            viewers: new Set(),
          };
          sessions.set(scope.sessionId, session);
          if (options.client === undefined) {
            session.unsubscribe = host.directEvents.subscribe(
              LIVE_VIEW_CLIENT_EVENT,
              scope.sessionId,
              (value) => {
                if (!isDaemonClient(value) || sessions.get(scope.sessionId) !== session) return;
                if (session.client === value) return;
                endSessionViewers(session, true);
                session.client = value;
              },
              { replayLatest: true },
            );
          }
        },
        sessionRemoved(sessionId) {
          const session = sessions.get(sessionId);
          if (session) {
            endSessionViewers(session, true);
            session.unsubscribe();
          }
          sessions.delete(sessionId);
        },
        close() {
          closed = true;
          for (const session of sessions.values()) {
            endSessionViewers(session, false);
            session.unsubscribe();
          }
          sessions.clear();
          subscriptions.clear();
          pageCounts.clear();
          totalInFlightBytes = 0;
          hostRef = undefined;
        },
      };

      return source;
    },
    receive(scope, rawPayload, connection) {
      if (closed || !hostRef) return;
      const registration = trustedRegistration(connection);
      if (!registration) return;
      const payload = parseClientPayload(rawPayload);
      if (!payload) return;

      if (payload.action === 'subscribe') {
        handleSubscribe(hostRef, scope, registration, payload);
        return;
      }

      const key = subscriptionKey(registration.hubConnectionId, scope.sessionId, payload.viewerId);
      const sub = subscriptions.get(key);
      if (!sub || sub.ended || !sameRegistration(sub.registration, registration)) return;

      if (payload.action === 'unsubscribe') {
        endSub(sub, true);
        return;
      }

      if (sub.pageId !== payload.pageId) return;

      if (!isAuthorized(hostRef, sub.sessionId, sub.registration)) {
        endSub(sub, false);
        return;
      }

      if (payload.action === 'interact') {
        sub.boostUntil = now() + interactBoostMs;
        if (sub.paceTimer !== undefined && sub.inFlightSeq === undefined && sub.pending) {
          clearTimeout(sub.paceTimer);
          sub.paceTimer = undefined;
          flushPending(sub);
        }
        return;
      }

      if (payload.action === 'ack') {
        if (sub.inFlightSeq === undefined || sub.inFlightSeq !== payload.seq) return;
        if (sub.ackTimer !== undefined) {
          clearTimeout(sub.ackTimer);
          sub.ackTimer = undefined;
        }
        releaseInFlight(sub);
        flushPending(sub);
      }
    },
    disconnected(connection) {
      const connectionId = connection.connectionId;
      for (const sub of subscriptions.values()) {
        if (sub.registration.hubConnectionId === connectionId) {
          endSub(sub, false);
        }
      }
    },
  };
}

export default createBrowseLiveFrameChannel;
