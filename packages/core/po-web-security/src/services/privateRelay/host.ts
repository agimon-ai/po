import {
  createPrivateRelayExchange,
  PRIVATE_RELAY_CHANNEL_TAG,
  PRIVATE_RELAY_HANDSHAKE_MS,
  relayAddress,
  relayEncoder,
  relayObject,
} from '.';
import { resolveWebSecurityCrypto } from '../hostBindings';
import { createHostHandshake } from '../nodeSealedChannel';
import type { PrivateRelayPeerOptions } from './type';

/** A fresh channel per admitted socket. The pinned bundle signer authenticates the ephemeral exchange. */
export function servePrivateRelayPeer(options: PrivateRelayPeerOptions) {
  const webSecurityCrypto = resolveWebSecurityCrypto(options.crypto);
  relayAddress(options);
  let exchange: ReturnType<typeof createPrivateRelayExchange> | undefined;
  let disposed = false;
  const timer = setTimeout(refuse, PRIVATE_RELAY_HANDSHAKE_MS);

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    exchange?.dispose();
  }

  function refuse() {
    if (disposed) return;
    dispose();
    options.close();
  }

  return {
    receive(bytes: Uint8Array) {
      if (disposed) return;
      if (exchange) return exchange.receive(bytes);
      try {
        const hello = relayObject(bytes, 512);
        const { clientKey, nonce } = hello;
        if (
          hello.type !== 'hello' ||
          typeof clientKey !== 'string' ||
          !/^[\w-]{87}$/u.test(clientKey) ||
          typeof nonce !== 'string' ||
          !/^[\w-]{43}$/u.test(nonce)
        )
          return refuse();
        const handshake = createHostHandshake(webSecurityCrypto);
        const channel = handshake.accept(clientKey);
        if (!channel) return refuse();
        const hostKey = handshake.publicKey;
        const signature = options.attest(PRIVATE_RELAY_CHANNEL_TAG, [
          options.origin,
          options.route,
          nonce,
          clientKey,
          hostKey,
        ]);
        if (!signature) return refuse();
        exchange = createPrivateRelayExchange(
          options.origin,
          channel,
          { send: (frame) => options.send(frame), fail: refuse },
          (request) => options.fetch(request),
        );
        clearTimeout(timer);
        options.send(relayEncoder.encode(JSON.stringify({ type: 'channel', hostKey, signature })));
      } catch {
        refuse();
      }
    },
    dispose,
  };
}
