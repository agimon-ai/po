import { Data } from 'effect';

/**
 * Typed failures for the Effect plugin runtime. They live in an Effect's error channel, so a
 * plugin that asks for a capability must handle denial and unavailability or fail to compile.
 */

/** A policy refused the capability. */
export class PolicyDeniedError extends Data.TaggedError('PolicyDeniedError')<{
  readonly serviceId: string;
  readonly pluginId: string;
  readonly reason: string;
}> {}

/** The service is not bound at any visible level, or its lease was revoked. */
export class ServiceUnavailableError extends Data.TaggedError('ServiceUnavailableError')<{
  readonly serviceId: string;
  readonly reason: string;
}> {}

/** The grant needs a person's decision; `approvalId` names the durable request. */
export class ApprovalPendingError extends Data.TaggedError('ApprovalPendingError')<{
  readonly serviceId: string;
  readonly pluginId: string;
  readonly approvalId: string;
}> {}

/** A plugin bound or read a service above the level its folder allows. */
export class ScopeViolationError extends Data.TaggedError('ScopeViolationError')<{
  readonly serviceId: string;
  readonly allowed: string;
  readonly actual: string;
}> {}

/** A plugin failed to build; the previous generation, if any, stays live. */
export type PluginMountPhase = 'preflight' | 'layer' | 'surfaces' | 'provide' | 'register' | 'cleanup' | 'restore';

export class PluginMountError extends Data.TaggedError('PluginMountError')<{
  readonly pluginId: string;
  readonly scope?: string;
  readonly phase?: PluginMountPhase;
  readonly cause: unknown;
}> {
  override get message(): string {
    if (this.cause instanceof AggregateError) {
      return `${this.cause.message}: ${this.cause.errors
        .map((error) => (error instanceof Error ? error.message : String(error)))
        .join('; ')}`;
    }
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** Plugins inject each other in a cycle; `path` lists the cycle in mount order. */
export class PluginCycleError extends Data.TaggedError('PluginCycleError')<{
  readonly path: readonly string[];
}> {}

/** A generation's finalizers did not finish within the drain bound and were abandoned. */
export class PluginShutdownTimeoutError extends Data.TaggedError('PluginShutdownTimeoutError')<{
  readonly pluginId: string;
  readonly timeoutMs: number;
}> {}

/**
 * The generation serving a call retired before the call finished. The caller saw the swap gap; a later attempt
 * reaches the next generation. Crosses the protocol boundary as `RELOADING`.
 */
export class PluginRetiredError extends Data.TaggedError('PluginRetiredError')<{
  readonly pluginId: string;
  readonly generation: number;
}> {}

/**
 * A plugin generation died while serving one call (a defect, a thrown error or a failed daemon). Only that caller
 * sees it; the host keeps running. Crosses the protocol boundary as `unavailable`.
 */
export class PluginGenerationFaultError extends Data.TaggedError('PluginGenerationFaultError')<{
  readonly pluginId: string;
  readonly generation: number;
  readonly cause: unknown;
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export type PoCapabilityError = PolicyDeniedError | ServiceUnavailableError | ApprovalPendingError;
