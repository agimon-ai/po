import {
  createFederationVerifier,
  federationDigest,
  type FederationCaller,
  type FederationReplayStore,
  type FederationVerifierPorts,
  type FederationVerifyInput,
} from '@agimon-ai/po-web-security/deviceProof';

import { stageFederationBody, type StagedBody } from './federationStaging';
import { workerWebSecurityCrypto } from './platform';

/** One destination DO owns nonce admission. SQLite, not object memory, survives eviction. */
export function createDoFederationReplayStore(storage: Pick<DurableObjectStorage, 'sql'>): FederationReplayStore {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS po_federation_replay (
    scope TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (scope, nonce))`);
  storage.sql.exec('CREATE INDEX IF NOT EXISTS po_federation_replay_expiry ON po_federation_replay(expires_at)');
  return {
    async admit(scope, nonce, expiresAt, now) {
      if (!scope || !nonce || !Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
        return false;
      // On-write TTL purge, no alarm competes with the session's scheduler.
      // No await between purge and insert: a DO cannot interleave admissions here.
      storage.sql.exec('DELETE FROM po_federation_replay WHERE expires_at <= ?', now);
      const inserted = storage.sql
        .exec(
          'INSERT OR IGNORE INTO po_federation_replay (scope, nonce, expires_at) VALUES (?, ?, ?) RETURNING nonce',
          scope,
          nonce,
          expiresAt,
        )
        .toArray();
      return inserted.length === 1;
    },
  };
}

export interface CloudFederationAdmission {
  bodyMode: 'none' | 'json' | 'stream-staged';
  bucket?: R2Bucket;
  storage: Pick<DurableObjectStorage, 'sql'>;
  ports: Omit<FederationVerifierPorts, 'replay'>;
  /** Proofs from the request and scope/operation from the destination route, never from unsigned caller stamps. */
  input: Omit<FederationVerifyInput, 'method' | 'canonicalTarget' | 'body'>;
}

export interface VerifiedCloudRequest {
  caller: FederationCaller;
  rawBody?: string;
  json?: unknown;
  stagedBody?: StagedBody;
}

async function readBoundedBody(request: Request, limit: number) {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > limit))
    throw new Error('Invalid body length');
  if (!request.body) {
    if (Number(declared)) throw new Error('Missing body');
    return new Uint8Array();
  }
  const bytes = new Uint8Array(declared === null ? limit : Number(declared));
  let offset = 0;
  for await (const chunk of request.body) {
    if (offset + chunk.length > bytes.length) throw new Error('Body too large');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (declared !== null && offset !== bytes.length) throw new Error('Incomplete body');
  return bytes.subarray(0, offset);
}

/** The dispatcher owns cleanup only after a successful handoff. */
export async function verifyCloudFederationRequest(
  request: Request,
  admission: CloudFederationAdmission,
): Promise<VerifiedCloudRequest | Response> {
  const url = new URL(request.url);
  const refused = new Response('cross-host request refused', { status: 403 });
  if (url.protocol !== 'https:') return refused;
  let stagedBody: StagedBody | undefined;
  let bytes: Uint8Array | undefined;
  try {
    const verifier = createFederationVerifier({
      ...admission.ports,
      replay: createDoFederationReplayStore(admission.storage),
    });
    const caller = await verifier.verify({
      ...admission.input,
      method: request.method,
      canonicalTarget: url.pathname + url.search,
      async readBodyDigest() {
        if (admission.bodyMode === 'none') {
          if (!['GET', 'HEAD', 'DELETE'].includes(request.method)) throw new Error('Unexpected method');
          // A bodyless DELETE can arrive in workerd as an empty stream.
          await readBoundedBody(request, 0);
          return federationDigest('', workerWebSecurityCrypto);
        }
        if (!['POST', 'PUT', 'PATCH'].includes(request.method)) throw new Error('Unexpected method');
        if (admission.bodyMode === 'stream-staged') {
          if (!admission.bucket) throw new Error('Storage unavailable');
          stagedBody = await stageFederationBody(request, admission.bucket, admission.input.org);
          return stagedBody.digest;
        }
        if (admission.bodyMode !== 'json') throw new Error('Unexpected body mode');
        bytes = await readBoundedBody(request, 1024 * 1024);
        return federationDigest(bytes, workerWebSecurityCrypto);
      },
    });
    if (!caller) {
      await stagedBody?.cleanup();
      return refused;
    }
    if (bytes) {
      const rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
      return { caller, rawBody, json: rawBody ? JSON.parse(rawBody) : undefined };
    }
    return { caller, stagedBody };
  } catch {
    return refused;
  }
}
