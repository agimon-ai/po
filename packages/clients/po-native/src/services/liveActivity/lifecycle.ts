import {
  LIVE_ACTIVITY_MAX_LIFETIME_MS,
  type LiveActivityPresentation,
  type LiveActivityRegistration,
} from '@agimon-ai/po-remote/remoteContract';
import type { SessionSummary } from '@agimon-ai/po-web-dashboard/types';

import { nativeLogger } from '../nativeLogger';

/** Keep the freshness timer separate from the activity enrollment deadline. */
export function createActivityRefreshClock(refresh: () => void) {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    setActive(active: boolean, refreshOnResume = true) {
      if (!active) {
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        timer = setInterval(refresh, 60_000);
        if (refreshOnResume) refresh();
      }
    },
  };
}

export type ActivityStatus = 'working' | 'question' | 'approval' | 'finished' | 'stale' | 'unavailable';
export interface SessionActivityProps {
  name: string;
  initials: string;
  avatar?: string;
  status: ActivityStatus;
  approvalCount: number;
  labels: Record<ActivityStatus, string>;
  approvalLabel: string;
  themes: LiveActivityPresentation['themes'];
  spacing: number;
}

/** Unknown owned work and a lost attachment are never evidence of completion. */
export function activityStatus(
  summary: SessionSummary | undefined,
  connected: boolean,
  attached: boolean,
): ActivityStatus {
  if (!summary) return 'unavailable';
  if (!connected || !attached) return 'stale';
  if (summary.dormant) return 'unavailable';
  if (summary.awaitingInput) return 'question';
  if ((summary.pendingApprovalCount ?? 0) > 0) return 'approval';
  if (summary.phase !== 'idle' || summary.backgroundWorkActive === true || summary.pendingMessageCount > 0)
    return 'working';
  if (summary.backgroundWorkActive !== false || !summary.lastSettledAt) return 'unavailable';
  return 'finished';
}

export interface ActivityHandle {
  getPushToken?(): Promise<string | null>;
  addPushTokenListener?(listener: (event: { activityId: string; pushToken: string }) => void): { remove(): void };
  getId(): string;
  update(props: SessionActivityProps, staleDate?: Date): Promise<void>;
  end(policy: 'immediate' | { after: Date }, props?: SessionActivityProps): Promise<void>;
}
export interface ActivityFactory {
  start(props: SessionActivityProps, url: string, staleDate: Date): ActivityHandle;
  getInstances(): ActivityHandle[];
}
export interface ActivitySnapshot {
  sessionId: string | null;
  disconnected?: boolean;
  freshnessTick?: number;
  enrollmentSessionId?: string;
  hostIds: readonly string[];
  hostId?: string;
  url?: string;
  props?: SessionActivityProps;
}

export interface ActivityPushPorts {
  presentation(props: SessionActivityProps): LiveActivityPresentation;
  environment(): Promise<'development' | 'production' | undefined>;
  register(hostId: string, registration: LiveActivityRegistration): Promise<void>;
  unregister(hostId: string, activityId: string, expectedToken: string): Promise<void>;
  onError(): void;
}

/** A single handle owns its listener and serialized sealed writes. Late token reads cannot enroll a stopped handle. */
export function bindActivityPush(
  handle: ActivityHandle,
  hostId: string,
  sessionId: string,
  initial: SessionActivityProps,
  ports: ActivityPushPorts,
  now = Date.now,
) {
  let stopped = false;
  let props = initial;
  let token: string | undefined;
  let queue = Promise.resolve();
  let registered: string | undefined;
  const startedAt = now();
  const expiresAt = startedAt + LIVE_ACTIVITY_MAX_LIFETIME_MS;
  const enroll = (next: string) => {
    if (stopped || !/^(?:[a-fA-F0-9]{2})+$/u.test(next) || next.length > 4096) return;
    queue = queue
      .then(async () => {
        if (stopped || registered === next.toLowerCase() || now() >= expiresAt) return;
        const environment = await ports.environment();
        if (stopped || !environment || now() >= expiresAt) return;
        // Only bounded presentation fields go over the wire, never client-derived session state or arbitrary props.

        token = next.toLowerCase();
        await ports.register(hostId, {
          platform: 'ios',
          activityId: handle.getId(),
          sessionId,
          token,
          environment,
          startedAt,
          expiresAt,
          presentation: ports.presentation(props),
        });
        registered = token;
      })
      .catch(() => ports.onError());
  };
  let observed = false;
  const listener = handle.addPushTokenListener?.((event) => {
    if (event.activityId !== handle.getId()) return;
    observed = true;
    enroll(event.pushToken);
  });
  // Subscribe before reading: token availability between these two operations is not lost.
  void handle
    .getPushToken?.()
    .then((value) => {
      if (value && !observed) enroll(value);
    })
    .catch(() => ports.onError());
  return {
    update(next: SessionActivityProps) {
      props = next;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      listener?.remove();
      await queue;
      if (token) {
        try {
          await ports.unregister(hostId, handle.getId(), token);
        } catch {
          ports.onError();
        }
      }
    },
  };
}

