import { defineServiceContract } from './serverScope';

export const PO_SANDBOX_IDENTITY_SERVICE = 'po/sandbox-identity';

/**
 * Whether this server runs inside a Po sandbox. The composition root binds it before the global scope is
 * served, from its own launch flags; a host server binds none, so an absent identity means not contained.
 */
export interface PoSandboxIdentity {
  readonly contained: boolean;
  /** The host workspace this contained server runs, when the host named one. */
  readonly workspaceId?: string;
}

/** Global-scope contract: the server provides it, every scope below reads it. */
export const PO_SANDBOX_IDENTITY_CONTRACT = defineServiceContract<PoSandboxIdentity>()(PO_SANDBOX_IDENTITY_SERVICE, {
  scope: 'host',
  description: 'Tell whether this server runs inside a Po sandbox.',
});
