import { createRequire } from 'node:module';

import { Type } from 'typebox';
import { expect, it } from 'vitest';

// Built entries on purpose: a CommonJS caller and an ESM caller must speak the same wire, including call aborts.
const require = createRequire(import.meta.url);
type TransportEntry = typeof import('../../dist/protocolTransport.mjs');
type SessionEntry = typeof import('../../dist/sessionProtocol.mjs');

it('serves an ESM-built server to a CJS-built client, including call aborts', async () => {
  const esm: TransportEntry = await import('../../dist/protocolTransport.mjs');
  const cjs = require('../../dist/protocolTransport.cjs') as TransportEntry;
  const { definePoContract, createLiveValue } = (await import('../../dist/sessionProtocol.mjs')) as SessionEntry;
  const { memoryLinkPair } = esm;

  const Waiter = definePoContract('po.test.singleton', {
    version: 1,
    params: {},
    state: { count: Type.Number() },
    methods: { wait: { result: Type.String() } },
  });
  let aborted = false;
  const server = esm.poProtocol.createServer<{ user: string }>({ name: 'singleton' });
  server.serve(Waiter, () => ({
    count: createLiveValue(1),
    wait: (call) =>
      new Promise<string>((_, reject) => {
        call.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }),
  }));
  const client = cjs.poProtocol.createClient({
    openLink: async () => {
      const [serverEnd, clientEnd] = memoryLinkPair();
      server.accept(serverEnd, { user: 'ada' });
      return clientEnd;
    },
  });
  try {
    await client.connect();
    const ref = await client.get(Waiter, {});
    expect(ref.count.value).toBe(1);
    const controller = new AbortController();
    const call = ref.wait({ signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(call).rejects.toBeInstanceOf(Error);
    await expect.poll(() => aborted).toBe(true);
  } finally {
    client.dispose();
    await server.close();
  }
});
