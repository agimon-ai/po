import type { Api, Model } from '@earendil-works/pi-ai';

import type { ModelGatewayDefaultModel, ModelGatewayRequest, ModelGatewayWireEvent } from '../../schemas/modelGateway';
import type { ModelGatewayHostRuntime } from '../modelGatewayHost/type';

export interface ModelGatewayExecutorCaps {
  readonly maxRequestBytes: number;
  readonly maxConcurrentStreams: number;
  readonly rateLimit: { readonly calls: number; readonly windowMs: number };
  readonly maxResponseBytes?: number;
  readonly maxLifetimeMs?: number;
  /** How long `iterator.return()` may take after an abort before the upstream permit is quarantined. */
  readonly iteratorCleanupMs?: number;
}

/** One upstream permit, held while a provider call runs. */
export interface ModelGatewayUpstreamPermit {
  release(): void;
}

/** A host-process cap on upstream model calls, shared by every executor that lends the host's models. */
export interface ModelGatewayUpstreamLimit {
  /** A permit, or why none was given: too many waiters, the deadline passed, or `signal` aborted. */
  acquire(signal: AbortSignal): Promise<ModelGatewayUpstreamPermit | { refusal: string }>;
}

export interface ModelGatewayUpstreamLimitOptions {
  readonly permits: number;
  readonly maxWaiters: number;
  readonly acquireTimeoutMs: number;
}

export interface ModelGatewayExecutorOptions {
  readonly modelRuntime: ModelGatewayHostRuntime;
  readonly caps?: Partial<ModelGatewayExecutorCaps>;
  readonly defaultModel?: () => ModelGatewayDefaultModel | undefined | Promise<ModelGatewayDefaultModel | undefined>;
  /** Acquired around each upstream call. Pass the same one to every executor in the process to share the cap. */
  readonly upstreamLimit?: ModelGatewayUpstreamLimit;
  readonly onNotice?: (message: string) => void;
}

export type ModelGatewayAdmission = { refusal: string } | { model: Model<Api>; request: ModelGatewayRequest };

export interface ModelGatewayExecutionOptions {
  readonly signal: AbortSignal;
  /** Awaited before reading the next provider event, allowing transport backpressure. */
  readonly emit: (event: ModelGatewayWireEvent) => void | Promise<void>;
  /** Host-owned options only, applied after the wire allowlist. */
  readonly trustedOptions?: Readonly<Record<string, unknown>>;
  /** Host policy, evaluated before starting a provider call. */
  readonly authorize?: (request: ModelGatewayRequest) => void | Promise<void>;
}
