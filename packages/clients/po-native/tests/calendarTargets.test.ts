import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  splitHostId: (id: string) => (id.includes('/') ? { hostId: id.split('/')[0], localId: id.split('/')[1] } : undefined),
  localHostId: (host: string, id: string) => id.slice(host.length + 1),
  sessionsStore: {
    state: {
      byId: {
        'hub/session': { summary: { id: 'hub/session', workspaceId: 'hub/work', name: 'Review', attach: 'attached' } },
      },
    },
  },
  workspacesStore: { state: { byId: { 'hub/work': { id: 'hub/work', root: '/work', name: 'Work' } } } },
}));
import { calendarTargetsForSession } from '../src/services/calendarTargets';
describe('native provider calendar context', () => {
  it('returns target metadata from the context owner, not the provider registry', () => {
    expect(calendarTargetsForSession('hub/session')).toEqual({
      status: 'ok',
      targets: {
        owner: { level: 'session', workspaceId: 'work', sessionId: 'session' },
        workspaces: [{ id: 'work', name: 'Work', path: '/work', active: true }],
        sessions: [{ sessionId: 'session', workspaceId: 'work', name: 'Review', asleep: false }],
      },
    });
  });
  it('returns unavailable for unknown ownership, never an empty success', () => {
    expect(calendarTargetsForSession('unknown/session')).toMatchObject({
      status: 'unavailable',
      hostId: 'unknown',
      items: [],
    });
    expect(calendarTargetsForSession('session')).toMatchObject({ status: 'unavailable', items: [] });
  });
});
