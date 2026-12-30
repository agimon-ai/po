import type { Context } from '@agimon-ai/po-contract/context';

import type { PoContextContributionsService } from '../../schemas/contextContributions';
import type { DirectHarnessRuntimeOptions } from '../../types/server/directHarnessRuntime';

/** The lane facts every model call reads. The runtime owns and changes them; dispatch only reads them. */
export interface ModelDispatchState {
  disposed: boolean;
  /** Set when storage failed in a way that makes further writes unsafe. */
  quarantined: boolean;
  /** The latest failure preparing this lane. Dispatch stops until the next preparation. */
  preparationFailure: unknown;
  fastMode: boolean;
  activeNames: ReadonlySet<string>;
  readonly requests: WeakMap<
    object,
    {
      suffixCount: number;
      verify?: () => void;
      contextFallback?: string;
      poUnstablePrompt?: Awaited<ReturnType<PoContextContributionsService['unstablePromptSnapshot']>>;
      poEntryIndex?: readonly { readonly id: string; readonly text: string }[];
      /** Invoked at most once when this request is actually dispatched (onPayload or bridge handoff). */
      onDispatch?: () => void;
    }
  >;
  /** Po's persisted provider identity for the main conversation, unset until the Harness opens. */
  sessionId: string | undefined;
  providerSessionToken?: object;
}

export interface LaneProviderSession {
  readonly state: Pick<ModelDispatchState, 'requests' | 'preparationFailure'> &
    Partial<Pick<ModelDispatchState, 'activeNames' | 'disposed' | 'quarantined'>>;
  readonly observePayload?: DirectHarnessRuntimeOptions['observePayload'];
  readonly requestToken: object | undefined;
  readonly retiring: boolean;
  release(this: void): Promise<void>;
}

export interface ModelDispatchOptions {
  readonly state: Readonly<ModelDispatchState>;
  /** Active attached lanes bypass main-lane guards. Detached identities are retained so they cannot route to the main lane. */
  readonly laneProviderSessions: ReadonlyMap<string, LaneProviderSession | null>;
  readonly guardModelRequest?: DirectHarnessRuntimeOptions['guardModelRequest'];
  readonly bindDispatch?: DirectHarnessRuntimeOptions['bindDispatch'];
  readonly observePayload?: DirectHarnessRuntimeOptions['observePayload'];
  readonly beforePayload?: DirectHarnessRuntimeOptions['beforePayload'];
  /** When set, only prepared generation requests may dispatch. Returns a final check for the wire payload. */
  readonly authorizeRequest?: (method: string, request: unknown) => () => Promise<void>;
  /** Passive health report for each finished stream, as `provider/id`. Never changes the request. */
  readonly onModelOutcome?: (model: string, outcome: { ok: true } | { error: string }) => void;
  readonly context: Context;
}
