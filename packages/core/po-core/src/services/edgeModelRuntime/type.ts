import type { PoModelTier, PoModelTiers } from '@agimon-ai/po-provider';
import type { CredentialStore, ModelsStore, Provider } from '@earendil-works/pi-ai';

import type { PoCustomProviderDefinition, PoProviderAuth } from '../../schemas/platform';
import type { AuthRuntime, DefaultModelStore, DefaultThinkingStore, DefaultTierStore } from '../../types/server/auth';

export interface ProviderAuthOwnerOptions {
  /** The deployment target's credential store; the only place keys and tokens live. */
  readonly credentials: CredentialStore;
  /** Persisted dynamic catalogs (Radius), so a restart restores them offline. */
  readonly modelsStore: ModelsStore;
  readonly customProviders?: readonly PoCustomProviderDefinition[];
  /** Where the default model persists, as `provider/id`. Without it the owner reports none. */
  readonly defaultModel?: { read(): string | undefined; write(model: string | undefined): void };
  /** Where the default thinking level persists. Without it the owner reports none. */
  readonly defaultThinking?: { read(): string | undefined; write(level: string | undefined): void };
  /**
   * The tier new sessions start on and the tiers it names. Its first available model becomes the snapshot's
   * `defaultModel`, ahead of the stored default model.
   */
  readonly defaultTier?: {
    read(): PoModelTier | undefined;
    write(tier: PoModelTier | undefined): void;
    tiers(): PoModelTiers;
  };
  /** Built-in providers. Default: every pi-ai built-in. */
  readonly providers?: () => readonly Provider[];
  /** A background snapshot recompute failed; the next `snapshot` or `resolveAuth` call rejects with it too. */
  readonly onError?: (error: unknown) => void;
}

/** The one writer of a deployment target's provider credentials. */
export interface ProviderAuthOwner {
  /** What sessions call, through the host's `po/provider-auth` binding. */
  readonly service: PoProviderAuth;
  /** What the providers settings routes drive: login, logout and status. */
  readonly authRuntime: AuthRuntime;
  setCustomProviders(definitions: readonly PoCustomProviderDefinition[]): Promise<void>;
  /** What the `/default-model` route drives; each write produces a new snapshot version. */
  readonly defaultModel: DefaultModelStore;
  /** What the `/default-thinking` route drives; each write produces a new snapshot version. */
  readonly defaultThinking: DefaultThinkingStore;
  /** What the `/default-tier` route drives; each write produces a new snapshot version. */
  readonly defaultTier: DefaultTierStore;
}

export interface OwnerBackedModelRuntimeOptions {
  readonly owner: PoProviderAuth;
  /** Built-in providers. Default: every pi-ai built-in. */
  readonly providers?: () => readonly Provider[];
  /** A background snapshot sync failed; the session keeps its last snapshot and retries on the next version. */
  readonly onError?: (error: unknown) => void;
}
