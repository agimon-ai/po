import type { FederationFireReceipt, PoFederationClient } from '@agimon-ai/po-core';
import { createFederationGrantStore } from '@agimon-ai/po-federation';
import { federationEnvelopeFields } from '@agimon-ai/po-web-security';
import { federationDigest } from '@agimon-ai/po-web-security/deviceProof';

import { DurableObjectDatabase } from './durableObjectDatabase';
import { workerWebSecurityCrypto } from './platform';

/**
 * Cloud uses the same delegated-token and C4 fire wire contract as the Node host. One client serves every
 * workspace of the org: the Calendar scope binds each grant to its event owner's workspace before saving it.
 */
export async function createCloudCalendarClient(ports: {
  storage: Pick<DurableObjectStorage, 'sql' | 'transaction'>;
  hostId: string;
  issuer: string;
  networkId: string;
  now(): number;
  fetch: typeof fetch;
  sign(tag: 'po/identity-mint/v1' | 'po/host-request/v1', fields: readonly string[]): Promise<string>;
  endpoint(hostId: string): Promise<string | undefined>;
}): Promise<PoFederationClient> {
  const paused = new Map<string, string>();
  // ponytail: saveGrant reenters inside the Calendar store's transaction. Give grants a separate adapter queue over
  // the same SQL, until the adapter supports transaction reentrancy. Grant store operations use exec/get/run only,
  // so they participate in the enclosing DO transaction.
  const database = new DurableObjectDatabase({
    sql: ports.storage.sql,
    transaction: (operation) => ports.storage.transaction(operation),
  });
  const grants = await createFederationGrantStore(database, {
    now: () => ports.now(),
    emit: (event) => {
      paused.set(event.workId, event.reason);
    },
    async refresh(grant) {
      const g = grant.payload;
      if (g.issuer !== ports.issuer || g.networkId !== ports.networkId) return undefined;
      const issuedAt = ports.now();
      const proof = {
        deviceId: g.deviceKeyId,
        org: g.networkId,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: crypto.randomUUID(),
        grant,
      };
      const signature = await ports.sign('po/identity-mint/v1', [
        g.issuer,
        g.subject,
        'delegate',
        proof.deviceId,
        proof.org,
        String(proof.issuedAt),
        String(proof.expiresAt),
        proof.nonce,
        '',
        '',
        JSON.stringify(grant),
      ]);
      const response = await ports.fetch(`${g.issuer}/api/auth/delegated-token`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...proof, signature }),
      });
      if (!response.ok) return undefined;
      const value = (await response.json()) as { token?: unknown };
      if (typeof value.token !== 'string') return undefined;
      const claims = JSON.parse(atob(value.token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
        exp?: unknown;
      };
      return typeof claims.exp === 'number' && Number.isSafeInteger(claims.exp)
        ? { token: value.token, expiresAt: claims.exp * 1000 }
        : undefined;
    },
  });
  return {
    hostId: () => ports.hostId,
    async saveGrant(workId, grant) {
      const g = grant.payload;
      if (g.issuer !== ports.issuer || g.networkId !== ports.networkId || g.callingHostId !== ports.hostId)
        throw new Error('Grant does not belong to this org');
      await grants.save(workId, grant);
      paused.delete(workId);
    },
    async fire(workId, request) {
      const work = await grants.read(workId);
      const g = work?.grant.payload;
      if (
        !work ||
        !g ||
        g.targetHostId !== request.destinationHostId ||
        g.workspaceId !== request.workspaceId ||
        !g.operations.includes('fire')
      )
        return { ok: false, reason: 'denied', retryable: false };
      try {
        const token = await grants.token(workId);
        if (!token)
          return {
            ok: false,
            reason: paused.get(workId) === 'grant-expired' || ports.now() >= g.expiresAt ? 'grant-expired' : 'denied',
            retryable: false,
          };
        const origin = await ports.endpoint(request.destinationHostId);
        if (!origin || new URL(origin).protocol !== 'https:')
          return { ok: false, reason: 'unavailable', retryable: true };
        const path = '/api/network/fire';
        const body = JSON.stringify(request);
        const issuedAt = ports.now();
        const payload = {
          issuer: g.issuer,
          subject: g.subject,
          deviceKeyId: g.deviceKeyId,
          tokenHash: federationDigest(token, workerWebSecurityCrypto),
          delegatedTokenHash: federationDigest(token, workerWebSecurityCrypto),
          callingHostId: ports.hostId,
          grantId: g.grantId,
          actingPrincipal: { issuer: g.issuer, subject: g.subject },
          destinationHostId: request.destinationHostId,
          networkId: g.networkId,
          workspaceId: g.workspaceId,
          method: 'POST',
          canonicalTarget: path,
          bodyDigest: federationDigest(body, workerWebSecurityCrypto),
          issuedAt,
          expiresAt: issuedAt + 60_000,
          nonce: crypto.randomUUID(),
        };
        const proof = {
          tag: 'po/host-request/v1',
          payload,
          signature: await ports.sign('po/host-request/v1', federationEnvelopeFields(payload)),
        };
        const response = await ports.fetch(new URL(path, origin), {
          method: 'POST',
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
          headers: {
            'content-type': 'application/json',
            'x-po-identity-token': token,
            'x-po-federation-envelope': JSON.stringify(proof),
            'x-po-federation-grant': JSON.stringify(work.grant),
          },
        });
        if (!response.ok)
          return {
            ok: false,
            reason:
              response.status === 401 || response.status === 403
                ? 'denied'
                : response.status >= 500
                  ? 'unavailable'
                  : 'error',
            retryable: response.status >= 500,
          };
        const receipt = (await response.json()) as Partial<FederationFireReceipt> | null;
        if (
          !receipt ||
          typeof receipt.receiptId !== 'string' ||
          !receipt.receiptId ||
          typeof receipt.sessionId !== 'string' ||
          !receipt.sessionId ||
          typeof receipt.firstAdmission !== 'boolean' ||
          !Number.isSafeInteger(receipt.admittedAt)
        )
          return { ok: false, reason: 'error', retryable: false };
        return { ok: true, receipt: receipt as FederationFireReceipt };
      } catch {
        return { ok: false, reason: 'unavailable', retryable: true };
      }
    },
  };
}
