/** Where a resolved secret may be delivered. Never inferred from the alias name. */
export type ProfileSecretPurpose = 'browser' | 'proxy' | 'env' | 'input';

/** Browser modes a profile binding may pin. */
export type ProfileBrowserMode = 'playwright' | 'extension' | 'stealth';

/** Nonsecret references to fields of existing provider credentials. */
export interface ProfileSecretReference {
  readonly credentialId: string;
  readonly field: string;
  /** Explicit delivery purposes; defaults to `['browser']` when omitted. */
  readonly purposes: readonly ProfileSecretPurpose[];
  /** Exact HTTP(S) origins permitted to receive this field through a browser. Empty without the browser purpose. */
  readonly allowedOrigins: readonly string[];
  /** Exact native app identifiers, keyed by surface. Requires the input purpose. */
  readonly allowedTargets?: Readonly<Record<string, readonly string[]>>;
}

/** A profile alias may read only this explicitly configured vault entry or own string field. */
export interface ProfileVaultSecretReference {
  readonly vault: { readonly namespace: string; readonly key: string; readonly field?: string };
  readonly purposes: readonly ProfileSecretPurpose[];
  readonly allowedOrigins: readonly string[];
  readonly allowedTargets?: Readonly<Record<string, readonly string[]>>;
}

/** Fingerprint pinned for every launch of the bound profile. */
export interface ProfileBrowserFingerprint {
  readonly platform?: 'windows' | 'macos';
  /** Fixed CloakBrowser fingerprint seed, 10000 to 99999. */
  readonly seed?: number;
  /** Launch only with CloakBrowser; never fall back to an unprotected browser. Requires playwright mode. */
  readonly required?: boolean;
}

export interface ProfileBrowserBinding {
  /** Persistent browser profile name, never a caller-supplied filesystem path. */
  readonly profileName: string;
  readonly allowedOrigins: readonly string[];
  readonly mode?: ProfileBrowserMode;
  /** Alias of a `proxy`-purpose secret resolved host-side at launch. */
  readonly proxySecret?: string;
  /** Derive timezone and locale from the proxy exit IP. Explicit `timezone` and `locale` win. */
  readonly geoip?: boolean;
  /** Default for CloakBrowser's human-like input behavior. A launch may override it. */
  readonly humanize?: boolean;
  /** IANA timezone, for example `America/Chicago`. */
  readonly timezone?: string;
  /** BCP 47 locale, for example `en-US`. */
  readonly locale?: string;
  readonly fingerprint?: ProfileBrowserFingerprint;
}

/** Metadata only. Authentication and resolved secret values belong to the session provider. */
export interface ProfileIntegrationBinding {
  readonly provider: string;
  readonly organizationId: string;
  readonly mailboxId: string;
  readonly credentialRef: string;
  readonly secrets: Readonly<Record<string, ProfileSecretReference>>;
  /** Requested host resources, never authority by themselves. */
  readonly browserResources?: readonly string[];
  readonly browser?: ProfileBrowserBinding;
}
