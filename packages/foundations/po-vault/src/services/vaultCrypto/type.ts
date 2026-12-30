/** One AES-256-GCM encryption: the IV, the authentication tag and the ciphertext. */
export interface SealedBox {
  readonly iv: Uint8Array;
  readonly tag: Uint8Array;
  readonly ciphertext: Uint8Array;
}
