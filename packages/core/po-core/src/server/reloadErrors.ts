/**
 * Translates plugin generation lifecycle failures into Po protocol errors at the po-core boundary, so
 * po-transport never needs to know about plugin generations and clients see a typed code instead of the
 * generic failure text.
 *
 * DESIGN PATTERNS:
 * - Retirement (the generation serving a call was swapped out) becomes `RELOADING`: a later attempt reaches the
 *   next generation, so idempotent callers may retry once.
 * - A generation fault or a missing service becomes `unavailable`: only that caller sees it.
 *
 * AVOID:
 * - Exposing a plugin's private error text: only the plugin id crosses the boundary.
 */

import { isReloading, PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import { Cause, Exit } from 'effect';

import { PluginGenerationFaultError, PluginRetiredError, ServiceUnavailableError } from '../dataTypes/effectErrors';
import type { PoGenerationGate } from './generationGate';

/** The protocol error a caller sees when `pluginId`'s generation retired before its call finished. */
export function reloadingError(pluginId: string, retired = false): PoProtocolError {
  return new PoProtocolError({
    code: RELOADING,
    message: `The plugin '${pluginId}' is reloading. Try again.`,
    reason: retired ? 'plugin-retired' : undefined,
  });
}

/** The protocol error for a typed generation lifecycle failure, or undefined for any other error. */
export function protocolErrorOf(error: unknown): PoProtocolError | undefined {
  if (error instanceof PoProtocolError) return error;
  if (error instanceof PluginRetiredError) return reloadingError(error.pluginId, true);
  if (error instanceof PluginGenerationFaultError)
    return new PoProtocolError({
      code: 'unavailable',
      message: `The plugin '${error.pluginId}' failed while serving this call.`,
    });
  if (error instanceof ServiceUnavailableError)
    return new PoProtocolError({ code: 'unavailable', message: `The service '${error.serviceId}' is unavailable.` });
  return undefined;
}

/**
 * An interrupt-only exit caused by retirement becomes a typed `RELOADING` defect, so the caller can tell a swap
 * gap from its own cancellation. Every other exit is returned unchanged.
 */
export function retiredExit<A, E>(exit: Exit.Exit<A, E>, pluginId: string, retired: boolean): Exit.Exit<A, E> {
  if (!retired || Exit.isSuccess(exit) || !Cause.hasInterruptsOnly(exit.cause)) return exit;
  return Exit.die(reloadingError(pluginId, true));
}

/**
 * Records how one invocation ended on the generation's gate and keeps a defect with its caller: a \`Cause.Die\`
 * becomes a typed \`PluginGenerationFaultError\` (wire \`unavailable\`), never escaping to the host. Typed failures and
 * interrupts are returned unchanged.
 */
export function faultExit<A, E>(
  exit: Exit.Exit<A, E>,
  pluginId: string,
  gate: Pick<PoGenerationGate, 'fault'>,
): Exit.Exit<A, E> {
  if (Exit.isSuccess(exit)) {
    gate.fault(undefined, 'success');
    return exit;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) return exit;
  const squashed = Cause.squash(exit.cause);
  // A swap gap is not the generation's fault.
  if (isReloading(squashed)) return exit;
  if (!Cause.hasDies(exit.cause)) {
    gate.fault(exit.cause, 'failure');
    return exit;
  }
  gate.fault(exit.cause, 'defect');
  const fault = new PluginGenerationFaultError({ pluginId, generation: 0, cause: squashed });
  return Exit.die(fault);
}
