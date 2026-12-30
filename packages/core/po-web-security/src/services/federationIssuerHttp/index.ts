import { FEDERATION_FRESHNESS } from '../../types/federation';
import { isFederationIssuerOrigin } from '../federationVerifier';
import type { FederationAuthority, FederationIssuerPin, FederationPrincipal } from '../federationVerifier/type';
import type { FederationDeviceKeyResponse, FederationIssuerHttpPorts, FederationRevocation } from './type';

/** Real HTTP transport for the issuer's published routes. Redirects never escape a pin. */
export function createFederationIssuerHttp(ports: FederationIssuerHttpPorts) {
  async function get(issuer: string, path: string, body?: unknown): Promise<unknown> {
    if (!isFederationIssuerOrigin(issuer) || (await ports.issuer(issuer))?.issuer !== issuer)
      throw new Error('Unpinned issuer');
    const response = await ports.fetch(`${issuer}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        accept: 'application/json',
        origin: issuer,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok || response.redirected || (response.url && new URL(response.url).origin !== issuer))
      throw new Error('Issuer request refused');
    return response.json();
  }
  let queue: Promise<unknown> = Promise.resolve();
  async function sync(issuer: string) {
    const state = structuredClone(await ports.feed(issuer));
    if (!Number.isSafeInteger(state.cursor) || state.cursor < 0) throw new Error('Invalid feed cursor');
    // Persist only after a complete fetch, never accept a partial or failed page.
    for (;;) {
      const page = await get(issuer, `/api/auth/revocations?after=${state.cursor}`);
      if (!Array.isArray(page) || page.length > 1000) throw new Error('Invalid issuer feed');
      for (const raw of page) {
        const row = raw as FederationRevocation;
        if (
          !row ||
          !Number.isSafeInteger(row.sequence) ||
          row.sequence <= state.cursor ||
          typeof row.subject !== 'string' ||
          !row.subject ||
          (row.deviceId !== null && typeof row.deviceId !== 'string') ||
          !Number.isSafeInteger(row.createdAt) ||
          row.createdAt < 0 ||
          (row.epoch !== null && (!Number.isSafeInteger(row.epoch) || row.epoch < 0))
        )
          throw new Error('Invalid revocation row');
        state.records.push(row);
        state.cursor = row.sequence;
      }
      if (page.length < 1000) break;
    }
    state.syncedAt = ports.now();
    await ports.saveFeed(issuer, state);
    return state;
  }
  return {
    async fetchJwks(issuer: string): Promise<FederationIssuerPin['jwks']> {
      const value = (await get(issuer, '/api/auth/jwks')) as FederationIssuerPin['jwks'];
      if (
        !value ||
        !Array.isArray(value.keys) ||
        !value.keys.every(
          (key) =>
            key &&
            key.kty === 'EC' &&
            key.crv === 'P-256' &&
            typeof key.kid === 'string' &&
            typeof key.x === 'string' &&
            typeof key.y === 'string',
        )
      )
        throw new Error('Invalid issuer JWKS');
      return value;
    },
    /** Host-authenticated key lookup, never a key supplied in an envelope. */
    async lookupDevice(person: FederationPrincipal, keyId: string): Promise<FederationAuthority> {
      if (!ports.deviceKeyProof) throw new Error('Enrolled host proof required');
      const proof = await ports.deviceKeyProof(person.issuer, keyId);
      if (proof.payload.issuer !== person.issuer || proof.payload.keyId !== keyId) throw new Error('Wrong key proof');
      const row = (await get(person.issuer, '/api/auth/device-key', { proof })) as FederationDeviceKeyResponse;
      if (
        !row ||
        row.issuer !== person.issuer ||
        row.subject !== person.subject ||
        row.keyId !== keyId ||
        typeof row.publicKey !== 'string' ||
        typeof row.revoked !== 'boolean' ||
        !['tofu', 'approved', 'hub', 'recovered', 'org-admin'].includes(row.trust) ||
        (row.organizationId !== null && typeof row.organizationId !== 'string') ||
        !Number.isSafeInteger(row.revocationEpoch) ||
        row.revocationEpoch < 0
      )
        throw new Error('Invalid device authority');
      return {
        devicePublicKey: row.publicKey,
        deviceRevoked: row.revoked,
        revocationEpoch: row.revocationEpoch,
        trust: row.trust,
        organizationId: row.organizationId,
      };
    },
    /** Feed only removes authority. A positive device record comes from a trusted registry. */
    async checkAuthority(
      person: FederationPrincipal,
      deviceKeyId: string,
      authority: FederationAuthority,
    ): Promise<FederationAuthority> {
      const result = queue.then(() => sync(person.issuer));
      queue = result.catch(() => undefined);
      let state;
      try {
        state = await result;
      } catch (error) {
        state = await ports.feed(person.issuer);
        if (
          state.syncedAt === undefined ||
          ports.now() < state.syncedAt ||
          ports.now() - state.syncedAt > FEDERATION_FRESHNESS.token
        )
          throw error;
      }
      const current = { ...authority };
      for (const row of state.records) {
        if (row.subject !== person.subject) continue;
        if (row.epoch !== null) current.revocationEpoch = Math.max(current.revocationEpoch, row.epoch);
        else if (row.deviceId === null) current.deviceRevoked = true;
        if (row.deviceId === deviceKeyId) current.deviceRevoked = true;
      }
      return current;
    },
  };
}
