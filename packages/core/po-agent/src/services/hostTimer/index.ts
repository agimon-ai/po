import { Context, Layer } from 'effect';

import type { Wake } from '../harness/types';
import { nativeTimer } from '../session/timers';
import type { SetTimer } from '../session/types';

/**
 * The host's timers (`HarnessOptions.setTimer`). Background timers, which only evict idle contexts and documents, must
 * never keep the host alive: unreferenced on Node, declined on Cloudflare Workers, where eviction runs lazily instead.
 */
export class HostTimer extends Context.Service<HostTimer, { readonly setTimer: SetTimer }>()('po-agent/HostTimer') {}

/** Where the Harness says when it next needs a process (`HarnessOptions.onWake`), such as a Durable Object alarm. */
export class AgentWake extends Context.Service<AgentWake, { readonly onWake: (wake: Wake) => void }>()(
  'po-agent/AgentWake',
) {}

/** `setTimeout` with unreferenced background timers, so an idle Node process exits after its last commit. */
export const DefaultHostTimerLive = Layer.succeed(HostTimer, { setTimer: nativeTimer });
