import { Effect, Exit, Scope, Semaphore } from 'effect';

import type {
  PoTransitionCoordinator,
  PoTransitionPlan,
  PoTransitionRequest,
  PoTransitionResult,
  StructuralTransitionExecution,
  TransitionDiagnosticCode,
  TransitionGeneration,
  TransitionOutcome,
} from '../../schemas/transition';
import { classifyTransition, type TransitionClassifierContext } from '../transitionClassifier';

const LIVE_AXIS = 'live';
const STALE_SESSION_DIAGNOSTIC: TransitionDiagnosticCode = 'transition.stale.session';
const STALE_GENERATION_DIAGNOSTIC: TransitionDiagnosticCode = 'transition.stale.generation';
const ABORTED_DIAGNOSTIC: TransitionDiagnosticCode = 'transition.rejected.aborted';
const EXECUTION_DIAGNOSTIC: TransitionDiagnosticCode = 'transition.rejected.execution';
const NO_CHANGE_DIAGNOSTIC: TransitionDiagnosticCode = 'transition.no-change';
/**
 * Replay bound: structural operation IDs are remembered to reject duplicates, oldest evicted first. A replay older
 * than this many structural requests in one coordinator is not detected. Close forgets every ID.
 */
const MAX_REPLAY_IDS = 1024;

export interface TransitionCoordinatorOptions {
  readonly sessionId: string;
  readonly hostGeneration?: string;
  readonly classifierContext: () => TransitionClassifierContext;
  /** Captures identities that must remain stable while a transition is queued. */
  readonly generation?: () => TransitionGeneration;
  readonly acceptGenerationChange?: (
    before: TransitionGeneration,
    after: TransitionGeneration,
    plan: PoTransitionPlan,
  ) => boolean;
  readonly executeStructural?: (request: PoTransitionRequest, plan: PoTransitionPlan) => Promise<TransitionOutcome>;
}

function result(
  plan: PoTransitionPlan,
  outcome: TransitionOutcome,
  diagnostic?: TransitionDiagnosticCode,
): PoTransitionResult {
  return {
    ...plan,
    outcome,
    diagnostics: diagnostic ? [...plan.diagnostics, diagnostic] : plan.diagnostics,
  };
}

function defaultGeneration(sessionId: string, hostGeneration: string): TransitionGeneration {
  return { sessionId, hostGeneration };
}

function generationDiagnostic(
  expected: TransitionGeneration,
  current: TransitionGeneration,
): TransitionDiagnosticCode | undefined {
  if (expected.sessionId !== current.sessionId) return STALE_SESSION_DIAGNOSTIC;
  if (expected.hostGeneration !== current.hostGeneration) return STALE_GENERATION_DIAGNOSTIC;
  if (expected.configGeneration !== current.configGeneration) return 'transition.stale.config';
  return undefined;
}

