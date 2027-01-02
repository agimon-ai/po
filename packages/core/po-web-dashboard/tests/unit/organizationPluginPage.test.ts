import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationPluginPage } from '../../src/web/features/orgChart/OrganizationPluginPage';
import { qualifyHostId } from '../../src/web/lib/hostIdentity';

const host = 'abbccdef-1234-4000-8000-123456789abc';
const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, useSearch: () => undefined }));
vi.mock('../../src/web/stores/sessionsStore', () => ({ sessionsStore: {} }));
vi.mock('../../src/web/stores/workspacesStore', () => ({ workspacesStore: 'workspaces' }));
vi.mock('@tanstack/react-store', () => ({
  useStore: (store: unknown) =>
    store === 'workspaces'
      ? { ws: { name: 'Executive' } }
      : {
          s1: { summary: { workspaceId: 'ws', profile: { name: 'local' } } },
          [qualifyHostId(host, 's1')]: { summary: { workspaceId: 'ws', profile: { name: 'director' } } },
        },
}));
vi.mock('../../src/web/stores/useSessionAvatars', () => ({
  useSessionAvatars: (ids: string[]) => Object.fromEntries(ids.map((id) => [id, 'blob:' + id])),
}));
vi.mock('../../src/web/components/PluginPage', () => ({
  PluginPage: ({
    pageCapabilities,
  }: {
    pageCapabilities?: {
      openActionTarget: unknown;
      openOrgChart: (selection: { profileItem: string; session: string }) => void;
      profileWorkspaces: unknown;
      organizationAvatarUrls: Record<string, string>;
    };
  }) => {
    if (pageCapabilities)
      expect(pageCapabilities.profileWorkspaces).toEqual([{ id: 'ws', name: 'Executive', profiles: ['director'] }]);
    if (pageCapabilities) expect(pageCapabilities.openActionTarget).toBeTypeOf('function');
    pageCapabilities?.openOrgChart({ profileItem: 'exact-item', session: 's1' });
    return pageCapabilities?.organizationAvatarUrls.s1 ?? 'no chart';
  },
}));

describe('Organization page capabilities', () => {
  it('keeps paired portraits and chart selection scoped to the page rather than the active session', () => {
    const pageId = qualifyHostId(host, 'profiles');
    expect(renderToStaticMarkup(createElement(OrganizationPluginPage, { pageId, sessionId: 's1' }))).toBe(
      'blob:' + qualifyHostId(host, 's1'),
    );
    const target = navigate.mock.lastCall?.[0];
    expect(target.params).toEqual({ pageId });
    expect(target.search({ workspace: 'scope', item: 'previous' })).toEqual({
      workspace: 'scope',
      item: 'exact-item',
      tab: 'organization',
      chart: { host, session: 's1', view: 'canvas' },
    });
  });
  it('does not inject profile capabilities into unrelated pages', () => {
    expect(renderToStaticMarkup(createElement(OrganizationPluginPage, { pageId: 'calendar', sessionId: null }))).toBe(
      'no chart',
    );
  });
});
