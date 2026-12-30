import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { ModeCatalogService } from '@agimon-ai/po-mode/mode';
import type { Context } from 'effect';

export interface ModeNamespaceOptions {
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  readonly sessionId: string;
  readonly catalog: Pick<ModeCatalogService, 'list' | 'subscribe' | 'invoke'>;
  /** How long a replay waits for the mode owner to register after a restart. Defaults to 3 seconds. */
  readonly registrationWaitMs?: number;
}

/** One mode as `modes.list` reports it. */
export interface ModeOffer {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly active: boolean;
  /** True when the agent may ask the person to turn this mode on now. */
  readonly approvable: boolean;
  readonly activationSummary?: string;
  readonly unavailableReason?: string;
}

/** What a person approves: the mode, its durable descriptor digest, the action and the agent's reason. */
export interface ModeEnableInput {
  readonly id: string;
  readonly reason: string;
  readonly arguments?: Readonly<Record<string, string | number | boolean>>;
  readonly source?: string;
  readonly label?: string;
  readonly actionId?: string;
  readonly descriptorDigest?: string;
}

export interface ModeEnableResult {
  readonly id: string;
  readonly active: boolean;
  /** Set when the switch is still being applied; activation follows on its own. */
  readonly switchId?: string;
  readonly message?: string;
}
