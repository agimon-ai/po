import type { ProfileSettings } from '@agimon-ai/po-config/profiles';
import type { IntelligenceCollectContext, IntelligenceContributorDefinition } from '@agimon-ai/po-core/intelligence';

import type { ProfileRuntimeSnapshot } from '../profileRuntime/type';
import type { TenantProfiles } from '../profileTenancy/type';

export type ProfileDirectionScope = 'personal' | 'org-seat';

export type VerifiedProfileTenancy =
  | {
      readonly scope: 'personal';
      /** Verified profile name matching the applied snapshot. */
      readonly profileName: string;
      /** Optional verified principal identity bound to this personal profile. */
      readonly principalIssuer?: string;
      readonly principalSubject?: string;
    }
  | {
      readonly scope: 'org-seat';
      /** Verified profile name matching the applied snapshot. */
      readonly profileName: string;
      /** Verified organization profile id returned by profileTenancy.pinOrg. */
      readonly orgProfileId: string;
      /** Verified organization identifier from the caller context, when present. */
      readonly org?: string;
      /** Verified pinned revision version returned by profileTenancy.pinOrg. */
      readonly version: number;
      /** Verified workspace id bound to the pin. */
      readonly workspaceId: string;
      /** Verified session id bound to the pin. */
      readonly sessionId: string;
      /** Optional verified seat id bound to this org-seat direction. */
      readonly seatId?: string;
      /** Verified routines projected via profileTenancy (pinOrg / projectPersona). */
      readonly routines?: ProfileSettings['routines'];
      /** Verified reporting objectives projected via profileTenancy (pinOrg / projectPersona). */
      readonly objectives?: ProfileSettings['objectives'];
    };

export interface ProfileSessionStarterLike {
  readonly issuer: string;
  readonly subject: string;
  readonly org?: string;
}

export interface ProfileSessionAppliedOwnerLike {
  readonly name: string;
  readonly origin: 'personal' | 'plugin' | 'repository';
}

export interface ProfileSessionTenancyVerifierOptions {
  readonly readTenancy: () => Pick<TenantProfiles, 'pinOrg' | 'readMember'> | undefined;
  readonly readStarter: () => ProfileSessionStarterLike | undefined;
  /** Returns the currently applied profile owner ONLY when already proven (e.g. via isProvenOwnerIdentity). */
  readonly readAppliedOwner: () => ProfileSessionAppliedOwnerLike | undefined;
  readonly readWorkspaceId: () => string | undefined;
  readonly readSessionId: () => string | undefined;
  readonly signal: AbortSignal;
}

export type ProfileTenancyVerifier = (
  snapshot: ProfileRuntimeSnapshot,
  context: IntelligenceCollectContext,
) => Promise<VerifiedProfileTenancy | undefined> | VerifiedProfileTenancy | undefined;

export interface ProfileIntelligenceContributorOptions {
  /** Returns the currently applied profile snapshot, or undefined when loading, invalidated, or disposed. */
  readonly readApplied: () => ProfileRuntimeSnapshot | undefined;
  /**
   * Verifies applied profile tenancy before emitting any direction or guidance.
   * Must return undefined when tenancy is absent, unverified, or mismatched.
   * When omitted, the contributor fails closed and emits no directions or guidance.
   */
  readonly verifyTenancy?: ProfileTenancyVerifier;
  /** Optional TTL in milliseconds for emitted items (defaults to 5 minutes). */
  readonly ttlMs?: number;
}

export type ProfileIntelligenceContributor = IntelligenceContributorDefinition<
  readonly ['direction', 'guidance', 'suppression']
>;
