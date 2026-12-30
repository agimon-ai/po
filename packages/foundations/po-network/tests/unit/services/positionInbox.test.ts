import type { PoPosition, PoPositionInboxItem, PoPositionInboxNotice } from '@agimon-ai/po-core/hubChannel';
import { expect, it, vi } from 'vitest';

import { createPositionInbox } from '../../../src/services/positionInbox';

const position = (id: string, tenure = 1): PoPosition => ({
  id,
  title: id,
  workspaceId: 'repo',
  role: 'member',
  tenure,
  tenureOpen: true,
  revision: 1,
});
const item = (id: string, revision = 1): PoPositionInboxItem => ({
  id,
  revision,
  kind: 'decision',
  title: `Item ${id}`,
});

function setup() {
  const seats = new Map([['mira', position('sales')]]);
  const open = new Map<string, PoPositionInboxItem[]>([
    ['sales', [item('a')]],
    ['ops', [item('secret')]],
  ]);
  const onError = vi.fn();
  const inbox = createPositionInbox({
    verifyCaller: ({ sessionId, main }) => {
      const seat = seats.get(sessionId);
      if (!main) return { ok: false, reason: 'not-main' };
      return seat ? { ok: true, position: seat } : { ok: false, reason: 'not-assigned' };
    },
    onError,
  });
  const openFor = vi.fn(async (seat: PoPosition) => open.get(seat.id) ?? []);
  const source = inbox.registerInboxSource({ id: 'decisions', openFor });
  const notices: PoPositionInboxNotice[] = [];
  const notify = vi.fn(async (notice: PoPositionInboxNotice) => {
    notices.push(notice);
  });
  return { seats, open, onError, inbox, source, openFor, notices, notify };
}
const main = { sessionId: 'mira', main: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

it('reads only the caller position inbox', async () => {
  const f = setup();
  const read = await f.inbox.inbox(main);
  expect(read).toMatchObject({ ok: true, position: { id: 'sales' }, items: [{ id: 'a', source: 'decisions' }] });
  expect(JSON.stringify(read)).not.toContain('secret');
  expect(await f.inbox.inbox({ ...main, main: false })).toEqual({ ok: false, reason: 'not-main' });
  expect(await f.inbox.inbox({ sessionId: 'stranger', main: true })).toEqual({ ok: false, reason: 'not-assigned' });
});

it('notifies once per item revision without putting item text in the notice', async () => {
  const f = setup();
  f.inbox.attachInbox('mira', f.notify);
  await settle();
  f.source.changed();
  await settle();
  expect(f.notices).toEqual([
    {
      requestId: 'position-inbox:decisions:a:1:sales:1',
      kind: 'decision',
      positionId: 'sales',
      positionTitle: 'sales',
    },
  ]);
  f.open.set('sales', [item('a', 2)]);
  f.source.changed();
  await settle();
  expect(f.notices.map((notice) => notice.requestId)).toEqual([
    'position-inbox:decisions:a:1:sales:1',
    'position-inbox:decisions:a:2:sales:1',
  ]);
});

it('stops a delivery when the holder changes while a source is read', async () => {
  const f = setup();
  f.openFor.mockImplementationOnce(async () => {
    f.seats.delete('mira');
    return [item('a')];
  });
  f.inbox.attachInbox('mira', f.notify);
  await settle();
  expect(f.notify).not.toHaveBeenCalled();
  f.seats.set('mira', position('sales'));
  f.openFor.mockImplementationOnce(async () => {
    f.seats.set('mira', position('sales', 2));
    return [item('a')];
  });
  expect(await f.inbox.inbox(main)).toEqual({ ok: false, reason: 'tenure-ended' });
});

it('sends waiting items to whoever fills the position next', async () => {
  const f = setup();
  f.seats.delete('mira');
  f.inbox.attachInbox('noor', f.notify);
  await settle();
  expect(f.notify).not.toHaveBeenCalled();
  f.seats.set('noor', position('sales', 2));
  f.inbox.refresh();
  await settle();
  expect(f.notices.map((notice) => notice.requestId)).toEqual(['position-inbox:decisions:a:1:sales:2']);
});

it('reports an unreadable source instead of an empty inbox, and retries a failed notice', async () => {
  const f = setup();
  f.openFor.mockRejectedValueOnce(new Error('offline'));
  expect(await f.inbox.inbox(main)).toMatchObject({ ok: true, items: [], unavailable: ['decisions'] });
  f.notify.mockRejectedValueOnce(new Error('session busy'));
  f.inbox.attachInbox('mira', f.notify);
  await settle();
  expect(f.notices).toEqual([]);
  f.inbox.refresh();
  await settle();
  expect(f.notices).toHaveLength(1);
  expect(f.onError).toHaveBeenCalledTimes(2);
});

it('refuses a duplicate source and stays silent after detach, dispose and close', async () => {
  const f = setup();
  expect(() => f.inbox.registerInboxSource({ id: 'decisions', openFor: f.openFor })).toThrow('already registered');
  const detach = f.inbox.attachInbox('mira', f.notify);
  detach();
  await settle();
  f.source.dispose();
  expect(await f.inbox.inbox(main)).toMatchObject({ ok: true, items: [] });
  await f.inbox.close();
  f.inbox.refresh();
  await settle();
  expect(f.notify).not.toHaveBeenCalled();
});
