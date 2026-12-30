import { awaitDiPreEntry, DiReloadingError } from '@agimon-ai/po-di/lifecycle';
import { Effect, Exit, type Context } from 'effect';

import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoInvocation } from '../schemas/pluginAbi';
import { remoteParent } from '../services/hostTelemetry';
import {
  GENERATION_LEASE_DRAIN_TIMEOUT_MS,
  generationContext,
  type PoGenerationGate,
  untilHandoff,
} from './generationGate';
import { runMountedExit } from './pluginMountPublish';
import { faultExit, reloadingError, retiredExit } from './reloadErrors';

interface MountInvocationInput {
  readonly pluginName: string;
  /** The mounted layer context every program runs in. */
  readonly context: Context.Context<never>;
  readonly gate: PoGenerationGate;
  readonly signal: AbortSignal;
  readonly stageSignal: AbortSignal;
  readonly isClosing: () => boolean;
  /** Disposal joins these before it retires the layer. */
  readonly activeInvocations: Set<Promise<unknown>>;
  readonly pendingPublications: (() => Effect.Effect<void>) | undefined;
}

/** Runs programs in a mounted generation, each holding a lease on its gate. */
export function createMountInvocation(
  input: MountInvocationInput,
): Context.Service.Shape<typeof PoInvocation>['runExit'] {
  const { pluginName, context, gate, activeInvocations } = input;
  return async (program, options) => {
    if (options?.signal?.aborted || input.isClosing() || input.stageSignal.aborted) return Exit.interrupt();
    // An invocation can outlive its sender (for example an approval outcome drain).
    // Admit it independently while the sender is live, retaining cancellation, not its borrows.
    const caller = generationContext.current();
    const sender = caller?.kind === 'request' && caller.scope.active ? caller.scope : undefined;
    const signals = [input.signal, input.stageSignal];
    if (options?.signal) signals.push(options.signal);
    if (sender) signals.push(options?.detached ? untilHandoff(sender) : sender.signal);
    const signal = AbortSignal.any(signals);
    try {
      if (options?.detached && options.awaitPublication && input.pendingPublications) {
        // Wait outside the request gate: a reload must be able to finish draining the old generation.
        const waiting = AbortSignal.any([signal, gate.backgroundSignal]);
        const admitted = await runPoBoundaryPromise(
          Effect.exit(
            awaitDiPreEntry(input.pendingPublications(), {
              timeoutMs: GENERATION_LEASE_DRAIN_TIMEOUT_MS,
              signal: waiting,
            }),
          ),
        );
        if (Exit.isFailure(admitted) || admitted.value._tag !== 'ready' || waiting.aborted) return Exit.interrupt();
      }
      // Accepted background callbacks can inherit a released request from a timer. Take a
      // fresh lease on this generation without reviving that request or borrowing its providers.
      const independent = sender !== undefined || (options?.detached && caller?.kind === 'request');
      return await generationContext.run(independent ? undefined : caller, () =>
        gate.invoke(
          async (invocation) => {
            const parent = remoteParent(options?.parent);
            const pending = runMountedExit(
              parent === undefined ? program : Effect.withParentSpan(program, parent),
              context,
              invocation,
            );
            activeInvocations.add(pending);
            const exit = await pending.finally(() => activeInvocations.delete(pending));
            const retired = retiredExit(exit, pluginName, gate.signal.aborted && options?.signal?.aborted !== true);
            return faultExit(retired, pluginName, gate);
          },
          { signal },
        ),
      );
    } catch (error) {
      if (error instanceof DiReloadingError) return Exit.die(reloadingError(pluginName));
      if (signal.aborted) return Exit.interrupt();
      throw error;
    }
  };
}
