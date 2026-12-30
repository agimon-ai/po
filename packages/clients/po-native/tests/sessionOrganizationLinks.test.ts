import { workspacesStore } from '@agimon-ai/po-web-dashboard/core';
import { beforeEach, expect, it, vi } from 'vitest';

import { sessionOrganizationLinks, type SessionOrganizationRoute } from '../src/app/sessionOrganizationLinks';

const HOST = '11111111-1111-4111-8111-111111111111';
const DOCS = HOST + '/docs';
const HOME = HOST + '/home';

beforeEach(() => {
  workspacesStore.setState((state) => ({
    ...state,
    byId: {
      ...state.byId,
      [DOCS]: { ...state.byId[DOCS], id: DOCS, name: 'Docs', kind: 'workspace' },
      [HOME]: { ...state.byId[HOME], id: HOME, name: 'Home', kind: 'session' },
    } as typeof state.byId,
  }));
});

const base = { sessionId: HOST + '/s1', hostId: HOST, workspaceId: DOCS };

it('opens the chart on the assistant and its profile Organization tab from a profiled assistant', () => {
  const push = vi.fn<(route: SessionOrganizationRoute) => void>();
  const links = sessionOrganizationLinks({
    ...base,
    // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
    summary: { bot: {}, profile: { name: 'tuck', displayName: 'Tuck' } } as never,
    push,
  });
  expect(links.assistantRoleSummary).toEqual({ title: 'Assistant in Docs' });
  links.orgChartLink?.onPress();
  expect(push).toHaveBeenLastCalledWith({ name: 'OrgChart', params: { host: HOST, workspace: 'docs', session: 's1' } });
  expect(links.profileOrganizationLink?.label).toBe('Tuck · Organization');
  links.profileOrganizationLink?.onPress();
  expect(push).toHaveBeenLastCalledWith({
    name: 'Page',
    params: expect.objectContaining({ pageId: HOST + '/profiles', pageItemId: 'tuck', pageTab: 'organization' }),
  });
});

it('names a Home coordinator without a profile link and leaves ordinary sessions without rows', () => {
  const push = vi.fn();
  const coordinator = sessionOrganizationLinks({
    ...base,
    workspaceId: HOME,
    summary: { sessionProvenance: 'coordinator' } as never,
    push,
  });
  expect(coordinator.assistantRoleSummary).toEqual({ title: 'Coordinator of Home' });
  expect(coordinator.orgChartLink).toBeDefined();
  expect(coordinator.profileOrganizationLink).toBeUndefined();
  expect(sessionOrganizationLinks({ ...base, summary: {} as never, push })).toEqual({});
  // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
  expect(sessionOrganizationLinks({ ...base, hostId: undefined, summary: { bot: {} } as never, push })).toEqual({});
});
