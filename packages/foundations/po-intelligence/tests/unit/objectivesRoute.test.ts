import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import route from '../../src/extensions/(backend)/api/objectives/route.server';
import { OBJECTIVE_BOOK_ADMIN_CONTRACT } from '../../src/services/objectiveBook/open';

it('names each holder by the assistant, awake or asleep, without repeating the position or leaking a session ID', async () => {
  const position = (id: string, title: string, holderSessionId?: string) => ({
    id,
    title,
    workspaceId: 'sales',
    tenure: 1,
    ...(holderSessionId === undefined ? {} : { holderSessionId }),
  });
  const positions = [
    position('lead', 'Director of Sales', 'awake'),
    position('money', 'Finance lead', 'asleep'),
    position('plain', 'Closer', 'untitled'),
    position('open', 'Buyer'),
  ];
  const services = new Map<string, unknown>([
    [PO_POSITIONS_CONTRACT.key, { list: () => positions }],
    [OBJECTIVE_BOOK_ADMIN_CONTRACT.key, { decisions: { waitingFor: async () => [] } }],
  ]);
  const scope = { resolve: (contract: { key: string }) => services.get(contract.key) };
  const api = await Effect.runPromise(Effect.provideService(route.make, PO_SERVER_SCOPE_CONTRACT, scope as never));
  const handler = api.start({
    scope: 'host',
    sessionService: {
      scopes: () => [
        { sessionId: 'awake', name: 'Pipeline review', assistantLabel: 'Mira · Director of Sales' },
        { sessionId: 'untitled', name: 'release' },
      ],
      dormant: () => [{ sessionId: 'asleep', name: 'Budget', assistantLabel: 'Noor · Finance lead' }],
    },
  } as never);
  const headers = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
  const reply = await handler.fetch(new Request('http://po/decisions', { headers }));
  const text = await reply.text();
  expect(JSON.parse(text).positions.map((row: { holder?: { name: string } }) => row.holder?.name)).toEqual([
    'Mira',
    'Noor',
    'release',
    undefined,
  ]);
  for (const id of ['awake', 'asleep', 'untitled']) expect(text).not.toContain(id);
});
