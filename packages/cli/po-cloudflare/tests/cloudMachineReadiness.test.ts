import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { cloudExecutionSource } from '../src/composition/cloudExecutionSource';

it('checks live visibility and enrollment before and after C5 probes without exporting the brief', async () => {
  const database = fromSqliteDatabase(await createNodePlatform().sqlite.open(':memory:', BACKGROUND_CONTEXT));
  try {
    const host = { networkId: 'org', hostId: 'node' };
    const target = { ...host, workspaceId: 'w' };
    let allowed = true;
    let rotate = false;
    let generation = 1;
    const dispatch = vi.fn(async () => {
      const observedAt = Date.now();
      if (rotate) generation++;
      return {
        status: 200,
        body: [{ target, generation: 1, observedAt, expiresAt: observedAt + 15000, state: 'busy', capabilities: [] }],
      };
    });
    const service = await cloudExecutionSource({
      database,
      sessionId: 's',
      workspaceId: 'w',
      callingHost: { networkId: 'org', hostId: 'cloud' },
      principal: { issuer: 'issuer', subject: 'owner' },
      parentGeneration: 1,
      current: () => true,
      enabled: true,
      approvals: () => undefined,
      discoveryAllowed: async () => allowed,
      candidates: async () => [
        { host, workspaceId: 'w', operations: ['execution.probe'], grantId: 'g', enrollmentGeneration: generation },
      ],
      dispatch,
    });
    const probe = () =>
      service.readiness({
        kind: 'session',
        workspaceId: 'w',
        name: 'Private',
        brief: 'Secret',
        placement: { mode: 'auto' },
      });
    expect(await probe()).toMatchObject([{ target, state: 'busy' }]);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      host,
      'probe',
      { kind: 'session', workspaceId: 'w', name: 'probe', brief: 'probe', placement: { mode: 'auto' } },
      'g',
      true,
    );
    allowed = false;
    expect(await probe()).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    allowed = true;
    rotate = true;
    expect(await probe()).toEqual([]);
  } finally {
    await database.close();
  }
});
