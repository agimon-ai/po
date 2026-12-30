import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  type Destination,
  type DestinationKind,
  destinationFromActivityUrl,
  destinationFromWebPath,
  destinationKindFromWebPath,
  destinationToActivityUrl,
  destinationToWebPath,
} from '../src/exports/destination';

const HOST = '11111111-1111-4111-8111-111111111111';

/** Every kind, with the exact path the apps already use. */
const SHARED: [Destination, string][] = [
  [{ kind: 'home' }, '/'],
  [{ kind: 'quickChat' }, '/quick'],
  [{ kind: 'orgChart' }, '/org-chart'],
  [{ kind: 'session', sessionId: 's1' }, '/session/s1'],
  [{ kind: 'workspace', workspaceId: 'w1' }, '/workspace/w1'],
  [{ kind: 'workspace', workspaceId: `${HOST}/w1` }, `/workspace/${HOST}%2Fw1`],
  [{ kind: 'settings' }, '/settings'],
  [{ kind: 'settings', section: 'appearance', workspaceId: 'w1' }, '/settings/appearance?workspace=w1'],
  [{ kind: 'settings', workspaceId: '123' }, '/settings?workspace=%22123%22'],
  [{ kind: 'page', pageId: 'calendar' }, '/page/calendar'],
  [
    { kind: 'page', pageId: '@agimon-ai/po-calendar', workspaceId: `${HOST}/w 1` },
    `/page/%40agimon-ai%2Fpo-calendar?workspace=${HOST}%2Fw+1`,
  ],
  [{ kind: 'plugins' }, '/plugins'],
  [{ kind: 'plugins', pluginId: 'a/b', workspaceId: 'w1' }, '/plugins/a%2Fb?workspace=w1'],
  [{ kind: 'organization' }, '/organization'],
  [{ kind: 'organization', section: 'members' }, '/organization/members'],
  [{ kind: 'organization', section: 'invitations' }, '/organization/invitations'],
];

describe('web paths', () => {
  it.each(SHARED)('round trips %o in both layouts', (destination, path) => {
    expect(destinationToWebPath(destination)).toBe(path);
    expect(destinationFromWebPath(path, { layout: 'local' })).toEqual(destination);
    expect(destinationFromWebPath(path, { layout: 'cloud' })).toEqual(destination);
  });

  it('round trips a local session with a tab', () => {
    const destination = { kind: 'session', sessionId: 'with / unicode 雪', tabId: 'file:a?b#c' } as const;
    const path = '/session/with%20%2F%20unicode%20%E9%9B%AA/file%3Aa%3Fb%23c';
    expect(destinationToWebPath(destination)).toBe(path);
    expect(destinationFromWebPath(path, { layout: 'local' })).toEqual(destination);
  });

  it('round trips a cloud session, including after the assets layer turns %2F into a slash', () => {
    const session = { kind: 'session', hostId: HOST, sessionId: 's1' } as const;
    const tab = { ...session, tabId: 'tools' };
    expect(destinationToWebPath(session)).toBe(`/session/${HOST}%2Fs1`);
    expect(destinationToWebPath(tab)).toBe(`/session/${HOST}%2Fs1/tools`);
    for (const separator of ['%2F', '%2f', '/']) {
      expect(destinationFromWebPath(`/session/${HOST}${separator}s1`, { layout: 'cloud' })).toEqual(session);
      expect(destinationFromWebPath(`/session/${HOST}${separator}s1/tools`, { layout: 'cloud' })).toEqual(tab);
    }
  });

  it('reads the same two segments differently in each layout', () => {
    expect(destinationFromWebPath('/session/a/b', { layout: 'local' })).toEqual({
      kind: 'session',
      sessionId: 'a',
      tabId: 'b',
    });
    expect(destinationFromWebPath('/session/a/b', { layout: 'cloud' })).toEqual({
      kind: 'session',
      hostId: 'a',
      sessionId: 'b',
    });
  });

  it('ignores view state and unusable workspace values', () => {
    const read = (path: string) => destinationFromWebPath(path, { layout: 'local' });
    expect(read('/plugins?tab=discover&workspace=w1#top')).toEqual({ kind: 'plugins', workspaceId: 'w1' });
    expect(read('/session/s1?x=1#a/b')).toEqual({ kind: 'session', sessionId: 's1' });
    expect(read('/settings#a?workspace=w1')).toEqual({ kind: 'settings' });
    for (const search of ['workspace=', 'workspace=123', 'workspace=%22%22', 'workspace=a&workspace=b'])
      expect(read(`/settings?${search}`), search).toEqual({ kind: 'settings' });
  });

  it('refuses anything that is not exactly a destination', () => {
    for (const layout of ['local', 'cloud'] as const)
      for (const path of [
        '',
        'session/a',
        '//evil.example/session/a',
        'https://evil.example/session/a',
        '/session',
        '/session/',
        '/session//a',
        '/session/%E0%A4%A',
        '/session/a/b/c/d',
        '/sessions/a',
        '/workspace/a/b',
        '/page',
        '/settings/a/b',
        '/organization/billing',
        '/quick/a',
        '/org-chart/a',
        '/cloud',
        '/pair',
        '/api/owner/invitations/inv_1',
      ])
        expect(destinationFromWebPath(path, { layout }), `${layout} ${path}`).toBeUndefined();
    expect(destinationFromWebPath('/session/a/b/c', { layout: 'local' })).toBeUndefined();
    expect(destinationFromWebPath('/session/%2Fa', { layout: 'cloud' })).toBeUndefined();
    expect(destinationFromWebPath('/session/a%2F', { layout: 'cloud' })).toBeUndefined();
  });

  it('classifies route templates and paths without reading their ids', () => {
    expect(destinationKindFromWebPath('/session/$sessionId/$tabId')).toBe('session');
    expect(destinationKindFromWebPath('/session/%E0%A4%A')).toBe('session');
    expect(destinationKindFromWebPath('/organizations')).toBeUndefined();
    expect(destinationKindFromWebPath('/workspace')).toBeUndefined();
  });
});

describe('activity URLs', () => {
  it('round trips a session on a host', () => {
    const destination = { kind: 'session', hostId: 'host-a', sessionId: 'session:with / unicode 雪' } as const;
    const url = 'po://session-activity?hostRef=host-a&sessionId=session%3Awith%20%2F%20unicode%20%E9%9B%AA';
    expect(destinationToActivityUrl(destination)).toBe(url);
    expect(destinationFromActivityUrl(url)).toEqual(destination);
  });

  it('refuses credential links and every other shape', () => {
    for (const url of [
      'po://pair?link=abc',
      'https://po.example/pair#token',
      'po://invitation?token=1',
      'https://session-activity?hostRef=a&sessionId=b',
      'po://session-activity/path?hostRef=a&sessionId=b',
      'po://session-activity?hostRef=a&sessionId=b#fragment',
      'po://user:secret@session-activity?hostRef=a&sessionId=b',
      'po://session-activity:1?hostRef=a&sessionId=b',
      'po://session-activity?hostRef=a&sessionId=b&sessionId=c',
      'po://session-activity?hostRef=a&hostRef=b',
      'po://session-activity?hostRef=a&sessionId=b&other=c',
      'po://session-activity?hostRef=&sessionId=b',
      'not a url',
    ])
      expect(destinationFromActivityUrl(url), url).toBeUndefined();
  });
});

it('has no kind for links that carry credentials', () => {
  expectTypeOf<Extract<DestinationKind, 'pairing' | 'invitation'>>().toEqualTypeOf<never>();
});
