import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { assertCoordinatorStartScope, canSessionsCommunicate, sessionCoordinates } from '@agimon-ai/po-session';
import { expect, it, vi } from 'vitest';

import { createPositionService } from '../../src/services/positionService';
import type { PositionChange } from '../../src/services/positionStore/type';
import { positionDatabase } from '../positionDatabase';

const layers = ['ceo', 'director', 'manager', 'lead', 'worker'] as const;

/** Five positions in five unrelated repositories: no shared coordinator, group, parent or file. */
async function company() {
  const workspaces = layers.map((layer) => ({ id: `repo-${layer}`, home: false, available: true }));
  const service = await createPositionService({
    connection: await positionDatabase(),
    session: (id) => ({ state: 'live', trusted: true, workspaceId: `repo-${id}` }),
    workspaces: () => workspaces,
    onError: (error) => {
      throw error;
    },
  });
  const changes = layers.flatMap((layer, index): PositionChange[] => [
    {
      kind: 'save',
      position: {
        id: layer,
        title: layer,
        workspaceId: `repo-${layer}`,
        role: 'lead',
        ...(index ? { reportsTo: layers[index - 1] } : {}),
      },
    },
    { kind: 'assign', positionId: layer, sessionId: layer },
  ]);
  return { service, changes };
}

it('only connects adjacent chart positions and never grants cross-repository starts', async () => {
  const { service, changes } = await company();
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn() } as never,
    positions: () => service,
    communicationPolicy: canSessionsCommunicate,
    coordinationPolicy: sessionCoordinates,
  });
  try {
    for (const id of layers) {
      const workspaceId = 'repo-' + id;
      hub.registerWorkspace({ id: workspaceId, root: '/' + workspaceId });
      hub.register({
        id,
        name: id,
        workspaceId,
        cwd: '/' + workspaceId,
        createdAt: 'now',
        sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
        host: { runtime: { exited: new Promise(() => {}) }, onPresentationFrame: () => () => {} } as never,
      });
    }
    const can = hub.sessionService.canCommunicate!;
    expect(can('worker', 'lead')).toBe(false);
    await service.apply(0, changes);
    expect(service.route('worker').steps.map((step) => step.positionId)).toEqual([
      'lead',
      'manager',
      'director',
      'ceo',
    ]);
    for (const [i, source] of layers.entries()) {
      for (const [j, target] of layers.entries()) {
        expect(can(source, target)).toBe(Math.abs(i - j) === 1);
        if (source === target) continue;
        expect(() =>
          assertCoordinatorStartScope('repo-' + source, undefined, { id: 'repo-' + target }, false),
        ).toThrow();
      }
    }
    await service.apply(1, [{ kind: 'assign', positionId: 'lead', sessionId: null }]);
    expect(can('worker', 'lead')).toBe(false);
    expect(can('worker', 'manager')).toBe(false);
  } finally {
    await hub.close();
    await service.close();
  }
});

it('reroutes waiting work when the chart changes', async () => {
  const { service, changes } = await company();
  await service.apply(0, changes);
  await service.apply(1, [{ kind: 'assign', positionId: 'lead', sessionId: null }]);
  expect(service.route('worker')).toMatchObject({
    skipped: [{ positionId: 'lead', reason: 'vacant' }],
    steps: [{ positionId: 'manager' }, { positionId: 'director' }, { positionId: 'ceo' }],
  });
});
