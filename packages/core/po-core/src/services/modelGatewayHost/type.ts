import type { ModelGatewayDefaultModel } from '../../schemas/modelGateway';
import type { ChannelsRef } from '../../schemas/protocolChannelsContract';
import type { HubRef } from '../../schemas/protocolHubContract';
import type { PoModelRuntime } from '../../systems/main/types/headlessSessionHost';
import type { ModelGatewayUpstreamLimit } from '../modelGatewayExecutor/type';

/** What the host's model runtime must answer for a gateway. Its own credentials apply inside these calls. */
export type ModelGatewayHostRuntime = Pick<
  PoModelRuntime,
  | 'getAllModels'
  | 'getAvailable'
  | 'getModel'
  | 'getProviders'
  | 'hasConfiguredAuth'
  | 'isUsingSubscription'
  | 'stream'
  | 'streamSimple'
> & {
  isUsingOAuth?(providerId: string): boolean;
  getError?(): string | undefined;
};

/** Limits one container's gateway enforces on the host. */
export interface ModelGatewayCaps {
  readonly maxResponseBytes?: number;
  readonly maxLifetimeMs?: number;
  readonly iteratorCleanupMs?: number;
  readonly maxRequestBytes: number;
  readonly maxConcurrentStreams: number;
  readonly rateLimit: { readonly calls: number; readonly windowMs: number };
  readonly batchEvents: number;
  readonly pushTimeoutMs: number;
  readonly pushRetries: number;
  readonly catalogPollMs: number;
  /** Unacknowledged events held for one call before the provider stops being read. */
  readonly bufferEvents: number;
  /** Unacknowledged JSON bytes held for one call before the provider stops being read. */
  readonly bufferBytes: number;
  /** First resend delay after a failed push; doubles, jittered, up to `max`. */
  readonly pushBackoffMs: { readonly base: number; readonly max: number };
}

export interface RunModelGatewayOptions {
  /** A held `po.hub` ref on the container: the gateway calls the container's global methods through `invoke`. */
  readonly hub: Pick<HubRef, 'invoke' | 'onStatus' | 'status'>;
  /**
   * A held `po.channels` ref on any live session of the container. The channel is mounted globally, so every
   * session's view names every pending call, including calls made outside a session. The runner takes each
   * request through the container's `take` method before it runs the call.
   */
  readonly channels: Pick<ChannelsRef, 'latest'>;
  readonly modelRuntime: ModelGatewayHostRuntime;
  /**
   * The host's default model (and thinking level, when it has one), read each time the catalogue is built. A
   * container's own settings start empty, so its sessions use this one until they name another.
   */
  readonly defaultModel?: () => ModelGatewayDefaultModel | undefined | Promise<ModelGatewayDefaultModel | undefined>;
  readonly caps?: Partial<ModelGatewayCaps>;
  /** The host process's shared cap on upstream calls; one instance for every container the host lends to. */
  readonly upstreamLimit?: ModelGatewayUpstreamLimit;
  /** Stops the gateway and every call it runs. */
  readonly signal: AbortSignal;
  readonly onNotice?: (message: string) => void;
}

export interface ModelGatewayRunner {
  /** Resolves once the container has this connection attached and the first catalogue. */
  readonly attached: Promise<void>;
  /** Publishes the catalogue now if it changed since the last one sent. */
  refreshCatalog(): Promise<void>;
  /** Gives one call up: the upstream request is aborted and the container's caller gets an error. */
  cancel(streamId: string, reason: string): Promise<void>;
  /** Watches another session's `po.channels` ref, for when the held one's session closes. Calls keep running. */
  useChannels(channels: Pick<ChannelsRef, 'latest'>): void;
  /** Streams running upstream now. */
  running(): readonly string[];
}
