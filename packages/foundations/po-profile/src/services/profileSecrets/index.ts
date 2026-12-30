// @scaffold-generated
import type { ProfileIntegrationBinding } from '@agimon-ai/po-config/profiles';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PROFILE_SECRETS_SERVICE } from '../../constants/profileSecrets';
import type { ProfileProviderFactory, ProfileSecretResolver } from '../profileRuntime/type';
import type { ProfileEnvSecretRequest, ProfileSecrets, ProfileSecretsOptions } from './type';

/** Every failure is generic so callers never learn which alias, field or provider response failed. */
const UNAVAILABLE = 'Profile secrets are unavailable';

class HostProfileSecrets implements ProfileSecrets {
  private readonly providers = new Map<string, ProfileProviderFactory>();
  private generation = 0;

  constructor(private readonly options: ProfileSecretsOptions) {}

  registerProvider(provider: string, factory: ProfileProviderFactory): () => void {
    if (this.providers.has(provider)) throw new Error('Profile secrets provider is already registered');
    this.providers.set(provider, factory);
    return () => {
      if (this.providers.get(provider) === factory) this.providers.delete(provider);
    };
  }

  async resolveEnv(request: ProfileEnvSecretRequest): Promise<Record<string, string>> {
    if (request.names.length === 0) return {};
    if (new Set(request.names).size !== request.names.length) throw new Error(UNAVAILABLE);
    let binding: ProfileIntegrationBinding | undefined;
    try {
      request.signal?.throwIfAborted();
      binding = await this.options.readBinding(request.cwd, request.profile, request.homeDirectory);
      request.signal?.throwIfAborted();
    } catch {
      throw new Error(UNAVAILABLE);
    }
    const factory = binding && this.providers.get(binding.provider);
    if (!binding || !factory) throw new Error(UNAVAILABLE);
    const references = request.names.map((name) => {
      const reference = Object.hasOwn(binding.secrets, name) ? binding.secrets[name] : undefined;
      if (!reference?.purposes.includes('env')) throw new Error(UNAVAILABLE);
      return [name, reference] as const;
    });

    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    let connection: ProfileSecretResolver | undefined;
    try {
      connection = await factory(binding, { profileName: request.profile, generation: ++this.generation, signal });
      const values: Record<string, string> = {};
      for (const [name, reference] of references) {
        const value = await connection.resolveSecret(reference, signal);
        if (signal.aborted || typeof value !== 'string' || value.length === 0) throw new Error(UNAVAILABLE);
        values[name] = value;
      }
      return values;
    } catch {
      throw new Error(UNAVAILABLE);
    } finally {
      controller.abort();
      try {
        await connection?.dispose();
      } catch {
        // Disposal failures are not secret-bearing, but the resolved values are still discarded.
        // oxlint-disable-next-line no-unsafe-finally
        throw new Error(UNAVAILABLE);
      }
    }
  }
}

export function createProfileSecrets(options: ProfileSecretsOptions): ProfileSecrets {
  return new HostProfileSecrets(options);
}

/** Host-side env secret resolution for workflow run steps. Never registered as a model tool. */
export const PROFILE_SECRETS_CONTRACT = defineServiceContract<ProfileSecrets>()(PROFILE_SECRETS_SERVICE, {
  scope: 'host',
  description: 'Resolves profile env secrets for workflow run steps through registered providers.',
});
