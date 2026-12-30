import { createHash } from 'node:crypto';

import { sha256 } from '../../src/services/runtimeIdentity';

it('keeps synchronous runtime identities compatible across UTF-8 and SHA-256 block boundaries', () => {
  for (const value of ['', 'abc', '文🌍\ud800', ...[55, 56, 63, 64, 65, 1024].map((n) => 'a'.repeat(n))]) {
    expect(sha256(value)).toBe(createHash('sha256').update(value).digest('hex'));
  }
  const bytes = Uint8Array.of(0, 128, 255, 1).subarray(1, 3);
  expect(sha256(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
});
