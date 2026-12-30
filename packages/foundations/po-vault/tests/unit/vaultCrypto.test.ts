import { createCipheriv } from 'node:crypto';

import { expect, it } from 'vitest';

import { open, packBox, randomKey, seal, unpackBox } from '../../src/services/vaultCrypto';

it('preserves the native AES-256-GCM layout, AAD and UTF-8 BOM', async () => {
  const key = randomKey();
  const text = '\uFEFF秘密';
  const aad = 'scope\0clé';
  const box = await seal(key, text, aad);
  const native = createCipheriv('aes-256-gcm', key, box.iv);
  native.setAAD(new TextEncoder().encode(aad));
  const ciphertext = [...native.update(text, 'utf8'), ...native.final()];
  const bytes = Uint8Array.of(...box.iv, ...native.getAuthTag(), ...ciphertext);
  expect(packBox(box)).toEqual(bytes);
  expect(await open(key, unpackBox(bytes)!, aad)).toBe(text);
  expect((await seal(key, text, aad)).iv).not.toEqual(box.iv);
});

it('rejects malformed keys and framing and never returns unauthenticated text', async () => {
  const key = randomKey();
  const box = await seal(key, 'secret', 'entry');
  await expect(seal(key.subarray(1), 'secret', 'entry')).rejects.toThrow(RangeError);
  expect(await open(randomKey(), box, 'entry')).toBeUndefined();
  expect(await open(key, box, 'other')).toBeUndefined();
  expect(await open(key, { ...box, tag: box.tag.subarray(1) }, 'entry')).toBeUndefined();
  expect(await open(key, { ...box, iv: box.iv.subarray(1) }, 'entry')).toBeUndefined();
  box.tag[0] ^= 1;
  expect(await open(key, box, 'entry')).toBeUndefined();
});
