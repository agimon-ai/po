import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export type TransitionAxis = 'domains' | 'preset' | 'live' | 'profile';

export type TransitionDisposition = 'live' | 'reload' | 'relaunch' | 'sync-required';

export type TransitionExecutionStrategy = 'pi-reload' | 'process-relaunch';

export type TransitionOutcome = 'applied' | 'queued' | 'unchanged' | 'rejected' | 'stale';

export type TransitionSource = 'voice' | 'command' | 'leader' | 'ui' | 'system';

/** Runtime identities captured when a transition enters the serialized queue. */
export interface TransitionGeneration {
  readonly sessionId: string;
  readonly hostGeneration: string;
  readonly configGeneration?: string;
}

export interface TransitionSelectionSnapshot {
  readonly domains: readonly string[];
  readonly preset: string;
  readonly layers: readonly string[];
  readonly profile?: string;
  readonly compositionFingerprint?: string;
  readonly parentActivation?: readonly string[];
  readonly childActivation?: readonly string[];
}

export interface DomainTransitionTarget {
  readonly axis: 'domains';
  readonly domains: readonly string[];
}

export interface PresetTransitionTarget {
  readonly axis: 'preset';
  readonly preset: string;
}

export interface LiveTransitionTarget {
  readonly axis: 'live';
  readonly capability: string;
}

export interface ProfileTransitionTarget {
  readonly axis: 'profile';
  readonly profile: string;
}

export type TransitionTarget =
  | DomainTransitionTarget
  | PresetTransitionTarget
  | LiveTransitionTarget
  | ProfileTransitionTarget;

export interface PoTransitionRequest {
  readonly sessionId: string;
  readonly hostGeneration: string;
  readonly operationId: string;
  readonly source: TransitionSource;
  readonly target: TransitionTarget;
  readonly signal?: AbortSignal;
}

export type TransitionSynchronization =
  | { readonly kind: 'launcher' }
  /**
   * A launcher session whose Pi entry resolves its composition on every load.
   *
   * Pi freezes the CLI extension list at construction, so a session handed a
   * fingerprint-named bundle cannot change composition without a new process.
   * One entry that reads the selection when its factory runs lifts that limit:
   * the list Pi holds never changes, and a reload composes again. Such a
   * session is never `sync-required`, because the entry falls back to the
   * individual extension paths when no aggregate has been built yet.
   */
  | { readonly kind: 'launcher-composed' }
  | {
      readonly kind: 'synchronized';
      readonly resolutionAvailable: boolean;
      readonly availableCompositionFingerprints: readonly string[];
    };

export type TransitionDiagnosticCode =
  | 'transition.live.capability'
  | 'transition.no-change'
  | 'transition.reload.domains'
  | 'transition.reload.preset'
  | 'transition.reload.profile'
  | 'transition.rejected.aborted'
  | 'transition.rejected.duplicate'
  | 'transition.rejected.execution'
  | 'transition.rejected.unavailable'
  | 'transition.relaunch.extension-closure'
  | 'transition.stale.generation'
  | 'transition.stale.config'
  | 'transition.stale.session'
  | 'transition.sync-required.artifact'
  | 'transition.sync-required.resolution';

export interface PoTransitionPlan {
  readonly operationId: string;
  readonly axis: TransitionAxis;
  readonly disposition: TransitionDisposition;
  readonly strategy?: TransitionExecutionStrategy;
  readonly previous: TransitionSelectionSnapshot;
  readonly candidate: TransitionSelectionSnapshot;
  readonly diagnostics: readonly TransitionDiagnosticCode[];
  readonly reloadHandoffRequired: boolean;
  readonly externalRelaunchRequired: boolean;
}

export interface PoTransitionResult extends PoTransitionPlan {
  readonly outcome: TransitionOutcome;
}

export type StructuralTransitionExecution = (
  request: PoTransitionRequest,
  plan: PoTransitionPlan,
) => Promise<TransitionOutcome>;

/** Service name the Po host publishes its transition coordinator under. */
export const PO_TRANSITION_SERVICE = 'po/transition';

/**
 * The session-scoped object that serializes structural transitions.
 *
 * Declared here rather than beside its implementation because the packages that
 * drive the selection axes resolve it from the session and must not depend on
 * the host that builds it. plan() is deliberately synchronous and the result
 * carries live values, so this contract is an in-process handle, not a wire
 * protocol.
 */
export interface PoTransitionCoordinator {
  readonly sessionId: string;
  readonly hostGeneration: string;
  plan(request: PoTransitionRequest): PoTransitionPlan;
  execute(request: PoTransitionRequest, executeStructural?: StructuralTransitionExecution): Promise<PoTransitionResult>;
  dispose(): void;
}

export const PO_TRANSITION_CONTRACT = defineServiceContract<PoTransitionCoordinator>()(PO_TRANSITION_SERVICE, {
  scope: 'session',
  description: 'Plan and execute structural transitions such as model or profile changes in a session.',
});
