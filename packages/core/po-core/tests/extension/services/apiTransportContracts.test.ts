import { createLiveValue, type ProtocolLink } from '@agimon-ai/po-contract';
import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
  memoryLinkPair,
} from '@agimon-ai/po-transport';
import type { TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import { builtinApiContract } from '../../../src/schemas/builtinApiContracts';
import { PoHubContract } from '../../../src/schemas/protocolHubContract';
import { CHORD_WIRE_VERSION } from '../../../src/schemas/transportApiContracts';
import { createApiDocuments, canonicalContractJson } from '../../../src/services/apiContracts';

const documents = createApiDocuments([
  {
    scope: 'host',
    preset: 'test',
    activeLayers: [],
    compiled: {
      version: 1,
      generation: 'test',
      fingerprint: 'a'.repeat(64),
      packages: [
        {
          packageName: 'test',
          packageVersion: 'test',
          scopes: ['host'],
          owners: [{ preset: 'test', layer: 'default' }],
          contract: builtinApiContract,
        },
      ],
    },
  },
]);
const exported = JSON.parse(canonicalContractJson(documents.asyncapi)) as {
  components: { schemas: Record<string, { schema: TSchema }> };
};
const accepts = (name: string, value: unknown) =>
  Check(exported.components.schemas[`test.host.${name}.input`]!.schema, value);

/** Records every message one end of a link sends, as parsed JSON. */
function recording(link: ProtocolLink, sent: unknown[]): ProtocolLink {
  const decoder = new TextDecoder();
  return {
    send(message) {
      sent.push(JSON.parse(decoder.decode(message)));
      link.send(message);
    },
    onMessage: (listener) => link.onMessage(listener),
    onClose: (listener) => link.onClose(listener),
    close: () => link.close(),
  };
}

it('validates real client and server protocol messages against the serialized AsyncAPI schemas', async () => {
  expect(documents.manifest.protocols.chord).toBe(CHORD_WIRE_VERSION);
  const clientMessages: unknown[] = [];
  const serverMessages: unknown[] = [];
  const server = createProtocolServer<{ owner: string }>({ name: 'test' });
  server.serve(PoHubContract, () => ({
    sessions: createLiveValue({}),
    workspaces: createLiveValue({}),
    pending: createLiveValue([]),
    compositions: createLiveValue({}),
    readHome: async () => ({ total: 0 }) as never,
    invoke: async () => {
      throw new Error('no plugin');
    },
    ackNotice: async () => undefined,
  }));
  const client = createProtocolClient({
    openLink: async () => {
      const [down, up] = memoryLinkPair();
      server.accept(recording(down, serverMessages), { owner: 'owner' });
      return recording(up, clientMessages);
    },
  });
  await client.connect();
  const hub = await client.get(PoHubContract, {});
  await expect(hub.readHome({})).resolves.toEqual({ total: 0 });
  await expect(hub.invoke({ mount: { scope: 'host' }, service: 'x', method: 'y', input: null })).rejects.toThrow();
  hub.release();
  client.dispose();
  await server.close();

  expect(clientMessages.length).toBeGreaterThan(0);
  expect(serverMessages.length).toBeGreaterThan(0);
  for (const message of clientMessages) expect(accepts('chord.client', message), JSON.stringify(message)).toBe(true);
  for (const message of serverMessages) expect(accepts('chord.server', message), JSON.stringify(message)).toBe(true);
  expect(accepts('chord.client', { t: 'call' })).toBe(false);
});
