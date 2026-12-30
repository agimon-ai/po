import { createPrivateKey } from 'node:crypto';

import {
  createRosterPeerLink,
  type RosterPeerChannel,
  type RosterLinkSnapshot,
  type SignedRosterLinkProof,
} from '@agimon-ai/po-mesh/rosterPeerLink';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';

import { workerWebSecurityCrypto } from '../../src/composition/platform';

// The same entry resolves to the native Node channel under Vitest and WebCrypto
// under edgeInputOptions. The HTTP bridge carries the signed handshake, not channel state.
export function endpoint() {
  let link: ReturnType<typeof createRosterPeerLink>;
  let channel: RosterPeerChannel;
  let now = 0;
  let roster: RosterLinkSnapshot;
  return async (request: Request): Promise<Response> => {
    const input = (await request.json()) as {
      hostId: string;
      key: string;
      roster: RosterLinkSnapshot;
      bridge: string;
      proof: SignedRosterLinkProof;
      token: string;
      message: string;
      frame: unknown;
    };
    switch (new URL(request.url).pathname) {
      case '/init': {
        link?.close();
        roster = input.roster;
        now = 100000;
        const key = createPrivateKey(input.key);
        link = createRosterPeerLink({
          crypto: workerWebSecurityCrypto,
          hostId: input.hostId,
          roster: () => roster,
          now: () => now,
          sign: (p) => signEnvelope(key, 'po/host-request/v1', p, workerWebSecurityCrypto),
          authorize: async (token) => token === 'member',
          verifyRequest: async (bytes) => new TextDecoder().decode(bytes).startsWith('allowed:'),
        });
        return Response.json(true);
      }
      case '/connect': {
        channel = await link.connect(input.hostId, 'member', async (proof, token) => {
          const response = await fetch(input.bridge, { method: 'POST', body: JSON.stringify({ proof, token }) });
          if (!response.ok) throw new Error('Peer rejected handshake');
          return (await response.json()) as SignedRosterLinkProof;
        });
        return Response.json(channel.generation);
      }
      case '/accept': {
        const accepted = await link.accept(input.proof, input.token).catch(() => undefined);
        if (!accepted) return Response.json(null, { status: 403 });
        channel = accepted.channel;
        return Response.json(accepted.proof);
      }
      case '/seal':
        return Response.json(await channel.seal(new TextEncoder().encode(input.message)));
      case '/open': {
        const bytes = await channel.open(input.frame);
        return Response.json(bytes ? new TextDecoder().decode(bytes) : null);
      }
      case '/expire':
        now += 61000;
        return Response.json(true);
      case '/rotate':
        roster = { ...roster, epoch: roster.epoch + 1 };
        return Response.json(true);
      default:
        return new Response(null, { status: 404 });
    }
  };
}
export default { fetch: endpoint() };
