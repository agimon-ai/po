import { AUTH_PAIRING_PROOF_PATH, type AuthPairingIdentity, type AuthPairingRequest } from '@agimon-ai/po-core';

import type { createIdentityHome } from '../identityHome';

type PendingProof = AuthPairingRequest & { person: AuthPairingIdentity; expiresAt: number };
const TTL_MS = 60_000;
const MAX_PROOFS = 1024;
const MAX_PER_PERSON = 8;
const MAX_BODY_BYTES = 2048;
const headers = { 'cache-control': 'no-store' };
const error = (status: number, message: string) => Response.json({ error: message }, { status, headers });

/** Names a member for one pairing. Only the host's local approval can grant computer access. */
export function createIdentityPairing(
  issuer: string,
  home: Pick<Awaited<ReturnType<typeof createIdentityHome>>, 'signedIn' | 'isOrgMember'>,
  now: () => number = Date.now,
) {
  const proofs = new Map<string, PendingProof>();
  return {
    async fetch(request: Request): Promise<Response | undefined> {
      if (new URL(request.url).pathname !== AUTH_PAIRING_PROOF_PATH) return undefined;
      if (request.method !== 'POST') return error(405, 'Use POST.');
      const origin = request.headers.get('origin');
      if ((origin !== issuer && origin !== 'po://') || request.headers.get('x-po-csrf') !== '1')
        return error(403, 'Invalid origin.');
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return error(400, 'Use a JSON pairing request.');
      const session = await home.signedIn(request.headers);
      if (!session) return error(401, 'Sign in before pairing.');
      if (!session.org) return error(409, 'Choose your team before pairing.');
      const reader = request.body?.getReader();
      if (!reader) return error(400, 'A pairing request is required.');
      let text = '';
      let size = 0;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_BODY_BYTES) {
            await reader.cancel();
            return error(413, 'The pairing request is too large.');
          }
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } catch {
        return error(400, 'The pairing request could not be read.');
      } finally {
        reader.releaseLock();
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return error(400, 'Use a JSON pairing request.');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'Invalid pairing request.');
      const input = body as Record<string, unknown>;
      if (
        Object.keys(input).length !== 2 ||
        typeof input.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(input.requestId) ||
        typeof input.hostPublicKey !== 'string' ||
        !/^[A-Za-z0-9_-]{80,512}$/u.test(input.hostPublicKey)
      )
        return error(400, 'Invalid pairing request.');
      const at = now();
      for (const [token, proof] of proofs) if (proof.expiresAt <= at) proofs.delete(token);
      const subject = session.userId;
      if (
        proofs.size >= MAX_PROOFS ||
        [...proofs.values()].filter((p) => p.person.subject === subject).length >= MAX_PER_PERSON
      )
        return error(429, 'Too many pending pairings. Try again in a minute.');
      const proof = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const expiresAt = at + TTL_MS;
      proofs.set(proof, {
        requestId: input.requestId,
        hostPublicKey: input.hostPublicKey,
        person: { issuer, subject, org: session.org },
        expiresAt,
      });
      return Response.json({ proof, expiresAt }, { headers });
    },
    async consume(proof: string, request: AuthPairingRequest): Promise<AuthPairingIdentity | undefined> {
      const held = proofs.get(proof);
      // Delete before awaiting membership, so simultaneous redeemers cannot share one proof.
      proofs.delete(proof);
      if (
        !held ||
        held.expiresAt <= now() ||
        held.requestId !== request.requestId ||
        held.hostPublicKey !== request.hostPublicKey
      )
        return undefined;
      if (!(await home.isOrgMember(held.person.subject, held.person.org))) return undefined;
      return { ...held.person };
    },
    clear() {
      proofs.clear();
    },
  };
}
