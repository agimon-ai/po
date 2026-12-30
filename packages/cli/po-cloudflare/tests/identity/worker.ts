import { DurableObject } from 'cloudflare:workers';

import {
  appleAcceptance,
  type AppleFixture,
} from '../../../../../layers/platform/po-auth-server/tests/appleAcceptance';
import {
  deviceTrustAcceptance,
  deviceKeyAcceptance,
} from '../../../../../layers/platform/po-auth-server/tests/deviceTrustAcceptance';
/// <reference types="@cloudflare/workers-types" />
import { DurableObjectDatabase } from '../../src/composition/durableObjectDatabase';
import { workerWebSecurityCrypto } from '../../src/composition/platform';
import { PoIdentityObject, type PoIdentityEnv } from '../../src/composition/poIdentityObject';

export { PoIdentityObject };

interface Env extends PoIdentityEnv {
  IDENTITY_TEST: DurableObjectNamespace<IdentityAcceptanceObject>;
}

export class IdentityAcceptanceObject extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const database = new DurableObjectDatabase(this.ctx.storage);
    if (new URL(request.url).pathname === '/device-key')
      return Response.json(
        await deviceKeyAcceptance({ abiVersion: 1, open: async () => database }, workerWebSecurityCrypto),
      );
    if (new URL(request.url).pathname === '/trust')
      return Response.json(
        await deviceTrustAcceptance({ abiVersion: 1, open: async () => database }, workerWebSecurityCrypto),
      );
    return Response.json(
      await appleAcceptance(
        { abiVersion: 1, open: async () => database },
        (await request.json()) as AppleFixture,
        workerWebSecurityCrypto,
      ),
    );
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith('/api/auth/'))
      return env.PO_IDENTITY.get(env.PO_IDENTITY.idFromName('issuer')).fetch(request);
    return env.IDENTITY_TEST.get(env.IDENTITY_TEST.idFromName(crypto.randomUUID())).fetch(request);
  },
};
export default worker;
