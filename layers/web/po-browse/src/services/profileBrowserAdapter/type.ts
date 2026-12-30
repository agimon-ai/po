import type { SensitiveInputPolicy } from '@agimon-ai/po-browse-tool';

/** The browser part of a profile binding, as po-config's `ProfileBrowserBinding` declares it. */
export interface ProfileBrowserView {
  readonly profileName: string;
  readonly allowedOrigins: readonly string[];
  readonly mode?: 'playwright' | 'extension' | 'stealth';
  readonly proxySecret?: string;
  readonly geoip?: boolean;
  readonly humanize?: boolean;
  readonly timezone?: string;
  readonly locale?: string;
  readonly fingerprint?: {
    readonly platform?: 'windows' | 'macos';
    readonly seed?: number;
    readonly required?: boolean;
  };
}

/** The part of po-profile's selection snapshot the browser reads. */
export interface ProfileSelectionView {
  readonly profileName?: string;
  readonly browser?: ProfileBrowserView;
  readonly browserSignal?: AbortSignal;
  readonly integration?: { readonly browser?: ProfileBrowserView };
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<
    Record<
      string,
      {
        readonly purposes: readonly string[];
        readonly allowedOrigins: readonly string[];
      }
    >
  >;
  readonly credentialOrigins?: readonly string[];
  readonly generation: number;
  readonly signal: AbortSignal;
}

/**
 * Structural view of the session's `po/profile-runtime` service. po-browse resolves it through
 * Effect at call time and never imports po-profile.
 */
export interface ProfileRuntimeView {
  ensureEnriched?(options: { readonly reason: 'browser-launch'; readonly signal: AbortSignal }): Promise<void>;
  readBrowserResources?(): Readonly<Record<string, { readonly mode: 'extension'; readonly profileName: string }>>;
  readSelection(): ProfileSelectionView;
  resolveSecret(
    name: string,
    request: { readonly origin: string; readonly signal?: AbortSignal; readonly operationSignal?: AbortSignal },
  ): Promise<string>;
  resolveProxySecret(signal?: AbortSignal): Promise<string>;
}

/** Active environment binding captured for fencing live pages and delayed operations. */
export interface EnvironmentBindingView {
  readonly environmentId: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  current(): boolean;
}

/** One session's view of its bound browser profile. */
export interface ProfileBrowser {
  /** True once a secret was typed: raw page access and value-reading tools stay refused until `released()`. */
  readonly locked: boolean;
  /** Authorized shared launch names only, never catalog entries. */
  resources?(): string[];
  /** Pin one invocation to its selection, including changes during approval. */
  selection?(): {
    readonly signal?: AbortSignal;
    readonly environmentId?: string;
    readonly environmentGeneration?: number;
    current(): boolean;
  };
  /** True when the session's pages were opened under an earlier profile or environment selection. */
  readonly stale: boolean;
  /** Marks the session's pages as belonging to the current profile selection. */
  opened(): void;
  /** Clears the lock once the session owns no pages, so the page holding the typed secret is gone. */
  released(): void;
  /** A policy for one tool call, or undefined when no profile runtime is available. */
  policy(signal: AbortSignal, operationSignal?: AbortSignal): SensitiveInputPolicy | undefined;
  /** `browser.launch` input with the binding's profile, mode, proxy and identity applied; conflicts are refused. */
  launchInput(input: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  /** Replaces every secret resolved in this session, raw and in its common encodings. */
  redact(text: string): string;
}
