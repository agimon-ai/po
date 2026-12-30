import type { ProfileIntegrationBinding } from '@agimon-ai/po-config/profiles';

import type { ProfileProviderFactory } from '../profileRuntime/type';

export interface ProfileEnvSecretRequest {
  /** Repository the run executes in; its profile catalog is loaded for every request. */
  readonly cwd: string;
  readonly profile: string;
  /** Aliases declared by the step. Each must carry the `env` purpose. */
  readonly names: readonly string[];
  readonly signal?: AbortSignal;
  readonly homeDirectory?: string;
}

/** Host-only. Nothing here is exposed to the model; values go to a child process env only. */
export interface ProfileSecrets {
  /** One factory per provider name. Returns an unregister function. */
  registerProvider(provider: string, factory: ProfileProviderFactory): () => void;
  /** Resolves through a fresh provider connection and disposes it before returning. */
  resolveEnv(request: ProfileEnvSecretRequest): Promise<Record<string, string>>;
}

export interface ProfileSecretsOptions {
  /** Reads nonsecret metadata only, from the profile catalog for `cwd`. */
  readonly readBinding: (
    cwd: string,
    profile: string,
    homeDirectory: string | undefined,
  ) => ProfileIntegrationBinding | undefined | Promise<ProfileIntegrationBinding | undefined>;
}
