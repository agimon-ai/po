import { DurableObject } from 'cloudflare:workers';

/// <reference types="@cloudflare/workers-types" />
import { DurableObjectDatabase } from '../../src/composition/durableObjectDatabase';
import { roundTrip } from './roundTrip';

interface Env {
  G1: DurableObjectNamespace<IdentitySpike>;
}

export class IdentitySpike extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    try {
      const database = new DurableObjectDatabase(this.ctx.storage);
      return Response.json(await roundTrip({ abiVersion: 1, open: async () => database }));
    } catch (error) {
      return Response.json({ error: String(error), stack: error instanceof Error ? error.stack : '' }, { status: 500 });
    }
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.G1.get(env.G1.idFromName(crypto.randomUUID())).fetch(request);
  },
};
export default worker;
