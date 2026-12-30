import { createLiveValue, definePoContract, memoryLinkPair, PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
} from '../src/services/poTransport';

const Counter = definePoContract('po.test.reloading-counter', {
  version: 1,
  params: { id: Type.String() },
  state: { count: Type.Number() },
  methods: {},
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function connect(refusals: number) {
  let attempts = 0;
  const server = createProtocolServer<{ user: string }>({ name: 'reloading' });
  server.serve(Counter, () => {
    attempts += 1;
    // The plugin behind the object is swapping generations for the first `refusals` holds.
    if (attempts <= refusals)
      throw new PoProtocolError({ code: RELOADING, message: 'The plugin is reloading. Try again.' });
    return { count: createLiveValue(attempts) };
  });
  const client = createProtocolClient({
    name: 'reloading-client',
    openLink: async () => {
      const [serverEnd, clientEnd] = memoryLinkPair();
      server.accept(serverEnd, { user: 'u' });
      return clientEnd;
    },
  });
  cleanups.push(
    () => client.dispose(),
    () => server.close(),
  );
  return { client, attempts: () => attempts };
}

describe('idempotent hold retry on RELOADING', () => {
  it('retries a hold once when the server answers reloading, then goes live on the new generation', async () => {
    const { client, attempts } = connect(1);
    await client.connect();
    const ref = await client.get(Counter, { id: 'a' });
    expect(ref.status).toBe('live');
    expect(ref.count.value).toBe(2);
    expect(attempts()).toBe(2);
  });

  it('ends the hold with the reloading failure when the retry is refused too', async () => {
    const { client, attempts } = connect(2);
    await client.connect();
    await expect(client.get(Counter, { id: 'a' })).rejects.toMatchObject({ code: RELOADING });
    expect(attempts()).toBe(2);
  });
});
