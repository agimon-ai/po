import type {
  PoPosition,
  PoPositionAlert,
  PoPositionResultsService,
  PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import type { OwnerAlertPush } from '../../src/builders/server/nativePush';
import { forwardPositionAlerts, type PositionAlertSession } from '../../src/builders/server/positionAlerts';

const makePosition = (over: Partial<PoPosition> = {}): PoPosition => ({
  id: 'p1',
  title: 'Director of Sales',
  workspaceId: 'w',
  role: 'lead',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  holderSessionId: 's1',
  ...over,
});

const makePositionsService = (list: () => readonly PoPosition[]): Pick<PoPositionsService, 'list'> => ({
  list,
});

const makeResultsService = (options?: { onStop?: () => void; omitOnAlert?: boolean }) => {
  let listener: ((alert: PoPositionAlert) => void) | undefined;
  const service: PoPositionResultsService = {
    read: async () => [],
    onChanged: () => () => {},
    ...(options?.omitOnAlert
      ? {}
      : {
          onAlert: (fn) => {
            listener = fn;
            return () => {
              options?.onStop?.();
            };
          },
        }),
  };
  return {
    service,
    emit: (alert: PoPositionAlert) => listener?.(alert),
  };
};

describe('forwardPositionAlerts', () => {
  it('delivers valid alerts with stripped assistant label suffix and re-checks validity', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    let valid = true;
    forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: {
        scopes: () => [{ sessionId: 's1', assistantLabel: 'Mira · Director of Sales', name: 'Ignored' }],
      },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'a1', positionId: 'p1', kind: 'falling', stillValid: () => valid });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ alertId: 'a1', kind: 'falling', name: 'Mira' });
    expect(pushed[0]?.stillValid?.()).toBe(true);

    valid = false;
    expect(pushed[0]?.stillValid?.()).toBe(false);
  });

  it('preserves assistantLabel without suffix, falls back to dormant session name, and falls back to position title', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    let scopes: readonly PositionAlertSession[] = [{ sessionId: 's1', assistantLabel: 'Mira' }];
    let dormant: readonly PositionAlertSession[] = [];

    forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: {
        scopes: () => scopes,
        dormant: () => dormant,
      },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'a1', positionId: 'p1', kind: 'missed', stillValid: () => true });
    expect(pushed[0]?.name).toBe('Mira');

    scopes = [];
    dormant = [{ sessionId: 's1', name: 'Ada' }];
    emit({ alertId: 'a2', positionId: 'p1', kind: 'blocked', stillValid: () => true });
    expect(pushed[1]?.name).toBe('Ada');

    dormant = [{ sessionId: 's1', assistantLabel: ' · Director of Sales' }];
    emit({ alertId: 'a3', positionId: 'p1', kind: 'falling', stillValid: () => true });
    expect(pushed[2]?.name).toBe('Director of Sales');

    dormant = [];
    emit({ alertId: 'a4', positionId: 'p1', kind: 'missed', stillValid: () => true });
    expect(pushed[3]?.name).toBe('Director of Sales');
  });

  it('handles missing scopes/dormant accessors and an unbound push listener', () => {
    const { service, emit } = makeResultsService();
    forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: {},
      push: () => undefined,
    });

    expect(() => emit({ alertId: 'a1', positionId: 'p1', kind: 'blocked', stillValid: () => true })).not.toThrow();
  });

  it('returns a safe teardown when service.onAlert is absent', () => {
    const { service } = makeResultsService({ omitOnAlert: true });
    const stop = forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: {},
      push: () => undefined,
    });

    expect(() => stop()).not.toThrow();
  });

  it('drops alerts with missing, false, or throwing stillValid callbacks', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: { scopes: () => [{ sessionId: 's1', name: 'Mira' }] },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'missing', positionId: 'p1', kind: 'missed' });
    emit({ alertId: 'false', positionId: 'p1', kind: 'falling', stillValid: () => false });
    emit({
      alertId: 'throw',
      positionId: 'p1',
      kind: 'blocked',
      stillValid: () => {
        throw new Error('boom');
      },
    });
    expect(pushed).toHaveLength(0);
  });

  it('drops alerts when the service is stale or the position is missing or removed mid-check', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    let current = false;
    let positionList: readonly PoPosition[] = [makePosition()];
    let calls = 0;

    forwardPositionAlerts({
      service,
      isCurrent: () => current,
      positions: () =>
        makePositionsService(() => {
          calls += 1;
          return positionList;
        }),
      sessions: { scopes: () => [{ sessionId: 's1', name: 'Mira' }] },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'stale', positionId: 'p1', kind: 'blocked', stillValid: () => true });
    expect(pushed).toHaveLength(0);

    current = true;
    positionList = [];
    emit({ alertId: 'gone', positionId: 'p1', kind: 'blocked', stillValid: () => true });
    expect(pushed).toHaveLength(0);

    // Position is present during checkValid() but gone before the lookup for metadata.
    const pos = makePosition();
    let reads = 0;
    const { service: raceService, emit: emitRace } = makeResultsService();
    forwardPositionAlerts({
      service: raceService,
      isCurrent: () => true,
      positions: () =>
        makePositionsService(() => {
          reads += 1;
          return reads === 1 ? [pos] : [];
        }),
      sessions: { scopes: () => [{ sessionId: 's1', name: 'Mira' }] },
      push: () => (alert) => pushed.push(alert),
    });
    emitRace({ alertId: 'race', positionId: 'p1', kind: 'falling', stillValid: () => true });
    expect(pushed).toHaveLength(0);
    expect(calls).toBe(1);
  });

  it('drops alerts when positions service is undefined', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    forwardPositionAlerts({
      service,
      isCurrent: () => true,
      positions: () => undefined,
      sessions: {},
      push: () => (alert) => pushed.push(alert),
    });
    emit({ alertId: 'a1', positionId: 'p1', kind: 'missed', stillValid: () => true });
    expect(pushed).toHaveLength(0);
  });

  it('stops forwarding and invalidates previously delivered alerts on teardown', () => {
    const onStop = vi.fn();
    const { service, emit } = makeResultsService({ onStop });
    const pushed: OwnerAlertPush[] = [];
    const current = true;

    const stop = forwardPositionAlerts({
      service,
      isCurrent: () => current,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: { scopes: () => [{ sessionId: 's1', name: 'Mira' }] },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'a1', positionId: 'p1', kind: 'missed', stillValid: () => true });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.stillValid?.()).toBe(true);

    stop();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(pushed[0]?.stillValid?.()).toBe(false);

    emit({ alertId: 'a2', positionId: 'p1', kind: 'blocked', stillValid: () => true });
    expect(pushed).toHaveLength(1);
  });

  it('invalidates previously delivered alerts when the service is superseded', () => {
    const { service, emit } = makeResultsService();
    const pushed: OwnerAlertPush[] = [];
    let current = true;

    forwardPositionAlerts({
      service,
      isCurrent: () => current,
      positions: () => makePositionsService(() => [makePosition()]),
      sessions: { scopes: () => [{ sessionId: 's1', name: 'Mira' }] },
      push: () => (alert) => pushed.push(alert),
    });

    emit({ alertId: 'a1', positionId: 'p1', kind: 'missed', stillValid: () => true });
    expect(pushed[0]?.stillValid?.()).toBe(true);

    current = false;
    expect(pushed[0]?.stillValid?.()).toBe(false);
  });
});
