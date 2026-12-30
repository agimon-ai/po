import type { VaultSessionIdentity, VaultSessionProfile } from '@agimon-ai/po-vault';

import type { SessionVaultIdentityOptions } from './type';

/**
 * Builds the identity a session reads the vault as: the environment (id and stable key), the workspace,
 * the applied agent profile and the proven person who started the session. Read fresh on every call so the
 * broker can detect any change during one operation.
 */
export function sessionVaultIdentity(options: SessionVaultIdentityOptions) {
  return async (lifetime: AbortSignal): Promise<VaultSessionIdentity> => {
    const effective = await options.current(lifetime);
    const applied = (options.agentProfile() as VaultSessionProfile | undefined)?.current();
    // po-core sets startedBy only from a verified caller; caller-supplied values are stripped.
    const starter = options.context.startedBy;
    const { workspaceId } = options.context;
    return {
      profile: { id: effective.profile.id, key: effective.profile.key },
      generation: effective.generation,
      ...(workspaceId ? { workspaceId } : {}),
      ...(applied ? { agentProfile: { key: applied.key, verified: applied.verified } } : {}),
      ...(starter?.issuer && starter.subject ? { user: { issuer: starter.issuer, subject: starter.subject } } : {}),
    };
  };
}
