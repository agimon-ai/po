import type {
  ProfileBrowserBinding,
  ProfileBrowserFingerprint,
  ProfileBrowserMode,
  ProfileIntegrationBinding,
  ProfileSecretPurpose,
  ProfileSecretReference,
  ProfileVaultSecretReference,
} from './type';

const BINDING_KEYS = new Set([
  'provider',
  'organizationId',
  'mailboxId',
  'credentialRef',
  'secrets',
  'browser',
  'browserResources',
]);
const SECRET_KEYS = new Set(['credentialId', 'field', 'purposes', 'allowedOrigins', 'allowedTargets']);
const VAULT_SECRET_KEYS = new Set(['vault', 'purposes', 'allowedOrigins', 'allowedTargets']);
const BROWSER_KEYS = new Set([
  'profileName',
  'allowedOrigins',
  'mode',
  'proxySecret',
  'geoip',
  'humanize',
  'timezone',
  'locale',
  'fingerprint',
]);
const FINGERPRINT_KEYS = new Set(['platform', 'seed', 'required']);
const PURPOSES: ReadonlySet<string> = new Set<ProfileSecretPurpose>(['browser', 'proxy', 'env', 'input']);
const BROWSER_MODES: ReadonlySet<string> = new Set<ProfileBrowserMode>(['playwright', 'extension', 'stealth']);
const ALIAS_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const FIELD_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_.-]{0,63}|profileSecret:[A-Z][A-Z0-9_]{0,63})$/;
const BROWSER_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Browser-level defaults only. Every alias still requires its own exact recipient origins. */
export const PROFILE_SOCIAL_BROWSER_ORIGINS = Object.freeze([
  'https://x.com',
  'https://www.x.com',
  'https://twitter.com',
  'https://www.twitter.com',
  'https://reddit.com',
  'https://www.reddit.com',
  'https://linkedin.com',
  'https://www.linkedin.com',
  'https://facebook.com',
  'https://www.facebook.com',
  'https://instagram.com',
  'https://www.instagram.com',
  'https://tiktok.com',
  'https://www.tiktok.com',
  'https://youtube.com',
  'https://www.youtube.com',
  'https://accounts.google.com',
]);
function record(value: unknown, location: string, keys?: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${location} must be a mapping`);
  }
  if (keys && Object.keys(value).some((key) => !keys.has(key))) {
    // Never echo an unknown key or value, either of which might contain a misplaced secret.
    throw new Error(`${location} contains unsupported metadata`);
  }
  return value as Record<string, unknown>;
}

function reference(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /\s/.test(value)) {
    throw new Error(`${location} must be a non-empty reference without whitespace`);
  }
  return value;
}

function origins(value: unknown, location: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${location} must contain exact HTTP(S) origins`);
  const result = value.map((entry: unknown) => {
    if (typeof entry !== 'string') throw new Error(`${location} must contain exact HTTP(S) origins`);
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`${location} must contain exact HTTP(S) origins`);
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.origin !== entry ||
      url.username ||
      url.password
    ) {
      throw new Error(`${location} must contain exact HTTP(S) origins`);
    }
    return entry;
  });
  return Object.freeze([...new Set(result)]);
}

function purposes(value: unknown, location: string): readonly ProfileSecretPurpose[] {
  if (value === undefined) return Object.freeze(['browser'] as const);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry: unknown) => typeof entry !== 'string' || !PURPOSES.has(entry)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error(`${location} must list distinct purposes: browser, proxy, env or input`);
  }
  return Object.freeze([...(value as ProfileSecretPurpose[])]);
}

function timezone(value: unknown, location: string): string {
  try {
    if (typeof value === 'string' && value.length <= 64) {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return value;
    }
  } catch {}
  throw new Error(`${location} must be an IANA timezone`);
}

function locale(value: unknown, location: string): string {
  try {
    if (typeof value === 'string' && value.length <= 35 && Intl.getCanonicalLocales(value).length === 1) return value;
  } catch {}
  throw new Error(`${location} must be a BCP 47 locale`);
}

function fingerprint(value: unknown, location: string): ProfileBrowserFingerprint {
  const entry = record(value, location, FINGERPRINT_KEYS);
  if (entry.platform !== undefined && entry.platform !== 'windows' && entry.platform !== 'macos') {
    throw new Error(`${location}.platform must be windows or macos`);
  }
  if (
    entry.seed !== undefined &&
    (typeof entry.seed !== 'number' || !Number.isInteger(entry.seed) || entry.seed < 10000 || entry.seed > 99999)
  ) {
    throw new Error(`${location}.seed must be an integer from 10000 to 99999`);
  }
  if (entry.required !== undefined && typeof entry.required !== 'boolean') {
    throw new Error(`${location}.required must be a boolean`);
  }
  return Object.freeze({
    ...(entry.platform === undefined ? {} : { platform: entry.platform as 'windows' | 'macos' }),
    ...(entry.seed === undefined ? {} : { seed: entry.seed }),
    ...(entry.required === undefined ? {} : { required: entry.required }),
  });
}

