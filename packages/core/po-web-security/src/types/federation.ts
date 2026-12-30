/** G8 durations in milliseconds. JWT NumericDate claims use seconds instead. */
export const FEDERATION_FRESHNESS = {
  token: 10 * 60_000,
  delegatedToken: 60 * 60_000,
  envelope: 60_000,
  clockSkew: 30_000,
  manifest: 24 * 60 * 60_000,
  grant: 30 * 24 * 60 * 60_000,
  grantRenewalWindow: 7 * 24 * 60 * 60_000,
  /** Roster-derived authority (host keys, links, campaigns) fails closed this long after the last good sync. */
  roster: 10 * 60_000,
  /** A relay may reuse one roster read this long; an epoch change or tombstone invalidates it sooner. */
  rosterRelayCache: 30_000,
  /** A known issuer `kid` is trusted this long after its JWKS fetch; the issuer overlaps keys at least this long. */
  jwks: 60 * 60_000,
  /** Unknown-`kid` JWKS fetches per issuer are at most this frequent. */
  jwksRefetch: 60_000,
  /** Cloud workspace purge after account or org deletion completes within this window. Purge starts at once. */
  accountPurge: 30 * 24 * 60 * 60_000,
} as const;

export const FEDERATION_TAGS = [
  'po/request/v1',
  'po/host-request/v1',
  'po/grant/v1',
  'po/roster/v1',
  'po/capabilities/v1',
  'po/vote/v1',
  'po/lease/v1',
  'po/device-approval/v1',
  'po/hub-enrollment/v1',
  'po/hub-claim/v1',
  'po/host-visibility/v1',
  'po/hub-removal/v1',
  'po/hub-removal-receipt/v1',
] as const;

export type FederationTag = (typeof FEDERATION_TAGS)[number];

/** Legacy issuers omit the entire membership snapshot. */
export interface FederationOrgClaims {
  orgIncarnation: number;
  orgRoleRevision: number;
  orgRevocationEpoch: number;
}
export function validOrgClaims(value: Partial<FederationOrgClaims>): value is FederationOrgClaims {
  return (
    Number.isSafeInteger(value.orgIncarnation) &&
    value.orgIncarnation! > 0 &&
    Number.isSafeInteger(value.orgRoleRevision) &&
    value.orgRoleRevision! > 0 &&
    Number.isSafeInteger(value.orgRevocationEpoch) &&
    value.orgRevocationEpoch! >= 0
  );
}
export interface FederationValidity {
  /** Unix milliseconds, including not-before where present. */
  issuedAt: number;
  expiresAt: number;
  notBefore?: number;
}

/** Signer keys are supplied from a trusted registry, never from this envelope. */
export interface SignedFederationEnvelope<T extends FederationValidity, Tag extends FederationTag = FederationTag> {
  tag: Tag;
  payload: T;
  /** Base64url IEEE P1363 P-256 signature. */
  signature: string;
}

/** JSON only, with recursively sorted object keys and array order preserved. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error('Envelope arrays must be dense JSON arrays');
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(Reflect.get(value, key))}`)
      .join(',')}}`;
  }
  throw new Error('Envelope fields must be finite JSON values');
}

/** Ordered key/value pairs, including every payload field, fed to attestationBytes. */
export function federationEnvelopeFields(payload: FederationValidity): string[] {
  if (!payload || Object.getPrototypeOf(payload) !== Object.prototype) throw new Error('Invalid envelope payload');
  return Object.keys(payload)
    .sort()
    .flatMap((key) => [key, canonicalJson(Reflect.get(payload, key))]);
}

export function validTime(tag: FederationTag, payload: FederationValidity, now: number): boolean {
  const { issuedAt, expiresAt, notBefore } = payload;
  if (![now, issuedAt, expiresAt].every((value) => Number.isSafeInteger(value) && value >= 0)) return false;
  if (expiresAt <= issuedAt || issuedAt > now + FEDERATION_FRESHNESS.clockSkew) return false;
  // G8: skew is a conservative deadline, never grace after expiry.
  if (now >= expiresAt - FEDERATION_FRESHNESS.clockSkew) return false;
  if (
    notBefore !== undefined &&
    (!Number.isSafeInteger(notBefore) || notBefore < issuedAt || notBefore >= expiresAt || now < notBefore)
  )
    return false;
  const maximum =
    tag === 'po/request/v1' || tag === 'po/host-request/v1'
      ? FEDERATION_FRESHNESS.envelope
      : tag === 'po/grant/v1'
        ? FEDERATION_FRESHNESS.grant
        : tag === 'po/capabilities/v1'
          ? FEDERATION_FRESHNESS.manifest
          : undefined;
  return maximum === undefined || expiresAt - issuedAt <= maximum;
}
