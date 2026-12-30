// @scaffold-generated
/** Redacts chunked text without emitting a fragment of a secret split across chunks. */
export interface SecretRedactionStream {
  /** Returns the redacted text that is safe to emit; a possible secret prefix is held back. */
  write(chunk: string): string;
  /** Returns the redacted remainder. Call once when the source ends. */
  flush(): string;
}
