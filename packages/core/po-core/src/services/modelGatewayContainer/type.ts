import type { ModelGatewayCatalog } from '../../schemas/modelGateway';
import type { PoPiExtensionSupport } from '../../schemas/piExtensionSupport';
import type { HeadlessHub } from '../../server/headlessHub';
import type {
  HeadlessModelDependencies,
  HeadlessSessionHostOptions,
  PoModelRuntime,
} from '../../systems/main/types/headlessSessionHost';

export interface ModelGatewayContainerOptions {
  /** The contained server's hub: the gateway mounts its channel and methods on the global mount. */
  readonly hub: Pick<HeadlessHub, 'registerChannel' | 'pluginRegistry'>;
  /** How long `ready` waits for the host's first catalogue. */
  readonly catalogTimeoutMs?: number;
}

/** The container side of the model gateway: the model runtime its sessions use, fed by the host. */
export interface ModelGatewayContainer {
  /** Answers catalogue reads from the host's snapshot and sends every model call to the host. */
  readonly modelRuntime: PoModelRuntime;
  readonly catalog: ModelGatewayCatalog | undefined;
  /** Whether a host connection is attached; a call made without one fails at once. */
  readonly attached: boolean;
  /** Streams waiting for, or being answered by, the host. */
  pending(): readonly string[];
  /** Resolves once the first catalogue arrived; rejects with a setup error after the timeout. */
  ready(): Promise<void>;
  /** `HeadlessSessionHostOptions.modelDependencies` for a contained server: waits for `ready`, then uses the stand-in. */
  modelDependencies(
    options: HeadlessSessionHostOptions,
    piExtensionSupport?: PoPiExtensionSupport,
  ): Promise<HeadlessModelDependencies>;
  /** Unmounts the channel and methods and fails every call in flight. */
  dispose(): void;
}
