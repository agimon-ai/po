import {
  createClientHandshake,
  createHostHandshake,
  resolveWebSecurityCrypto,
} from '@agimon-ai/po-web-security/nodeSealedChannel';

import { createPortableLink } from './portable';
import type { RosterPeerLinkPorts } from './type';

export function createRosterPeerLink(ports: RosterPeerLinkPorts) {
  const crypto = resolveWebSecurityCrypto(ports.crypto);
  return createPortableLink(ports, async (role) => {
    const handshake = role === 'client' ? createClientHandshake(crypto) : createHostHandshake(crypto);
    return {
      publicKey: handshake.publicKey,
      async accept(peerPublicKey) {
        const channel = handshake.accept(peerPublicKey);
        if (!channel) return undefined;
        return { seal: async (plaintext) => channel.seal(plaintext), open: async (envelope) => channel.open(envelope) };
      },
    };
  });
}
