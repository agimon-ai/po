import type { PlanInvocation } from '../planEffects';
import type { PlanModes, PlanModesRuntime } from '../planModes/type';

export interface PlanAdminNamespaceOptions {
  readonly invocation?: PlanInvocation;
  readonly sessionId: string;
  readonly service: () => PlanModes;
  readonly runtime: PlanModesRuntime;
  /** Throws once Help is off, the session closed, or this registration was replaced. */
  readonly assertAvailable: () => void;
}
