const ROUTE = /^\/api\/private-relay\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_.:-]{1,128}$/u;
const CAPABILITY = /^[A-Za-z0-9_-]{43}$/u;

/**
 * Opt-in outbound relay: the host dials the hosted broker and the broker carries bytes to it, so this
 * computer binds no listener and starts no tunnel. The composition root owns the connection; this package
 * only knows where clients are told to join and how to close it.
 */
export interface PrivateRelayOptions {
  /** The hosted origin clients dial, exactly `https://host[:port]`. Shared by every host, never this computer's own. */
  origin: string;
  /** The broker route naming this host, `/api/private-relay/{org}/{host}`. Reaches clients only through the QR fragment. */
  pairingRoute: string;
  /** The join capability the broker matches against the hash this host proved. Reaches clients only through the QR fragment. */
  capability: string;
  /** Called by `enable()`. A rejection leaves remote access off with the reason. */
  open(): Promise<{ close(reason?: 'time-limit'): void | Promise<void> }>;
}

/** Refuses anything the QR could not safely carry, once, at construction rather than at each pairing. */
export function validatePrivateRelay(options: PrivateRelayOptions): PrivateRelayOptions {
  let origin: URL;
  try {
    origin = new URL(options.origin);
  } catch {
    throw new Error('The private relay origin is not a URL.');
  }
  if (origin.protocol !== 'https:' || origin.origin !== options.origin || origin.username || origin.password)
    throw new Error('The private relay origin must be an exact HTTPS origin.');
  if (!ROUTE.test(options.pairingRoute)) throw new Error('The private relay route is not a broker host route.');
  if (!CAPABILITY.test(options.capability)) throw new Error('The private relay capability is malformed.');
  return options;
}
