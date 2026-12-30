/** Identifies one approved call: the session, the hook that asked, the operation, and the content pin it approved. */
export interface GrantKey {
  readonly sessionId: string;
  /** The hook owner that required the approval. */
  readonly owner: string;
  readonly operationName: string;
  /** Fingerprint of the exact content the person approved. */
  readonly pin: string;
}

export interface GrantLedgerOptions {
  readonly now?: () => number;
  /** How long a minted grant stays usable. Defaults to 15 minutes. */
  readonly ttlMs?: number;
  /** Most live grants one session holds; minting past it drops the oldest. Defaults to 64. */
  readonly maxPerSession?: number;
}

/** Single-use grants minted when a person approves a `grant` request and spent by the retried call. */
export interface GrantLedger {
  mint(key: GrantKey): void | Promise<void>;
  /** True once per minted grant: removal is synchronous, so of two concurrent consumers exactly one succeeds. */
  consume(key: GrantKey): boolean;
  /** Non-destructive check for every grant key in order, used before final admission and commit. */
  checkAll(keys: readonly GrantKey[]): Promise<readonly boolean[]>;
  /** Atomically consumes every grant key in one batch, returning false (spending none) if any is missing or expired. */
  commitAll(keys: readonly GrantKey[]): Promise<boolean>;
  /** Drops every grant of a session, called when the session is disposed. */
  clear(sessionId: string): void | Promise<void>;
}