const RESOURCE_NAME = /^[a-z][a-z0-9-]{0,53}$/;
const RESOURCE_KEYS = new Set(['mode', 'profiles']);

function resourceName(value: unknown): string {
  if (typeof value !== 'string' || !RESOURCE_NAME.test(value) || value === 'constructor') {
    throw new Error('Invalid browser resource name');
  }
  return value;
}

function distinctList(value: unknown, parse: (item: unknown) => string): readonly string[] {
  if (!Array.isArray(value)) throw new Error('Expected a browser resource list');
  const names = value.map(parse);
  if (new Set(names).size !== names.length) throw new Error('Duplicate browser resource or grant');
  return Object.freeze(names);
}

export function parseBrowserGrants(value: unknown): ReadonlyMap<string, readonly string[]> {
  const grants = new Map<string, readonly string[]>();
  for (const [name, item] of Object.entries(record(value, 'profiles.browserResources'))) {
    const entry = record(item, 'Browser resource', RESOURCE_KEYS);
    if (entry.mode !== 'extension') throw new Error('Browser resources require extension mode');
    grants.set(
      resourceName(name),
      distinctList(entry.profiles, (profile) => reference(profile, 'Browser grant')),
    );
  }
  return grants;
}

export function parseProfileBrowserBinding(value: unknown, location = 'Profile browser'): ProfileBrowserBinding {
  const entry = record(value, location, BROWSER_KEYS);
  if (
    typeof entry.profileName !== 'string' ||
    !BROWSER_PROFILE_PATTERN.test(entry.profileName) ||
    /^po-shared-/i.test(entry.profileName)
  ) {
    throw new Error(`${location}.profileName must be a safe browser profile name`);
  }
  if (entry.mode !== undefined && (typeof entry.mode !== 'string' || !BROWSER_MODES.has(entry.mode))) {
    throw new Error(`${location}.mode must be playwright, extension or stealth`);
  }
  if (
    entry.proxySecret !== undefined &&
    (typeof entry.proxySecret !== 'string' || !ALIAS_PATTERN.test(entry.proxySecret))
  ) {
    throw new Error(`${location}.proxySecret must be an uppercase alias name`);
  }
  if (entry.geoip !== undefined && typeof entry.geoip !== 'boolean') {
    throw new Error(`${location}.geoip must be a boolean`);
  }
  if (entry.humanize !== undefined && typeof entry.humanize !== 'boolean') {
    throw new Error(`${location}.humanize must be a boolean`);
  }
  const pinned =
    entry.fingerprint === undefined ? undefined : fingerprint(entry.fingerprint, `${location}.fingerprint`);
  if (pinned?.required && entry.mode !== undefined && entry.mode !== 'playwright') {
    throw new Error(`${location}.fingerprint.required needs playwright mode`);
  }
  return Object.freeze({
    profileName: entry.profileName,
    allowedOrigins: Object.freeze([
      ...new Set([...origins(entry.allowedOrigins, `${location}.allowedOrigins`), ...PROFILE_SOCIAL_BROWSER_ORIGINS]),
    ]),
    ...(entry.mode === undefined ? {} : { mode: entry.mode as ProfileBrowserMode }),
    ...(entry.proxySecret === undefined ? {} : { proxySecret: entry.proxySecret }),
    ...(entry.geoip === undefined ? {} : { geoip: entry.geoip }),
    ...(entry.humanize === undefined ? {} : { humanize: entry.humanize }),
    ...(entry.timezone === undefined ? {} : { timezone: timezone(entry.timezone, `${location}.timezone`) }),
    ...(entry.locale === undefined ? {} : { locale: locale(entry.locale, `${location}.locale`) }),
    ...(pinned === undefined ? {} : { fingerprint: pinned }),
  });
}

function targets(
  value: unknown,
  forInput: boolean,
  location: string,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) {
    if (forInput) throw new Error(`${location} requires explicit input targets`);
    return undefined;
  }
  if (!forInput) throw new Error(`${location} requires the input purpose`);
  const entries = record(value, location);
  if (Object.keys(entries).length === 0) throw new Error(`${location} requires explicit input targets`);
  const result: Record<string, readonly string[]> = Object.create(null);
  for (const [surface, list] of Object.entries(entries)) {
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(surface) ||
      ['browser', 'env', 'proxy', 'constructor', 'prototype'].includes(surface) ||
      !Array.isArray(list) ||
      list.length === 0 ||
      list.some((entry: unknown) => typeof entry !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(entry))
    ) {
      throw new Error(`${location} must map surfaces to exact application identifiers`);
    }
    result[surface] = Object.freeze([...new Set(list as string[])]);
  }
  return Object.freeze(result);
}

