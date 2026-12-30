export type AuthMethodType = 'api_key' | 'oauth';

export interface ProviderAuthMethod {
  type: AuthMethodType;
  /** What the provider calls this method: "Anthropic API key", "Anthropic (Claude Pro/Max)". */
  label: string;
}

export interface ProviderAuthSummary {
  id: string;
  name: string;
  /** Login methods the provider offers; ambient-only providers list none. */
  methods: ProviderAuthMethod[];
  /**
   * Present once the provider has working auth: how, and where the credential
   * comes from ("stored", or the environment variable that holds the key).
   */
  authenticated?: { type: AuthMethodType; source?: string };
  /** Set for Po's own shared sign-in, which serves Po features rather than chat models. */
  kind?: 'po-feature';
  /** Request history guides reauthorization, not an assertion of granted permissions. */
  poFeatures?: {
    readonly status: 'ready' | 'missing_scope' | 'signed_out';
    readonly requests?: readonly {
      readonly capability: string;
      readonly scopes: readonly string[];
      readonly pluginIds: readonly string[];
    }[];
  };
}

export interface LoginSelectOption {
  id: string;
  label: string;
  description?: string;
}

/** pi-ai's AuthPrompt, restated. `signal` cancels this one question, not the flow. */
export type LoginPrompt = { signal?: AbortSignal } & (
  | { type: 'text'; message: string; placeholder?: string }
  | { type: 'secret'; message: string; placeholder?: string }
  | { type: 'select'; message: string; options: readonly LoginSelectOption[] }
  | { type: 'manual_code'; message: string; placeholder?: string }
);

/** The question the page answers: a prompt with an id and without its signal. */
export interface LoginPromptView {
  id: string;
  type: LoginPrompt['type'];
  message: string;
  placeholder?: string;
  /** Present for select prompts. */
  options?: LoginSelectOption[];
}

/** pi-ai's AuthEvent, restated. */
export type LoginEvent =
  | { type: 'info'; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: 'auth_url'; url: string; instructions?: string }
  | {
      type: 'device_code';
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: 'progress'; message: string };

export type LoginFlowStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface LoginFlowSnapshot {
  id: string;
  providerId: string;
  providerName: string;
  type: AuthMethodType;
  status: LoginFlowStatus;
  events: LoginEvent[];
  /** The question the flow is waiting on, while there is one. */
  prompt?: LoginPromptView;
  /**
   * The login was started from the tunnel. The page uses this to explain that
   * the provider's redirect lands on a loopback address this browser cannot
   * reach, so the code has to be pasted back.
   */
  remote?: boolean;
  /** HTTP-only hosts request periodic reads; omitted when the hub pushes provider revisions. */
  pollIntervalMs?: number;
  /** Why the flow failed, once it has. */
  error?: string;
}

/** pi-ai's AuthInteraction: what a provider's login needs from its host. */
export interface LoginInteraction {
  signal: AbortSignal;
  prompt(prompt: LoginPrompt): Promise<string>;
  notify(event: LoginEvent): void;
}

export interface AuthRuntimeProvider {
  readonly id: string;
  readonly name: string;
  readonly auth: {
    /** Absent `login` means ambient-only (env vars, AWS profiles): nothing to sign in to. */
    apiKey?: { name: string; login?: unknown };
    oauth?: { name: string; loginLabel?: string };
  };
}

/**
 * The slice of Pi's ModelRuntime the hub relies on, so a test can stand in a
 * fake and the adapter never types against the whole agent.
 */
export interface AuthRuntime {
  getProviders(): readonly AuthRuntimeProvider[];
  getProviderAuthStatus(providerId: string): { configured: boolean; source?: string; label?: string };
  /** Models the runtime already knows about, without touching the network. */
  getAvailableSnapshot(): readonly { provider: string; id: string; input?: readonly ('text' | 'image')[] }[];
  hasConfiguredAuth(providerId: string): boolean;
  isUsingOAuth(providerId: string): boolean;
  /** Re-reads models.json and every provider's auth state without touching the network. */
  refresh(options: { allowNetwork: boolean }): Promise<unknown>;
  login(providerId: string, type: AuthMethodType, interaction: LoginInteraction): Promise<unknown>;
  logout(providerId: string, options?: { signal?: AbortSignal }): Promise<void>;
}

/** The model new sessions start on when they ask for none, as `provider/id`; undefined clears the local override. */
export interface DefaultModelStore {
  read(): Promise<string | undefined>;
  write(model: string | undefined): Promise<void>;
}

/** The models the person pinned to the top of the picker, as ordered `provider/id` refs. */
export interface PinnedModelsStore {
  read(): Promise<readonly string[]>;
  write(models: readonly string[]): Promise<void>;
}

/** The host's background model tiers, replaced as a whole. */
export interface ModelTiersStore {
  read(): Promise<import('@agimon-ai/po-provider').PoModelTiers>;
  write(tiers: import('@agimon-ai/po-provider').PoModelTiers): Promise<void>;
}

/** The tier new sessions start on, ahead of the default model; undefined clears it. */
export interface DefaultTierStore {
  read(): Promise<import('@agimon-ai/po-provider').PoModelTier | undefined>;
  write(tier: import('@agimon-ai/po-provider').PoModelTier | undefined): Promise<void>;
}

/** The thinking level new sessions start at when they ask for none; undefined leaves it to the model. */
export interface DefaultThinkingStore {
  read(): Promise<string | undefined>;
  write(level: string | undefined): Promise<void>;
}
