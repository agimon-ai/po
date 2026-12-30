import type { DurableObjectNamespace } from '@cloudflare/workers-types';

import { createPeerInboxRegistry } from '../../../../../foundations/po-network/src/services/peerInbox';

export class PeerInboxProbe {
  #live = true;
  readonly #registry = createPeerInboxRegistry('same-session', () => this.#live);
  readonly #received: unknown[] = [];
  readonly #receive = async (_source: string, _type: string, payload: unknown) => {
    this.#received.push(payload);
    return 'accepted' as const;
  };

  async fetch(request: Request) {
    const [, , action, payload] = new URL(request.url).pathname.split('/');
    switch (action) {
      case 'register': {
        const stale = this.#registry.register('same-session', this.#receive);
        this.#registry.register('same-session', this.#receive);
        this.#registry.register('child', this.#receive);
        stale();
        break;
      }
      case 'fence':
        this.#live = false;
        break;
      case 'close':
        this.#registry.close();
        this.#live = true;
        break;
      case 'child':
      case 'same-session': {
        const result = await this.#registry.deliver(action, 'same-peer', 'message', payload);
        return Response.json(result ?? null);
      }
      case 'received':
        return Response.json(this.#received);
      default:
        return new Response(null, { status: 404 });
    }
    return Response.json(true);
  }
}

export default {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    const name = new URL(request.url).pathname.split('/')[1]!;
    return env.PROBE.get(env.PROBE.idFromName(name)).fetch(request.url);
  },
};
