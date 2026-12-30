import type { PoPositionResultsService, PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { OwnerAlertPush } from './nativePush';

export interface PositionAlertSession {
  readonly sessionId: string;
  readonly assistantLabel?: string;
  readonly name?: string;
}

export interface ForwardPositionAlertsOptions {
  readonly service: PoPositionResultsService;
  readonly isCurrent: () => boolean;
  readonly positions: () => Pick<PoPositionsService, 'list'> | undefined;
  readonly sessions: {
    readonly scopes?: () => readonly PositionAlertSession[];
    readonly dormant?: () => readonly PositionAlertSession[];
  };
  readonly push: () => ((alert: OwnerAlertPush) => void) | undefined;
}

/**
 * Forwards position alerts from the current results service to the owner push listener.
 * Guards against stale services, missing or throwing validity checks, removed positions,
 * and teardown before or after forwarding.
 */
export function forwardPositionAlerts(options: ForwardPositionAlertsOptions): () => void {
  const { service, isCurrent, positions, sessions, push } = options;
  let alertsActive = true;
  const stopAlerts = service.onAlert?.(({ alertId, positionId, kind, stillValid }) => {
    if (!alertsActive || !isCurrent()) return;
    const checkValid = () => {
      if (
        !alertsActive ||
        !isCurrent() ||
        positions()
          ?.list()
          .some(({ id }) => id === positionId) !== true ||
        !stillValid
      )
        return false;
      try {
        return stillValid() === true;
      } catch {
        return false;
      }
    };
    if (!checkValid()) return;
    const position = positions()
      ?.list()
      .find(({ id }) => id === positionId);
    if (!position) return;
    const holder = position.holderSessionId;
    const session =
      sessions.scopes?.().find(({ sessionId }) => sessionId === holder) ??
      sessions.dormant?.().find(({ sessionId }) => sessionId === holder);
    const label = session?.assistantLabel ?? session?.name;
    const suffix = ' · ' + position.title;
    const name = label?.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
    push()?.({
      alertId,
      kind,
      name: name || position.title,
      stillValid: checkValid,
    });
  });
  return () => {
    alertsActive = false;
    stopAlerts?.();
  };
}
