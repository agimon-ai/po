import { t } from '@agimon-ai/po-core/native';
import { qualifyHostId, sessionsStore, sessionStoreFor, splitHostId } from '@agimon-ai/po-web-dashboard/core';

import type { NativeForegroundBannerPayload } from '../../services/nativePush';
import { canRouteSessionTap, type SessionTapTarget } from '../../services/sessionTap';
import type { HostRuntimes } from '../hostRuntimes';
import type { AppLifecycle } from './appLifecycle';
import type { HostConnection } from './hostConnection';

/** The parameters a tap opens the Session screen with. */
export interface SessionTapRoute {
  sessionId: string;
  title: string;
  activity?: 'approval';
  refKind?: string;
  refId?: string;
}

export interface SessionTapsOptions {
  readonly connection: Pick<HostConnection, 'hasHost'> & {
    current(): Pick<HostRuntimes, 'snapshot'> | undefined;
  };
  readonly lifecycle: Pick<AppLifecycle, 'active'>;
  readonly openSession: (route: SessionTapRoute) => void;
  readonly openObjectives: (hostRef: string) => void;
  readonly onNotice: (notice: NativeForegroundBannerPayload) => void;
  readonly setPresenter: (presenter: ((notice: NativeForegroundBannerPayload) => boolean) | undefined) => void;
  readonly startRouting: (options: {
    hasHost(hostRef: string): boolean;
    openSession(target: SessionTapTarget): void;
    openObjectives(hostRef: string): void;
  }) => { stop(): void };
}

/** Routes push, Live Activity and in-app notice taps to a session its own computer still allows. */
export function createSessionTaps(options: SessionTapsOptions) {
  const { connection } = options;
  let started = false;

  const route = (tap: SessionTapTarget, review: boolean): void => {
    if (!started) return;
    const { hostRef, sessionId: localId, refKind, refId } = tap;
    const origin = connection
      .current()
      ?.snapshot()
      .find(({ host }) => host.id === hostRef);
    if (!origin) return;
    const sessionId = qualifyHostId(hostRef, localId);
    const entry = sessionsStore.state.byId[sessionId];
    const dialogId = refKind === 'question' && entry ? sessionStoreFor(sessionId).state.dialog?.id : undefined;
    if (!canRouteSessionTap(tap, origin, splitHostId(localId)?.hostId, entry, dialogId)) return;
    options.openSession({
      sessionId,
      ...(review && refKind === 'approval' ? { activity: 'approval' } : refKind && refId ? { refKind, refId } : {}),
      title: entry?.summary.name || t('native.app.session', 'Session'),
    });
  };

  const present = (notice: NativeForegroundBannerPayload): boolean => {
    if (!connection.hasHost(notice.hostRef) || !options.lifecycle.active()) return false;
    const target = splitHostId(notice.sessionId);
    if (target && target.hostId !== notice.hostRef) return false;
    const entry = sessionsStore.state.byId[qualifyHostId(notice.hostRef, notice.sessionId)];
    if (!entry || entry.canInteract === false || entry.attach === 'refused') return false;
    options.onNotice(notice);
    return true;
  };

  return {
    /** A tap on a push or a Live Activity. Ignored until routing has started. */
    open: (tap: SessionTapTarget): void => route(tap, false),
    /** Review on an in-app notice, which opens approvals in the session's Activity. */
    review: (tap: SessionTapTarget): void => route(tap, true),
    /** Start only once trust has loaded and navigation is ready. */
    start: (): { readonly stop: () => void } => {
      started = true;
      options.setPresenter(present);
      const routing = options.startRouting({
        hasHost: connection.hasHost,
        openSession: (tap) => route(tap, false),
        openObjectives: options.openObjectives,
      });
      return {
        stop: () => {
          started = false;
          options.setPresenter(undefined);
          routing.stop();
        },
      };
    },
  };
}
