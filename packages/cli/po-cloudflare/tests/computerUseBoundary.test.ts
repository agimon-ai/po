import { describe, expect, it } from 'vitest';

import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';
import { createQuickJsIsolate } from '../src/composition/isolate';
import { CLOUD_PARITY_LEDGER } from '../src/composition/parityPolicy';

describe('Cloud desktop boundary', () => {
  it('never projects native desktop control into the server or browser', () => {
    const desktop = '@agimon-ai/po-computer-use';
    expect(CLOUD_PARITY_LEDGER.find((entry) => entry.packageName === desktop)).toMatchObject({
      delivery: 'host-only',
      target: 'excluded',
      exception: expect.stringMatching(/host/i),
    });
    expect([...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES]).not.toContain(desktop);
  });

  it('does not provide desktop or Node globals to computational scripts', async () => {
    const isolate = createQuickJsIsolate();
    expect(isolate.liveObjects).toBe(false);
    await expect(
      isolate.run({
        source: 'return [typeof computer, typeof desktop, typeof process, typeof require];',
        globals: {},
        deadlineMs: 5000,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ ok: true, value: Array(4).fill('undefined') });
  });
});