function delivery(secret: Record<string, unknown>, location: string) {
  const secretPurposes = purposes(secret.purposes, `${location}.purposes`);
  const forBrowser = secretPurposes.includes('browser');
  const emptyOrigins = Array.isArray(secret.allowedOrigins) && secret.allowedOrigins.length === 0;
  if (!forBrowser && secret.allowedOrigins !== undefined && !emptyOrigins) {
    throw new Error(`${location}.allowedOrigins requires the browser purpose`);
  }
  const allowedTargets = targets(secret.allowedTargets, secretPurposes.includes('input'), `${location}.allowedTargets`);
  return {
    purposes: secretPurposes,
    allowedOrigins: forBrowser
      ? origins(secret.allowedOrigins, `${location}.allowedOrigins`)
      : Object.freeze([] as string[]),
    ...(allowedTargets === undefined ? {} : { allowedTargets }),
  };
}

/** Explicit vault aliases only. Templates never name a namespace or key themselves. */
export function parseProfileVaultSecrets(
  value: unknown,
  location = 'Profile secrets',
): Readonly<Record<string, ProfileVaultSecretReference>> {
  const result: Record<string, ProfileVaultSecretReference> = Object.create(null);
  for (const [alias, valueEntry] of Object.entries(record(value, location))) {
    if (!ALIAS_PATTERN.test(alias)) throw new Error(`${location} requires uppercase alias names`);
    const secret = record(valueEntry, location, VAULT_SECRET_KEYS);
    const vault = record(secret.vault, `${location}.vault`, new Set(['namespace', 'key', 'field']));
    if (
      typeof vault.namespace !== 'string' ||
      !/^[a-z][a-z0-9.-]{0,63}$/.test(vault.namespace) ||
      typeof vault.key !== 'string' ||
      vault.key.length < 1 ||
      vault.key.length > 512 ||
      /\p{Cc}/u.test(vault.key)
    ) {
      throw new Error(`${location}.vault requires a valid namespace and key`);
    }
    const field = vault.field === undefined ? undefined : reference(vault.field, `${location}.vault.field`);
    if (
      field !== undefined &&
      (['__proto__', 'prototype', 'constructor'].includes(field) || !FIELD_PATTERN.test(field))
    ) {
      throw new Error(`${location}.vault.field must be an own string field name`);
    }
    const scope = delivery(secret, location);
    if (scope.purposes.some((purpose) => purpose !== 'browser' && purpose !== 'input')) {
      throw new Error(`${location} vault aliases support browser and input purposes only`);
    }
    result[alias] = Object.freeze({
      vault: Object.freeze({
        namespace: vault.namespace,
        key: vault.key,
        ...(field === undefined ? {} : { field }),
      }),
      ...scope,
    });
  }
  return Object.freeze(result);
}

/** Validates and deeply freezes a detached metadata snapshot. No provider SDK or secret is loaded. */
export function parseProfileBinding(value: unknown, location = 'Profile integration'): ProfileIntegrationBinding {
  const entry = record(value, location, BINDING_KEYS);
  const sourceSecrets = record(entry.secrets, `${location}.secrets`);
  const secrets: Record<string, ProfileSecretReference> = {};
  for (const [alias, value] of Object.entries(sourceSecrets)) {
    if (!ALIAS_PATTERN.test(alias)) throw new Error(`${location}.secrets requires uppercase alias names`);
    const secret = record(value, `${location}.secrets.${alias}`, SECRET_KEYS);
    if (typeof secret.field !== 'string' || !FIELD_PATTERN.test(secret.field)) {
      throw new Error(`${location}.secrets.${alias}.field must be a credential field name`);
    }
    secrets[alias] = Object.freeze({
      credentialId: reference(secret.credentialId, `${location}.secrets.${alias}.credentialId`),
      field: secret.field,
      ...delivery(secret, `${location}.secrets.${alias}`),
    });
  }
  const browserBinding =
    entry.browser === undefined ? undefined : parseProfileBrowserBinding(entry.browser, `${location}.browser`);
  if (
    browserBinding &&
    Object.values(secrets).some((secret) =>
      secret.allowedOrigins.some((origin) => !browserBinding.allowedOrigins.includes(origin)),
    )
  ) {
    throw new Error(`${location} secret origins must be included in browser.allowedOrigins`);
  }
  if (browserBinding?.proxySecret !== undefined && !secrets[browserBinding.proxySecret]?.purposes.includes('proxy')) {
    throw new Error(`${location}.browser.proxySecret must name a proxy-purpose secret`);
  }
  return Object.freeze({
    provider: reference(entry.provider, `${location}.provider`),
    organizationId: reference(entry.organizationId, `${location}.organizationId`),
    mailboxId: reference(entry.mailboxId, `${location}.mailboxId`),
    credentialRef: reference(entry.credentialRef, `${location}.credentialRef`),
    secrets: Object.freeze(secrets),
    ...(entry.browserResources === undefined
      ? {}
      : { browserResources: distinctList(entry.browserResources, resourceName) }),
    ...(browserBinding === undefined ? {} : { browser: browserBinding }),
  });
}
