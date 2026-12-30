import { type Destination, destinationFromWebPath, destinationToWebPath } from '@agimon-ai/po-contract/destination';
import { createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';

import { dashboardRouteFrom } from '../../src/web/lib/dashboardRoute';

const HOST = '11111111-1111-4111-8111-111111111111';
const root = createRootRoute();
const router = createRouter({
  routeTree: root.addChildren(
    [
      '/',
      '/quick',
      '/org-chart',
      '/session/$sessionId',
      '/session/$sessionId/$tabId',
      '/workspace/$workspaceId',
      '/settings',
      '/settings/$section',
      '/page/$pageId',
      '/plugins',
      '/plugins/$pluginId',
      '/organization',
      '/organization/members',
      '/organization/invitations',
    ].map((path) => createRoute({ getParentRoute: () => root, path })),
  ),
  history: createMemoryHistory(),
});

/** The href the router builds for the same navigation the dashboard makes today. */
function routerHref(to: string, params: Record<string, string> = {}, workspace?: string): string {
  return router.buildLocation({ to, params, search: workspace === undefined ? {} : { workspace } } as never).href;
}

describe('shared destinations against the web router', () => {
  it.each<[Destination, string]>([
    [{ kind: 'home' }, routerHref('/')],
    [{ kind: 'quickChat' }, routerHref('/quick')],
    [{ kind: 'orgChart' }, routerHref('/org-chart')],
    [{ kind: 'session', sessionId: 's 1+é' }, routerHref('/session/$sessionId', { sessionId: 's 1+é' })],
    [
      { kind: 'session', sessionId: 's1', tabId: 'file:a/b?c#d' },
      routerHref('/session/$sessionId/$tabId', { sessionId: 's1', tabId: 'file:a/b?c#d' }),
    ],
    [
      { kind: 'session', hostId: HOST, sessionId: 's1' },
      routerHref('/session/$sessionId', { sessionId: `${HOST}/s1` }),
    ],
    [
      { kind: 'session', hostId: HOST, sessionId: 's1', tabId: 'tools' },
      routerHref('/session/$sessionId/$tabId', { sessionId: `${HOST}/s1`, tabId: 'tools' }),
    ],
    [
      { kind: 'workspace', workspaceId: `${HOST}/w1` },
      routerHref('/workspace/$workspaceId', { workspaceId: `${HOST}/w1` }),
    ],
    [{ kind: 'settings' }, routerHref('/settings')],
    ...['w1', '123', '1e5', 'true', 'w 1&x=~*', '"quoted"', `${HOST}/w1`].map((workspaceId): [Destination, string] => [
      { kind: 'settings', section: 'appearance', workspaceId },
      routerHref('/settings/$section', { section: 'appearance' }, workspaceId),
    ]),
    [{ kind: 'page', pageId: '@x/calendar' }, routerHref('/page/$pageId', { pageId: '@x/calendar' })],
    [{ kind: 'plugins', workspaceId: 'w1' }, routerHref('/plugins', {}, 'w1')],
    [{ kind: 'plugins', pluginId: '@x/y' }, routerHref('/plugins/$pluginId', { pluginId: '@x/y' })],
    [{ kind: 'organization' }, routerHref('/organization')],
    [{ kind: 'organization', section: 'members' }, routerHref('/organization/members')],
    [{ kind: 'organization', section: 'invitations' }, routerHref('/organization/invitations')],
  ])('writes the same bytes as the router and reads them back: %o', (destination, href) => {
    expect(destinationToWebPath(destination)).toBe(href);
    const layout = destination.kind === 'session' && destination.hostId !== undefined ? 'cloud' : 'local';
    expect(destinationFromWebPath(href, { layout })).toEqual(destination);
  });
});

describe('dashboard route kinds', () => {
  it.each([
    ['/', 'home'],
    ['/quick', 'session'],
    ['/cloud', 'session'],
    ['/session/$sessionId', 'session'],
    ['/session/$sessionId/$tabId', 'session'],
    ['/settings', 'settings'],
    ['/settings/$section', 'settings'],
    ['/settings-old', 'settings'],
    ['/workspace', 'session'],
    ['/workspace/$workspaceId', 'workspace'],
    ['/page', 'session'],
    ['/page/$pageId', 'page'],
    ['/page/a/b', 'page'],
    ['/org-chart', 'page'],
    ['/org-chart/x', 'session'],
    ['/plugins', 'page'],
    ['/plugins/$pluginId', 'page'],
    ['/pluginsx', 'session'],
    ['/organization/members', 'page'],
    ['/organization/other', 'page'],
    ['/organizations', 'session'],
  ])('keeps %s as %s', (path, kind) => {
    expect(dashboardRouteFrom({ location: { pathname: path }, matches: [] }).kind).toBe(kind);
    expect(
      dashboardRouteFrom({ location: { pathname: '/elsewhere' }, matches: [{ routeId: path, fullPath: path }] }).kind,
    ).toBe(kind);
  });
});
