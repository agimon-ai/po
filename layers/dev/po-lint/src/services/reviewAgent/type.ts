import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { PoDelegationService } from '@agimon-ai/po-session/delegation';
import type { Deferred } from 'effect';

/** The session's delegation service and the scope its lifecycle events arrive on. */
export interface ReviewAgentBinding {
  scope: Pick<PoServerScopeService, 'on'>;
  service: PoDelegationService;
  /** The team generation is gone and cannot publish further terminal results. */
  withdrawn?: Deferred.Deferred<void>;
}

export interface ReviewAgentRequest {
  prompt: string;
  cwd: string;
  timeoutMs: number;
  model?: string;
  strictModel?: boolean;
  signal?: AbortSignal;
}
