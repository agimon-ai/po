import type { PoWorkspaceReportsTo } from '../exports/hubChannel';

export interface HeadlessWorkspace {
  readonly id: string;
  /** Internal scope whose sessions are presented without workspace chrome. */
  readonly kind?: 'session';
  readonly root: string;
  readonly name?: string;
  readonly instructions?: string;
  readonly available?: boolean;
  /** The sandbox provider id that runs this workspace; absent means it runs on this host. */
  readonly sandbox?: string;
  /**
   * The sandbox's state, live: `starting` while it starts or sessions move in, `running` once the host is linked,
   * `stopping` while it is switched off, `failed` when a start or a switch failed, `unavailable` when its provider
   * cannot run it. On a workspace that runs on this host, `unavailable` means it cannot be switched on now.
   */
  readonly sandboxState?: HeadlessWorkspaceSandboxState;
  /** A plain sentence for `failed` or `unavailable`, such as 'Docker is not running.'. */
  readonly sandboxReason?: string;
  /** The owner-approved repository coordinator this workspace reports to; absent keeps the implicit hierarchy. */
  readonly reportsTo?: PoWorkspaceReportsTo;
}

export type HeadlessWorkspaceSandboxState = 'starting' | 'running' | 'stopping' | 'unavailable' | 'failed';

/** A workspace to admit: an existing folder, or a name alone for a new default folder. */
export interface HeadlessWorkspaceAdmission {
  readonly root?: string;
  readonly name?: string;
  readonly declaration?: string;
  readonly instructions?: string;
}