export const ACTIVITY_STALE_MS = 2 * 60 * 1000;
export const FINISHED_RETENTION_MS = 15 * 60 * 1000;

/** Single app owner. All native operations, including orphan cleanup, are serialized. */
export function createSessionActivityOwner(factory: ActivityFactory, now = Date.now, push?: ActivityPushPorts) {
  let queue = Promise.resolve();
  let initialized = false;
  let visit: string | null = null;
  let attempted = false;
  let current:
    | {
        sessionId: string;
        hostId: string;
        handle: ActivityHandle;
        props: SessionActivityProps;
        finished: boolean;
        freshnessTick?: number;
        expiresAt: number;
        push?: ReturnType<typeof bindActivityPush>;
      }
    | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const stopEnrollment = async () => {
    clearTimeout(expiry);
    await current?.push?.stop();
  };
  const reconcile = async (snapshot: ActivitySnapshot) => {
    if (!initialized) {
      // Handles expose getId(), not props. Unbound activities from a previous process cannot be adopted safely.
      for (const handle of factory.getInstances()) await handle.end('immediate');
      initialized = true;
    }
    if (current && (!snapshot.hostIds.includes(current.hostId) || now() >= current.expiresAt)) {
      await stopEnrollment();
      await current.handle.end('immediate');
      current = undefined;
    }
    if (visit !== snapshot.sessionId) {
      if (current && !current.finished) {
        await stopEnrollment();
        await current.handle.end('immediate');
      }
      // An already-ended Finished card keeps its system dismissal date on navigation.
      if (!current?.finished) current = undefined;
      visit = snapshot.sessionId;
      attempted = false;
    }
    const { sessionId, hostId, url } = snapshot;
    const props =
      snapshot.disconnected && current && current.sessionId === sessionId
        ? { ...current.props, status: 'stale' as const }
        : (snapshot.props ??
          (current?.sessionId === sessionId ? { ...current.props, status: 'unavailable' as const } : undefined));
    if (!sessionId || !hostId || !snapshot.hostIds.includes(hostId) || !props || !url) return;
    if (
      current?.sessionId === sessionId &&
      current.finished &&
      (props.status === 'working' || props.status === 'question' || props.status === 'approval')
    ) {
      await stopEnrollment();
      await current.handle.end('immediate');
      current = undefined;
      attempted = false;
    }
    if (current?.sessionId !== sessionId) {
      if (attempted || props.status === 'finished' || props.status === 'unavailable' || props.status === 'stale')
        return;
      // End a retained card before starting another one, maintaining one visible activity at most.
      if (current) {
        await stopEnrollment();
        await current.handle.end('immediate');
      }
      current = undefined;
      attempted = true;
      current = {
        expiresAt: now() + LIVE_ACTIVITY_MAX_LIFETIME_MS,
        freshnessTick: snapshot.freshnessTick,
        sessionId,
        hostId,
        props,
        handle: factory.start(props, url, new Date(now() + ACTIVITY_STALE_MS)),
        finished: false,
      };
      // Expiry must still run when a disconnected host goes quiet.
      const started = current;
      expiry = setTimeout(() => {
        queue = queue
          .then(async () => {
            if (current !== started || started.finished) return;
            await stopEnrollment();
            await started.handle.end('immediate');
            current = undefined;
          })
          .catch(() => nativeLogger.warn('Live Activity expiry cleanup unavailable.'));
      }, LIVE_ACTIVITY_MAX_LIFETIME_MS);
      if (push && snapshot.enrollmentSessionId)
        current.push = bindActivityPush(current.handle, hostId, snapshot.enrollmentSessionId, props, push, now);
      return;
    }
    if (current.finished) return;
    if (!factory.getInstances().some((handle) => handle.getId() === current?.handle.getId())) {
      // Dismissal is not a request to start again on the next summary snapshot.
      await stopEnrollment();
      current = undefined;
      attempted = true;
      return;
    }
    const refresh = props.status !== 'stale' && snapshot.freshnessTick !== current.freshnessTick;
    if (!refresh && JSON.stringify(current.props) === JSON.stringify(props)) return;
    current.push?.update(props);
    if (props.status === 'finished') {
      await stopEnrollment();
      await current.handle.end({ after: new Date(now() + FINISHED_RETENTION_MS) }, props);
      current.finished = true;
    } else {
      await current.handle.update(props, new Date(now() + (props.status === 'stale' ? 0 : ACTIVITY_STALE_MS)));
    }
    current.freshnessTick = snapshot.freshnessTick;
    current.props = props;
  };
  return {
    reconcile(snapshot: ActivitySnapshot): Promise<void> {
      const result = queue.then(() => reconcile(snapshot));
      queue = result.catch(() => {
        /* The caller reports failure; later cleanup must still run. */
      });
      return result;
    },
    stop(hostId?: string): Promise<void> {
      const result = queue.then(async () => {
        if (hostId !== undefined && current?.hostId !== hostId) return;
        if (current) {
          await stopEnrollment();
          await current.handle.end('immediate');
        }
        current = undefined;
      });
      queue = result.catch(() => {
        /* The caller reports failure. */
      });
      return result;
    },
  };
}
