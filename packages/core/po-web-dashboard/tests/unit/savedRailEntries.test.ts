// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import type { SessionMeta } from '../../src/web/stores/sessionsStore';
import { readSavedRail, savedRailTargets, useSavedRailEntries } from '../../src/web/stores/useSavedRailEntries';

const fetchSummary = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: fetchSummary } }));
vi.mock('@agimon-ai/po-core/web', () => ({ sessionApiPath: (id: string) => '/api/workspaces/w/sessions/' + id }));
vi.mock('../../src/web/stores/sessionsStore', () => ({ sessionsStore: {} }));

it('bounds the rail and prioritizes selected, pinned and workspace rows without reading live or denied rows', () => {
  const order = Array.from({ length: 24 }, (_, i) => String(i));
  const entries = Object.fromEntries(
    order.map((id) => [
      id,
      {
        attach: id === '2' ? 'refused' : 'closed',
        summary: { workspaceId: id === '18' ? 'selected' : 'other', dormant: id !== '1' },
      },
    ]),
  ) as Record<string, SessionMeta>;
  const targets = savedRailTargets(order, entries, '23', 'selected', ['22', '2', '1']);
  expect(targets).toHaveLength(12);
  expect(targets.slice(0, 5)).toEqual(['23', '22', '18', '0', '3']);
});

it('uses two concurrent summary GETs and accepts only validated fields, never activity status', async () => {
  let pending = 0,
    peak = 0;
  fetchSummary.mockImplementation(async (path: string) => {
    peak = Math.max(peak, ++pending);
    await Promise.resolve();
    pending--;
    if (path.includes('/2/')) return new Response(null, { status: 404 });
    return Response.json({ git: { branch: 'dev', dirty: true }, updatedAt: 'invalid', phase: 'running' });
  });
  const controller = new AbortController();
  const result = await readSavedRail(['1', '2', '3'], controller.signal);
  expect(peak).toBe(2);
  expect(result.size).toBe(2);
  expect(result.get('1')).toEqual({ git: { branch: 'dev', dirty: true } });
  expect(fetchSummary.mock.calls.map(([path]) => path)).toEqual(
    ['1', '2', '3'].map((id) => '/api/workspaces/w/sessions/' + id + '/summary'),
  );
  controller.abort();
  await readSavedRail(['4'], controller.signal);
  expect(fetchSummary).toHaveBeenCalledTimes(3);
});
vi.mock('@tanstack/react-store', () => ({ useStore: () => ({ default: 1 }) }));

it('keeps saved fields through wake, accepts background activity and ignores superseded reads', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  const git = { branch: 'saved', dirty: false };
  const updatedAt = '2026-12-01T00:00:00Z';
  let current!: Record<string, SessionMeta>;
  function View({ row, owner }: { row: SessionMeta; owner: string }) {
    current = useSavedRailEntries(['other'], { other: row }, 'selected', 'w', [], owner);
    return null;
  }
  const render = async (summary: Partial<SessionMeta['summary']>, owner = 'a') => {
    const row = { attach: 'attached', summary: { workspaceId: 'w', dormant: true, ...summary } } as SessionMeta;
    await act(async () => {
      root.render(createElement(View, { row, owner }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    return current.other!.summary;
  };
  try {
    fetchSummary.mockResolvedValueOnce(Response.json({ git, updatedAt }));
    expect(await render({})).toMatchObject({ git, updatedAt });
    const activity = { label: 'background' };
    expect(await render({ dormant: false, activity })).toMatchObject({ git, updatedAt, activity });
    fetchSummary.mockResolvedValueOnce(
      Response.json({ git: { ...git, branch: 'older' }, updatedAt: '2026-11-30T00:00:00Z' }),
    );
    expect(await render({})).toMatchObject({ git, updatedAt });
    expect(await render({ dormant: false, activity: { label: 'finished' } })).toMatchObject({
      git,
      updatedAt,
      activity: { label: 'finished' },
    });
    const live = { git: { ...git, dirty: true }, updatedAt: '2026-12-02T00:00:00Z' };
    let finish!: (response: Response) => void;
    fetchSummary.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    expect(await render(live)).toMatchObject(live);
    expect(await render({ dormant: false, ...live })).toMatchObject(live);
    await act(async () => {
      finish(Response.json({ git: live.git, updatedAt: live.updatedAt }));
    });
    expect(await render({ dormant: false })).toMatchObject({ git, updatedAt });
    expect((await render({ dormant: false }, 'b')).git).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
