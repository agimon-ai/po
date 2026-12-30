/**
 * Lifecycle tuning, read through Context.Reference so hosts override defaults with one Layer
 * (for example `CoreLingerMs` is 5 seconds on Cloudflare Durable Objects).
 */
import { Context } from 'effect';

/** How long a released core lingers before disposal. Node default; Durable Objects override to 5_000. */
export const CoreLingerMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/CoreLingerMs', {
  defaultValue: () => 30_000,
});
/** Quiet window that coalesces rapid settings switch requests. */
export const SwitchQuietMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/SwitchQuietMs', {
  defaultValue: () => 150,
});
/** Upper bound on how long a switch keeps collecting deltas before it starts. */
export const SwitchCollectCapMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/SwitchCollectCapMs', {
  defaultValue: () => 1_500,
});
/** Host-wide concurrent compactions. */
export const CompactionConcurrencyLimit = Context.Reference<number>(
  '@agimon-ai/po-core/lifecycle/CompactionConcurrencyLimit',
  { defaultValue: () => 4 },
);
/** Grace for a provider bridge to acknowledge cancel before a hard abort. */
export const BridgeCancelTimeoutMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/BridgeCancelTimeoutMs', {
  defaultValue: () => 2_000,
});
/** Grace between SIGTERM and SIGKILL for a bridge subprocess, and for closing a provider session. */
export const BridgeCloseTimeoutMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/BridgeCloseTimeoutMs', {
  defaultValue: () => 1_000,
});
/** Upper bound on draining an unhealthy shared provider worker. */
export const PoolDrainCapMs = Context.Reference<number>('@agimon-ai/po-core/lifecycle/PoolDrainCapMs', {
  defaultValue: () => 10_000,
});
/** Maximum live Antigravity workers per host. */
export const AntigravityPoolCapacity = Context.Reference<number>(
  '@agimon-ai/po-core/lifecycle/AntigravityPoolCapacity',
  { defaultValue: () => 16 },
);
