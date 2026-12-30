import type { PoContract, ProtocolLink } from '@agimon-ai/po-contract';
import type { PoProtocolServer, PoProtocolService } from '@agimon-ai/po-transport';
import { expect, it, vi } from 'vitest';

import type { HeadlessHub } from '../../../../../src/server/headlessHub';
import { createHeadlessProtocol } from '../../../../../src/server/headlessProtocol';

/** An in-memory protocol service with no wire transport underneath: it records what core asks of the transport. */
function substituteProtocol() {
  const served: string[] = [];
  const accepted: { link: ProtocolLink; principal: Record<string, unknown> }[] = [];
  const server: PoProtocolServer<Record<string, unknown>> = {
    serve: (contract: PoContract) => {
      served.push(contract.name);
    },
    accept: (link, principal) => {
      accepted.push({ link, principal });
    },
    revoke: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const service: Pick<PoProtocolService, 'createServer'> = {
    createServer: vi.fn(() => server) as unknown as PoProtocolService['createServer'],
  };
  return { service, server, served, accepted };
}

it('builds the headless protocol only through the injected protocol service', async () => {
  const substitute = substituteProtocol();
  const hub = {
    snapshot: () => [],
    workspaces: () => [],
    onEvent: () => () => undefined,
    session: () => undefined,
    channelFrames: () => [],
    disconnectChannels: vi.fn(),
  } as unknown as HeadlessHub;

  const protocol = createHeadlessProtocol({ protocol: substitute.service, hub });
  expect(substitute.service.createServer).toHaveBeenCalledOnce();
  expect(substitute.served).toEqual(expect.arrayContaining(['po.hub', 'po.channels']));
  expect(new Set(substitute.served).size).toBe(substitute.served.length);

  const link: ProtocolLink = { send: vi.fn(), onMessage: vi.fn(), close: vi.fn(), onClose: vi.fn() };
  protocol.accept(link);
  expect(substitute.accepted).toHaveLength(1);
  expect(substitute.accepted[0]?.principal).toHaveProperty('connectionId');

  await protocol.close();
  expect(substitute.server.close).toHaveBeenCalledOnce();
});
