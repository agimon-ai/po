import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { HomeSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { expect, it, vi } from 'vitest';

import { healthModel } from '../../../src/extensions/(frontend)/_lib/healthModel';
import { OBJECTIVE_BOOK_CONTRACT } from '../../../src/services/objectiveBook/open';
import { healthChannel } from '../../../src/services/operationalHealth/home';

it('checks live tenancy and only emits opaque own objective risks', async () => {
  const session = { sessionId: 's', workspaceId: 'w', cwd: '/' };
  const position = { id: 'p', holderSessionId: 's', workspaceId: 'w', tenureOpen: true, tenure: 1, revision: 1 };
  const objective = {
    key: { ownerId: 'p', ownerType: 'position', objectiveId: 'private' },
    numberSource: 'own',
    revision: 1,
    createdAt: 1,
  };
  let changed = () => {};
  const status = vi.fn(async () => ({ objective, state: 'unknown', met: false, period: { end: 1 } }));
  const book = {
    list: async () => [objective, { ...objective, numberSource: 'children' }],
    status,
    onChanged: (fn: () => void) => {
      changed = fn;
      return () => {};
    },
  };
  const chart = { verifyCaller: () => ({ ok: true, position }), onChanged: () => () => {} };
  const scope = {
    follow: (contract: unknown, bind: (v: unknown) => unknown) =>
      bind(contract === OBJECTIVE_BOOK_CONTRACT ? book : chart),
  } as unknown as PoServerScopeService;
  const publish = vi.fn();
  const source = healthChannel(scope).start({ sessions: () => [session], publish } as unknown as Parameters<
    PoHubChannel['start']
  >[0]);
  await vi.waitFor(() => expect(source.homeFor?.(session)?.entities).toHaveLength(1));
  expect(status).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith('s', {});
  expect(source.payloadFor(session)).toBeUndefined();
  expect(source.homeFor?.(session)).toMatchObject({
    coverage: 'partial',
    entities: [{ sessionId: 's', kind: 'failure' }],
  });
  expect(JSON.stringify(source.homeFor?.(session))).not.toContain('private');
  expect(source.homeFor?.({ ...session, workspaceId: 'other' })?.entities).toEqual([]);
  position.tenure++;
  expect(source.homeFor?.(session)?.coverage).toBe('unavailable');
  changed();
  source.close();
  expect(source.homeFor?.(session)?.entities).toEqual([]);
});
it('never treats missing or partial health as an all clear on either platform', () => {
  const t = (_: string, v: string) => v;
  expect(healthModel(undefined, t)).toMatchObject({ summary: 'Health unavailable', hasRisks: false });
  const snapshot = {
    sources: [{ source: 'operational-health', coverage: 'partial', counts: { failure: 1 } }],
    items: [{ source: 'other', kind: 'failure', detail: 'private' }],
  } as unknown as HomeSnapshot;
  expect(healthModel(snapshot, t)).toEqual({
    summary: 'Objectives at risk: 1 · Partial coverage',
    rows: [],
    hasRisks: true,
  });
});
