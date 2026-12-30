/// <reference types="@cloudflare/workers-types" />
import type { FederationVerifierPorts, FederationVerifyInput } from '@agimon-ai/po-web-security/deviceProof';
import { DurableObject } from 'cloudflare:workers';

import { verifyCloudFederationRequest } from '../../src/composition/federation';
import { workerWebSecurityCrypto } from '../../src/composition/platform';

interface Env {
  STAGING: R2Bucket;
  DESTINATION: DurableObjectNamespace<Destination>;
}
interface Attempt {
  url: string;
  body: string;
  staged?: boolean;
  length?: string;
  input: Omit<FederationVerifyInput, 'method' | 'canonicalTarget' | 'body'>;
  pin: Awaited<ReturnType<FederationVerifierPorts['issuer']>>;
  devicePublicKey: string;
  hostPublicKey?: string;
  now: number;
}
/** Test-only destination route. Production phase 3 does not mount a REST API. */
export class Destination extends DurableObject<Env> {
  readonly instance = crypto.randomUUID();
  override async fetch(request: Request): Promise<Response> {
    const attempt = (await request.json()) as Attempt;
    let puts = 0;
    const bucket = this.env.STAGING;
    const upload = new Request(attempt.url, { method: 'POST', body: attempt.body });
    if (attempt.length !== undefined) upload.headers.set('content-length', attempt.length);
    const result = await verifyCloudFederationRequest(upload, {
      storage: this.ctx.storage,
      bodyMode: attempt.staged ? 'stream-staged' : 'json',
      bucket: {
        put(key: string, stream: ReadableStream) {
          puts++;
          return bucket.put(key, stream);
        },
        get: (key: string) => bucket.get(key),
        delete: (key: string) => bucket.delete(key),
      } as R2Bucket,
      input: attempt.input,
      ports: {
        crypto: workerWebSecurityCrypto,
        hostId: 'destination',
        now: () => attempt.now,
        issuer: async (issuer) => (attempt.pin?.issuer === issuer ? attempt.pin : undefined),
        fetchJwks: async () => {
          throw new Error('Unexpected network request');
        },
        saveIssuer: async () => {
          throw new Error('Unexpected rotation');
        },
        authority: async () => ({
          trust: 'approved',
          deviceRevoked: false,
          revocationEpoch: 2,
          devicePublicKey: attempt.devicePublicKey,
        }),
        hostKey: async (hostId) => (hostId === 'caller' ? attempt.hostPublicKey : undefined),
        authorize: async () => true,
      },
    });
    if (attempt.staged) {
      let body: string | undefined;
      if (!(result instanceof Response) && result.stagedBody) {
        try {
          body = await new Response(await result.stagedBody.openStream()).text();
        } finally {
          await result.stagedBody.cleanup();
        }
      }
      return Response.json(
        { puts, body, remaining: (await bucket.list()).objects.length },
        {
          status: result instanceof Response ? result.status : 200,
        },
      );
    }
    if (result instanceof Response) return result;
    // This stands for plugin dispatch, only a verified caller can reach it.
    return Response.json({
      caller: result.caller,
      rawBody: result.rawBody,
      json: result.json,
      instance: this.instance,
      nonces: this.ctx.storage.sql.exec('SELECT COUNT(*) AS count FROM po_federation_replay').one().count,
    });
  }
}
export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.DESTINATION.get(env.DESTINATION.idFromName('destination')).fetch(request);
  },
};
export default worker;
