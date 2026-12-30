import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';

import type { HarnessOptions } from '../../composition/types/harness';

export interface ServeOptions {
  /** Start global services without creating an initial session. */
  noSession?: boolean;
  /** File holding the external protocol token, so it never appears in a process listing. */
  tokenFile: string;
  /** Po harness arguments for the direct launch session, as `po` accepts them. */
  launchArgs: string[];
  /** Port for the client-neutral HTTP and WebSocket protocol. */
  webPort: number;
  /** Session name shown in the cockpit rail. */
  sessionName: string;
  /** Session id to mint, or undefined to let the server generate one. */
  sessionId?: string;
  /**
   * Runs as the server inside a workspace sandbox: binds `po/sandbox-identity`, serves no public route, and
   * starts no remote access or native push.
   */
  contained?: boolean;
  /** Loads only the fixed host packages for this launch. Never saved, so the next launch without it is normal. */
  safeMode?: boolean;
  /** The host workspace a contained server runs. Only valid with `contained`. */
  workspaceId?: string;
  /** Listen address. Loopback when unset; any other address needs `contained`. */
  host?: string;
  /** Minimum log level override from `--log-level`. */
  logLevel?: PoLogLevel;
}

export interface NativeAutomationRuntime {
  readonly hub: HeadlessHub;
  readonly sessionHost: (sessionId: string) => HeadlessSessionHost | undefined;
  readonly openSession: (request: PoHubSessionCreateRequest) => Promise<{ sessionId: string; cwd: string }>;
  readonly closeSession: (sessionId: string) => Promise<void>;
  readonly signal: AbortSignal;
}

export interface ServerRuntimeEnvironment {
  meshRollout?: import('@agimon-ai/po-mesh').MeshRollout;
  childParent?: import('./executionChild').ChildParentResolver | import('./childMirror').NodeChildPolicy;
  executionSource?: import('@agimon-ai/po-network').ExecutionSource;
  nodeConsultPolicy?: Omit<import('./nodeConsultProvider').NodeConsultPolicy, 'storage'>;
  attentionPush?: import('./nativePush').AttentionPushGate;
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  /** Inherited parent IPC channel (Electron Desktop or Mode 1 broker), injected by the CLI composition root. */
  parentIpc?: Parameters<typeof import('./electronBinding').createElectronBinding>[0] &
    Parameters<typeof import('./computerUseBinding').createComputerUseBinding>[0] &
    Parameters<typeof import('./orgPluginLibraryBinding').createOrgPluginLibraryBinding>[0];
  signal: AbortSignal;
  notice: (message: string) => void;
  /**
   * Receives the extension check once the server is up: it recomputes the package URLs of
   * the global scope and every admitted workspace and remounts only scopes whose URLs
   * changed. The upm add and remove integration calls it after changing packages.
   */
  onExtensionCheck?: (check: () => Promise<void>) => void;
  /** Runs one noninteractive native session after the canonical server lifecycle is ready. */
  automation?: (runtime: NativeAutomationRuntime) => Promise<number>;
  resolveHarnessOptions: (input: {
    args: readonly string[];
    cwd?: string;
    environment?: Record<string, string | undefined>;
  }) => Promise<HarnessOptions>;
}
