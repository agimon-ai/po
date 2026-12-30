import type { VaultSessionProfile } from '@agimon-ai/po-vault';

export interface SessionVaultIdentityOptions {
  /** The session's effective environment selection. */
  current(signal: AbortSignal): Promise<{ profile: { id: string; key: string }; generation: number }>;
  /** The applied agent profile service, when po-profile has published it. */
  agentProfile(): VaultSessionProfile | undefined;
  context: {
    readonly workspaceId?: string;
    readonly startedBy?: { readonly issuer: string; readonly subject: string };
  };
}