export function createPoTransitionCoordinator(options: TransitionCoordinatorOptions): PoTransitionCoordinator {
  const hostGeneration = options.hostGeneration ?? `po-transition:${crypto.randomUUID()}`;
  const readGeneration = options.generation ?? (() => defaultGeneration(options.sessionId, hostGeneration));
  const operationIds = new Set<string>();
  let committedSelection: PoTransitionPlan['candidate'] | undefined;
  const structural = Semaphore.makeUnsafe(1);
  const lifetime = new AbortController();
  let disposed = false;

  const plan = (request: PoTransitionRequest): PoTransitionPlan => {
    const context = options.classifierContext();
    const current = {
      ...(committedSelection ?? context.current),
    };
    return classifyTransition(request, { ...context, current });
  };

  const requestDiagnostic = (request: PoTransitionRequest): TransitionDiagnosticCode | undefined => {
    if (request.sessionId !== options.sessionId) return STALE_SESSION_DIAGNOSTIC;
    if (request.hostGeneration !== hostGeneration) return STALE_GENERATION_DIAGNOSTIC;
    if (disposed || request.signal?.aborted) return ABORTED_DIAGNOSTIC;
    if (request.target.axis !== LIVE_AXIS && operationIds.has(request.operationId)) {
      return 'transition.rejected.duplicate';
    }
    return undefined;
  };

  const executeLive = async (
    request: PoTransitionRequest,
    transitionPlan: PoTransitionPlan,
    execution: StructuralTransitionExecution | undefined,
    expectedGeneration: TransitionGeneration,
  ): Promise<PoTransitionResult> => {
    if (request.target.axis !== LIVE_AXIS) {
      return result(transitionPlan, 'rejected', EXECUTION_DIAGNOSTIC);
    }
    if (!execution) return result(transitionPlan, 'rejected', 'transition.rejected.unavailable');
    const before = generationDiagnostic(expectedGeneration, readGeneration());
    if (before) return result(transitionPlan, 'stale', before);
    try {
      const outcome = await execution(request, transitionPlan);
      if (disposed) return result(transitionPlan, 'rejected', ABORTED_DIAGNOSTIC);
      const currentGeneration = readGeneration();
      const after = generationDiagnostic(expectedGeneration, currentGeneration);
      if (after && !options.acceptGenerationChange?.(expectedGeneration, currentGeneration, transitionPlan)) {
        return result(transitionPlan, 'stale', after);
      }
      return result(transitionPlan, outcome);
    } catch {
      return result(transitionPlan, 'rejected', EXECUTION_DIAGNOSTIC);
    }
  };

  const executeStructural = async (
    request: PoTransitionRequest,
    transitionPlan: PoTransitionPlan,
    execution: StructuralTransitionExecution | undefined,
    expectedGeneration: TransitionGeneration,
  ): Promise<PoTransitionResult> => {
    if (disposed || request.signal?.aborted) {
      return result(transitionPlan, 'rejected', ABORTED_DIAGNOSTIC);
    }
    const stale = generationDiagnostic(expectedGeneration, readGeneration());
    if (stale) return result(transitionPlan, 'stale', stale);
    if (transitionPlan.disposition === 'sync-required') {
      return result(transitionPlan, 'rejected');
    }
    const selectedExecution = execution ?? options.executeStructural;
    if (!selectedExecution) {
      const outcome = transitionPlan.disposition === 'live' ? 'applied' : 'queued';
      if (outcome === 'applied') committedSelection = transitionPlan.candidate;
      return result(transitionPlan, outcome);
    }
    const outcome = await selectedExecution(request, transitionPlan);
    // A transition that completes after close must not publish into the closed coordinator.
    if (disposed) return result(transitionPlan, 'rejected', ABORTED_DIAGNOSTIC);
    const currentGeneration = readGeneration();
    const after = generationDiagnostic(expectedGeneration, currentGeneration);
    if (after && !options.acceptGenerationChange?.(expectedGeneration, currentGeneration, transitionPlan)) {
      return result(transitionPlan, 'stale', after);
    }
    if (outcome === 'applied') committedSelection = transitionPlan.candidate;
    return result(transitionPlan, outcome);
  };

  return {
    sessionId: options.sessionId,
    hostGeneration,
    plan,
    async execute(request, execution) {
      const admission = requestDiagnostic(request);
      if (admission) {
        const outcome = admission.startsWith('transition.rejected.') ? 'rejected' : 'stale';
        return result(plan(request), outcome, admission);
      }
      const expectedGeneration = readGeneration();
      if (expectedGeneration.sessionId !== options.sessionId) {
        return result(plan(request), 'stale', STALE_SESSION_DIAGNOSTIC);
      }
      if (expectedGeneration.hostGeneration !== hostGeneration) {
        return result(plan(request), 'stale', STALE_GENERATION_DIAGNOSTIC);
      }
      if (request.target.axis !== LIVE_AXIS) {
        operationIds.add(request.operationId);
        if (operationIds.size > MAX_REPLAY_IDS) operationIds.delete(operationIds.values().next().value!);
      }

      if (request.target.axis === LIVE_AXIS) {
        const transitionPlan = plan(request);
        if (transitionPlan.diagnostics.includes(NO_CHANGE_DIAGNOSTIC)) return result(transitionPlan, 'unchanged');
        return executeLive(request, transitionPlan, execution, expectedGeneration);
      }

      const signal = request.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal;
      const scope = Scope.makeUnsafe();
      try {
        try {
          await Effect.runPromise(Scope.provide(structural.takeScoped(1), scope), { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
          return result(plan(request), 'rejected', ABORTED_DIAGNOSTIC);
        }
        const transitionPlan = plan(request);
        if (signal.aborted) return result(transitionPlan, 'rejected', ABORTED_DIAGNOSTIC);
        const stale = generationDiagnostic(expectedGeneration, readGeneration());
        if (stale) return result(transitionPlan, 'stale', stale);
        if (transitionPlan.diagnostics.includes(NO_CHANGE_DIAGNOSTIC)) return result(transitionPlan, 'unchanged');
        // Do not release a running writer until its underlying operation settles.
        return await executeStructural(request, transitionPlan, execution, expectedGeneration);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      committedSelection = undefined;
      operationIds.clear();
      lifetime.abort();
    },
  };
}
