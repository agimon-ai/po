import { expect, it } from 'vitest';

import { createSessionReview } from '../../src/services/sessionReview/index.edge';
import type { SessionReviewOptions } from '../../src/services/sessionReview/type';

it('installs no automatic hooks and explicitly refuses edge review operations', async () => {
  // Edge must not touch model, filesystem, or state capabilities while constructing.
  const options = new Proxy({} as SessionReviewOptions, {
    get() {
      throw new Error('An unsupported host must not access runtime capabilities.');
    },
  });
  const runtime = await createSessionReview(options);
  const signal = new AbortController().signal;
  expect(runtime.hooks).toEqual([]);
  await expect(runtime.check({ files: ['example.ts'] }, signal)).rejects.toThrow('unsupported');
  await expect(runtime.patterns({ files: ['example.ts'] }, signal)).rejects.toThrow('unsupported');
  await expect(runtime.reviewPending(signal)).rejects.toThrow('unsupported');
  expect(() => runtime.status()).toThrow('unsupported');
  expect(() => runtime.dispose()).not.toThrow();
});
