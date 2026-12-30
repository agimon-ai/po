import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import { FEDERATION_FRESHNESS, validOrgClaims, type FederationOrgClaims } from '../../types/federation';
import { verifyEnvelope } from '../federationEnvelope';
import { resolveWebSecurityCrypto, type WebSecurityCryptoInput } from '../hostBindings';
import type {
  FederationCaller,
  FederationConsentGrant,
  FederationTokenClaims,
  FederationVerifierPorts,
  FederationVerifyInput,
} from './type';

function hasOrgClaims(value: Partial<FederationOrgClaims>): boolean {
  return (
    value.orgIncarnation !== undefined || value.orgRoleRevision !== undefined || value.orgRevocationEpoch !== undefined
  );
}
function matchesOrgClaims(value: Partial<FederationOrgClaims>, current: Partial<FederationOrgClaims>): boolean {
  return (
    validOrgClaims(value) &&
    value.orgIncarnation === current.orgIncarnation &&
    value.orgRoleRevision === current.orgRoleRevision &&
    value.orgRevocationEpoch === current.orgRevocationEpoch
  );
}
export function federationDigest(value: string | Uint8Array, crypto: WebSecurityCryptoInput): string {
  return resolveWebSecurityCrypto(crypto).createHash('sha256').update(value).digest('base64url');
}

/**
 * A roster host's https endpoints in the order it published them, which is the order dialers try. `local` goes first:
 * the loopback origin of a Tailcat forward this host started itself, never an address read from the roster.
 */
export function hostOrigins(endpoints: readonly string[], local?: string): string[] {
  return [...(local === undefined ? [] : [local]), ...endpoints.filter((endpoint) => endpoint.startsWith('https:'))];
}

/**
 * Sends one signed request to each origin in order until one answers. Any HTTP response, even a
 * refusal, ends the walk; only a network failure moves on. Callers sign once and reuse the proof,
 * so its nonce stops a request that reached the host through one origin from running twice.
 */
