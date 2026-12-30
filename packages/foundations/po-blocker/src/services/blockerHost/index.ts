import {
  PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
  PO_POSITIONS_CONTRACT,
  PO_TASK_RECOVERY_CONTRACT,
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
  PO_POSITION_BLOCKERS_CONTRACT,
  type PoLegacyBlockerSourceService,
} from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb } from '@agimon-ai/po-db';
import { PO_WAKE_RECOVERY_CONTRACT } from '@agimon-ai/po-wake';

import { PO_BLOCKER_PILOT_CONTRACT } from '../blockerRecovery/type';
import { createBlockerService } from '../blockerService';
import { purgeBlockerSession } from '../blockerStore';
import { startBlockerTelemetry } from '../blockerTelemetry';
import { createPositionBlockers } from '../positionBlockers';
import { createWakeProvider } from '../wakeProvider';
import type { LegacyBinding } from './type';

export function legacyBinding(): LegacyBinding {
  const listeners = new Set<() => void>();
  let current: { source: PoLegacyBlockerSourceService } | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    legacy: () => current?.source,
    onLegacyChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bind(source) {
      const generation = { source };
      const stop = source.onChanged(() => {
        if (generation === current) notify();
      });
      current = generation;
      notify();
      return () => {
        stop();
        if (generation === current) {
          current = undefined;
          notify();
        }
      };
    },
  };
}

export function bindBlockerHost(scope: PoServerScopeService, unavailable: (message: string) => void) {
  return usePoDb(scope, {
    onSessionRemoved: purgeBlockerSession,
    onUnavailable: unavailable,
    async onBind(connection) {
      const operational = createBlockerService({ database: connection });
      const pilot = () => scope.resolve(PO_BLOCKER_PILOT_CONTRACT);
      const recovery = createWakeProvider({
        database: connection,
        now: Date.now,
        enabled: (owner) => pilot()?.enabled(owner) === true,
        runtime: async (owner) => pilot()?.runtime(owner),
        tasks: () => scope.resolve(PO_TASK_RECOVERY_CONTRACT),
        positions: () => scope.resolve(PO_POSITIONS_CONTRACT),
        changed: () => operational.notifyChanged(),
        onChanged: (listener) => operational.onChanged(listener),
      });
      const binding = legacyBinding();
      const positions = createPositionBlockers({
        operational,
        legacy: binding.legacy,
        onLegacyChanged: binding.onLegacyChanged,
      });
      const stop = scope.follow(PO_LEGACY_BLOCKER_SOURCE_CONTRACT, binding.bind);
      try {
        const stopRecovery = await scope.provide(PO_WAKE_RECOVERY_CONTRACT, recovery);
        try {
          const release = await scope.provide(PO_OPERATIONAL_BLOCKERS_CONTRACT, operational);
          try {
            const unpublish = await scope.provide(PO_POSITION_BLOCKERS_CONTRACT, positions);
            const stopTelemetry = startBlockerTelemetry(connection);
            return async () => {
              try {
                await stopTelemetry();
                await unpublish();
              } finally {
                try {
                  await release();
                } finally {
                  try {
                    await stopRecovery();
                  } finally {
                    stop();
                  }
                }
              }
            };
          } catch (error) {
            await release();
            throw error;
          }
        } catch (error) {
          await stopRecovery();
          throw error;
        }
      } catch (error) {
        stop();
        throw error;
      }
    },
  });
}
