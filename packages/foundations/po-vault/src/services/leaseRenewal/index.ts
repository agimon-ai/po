import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { type Context, Effect, Schedule } from 'effect';

import { VaultError } from '../../dataTypes/VaultError';

export type RunExit = Context.Service.Shape<typeof PoInvocation>['runExit'];

/** Delay the first renewal and never queue another while its predecessor is pending. */
export async function renewLease(
  runExit: RunExit,
  controller: AbortController,
  interval: number,
  renew: Effect.Effect<void, VaultError>,
): Promise<void> {
  try {
    await runExit(Effect.schedule(renew, Schedule.spaced(interval)), { signal: controller.signal });
  } catch {
    // A rejected runner must not mask a committed write or prevent release.
  } finally {
    // Fence loss, host retirement and unexpected scheduler exits all invalidate the holder.
    controller.abort(new VaultError({ code: 'unavailable' }));
  }
}
