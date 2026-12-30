/** The Cloud relay's per-host route. The host id inside it is never an origin substitute. */
export const PRIVATE_RELAY_ROUTE = /^\/api\/private-relay\/[\w-]{1,128}\/[\w.:-]{1,128}$/u;
export const PRIVATE_RELAY_CAPABILITY = /^[A-Za-z0-9_-]{43}$/u;

/** The shared relay adapter marks a refused host identity, capability or relay origin with this code. */
export const RELAY_TRUST_ERROR_CODE = 'ERR_PO_RELAY_TRUST';

/**
 * A refusal of the relay's origin or the host's identity. Retrying or falling back would weaken it. The
 * message prefix also counts, because a socket error can reach a caller as a bare message.
 */
export function isRelayTrustError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === RELAY_TRUST_ERROR_CODE ||
    (typeof message === 'string' && message.startsWith(`${RELAY_TRUST_ERROR_CODE}: `))
  );
}
