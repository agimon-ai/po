import { expect, it, vi } from 'vitest';

import { createPositionService } from '../../../src/services/positionService';
import type { PositionSession } from '../../../src/services/positionService/type';
import type { PositionChange } from '../../../src/services/positionStore/type';
import { positionDatabase } from '../../positionDatabase';

const save = (id: string, reportsTo?: string): PositionChange => ({
  kind: 'save',
  position: { id, title: id, workspaceId: 'repo', role: 'member', ...(reportsTo ? { reportsTo } : {}) },
});
const assign = (positionId: string, sessionId: string): PositionChange => ({ kind: 'assign', positionId, sessionId });

async function setup() {
  const connection = await positionDatabase();
  const sessions = new Map<string, PositionSession>([
    ['mira', { state: 'live', trusted: true, workspaceId: 'repo' }],
    ['noor', { state: 'dormant', trusted: true, workspaceId: 'repo' }],
  ]);
  const onError = vi.fn();
  const open = () =>
    createPositionService({
      connection,
      session: (id) => sessions.get(id),
      workspaces: () => [{ id: 'repo', home: true, available: true }],
      onError,
    });
  const service = await open();
  await service.apply(0, [
    save('director'),
    save('sales', 'director'),
    assign('director', 'noor'),
    assign('sales', 'mira'),
  ]);
  const trust = (id: string, trusted: boolean) => {
    sessions.set(id, { state: 'live', trusted });
    service.trustChanged(id, trusted);
  };
  return { connection, sessions, service, trust, onError, open };
}
const main = (sessionId: string) => ({ sessionId, main: true });

it('lets only the main agent of the trusted assistant in the position act', async () => {
  const { service, sessions } = await setup();
  expect(service.verifyCaller(main('mira'))).toMatchObject({ ok: true, position: { id: 'sales', tenure: 1 } });
  expect(service.verifyCaller({ sessionId: 'mira', main: false })).toEqual({ ok: false, reason: 'not-main' });
  expect(service.verifyCaller(main('stranger'))).toEqual({ ok: false, reason: 'not-assigned' });
  // The live marker is read on the call, even before any trust event arrives.
  sessions.set('mira', { state: 'live', trusted: false });
  expect(service.verifyCaller(main('mira'))).toEqual({ ok: false, reason: 'not-trusted' });
});

it('ends authority at once when trust is removed, and a restored trust starts a new tenure', async () => {
  const { service, trust } = await setup();
  const changed = vi.fn();
  service.onChanged(changed);
  trust('mira', false);
  trust('mira', true);
  // Trust is back, but the old tenure ended and the new one is not saved yet.
  expect(service.verifyCaller(main('mira'))).toEqual({ ok: false, reason: 'tenure-ended' });
  await service.apply(3, []).catch(() => undefined);
  expect(service.verifyCaller(main('mira'))).toMatchObject({ ok: true, position: { tenure: 2 } });
  expect(changed).toHaveBeenCalledTimes(2);
});

it('routes to a sleeping supervisor and to the owner once that seat is vacant', async () => {
  const { service, trust } = await setup();
  expect(service.route('sales').steps).toMatchObject([{ sessionId: 'noor', state: 'dormant', tenure: 1 }]);
  trust('noor', false);
  await service.close();
  expect(service.route('sales')).toMatchObject({ steps: [], endedBy: 'top' });
});

it('keeps a session unable to act when the write that ends its tenure fails', async () => {
  const { service, trust, connection, sessions, onError } = await setup();
  const transaction = vi.spyOn(connection, 'transaction').mockRejectedValueOnce(new Error('disk full'));
  trust('mira', false);
  await service.close();
  expect(onError).toHaveBeenCalledOnce();
  transaction.mockRestore();
  sessions.set('mira', { state: 'live', trusted: true });
  expect(service.verifyCaller(main('mira'))).toEqual({ ok: false, reason: 'tenure-ended' });
});

it('reconciles trust that changed while the service was closed', async () => {
  const { sessions, open } = await setup();
  sessions.set('mira', { state: 'dormant', trusted: false });
  sessions.delete('noor');
  const service = await open();
  service.reconcile();
  await service.close();
  expect(service.positionOf('mira')).toMatchObject({ tenure: 1, tenureOpen: false });
  expect(service.positionOf('noor')).toMatchObject({ tenure: 1, tenureOpen: true });
  expect(service.route('sales').steps).toEqual([]);
});

it('refuses a stale save, reports a failing listener and stops notifying after unsubscribe', async () => {
  const { service, onError } = await setup();
  const stop = service.onChanged(() => {
    throw new Error('listener');
  });
  await expect(service.apply(0, [save('ops')])).rejects.toMatchObject({ name: 'PositionRevisionError' });
  expect((await service.apply(1, [save('ops')])).positions).toHaveLength(3);
  expect(onError).toHaveBeenCalledOnce();
  stop();
  await service.apply(2, [save('hr')]);
  expect(onError).toHaveBeenCalledOnce();
  expect(service.snapshot().revision).toBe(3);
  expect(service.list()).toHaveLength(4);
});
