import { expect, it, vi } from 'vitest';

import { blockerOrigin } from '../../../src/services/blockerAuthority';
import { blockerProjection } from '../../../src/services/blockerProjection';

it('refuses cross-session reads before invoking the owner and rechecks tenure after the read', async () => {
  const origin = blockerOrigin('w', 's');
  const service = { list: vi.fn().mockResolvedValue({ coverage: { state: 'ready' }, records: [] }) };
  const access = { origin: vi.fn(() => origin), service: () => service };
  const project = blockerProjection(access);
  await expect(project({ authorityPartition: 'other', limit: 2 })).rejects.toThrow('denied');
  expect(service.list).not.toHaveBeenCalled();
  access.origin.mockReturnValueOnce({ ...origin, seat: { positionId: 'p', tenureId: '1' } });
  await expect(project({ authorityPartition: origin.authorityPartition, limit: 2 })).rejects.toThrow('changed');
});

it('exposes bounded relationships without text and distinguishes unavailable from partial', async () => {
  const origin = blockerOrigin('w', 's');
  const request = { authorityPartition: origin.authorityPartition, limit: 50 };
  const item = {
    id: 'b',
    origin,
    action: 'private action',
    state: 'open',
    nextRetryAt: 10,
    nextEscalationAt: 30,
    links: [
      {
        entity: {
          authorityPartition: origin.authorityPartition,
          kind: 'task',
          workspaceId: 'w',
          sessionId: 's',
          taskId: 1,
        },
        relation: 'blocks',
      },
      { entity: { authorityPartition: 'other' }, relation: 'blocks' },
    ],
  };
  const service = {
    list: vi.fn().mockResolvedValue({
      coverage: { state: 'ready' },
      records: [
        item,
        { ...item, state: 'cancelled', id: 'b2' },
        { ...item, origin: { ...origin, workspaceId: 'other' } },
      ],
    }),
  };
  const project = blockerProjection({ origin: () => origin, service: () => service });
  const page = await project(request);
  expect(page.coverage.state).toBe('partial');
  expect(JSON.stringify(page.records)).not.toContain('private action');
  expect(JSON.stringify(page.records)).not.toContain('other');
  expect(page.records.filter((r) => r.kind === 'edge' && r.relation === 'due')).toHaveLength(2);
  service.list.mockResolvedValueOnce({ coverage: { state: 'unavailable' }, records: [] });
  await expect(project(request)).rejects.toThrow('unavailable');
  await expect(blockerProjection({ origin: () => origin, service: () => undefined })(request)).rejects.toThrow(
    'unavailable',
  );
});
