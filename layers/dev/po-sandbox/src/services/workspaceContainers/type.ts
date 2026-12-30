import type { PoHostCryptoService, PoHostNetworkService } from '@agimon-ai/po-contract';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { RunningBroker, StartBrokerOptions } from '../brokerHost';
import type { ContainerEngine } from '../containerEngine/type';
import type { ContainerUser, WorkspacePlanWorkspace } from '../workspacePlan/type';

export interface WorkspaceContainersOptions {
  readonly invocation: PoInvocation['Service'];
  readonly engine: ContainerEngine;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** Trusted outer host environment, including an explicit HOME. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The host Po home: holds `sandboxes/`, the seed files and the host-side tokens. Never mounted. */
  readonly poHome: string;
  /** The host's `workspaces.json`, read at hub start, and again once an unavailable provider becomes available, for workspaces whose sandbox is `container`. */
  readonly workspacesFile: string;
  /** The trusted outer CLI release and its catalogue, not environment overrides. */
  readonly distribution?: { readonly version: string; readonly catalogPackages: readonly string[] };
  /** How often an unavailable engine is checked again; 30 s when unset. */
  readonly recheckMs?: number;
  /** Host-owned gate every container boot passes, shared by all workspaces; boots are unbounded when unset. */
  readonly bootGate?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Optional host-side credential broker settings for container launches. */
  readonly credentialBroker?: {
    readonly enabled: boolean;
    /** When true, container launch fails closed if broker mediation cannot start or finds no brokerable credentials. */
    readonly required?: boolean;
    readonly forceLoopback?: boolean;
    readonly startBroker?: (
      options: Omit<StartBrokerOptions, 'timingSafeEqual' | 'platform' | 'createHttpProxyServer'> & {
        readonly timingSafeEqual?: StartBrokerOptions['timingSafeEqual'];
        readonly platform?: StartBrokerOptions['platform'];
        readonly createHttpProxyServer?: StartBrokerOptions['createHttpProxyServer'];
      },
    ) => Promise<RunningBroker | undefined>;
  };
  /** Native constant-time byte comparison injected from HostCrypto for the credential broker. */
  readonly timingSafeEqual?: PoHostCryptoService['timingSafeEqual'];
  /** Host network HTTP proxy server factory injected from HostNetwork for the credential broker. */
  readonly createHttpProxyServer?: PoHostNetworkService['createHttpProxyServer'];
  /** Host operating system platform injected from HostProcess for the credential broker. */
  readonly platform?: string;
  /** The user every container runs as: the host user on Linux, `1000:1000` elsewhere. */
  containerUser(signal?: AbortSignal): Promise<ContainerUser>;
  allocatePort(): Promise<number>;
  createToken(): string;
  setMode(filePath: string, mode: number): Promise<void>;
  onNotice(message: string): void;
}

export type WorkspaceContainersAvailability =
  | { readonly state: 'checking' }
  | { readonly state: 'available' }
  | { readonly state: 'unavailable'; readonly reason: string };

/** A container this hub runs or adopted. The token stays host-side, for the host-dials-container link. */
export interface WorkspaceContainer {
  readonly workspaceId: string;
  readonly containerId: string;
  readonly name: string;
  readonly port: number;
  readonly token: string;
  /** True when a running container from an earlier hub run was taken back instead of started. */
  readonly adopted: boolean;
  /** Provider names mediated by the host credential broker for this container, when active. */
  readonly brokeredProviders?: readonly string[];
}

export type WorkspaceContainerStatus =
  | { readonly state: 'starting' }
  | { readonly state: 'running'; readonly container: WorkspaceContainer }
  | { readonly state: 'failed'; readonly reason: string };

/** The `po/workspace-containers` service: per-workspace container lifecycle on the host's global scope. */
export interface WorkspaceContainersApi {
  /**
   * Settles once the latest pass (at hub start, or a re-check while unavailable) has checked the engine and started or
   * adopted every sandboxed workspace.
   */
  readonly ready: Promise<void>;
  availability(): WorkspaceContainersAvailability;
  status(workspaceId: string): WorkspaceContainerStatus | undefined;
  /** Calls `listener` after the availability or any workspace status changed. Returns the unsubscribe. */
  onChange(listener: () => void): () => void;
  /**
   * Starts (or adopts) the container of a workspace switched on after hub start. Rejects with the reason it could
   * not start.
   */
  start(workspace: WorkspacePlanWorkspace): Promise<void>;
  /** The real path of the workspace's sandbox Po home `P`, created when missing. */
  sessionHome(workspaceId: string): Promise<string>;
  /**
   * Stops the workspace's container, for a clean user stop or switching the sandbox off. An engine that cannot be
   * reached counts as stopped, since no container of ours can run there.
   */
  stop(workspaceId: string): Promise<void>;
  /** Stops every container this hub runs; for a clean user stop only, never for a reload or restart. */
  stopAll(): Promise<void>;
}
