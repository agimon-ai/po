import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { PO_WAKE_ALARM_CONTRACT, type PoWakeAlarm } from '../../schemas/wakeAlarm';

/**
 * The edge runtime binds its durable alarm as a host contract. `start` runs with each bound alarm; the first
 * start is awaited so its failure reaches the caller, and a later rebind's failure goes to `onError`.
 */
export async function withWakeAlarm(
  scope: Pick<PoServerScopeService, 'follow'>,
  start: (alarm: PoWakeAlarm) => Promise<() => void | Promise<void>>,
  onError: (error: unknown) => void = () => undefined,
  _now?: () => number,
): Promise<() => void | Promise<void>> {
  let first: Promise<unknown> | undefined;
  const stop = scope.follow(PO_WAKE_ALARM_CONTRACT, (alarm) => {
    const started = start(alarm);
    if (first === undefined) first = started;
    else started.catch(onError);
    return () => {
      void started
        .then(
          (cleanup) => cleanup(),
          () => undefined,
        )
        .catch(onError);
    };
  });
  try {
    await first;
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
