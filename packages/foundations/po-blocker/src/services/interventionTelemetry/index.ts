import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, Logger } from 'effect';

/** Shared with po-task, whose aggregation counts interventions per verified outcome. */
const AUTONOMY_EVENT = 'po_task.autonomy';

/**
 * Counts a person's committed decisions through the host logger. Emits only a kind and a hashed key, never text,
 * names or raw ids. Best effort: telemetry must not change a decision that is already saved.
 */
export function interventionRecorder(invocation: Pick<typeof PoInvocation.Service, 'runExit'>) {
  return (kind: 'clarify' | 'unblock', key: string): void => {
    void invocation.runExit(
      Effect.logInfo(AUTONOMY_EVENT).pipe(
        Effect.annotateLogs({
          'autonomy.kind': kind,
          'autonomy.id': sha256(JSON.stringify([kind, key])),
          'autonomy.status': 'complete',
        }),
        Effect.updateService(
          Logger.CurrentLoggers,
          (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
        ),
        Effect.ignoreCause,
      ),
    );
  };
}
