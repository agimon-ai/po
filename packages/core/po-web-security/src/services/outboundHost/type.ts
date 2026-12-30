/** Which outbound destinations a server-side fetch on a person's behalf may reach. */
export interface OutboundHostPolicy {
  /** Allowed URL schemes, such as `['https:']`. */
  readonly protocols: readonly ('https:' | 'http:')[];
  /** Hosts refused together with every subdomain, such as the issuer's own zone. */
  readonly blockedHosts?: readonly string[];
}

/** The policy plus the limits `guardedFetch` enforces on each response. */
export interface GuardedFetchOptions extends OutboundHostPolicy {
  /** Largest response body accepted, in bytes. */
  readonly maxBytes: number;
  /** Deadline for the request and its whole body. */
  readonly timeoutMs: number;
  /** The underlying fetch. Defaults to the global one. */
  readonly fetch?: typeof fetch;
}
