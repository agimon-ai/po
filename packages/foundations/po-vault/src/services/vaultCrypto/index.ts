import { Bytes } from 'effect';

import { VAULT_IV_BYTES, VAULT_KEY_BYTES, VAULT_TAG_BYTES } from '../../constants/vault';
import type { SealedBox } from './type';

/** Encrypts UTF-8 plaintext with AES-256-GCM, a fresh 12-byte IV, and authenticated `aad`. */
export async function seal(key: Uint8Array, plaintext: string, aad: string): Promise<SealedBox> {
  if (key.byteLength !== VAULT_KEY_BYTES) throw new RangeError(`Vault key must be ${VAULT_KEY_BYTES} bytes.`);
  const iv = crypto.getRandomValues(new Uint8Array(VAULT_IV_BYTES));
  const encoder = new TextEncoder();
  const secret = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: VAULT_TAG_BYTES * 8 },
      secret,
      encoder.encode(plaintext),
    ),
  );
  return { iv, tag: sealed.subarray(-VAULT_TAG_BYTES), ciphertext: sealed.subarray(0, -VAULT_TAG_BYTES) };
}

/** Decrypts a sealed AES-256-GCM box, returning `undefined` on key, AAD, tag, or framing failure. */
export async function open(key: Uint8Array, box: SealedBox, aad: string): Promise<string | undefined> {
  if (
    key.byteLength !== VAULT_KEY_BYTES ||
    box.iv.byteLength !== VAULT_IV_BYTES ||
    box.tag.byteLength !== VAULT_TAG_BYTES
  ) {
    return undefined;
  }
  try {
    const secret = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: new Uint8Array(box.iv),
        additionalData: new TextEncoder().encode(aad),
        tagLength: VAULT_TAG_BYTES * 8,
      },
      secret,
      new Uint8Array(Bytes.concat([box.ciphertext, box.tag])),
    );
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(plaintext);
  } catch {
    return undefined;
  }
}

/** `iv | tag | ciphertext`, the layout of the stored key check. */
export function packBox(box: SealedBox): Uint8Array {
  return Bytes.concat([box.iv, box.tag, box.ciphertext]);
}

export function unpackBox(bytes: Uint8Array): SealedBox | undefined {
  if (bytes.length <= VAULT_IV_BYTES + VAULT_TAG_BYTES) return undefined;
  return {
    iv: bytes.subarray(0, VAULT_IV_BYTES),
    tag: bytes.subarray(VAULT_IV_BYTES, VAULT_IV_BYTES + VAULT_TAG_BYTES),
    ciphertext: bytes.subarray(VAULT_IV_BYTES + VAULT_TAG_BYTES),
  };
}

export function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(VAULT_KEY_BYTES));
}