export async function fetchFirstOrigin(
  origins: readonly string[],
  send: (origin: string) => Promise<Response>,
): Promise<Response> {
  let failure: unknown = new Error('The host has no https endpoint.');
  for (const origin of origins) {
    try {
      return await send(origin);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

export function federationKeyThumbprint(spki: string, crypto: WebSecurityCryptoInput): string {
  const service = resolveWebSecurityCrypto(crypto);
  const key = service
    .createPublicKey({ key: Result.getOrThrow(Base64Url.decode(spki)), type: 'spki', format: 'der' })
    .export({
      format: 'jwk',
    });
  if (key.kty !== 'EC' || key.crv !== 'P-256') throw new Error('Expected P-256 key');
  return federationDigest(JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y }), service);
}

function enrollment(value: number | undefined): number {
  return value === undefined ? 1 : Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function epoch(value: number | undefined): number {
  return value === undefined ? 0 : Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

/** Only exact HTTPS origins may be pinned. Token headers never choose a URL. */
export function isFederationIssuerOrigin(issuer: string): boolean {
  try {
    const url = new URL(issuer);
    return url.protocol === 'https:' && url.origin === issuer;
  } catch {
    return false;
  }
}

export function createFederationVerifier(ports: FederationVerifierPorts) {
  const webSecurityCrypto = resolveWebSecurityCrypto(ports.crypto);
  // Pinned issuers only. Failed fetches also consume the unknown-kid retry window.
  // ponytail: retry state is process-local; persist it if restart-driven fetch abuse becomes material.
  const lastFetch = new Map<string, number>();
  async function tokenClaims(token: string, now: number): Promise<FederationTokenClaims | undefined> {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return undefined;
    const header = JSON.parse(Result.getOrThrow(Base64Url.decodeString(parts[0]))) as {
      alg?: string;
      kid?: string;
      crit?: unknown;
    };
    const claims = JSON.parse(Result.getOrThrow(Base64Url.decodeString(parts[1]))) as FederationTokenClaims;
    if (header.alg !== 'ES256' || !header.kid || header.crit !== undefined || !isFederationIssuerOrigin(claims.iss))
      return undefined;
    let pin = await ports.issuer(claims.iss);
    if (!pin || pin.issuer !== claims.iss) return undefined;
    const known = pin.jwks.keys.some((key) => key.kid === header.kid);
    const fresh =
      pin.fetchedAt !== undefined &&
      Number.isSafeInteger(pin.fetchedAt) &&
      pin.fetchedAt >= 0 &&
      pin.fetchedAt <= now &&
      now - pin.fetchedAt < FEDERATION_FRESHNESS.jwks;
    if (!known || !fresh) {
      const previous = lastFetch.get(pin.issuer);
      if (!known && previous !== undefined && now - previous < FEDERATION_FRESHNESS.jwksRefetch) return undefined;
      lastFetch.set(pin.issuer, now);
      const jwks = await ports.fetchJwks(pin.issuer);
      // Replace, never merge: a removed key loses authority at this refetch.
      pin = { issuer: pin.issuer, jwks, fetchedAt: now };
      await ports.saveIssuer(pin);
    }
    const matches = pin.jwks.keys.filter((key) => key.kid === header.kid);
    const key = matches[0];
    if (
      matches.length !== 1 ||
      key.kty !== 'EC' ||
      key.crv !== 'P-256' ||
      (key.alg && key.alg !== 'ES256') ||
      (key.use && key.use !== 'sig')
    )
      return undefined;
    const signature = Result.getOrThrow(Base64Url.decode(parts[2]));
    if (signature.length !== 64) return undefined;
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      { kty: key.kty, crv: key.crv, x: key.x, y: key.y },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      new Uint8Array(signature),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) return undefined;
    const delegated = claims.act !== undefined || claims.grant !== undefined;
    if (
      ![claims.sub, claims.org, claims.aud, claims.jti, claims.cnf?.jkt].every(
        (value) => typeof value === 'string' && value.length > 0,
      ) ||
      !['owner', 'admin', 'member'].includes(claims.org_role) ||
      !Number.isSafeInteger(claims.iat) ||
      !Number.isSafeInteger(claims.exp) ||
      claims.iat < 0 ||
      claims.exp <= claims.iat ||
      claims.iat * 1000 > now + FEDERATION_FRESHNESS.clockSkew ||
      now >= claims.exp * 1000 - FEDERATION_FRESHNESS.clockSkew ||
      (claims.nbf !== undefined &&
        (!Number.isSafeInteger(claims.nbf) ||
          claims.nbf < 0 ||
          claims.nbf * 1000 > now + FEDERATION_FRESHNESS.clockSkew)) ||
      (claims.exp - claims.iat) * 1000 >
        (delegated ? FEDERATION_FRESHNESS.delegatedToken : FEDERATION_FRESHNESS.token) ||
      epoch(claims.revocation_epoch) < 0 ||
      (delegated && (!claims.act?.hostId || !claims.grant))
    )
      return undefined;
    return claims;
  }
  return {
    /** All failures, including unavailable authority/replay storage, refuse admission. */
    async verify(
      input: FederationVerifyInput | (Omit<FederationVerifyInput, 'body'> & { readBodyDigest(): Promise<string> }),
    ): Promise<FederationCaller | undefined> {
      try {
        const now = ports.now();
        if (!Number.isSafeInteger(now) || now < 0) return undefined;
        const token = await tokenClaims(input.token, now);
        const envelope = input.envelope;
        const p = envelope?.payload;
        if (
          !token ||
          !p ||
          typeof p.deviceKeyId !== 'string' ||
          !p.deviceKeyId ||
          token.aud !== input.networkId ||
          token.org !== input.org ||
          p.issuer !== token.iss ||
          p.subject !== token.sub ||
          p.destinationHostId !== ports.hostId ||
          p.networkId !== input.networkId ||
          p.workspaceId !== input.workspaceId ||
          p.sessionId !== input.sessionId ||
          p.method !== input.method ||
          p.canonicalTarget !== input.canonicalTarget ||
          typeof p.bodyDigest !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(p.bodyDigest) ||
          p.tokenHash !== federationDigest(input.token, webSecurityCrypto) ||
          typeof p.nonce !== 'string' ||
          !p.nonce ||
          p.nonce.length > 256
        )
          return undefined;
        const principal = { issuer: token.iss, subject: token.sub };
        const authority = await ports.authority(principal, token.org, p.deviceKeyId);
        if (
          !authority ||
          authority.deviceRevoked ||
          (authority.organizationId != null && authority.organizationId !== token.org) ||
          ((ports.requireOrgClaims || hasOrgClaims(authority)) && !matchesOrgClaims(token, authority)) ||
          (hasOrgClaims(token) && !validOrgClaims(token)) ||
          epoch(authority.revocationEpoch) < 0 ||
          epoch(token.revocation_epoch) !== authority.revocationEpoch
        )
          return undefined;
        const caller: FederationCaller = { principal, org: token.org, device: { keyId: p.deviceKeyId } };
        if (validOrgClaims(token)) {
          caller.orgIncarnation = token.orgIncarnation;
          caller.orgRoleRevision = token.orgRoleRevision;
          caller.orgRevocationEpoch = token.orgRevocationEpoch;
        }
        let grant: FederationConsentGrant | undefined;
        let endpointsCurrent = async () => true;
        if (token.act) {
          if (
            envelope.tag !== 'po/host-request/v1' ||
            p.callingHostId !== token.act.hostId ||
            p.grantId !== token.grant ||
            p.delegatedTokenHash !== federationDigest(input.token, webSecurityCrypto) ||
            !p.actingPrincipal?.issuer ||
            !p.actingPrincipal.subject
          )
            return undefined;
          const key = await ports.hostKey(token.act.hostId, input.networkId);
          if (
            !key ||
            federationKeyThumbprint(key, webSecurityCrypto) !== token.cnf.jkt ||
            !verifyEnvelope(key, 'po/host-request/v1', envelope, now, webSecurityCrypto)
          )
            return undefined;
          const signedGrant = input.grant;
          grant = signedGrant?.payload;
          if (
            !signedGrant ||
            !grant ||
            !verifyEnvelope(authority.devicePublicKey, 'po/grant/v1', signedGrant, now, webSecurityCrypto) ||
            // A legacy public grant is usable only before the first org revocation.
            ((ports.requireOrgClaims || hasOrgClaims(grant) || (token.orgRevocationEpoch ?? 0) > 0) &&
              !matchesOrgClaims(grant, token)) ||
            grant.issuer !== token.iss ||
            grant.subject !== token.sub ||
            grant.deviceKeyId !== p.deviceKeyId ||
            grant.grantId !== token.grant ||
            grant.callingHostId !== token.act.hostId ||
            grant.targetHostId !== ports.hostId ||
            grant.networkId !== input.networkId ||
            grant.workspaceId !== input.workspaceId ||
            grant.redelegable !== false ||
            epoch(grant.revocationEpoch) !== authority.revocationEpoch ||
            !Array.isArray(grant.operations) ||
            !grant.operations.includes(input.operation) ||
            !grant.constraints ||
            typeof grant.constraints !== 'object' ||
            Array.isArray(grant.constraints) ||
            !Object.values(grant.constraints).every(
              (value) =>
                value === null ||
                typeof value === 'string' ||
                typeof value === 'boolean' ||
                (typeof value === 'number' && Number.isFinite(value)),
            ) ||
            !Number.isSafeInteger(grant.notBefore) ||
            now < grant.notBefore
          )
            return undefined;
          const callingHostId = token.act.hostId;
          const callingGeneration = enrollment(grant.callingEnrollmentGeneration);
          const targetGeneration = enrollment(grant.targetEnrollmentGeneration);
          if (
            !callingGeneration ||
            !targetGeneration ||
            enrollment(token.act.enrollmentGeneration) !== callingGeneration
          )
            return undefined;
          endpointsCurrent = async () => {
            const calling = ports.hostEnrollmentGeneration
              ? await ports.hostEnrollmentGeneration(callingHostId, input.networkId)
              : 1;
            const target = ports.hostEnrollmentGeneration
              ? await ports.hostEnrollmentGeneration(ports.hostId, input.networkId)
              : 1;
            return (
              calling === callingGeneration &&
              target === targetGeneration &&
              (await ports.hostKey(callingHostId, input.networkId)) === key
            );
          };
          if (!(await endpointsCurrent())) return undefined;
          caller.via = { callingHostId: token.act.hostId, grantId: token.grant! };
        } else {
          if (
            federationKeyThumbprint(authority.devicePublicKey, webSecurityCrypto) !== token.cnf.jkt ||
            envelope.tag !== 'po/request/v1' ||
            p.callingHostId !== undefined ||
            p.grantId !== undefined ||
            !verifyEnvelope(authority.devicePublicKey, 'po/request/v1', envelope, now, webSecurityCrypto)
          )
            return undefined;
        }
        if (!(await ports.authorize(caller, input, grant)) || !(await endpointsCurrent())) return undefined;
        const deadline =
          Math.min(p.expiresAt, token.exp * 1000, grant?.expiresAt ?? Infinity) - FEDERATION_FRESHNESS.clockSkew;
        const admittedAt = ports.now();
        if (!Number.isSafeInteger(admittedAt) || admittedAt < now || admittedAt >= deadline) return undefined;
        const scope = JSON.stringify([
          ports.hostId,
          input.networkId,
          principal.issuer,
          principal.subject,
          caller.via?.callingHostId ?? p.deviceKeyId,
        ]);
        if (!(await ports.replay.admit(scope, p.nonce, p.expiresAt, admittedAt))) return undefined;
        // Consume the nonce before pulling any bytes, even when the body later fails verification.
        const readyAt = ports.now();
        if (!Number.isSafeInteger(readyAt) || readyAt < admittedAt || readyAt >= deadline) return undefined;
        const expected = p.bodyDigest;
        const digest = 'body' in input ? federationDigest(input.body, webSecurityCrypto) : await input.readBodyDigest();
        if (digest !== expected) return undefined;
        const completedAt = ports.now();
        return Number.isSafeInteger(completedAt) &&
          completedAt >= readyAt &&
          completedAt < deadline &&
          (await endpointsCurrent())
          ? caller
          : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
