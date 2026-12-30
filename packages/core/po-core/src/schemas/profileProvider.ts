import { defineServiceContract } from './serverScope';

/** Canonical key for the host-scoped profile integration provider readiness check registry. */
export const PROFILE_PROVIDER_CHECK_SERVICE = 'po/profile-provider-checks';

/** Non-secret integration metadata passed to a provider readiness checker. Never carries secret values. */
export interface ProfileProviderCheckBinding {
  readonly provider: string;
  readonly organizationId: string;
  readonly mailboxId: string;
  readonly credentialRef: string;
  readonly secretNames?: readonly string[];
}

/** Result returned by a registered provider readiness checker. Never carries secret values. */
export type ProfileProviderCheckResult =
  | { readonly ready: true; readonly digest: string }
  | {
      readonly ready: false;
      readonly code: string;
      readonly reason: string;
      readonly transient: boolean;
    };

/** Readiness checker registered by an integration provider plugin. */
export interface ProfileProviderChecker {
  check(binding: ProfileProviderCheckBinding, signal: AbortSignal): Promise<ProfileProviderCheckResult>;
}

/** Host-scoped registry of profile integration provider readiness checkers keyed by provider name. */
export interface ProfileProviderChecksService {
  /** Registers one readiness checker per provider name. Returns an idempotent unregister function. */
  register(provider: string, checker: ProfileProviderChecker): () => void;
  /** Returns the registered checker for a provider name, or undefined when unregistered. */
  get(provider: string): ProfileProviderChecker | undefined;
  /** Runs the registered checker for binding.provider, or returns undefined when unregistered. */
  check(binding: ProfileProviderCheckBinding, signal: AbortSignal): Promise<ProfileProviderCheckResult | undefined>;
}

export const PROFILE_PROVIDER_CHECK_CONTRACT = defineServiceContract<ProfileProviderChecksService>()(
  PROFILE_PROVIDER_CHECK_SERVICE,
  {
    scope: 'host',
    description: 'Host-scoped registry of profile integration provider readiness checkers.',
  },
);
