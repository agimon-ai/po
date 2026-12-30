import { afterEach, expect, it, vi } from 'vitest';

import { createCalendarApi } from '../../../src/services/calendarApi';
import { draft, scopeFixture } from './calendarScopeTestSupport';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const f = await scopeFixture();
  cleanup.push(() => f.store.close());
  const onError = vi.fn();
  const api = createCalendarApi(f.session, onError);
  const mounted = api.start({ scope: 'session', onNotice: vi.fn() });
  const request = (path: string, init?: RequestInit) => mounted.fetch(new Request(`http://calendar${path}`, init));
  return { ...f, request, onError };
}
it('serves scoped targets, creates, updates, actions and history through the actual HTTP API', async () => {
  const f = await fixture();
  expect(await (await f.request('/targets')).json()).toMatchObject({
    owner: f.session.owner,
    sessions: [{ sessionId: 'session' }],
  });
  const created = await f.request('/events', { method: 'POST', body: JSON.stringify(draft) });
  expect(created.status).toBe(201);
  const event = (await created.json()) as { id: string };
  expect(await (await f.request('/events?from=0&to=200000')).json()).toMatchObject({
    events: [{ id: event.id, owner: f.session.owner }],
  });
  expect(
    (await f.request(`/events/${event.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Changed' }) })).status,
  ).toBe(200);
  for (const action of ['pause', 'resume', 'run-now'])
    expect((await f.request(`/events/${event.id}/${action}`, { method: 'POST' })).status).toBe(200);
  expect(f.scheduler.runNow).toHaveBeenCalledExactlyOnceWith(event.id);
  expect(await (await f.request(`/events/${event.id}/history`)).json()).toEqual({ occurrences: [] });
  expect(await (await f.request(`/events/${event.id}`, { method: 'DELETE' })).json()).toMatchObject({
    status: 'cancelled',
    title: 'Changed',
  });
  expect(f.onError).not.toHaveBeenCalled();
});
it('returns structured errors for invalid input, malformed and oversized bodies, and hidden IDs', async () => {
  const f = await fixture();
  for (const body of [
    '{',
    '{}',
    JSON.stringify({ ...draft, owner: { level: 'global' } }),
    JSON.stringify({ ...draft, prompt: ' ' }),
    JSON.stringify({ ...draft, schedule: { kind: 'interval', seconds: 0 } }),
    JSON.stringify({ ...draft, schedule: { kind: 'cron', expr: '* * * * *', tz: 'Invalid/Zone' } }),
    JSON.stringify({ ...draft, schedule: { kind: 'once', at: 1, tz: 'UTC' } }),
  ]) {
    const response = await f.request('/events', { method: 'POST', body });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
  }
  expect(
    (await f.request('/events', { method: 'POST', headers: { 'content-length': '65537' }, body: '{}' })).status,
  ).toBe(413);
  const actualOversize = await f.request('/events', {
    method: 'POST',
    body: JSON.stringify({ ...draft, prompt: 'x'.repeat(65537) }),
  });
  expect(actualOversize.status).toBe(413);
  expect(await actualOversize.json()).toEqual({ error: 'Calendar request is too large.' });
  for (const query of ['', '?from=no&to=1', '?from=0&to=999999999999'])
    expect((await f.request(`/events${query}`)).status).toBe(400);
  expect((await f.request('/events/missing', { method: 'DELETE' })).status).toBe(404);
  expect(await f.store.list()).toEqual([]);
  expect(f.onError).not.toHaveBeenCalled();
});
it('reports unexpected failures without exposing internal errors as response bodies', async () => {
  const f = await fixture();
  vi.spyOn(f.session, 'list').mockRejectedValueOnce(new Error('private database path'));
  const response = await f.request('/events?from=0&to=200000');
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('private database path');
  expect(f.onError).toHaveBeenCalledOnce();
});
