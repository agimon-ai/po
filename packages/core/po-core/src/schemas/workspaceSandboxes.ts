import type { PoInstalledDistribution } from './installedDistribution';
import { defineServiceContract } from './serverScope';

export type { PoInstalledDistribution };

export const PO_WORKSPACE_SANDBOXES_SERVICE = 'po/workspace-sandboxes';

/** A request for the preferred available provider; the host stores the concrete id it resolves to, never this. */
export const PO_DEFAULT_SANDBOX = 'default';

/** Where the host reaches the Po server a sandbox runs for one workspace. Host-side only. */
export interface PoWorkspaceSandboxEndpoint {
  /** A loopback `http://127.0.0.1:<port>` origin; the protocol socket is `/api/ws` on it. */
  readonly origin: string;
  /** The token that server requires on every request but health. */
  readonly token: string;
}

/** Whether a provider can run sandboxes now; `reason` is a plain sentence, such as 'Docker is not running.'. */
export type PoWorkspaceSandboxAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: string };

/** What a provider knows of one workspace's sandbox. The host adds linking, stopping and its own failures. */
export type PoWorkspaceSandboxStatus =
  | { readonly state: 'starting' | 'running' }
  | { readonly state: 'failed'; readonly reason: string };

/** A way to run a workspace away from the host. A workspace record names one by `sandbox`. */
export interface PoWorkspaceSandboxProvider {
  readonly id: string;
  readonly label?: string;
  /** Lower runs first when the person asks for the default sandbox; providers without one come last. */
  readonly priority?: number;
  /**
   * The workspace's running sandbox server, once the provider's start pass has settled; undefined while none runs.
   * Read again before every dial: a restarted sandbox may listen on another port with another token.
   */
  readonly endpoint?: (workspaceId: string) => Promise<PoWorkspaceSandboxEndpoint | undefined>;
  /**
   * Starts the workspace's sandbox, after the host switched the workspace on and handed its saved sessions over.
   * Resolves once it runs; rejects when it cannot start.
   */
  readonly start?: (workspace: { readonly id: string; readonly root: string }) => Promise<void>;
  /** Stops the workspace's sandbox, for switching it off. Resolves at once when none runs. */
  readonly stop?: (workspaceId: string) => Promise<void>;
  /**
   * The real path of the Po home the workspace's sandbox runs with, on host disk, created when missing. A provider
   * that offers it, `start` and `stop` gets the workspace's sessions handed over when it is switched on or off.
   */
  readonly sessionHome?: (workspaceId: string) => Promise<string>;
  /** Whether sandboxes can run now; undefined while the provider still checks. */
  readonly availability?: () => PoWorkspaceSandboxAvailability | undefined;
  /** The workspace's sandbox as the provider sees it; undefined when none was started. */
  readonly status?: (workspaceId: string) => PoWorkspaceSandboxStatus | undefined;
  /** Calls `listener` after `availability` or any `status` changed. Returns the unsubscribe. */
  readonly onStatusChange?: (listener: () => void) => () => void;
  /**
   * Runs once when the person stops the server cleanly, before the global scope unloads. Never on a reload, an
   * idle restart (exit 75) or a crash, so the provider's sandboxes keep running for the next start to adopt.
   */
  readonly onCleanStop?: () => Promise<void>;
}

/**
 * The global registry of sandbox providers. The server binds it before the global scope is served, so a
 * root registers its provider while it loads; the server closes it once the global scope is up, and a
 * registration of a new id after that throws. A provider registered before close may register again when its
 * package reloads. A workspace whose `sandbox` names no registered provider stays unavailable.
 */
export interface PoWorkspaceSandboxes {
  /** Returns a function that removes the provider again. Throws when the id is taken or new after close. */
  register(provider: PoWorkspaceSandboxProvider): () => void;
  get(id: string): PoWorkspaceSandboxProvider | undefined;
  list(): readonly PoWorkspaceSandboxProvider[];
  /** Ends registration of new ids; `onReplaced` hears each provider a reloaded package registers again. */
  close(onReplaced?: (provider: PoWorkspaceSandboxProvider) => void): void;
}

/** Global-scope contract: the server provides it, a root's global plugin registers into it. */
export const PO_WORKSPACE_SANDBOXES_CONTRACT = defineServiceContract<PoWorkspaceSandboxes>()(
  PO_WORKSPACE_SANDBOXES_SERVICE,
  {
    scope: 'host',
    description: 'Register workspace sandbox providers that contain workspace execution.',
  },
);
