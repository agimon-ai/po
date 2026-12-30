import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { PoWakeAlarm } from '../../schemas/wakeAlarm';

export async function withWakeAlarm(
  _scope: Pick<PoServerScopeService, 'follow'>,
  start: (alarm: PoWakeAlarm) => Promise<() => void | Promise<void>>,
  _onError?: (error: unknown) => void,
  now: () => number = Date.now,
): Promise<() => void | Promise<void>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handle: (() => Promise<void>) | undefined;
  const cancel = () => {
    handle = undefined;
    clearTimeout(timer);
  };
  try {
    const stop = await start({
      async arm(at) {
        clearTimeout(timer);
        if (at !== undefined) {
          timer = setTimeout(() => void handle?.(), Math.max(0, Math.min(at - now(), 2_147_483_647)));
          timer.unref();
        }
      },
      onAlarm(handler) {
        handle = handler;
        return cancel;
      },
    });
    return () => {
      cancel();
      return stop();
    };
  } catch (error) {
    cancel();
    throw error;
  }
}
