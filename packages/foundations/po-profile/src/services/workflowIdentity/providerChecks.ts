import {
  PROFILE_PROVIDER_CHECK_CONTRACT,
  PROFILE_PROVIDER_CHECK_SERVICE,
  type ProfileProviderCheckBinding,
  type ProfileProviderChecker,
  type ProfileProviderCheckResult,
  type ProfileProviderChecksService,
} from '@agimon-ai/po-core/profileIdentity';

function sanitizeBinding(binding: ProfileProviderCheckBinding): ProfileProviderCheckBinding {
  const provider = binding.provider.trim();
  const organizationId = binding.organizationId.trim();
  const mailboxId = binding.mailboxId.trim();
  const credentialRef = binding.credentialRef.trim();
  if (!provider || !organizationId || !mailboxId || !credentialRef) {
    throw new Error(
      'Profile provider check binding requires non-empty provider, organizationId, mailboxId and credentialRef.',
    );
  }
  const secretNames =
    binding.secretNames === undefined ? undefined : Object.freeze([...new Set(binding.secretNames)].sort());
  return Object.freeze({
    provider,
    organizationId,
    mailboxId,
    credentialRef,
    ...(secretNames === undefined ? {} : { secretNames }),
  });
}

function validateCheckResult(provider: string, result: unknown): ProfileProviderCheckResult {
  if (result === null || typeof result !== 'object') {
    throw new Error(`Profile provider "${provider}" returned an invalid readiness check result.`);
  }
  const record = result as Record<string, unknown>;
  if (record.ready === true) {
    if (typeof record.digest !== 'string' || record.digest.trim().length === 0) {
      throw new Error(`Profile provider "${provider}" returned a ready result without a non-empty digest.`);
    }
    // Strip any extra properties so a misbehaving plugin can never smuggle secret fields.
    return Object.freeze({ ready: true, digest: record.digest.trim() });
  }
  if (record.ready === false) {
    if (
      typeof record.code !== 'string' ||
      record.code.trim().length === 0 ||
      typeof record.reason !== 'string' ||
      record.reason.trim().length === 0 ||
      typeof record.transient !== 'boolean'
    ) {
      throw new Error(`Profile provider "${provider}" returned a malformed failure readiness check result.`);
    }
    return Object.freeze({
      ready: false,
      code: record.code.trim(),
      reason: record.reason.trim(),
      transient: record.transient,
    });
  }
  throw new Error(`Profile provider "${provider}" returned an invalid readiness check result.`);
}

class HostProfileProviderChecks implements ProfileProviderChecksService {
  private readonly checkers = new Map<string, ProfileProviderChecker>();

  register(provider: string, checker: ProfileProviderChecker): () => void {
    const key = provider.trim();
    if (!key) throw new Error('Profile provider check registration requires a non-empty provider name.');
    if (this.checkers.has(key)) {
      throw new Error(`Profile provider checker for "${key}" is already registered.`);
    }
    this.checkers.set(key, checker);
    return () => {
      if (this.checkers.get(key) === checker) this.checkers.delete(key);
    };
  }

  get(provider: string): ProfileProviderChecker | undefined {
    return this.checkers.get(provider.trim());
  }

  async check(
    binding: ProfileProviderCheckBinding,
    signal: AbortSignal,
  ): Promise<ProfileProviderCheckResult | undefined> {
    signal.throwIfAborted();
    const sanitized = sanitizeBinding(binding);
    const checker = this.checkers.get(sanitized.provider);
    if (checker === undefined) return undefined;
    const raw = await checker.check(sanitized, signal);
    signal.throwIfAborted();
    return validateCheckResult(sanitized.provider, raw);
  }
}

/** Creates the host-scoped registry for PROFILE_PROVIDER_CHECK_CONTRACT. */
export function createProfileProviderChecks(): ProfileProviderChecksService {
  return new HostProfileProviderChecks();
}

export { PROFILE_PROVIDER_CHECK_CONTRACT, PROFILE_PROVIDER_CHECK_SERVICE };
