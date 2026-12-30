import { describe, expect, it } from 'vitest';

import { accountRelayHttpRoute } from '../../src/exports/protocol';
import {
  PO_PACKAGE_API_PATH_PATTERN,
  parsePoResourcePath,
  parsePoSocketPath,
  type PoResource,
} from '../../src/schemas/packageApi';

const IDS = ['w', 'W-1_x', 'a%2Fb', 'c%20d', '%2541', '%E4%BD%A0', '.', '%2E%2E', 'plugins', 'sessions', 'settings'];
const MALFORMED = ['%', '%ZZ', '%E0%A4%A', 'a%2'];
const RESTS = [
  '',
  '/',
  '//',
  '/ws',
  '/chat',
  '/chat/read',
  '/chatter',
  '/history',
  '/history/',
  '/plugins',
  '/plugins/',
  '/plugins/git',
  '/plugins/git/',
  '/plugins/git/a//b',
  '/plugins/%67it/x',
  '/plugins/git/%ZZ',
  '/removed',
  '/removed/r/restore',
  '/sessions',
  '/sessions/',
  '/sessions//s',
  '/settings',
  '/settings/theme',
  '/settingsx',
  '/transcript',
  '/transcript/',
  '/network/voters',
  '/network/a/b',
  '/relay',
];
const ALL = [...IDS, ...MALFORMED];
const PATHS = [
  '',
  '/',
  '/ap',
  '/apix',
  '/v1/api/workspaces/w',
  '/API/workspaces/w',
  '/api/orgs/o/workspaces/w/sessions/s',
  ...['', '/network', '/networks', '/workspaces', '/workspaces/', '/session-groups/g'].flatMap((base) =>
    RESTS.map((rest) => `/api${base}${rest}`),
  ),
  ...ALL.flatMap((id) =>
    RESTS.flatMap((rest) => [
      `/api/networks/${id}${rest}`,
      `/api/workspaces/${id}${rest}`,
      ...ALL.map((session) => `/api/workspaces/${id}/sessions/${session}${rest}`),
    ]),
  ),
];

/** What a pattern captured, decoded once, or `malformed` where its caller's decode would have thrown. */
function decoded(match: RegExpExecArray | null, ids: number): (string | undefined)[] | 'malformed' | undefined {
  if (!match) return undefined;
  try {
    return match.slice(1).map((part, index) => (index < ids && part !== undefined ? decodeURIComponent(part) : part));
  } catch {
    return 'malformed';
  }
}

/** The same answer built from the shared parser: `pick` returns the captures, or undefined when it does not match. */
function parsed(pathname: string, pick: (resource: PoResource) => (string | undefined)[] | undefined) {
  const path = parsePoResourcePath(pathname);
  return path.status === 'ok' ? pick(path.resource) : path.status === 'malformed' ? 'malformed' : undefined;
}

type Pick = (resource: PoResource) => (string | undefined)[] | undefined;
const sessionRest =
  (pattern: RegExp): Pick =>
  (resource) =>
    resource.kind === 'session' && pattern.test(resource.rest) ? [resource.workspaceId, resource.sessionId] : undefined;
const workspaceRest =
  (rest: string): Pick =>
  (resource) =>
    resource.kind === 'workspace' && resource.rest === rest ? [resource.workspaceId] : undefined;

/** Every path pattern the server, its network and session access each kept, with how many captures are ids. */
const PATTERNS: Record<string, { pattern: RegExp; ids: number; pick: Pick }> = {
  'session routes': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)(\/.*)?$/u,
    ids: 2,
    pick: (resource) =>
      resource.kind === 'session'
        ? [resource.workspaceId, resource.sessionId, resource.rest === '' ? undefined : resource.rest]
        : undefined,
  },
  'session prefix': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)(?:\/|$)/u,
    ids: 2,
    pick: sessionRest(/^/u),
  },
  'session chat': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/chat(?:\/|$)/u,
    ids: 2,
    pick: sessionRest(/^\/chat(?:\/|$)/u),
  },
  'session transcript': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/transcript$/u,
    ids: 2,
    pick: sessionRest(/^\/transcript$/u),
  },
  'session itself': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)$/u,
    ids: 2,
    pick: sessionRest(/^$/u),
  },
  workspace: { pattern: /^\/api\/workspaces\/([^/]+)$/u, ids: 1, pick: workspaceRest('') },
  'workspace sessions': {
    pattern: /^\/api\/workspaces\/([^/]+)\/sessions$/u,
    ids: 1,
    pick: workspaceRest('/sessions'),
  },
  'workspace history': {
    pattern: /^\/api\/workspaces\/([^/]+)\/history$/u,
    ids: 1,
    pick: workspaceRest('/history'),
  },
  'removed session': {
    pattern: /^\/api\/workspaces\/([^/]+)\/removed\/([^/]+)\/restore$/u,
    ids: 1,
    pick: (resource) => {
      const removed = resource.kind === 'workspace' && /^\/removed\/([^/]+)\/restore$/u.exec(resource.rest);
      return removed ? [resource.workspaceId, removed[1]] : undefined;
    },
  },
  'package API': {
    pattern: PO_PACKAGE_API_PATH_PATTERN,
    ids: 2,
    pick: (resource) => {
      const api = /^\/(?:plugins\/([^/]+)|settings)(?:\/(.*))?$/u.exec(resource.rest);
      if (!api || resource.kind === 'network') return undefined;
      return [
        resource.kind === 'host' ? undefined : resource.workspaceId,
        resource.kind === 'session' ? resource.sessionId : undefined,
        api[1],
        api[2],
      ];
    },
  },
  'network operation': {
    pattern: /^\/api\/networks\/([^/]+)\/network\/([^/]+)$/u,
    ids: 1,
    pick: (resource) => {
      const operation = resource.kind === 'network' && /^\/network\/([^/]+)$/u.exec(resource.rest);
      return operation ? [resource.networkId, operation[1]] : undefined;
    },
  },
};

describe('parsePoResourcePath', () => {
  it.each(Object.entries(PATTERNS))('agrees with the %s pattern', (_name, { pattern, ids, pick }) => {
    let matched = 0;
    for (const pathname of PATHS) {
      const before = decoded(pattern.exec(pathname), ids);
      const after = parsed(pathname, pick);
      if (before !== undefined && before !== 'malformed') matched += 1;
      // A malformed id now answers before any route is chosen, so it can only refuse more than the pattern did.
      if (after === 'malformed') expect([undefined, 'malformed'], pathname).toContain(before);
      else expect(after, pathname).toEqual(before);
    }
    expect(matched).toBeGreaterThan(0);
  });

  it('agrees with the socket path parser', () => {
    for (const pathname of PATHS) {
      const path = parsePoResourcePath(pathname);
      const { kind, rest, ...ids } = path.status === 'ok' ? path.resource : { kind: undefined, rest: '' };
      expect(kind !== 'network' && rest === '/ws' ? { scope: kind, ...ids } : undefined, pathname).toEqual(
        parsePoSocketPath(pathname),
      );
    }
  });

  it('names the same ids as every path the account relay admits', () => {
    let admitted = 0;
    for (const pathname of PATHS)
      for (const method of ['GET', 'POST']) {
        const route = accountRelayHttpRoute(method, pathname);
        if (!route) continue;
        admitted += 1;
        const path = parsePoResourcePath(pathname);
        const { kind: _kind, rest: _rest, ...ids } = path.status === 'ok' ? path.resource : { kind: '', rest: '' };
        const { action: _action, ...admittedIds } = route;
        expect(ids, pathname).toEqual(admittedIds);
      }
    expect(admitted).toBeGreaterThan(0);
  });

  it('decodes an id once, keeps the rest raw, and tells an empty rest from a slash', () => {
    const session = (rest: string) => ({
      status: 'ok',
      resource: { kind: 'session', workspaceId: 'a/b', sessionId: '%41', rest },
    });
    const base = '/api/workspaces/a%2Fb/sessions/%2541';
    expect(parsePoResourcePath(base)).toEqual(session(''));
    expect(parsePoResourcePath(`${base}/`)).toEqual(session('/'));
    expect(parsePoResourcePath(`${base}/plugins/git/%2F%ZZ`)).toEqual(session('/plugins/git/%2F%ZZ'));
  });

  it('separates a malformed id from a path that is not an API path', () => {
    for (const id of MALFORMED)
      for (const pathname of [
        `/api/networks/${id}/network/voters`,
        `/api/workspaces/${id}`,
        `/api/workspaces/${id}/sessions/s`,
        `/api/workspaces/w/sessions/${id}`,
      ])
        expect(parsePoResourcePath(pathname), pathname).toEqual({ status: 'malformed' });
    for (const pathname of ['', '/', '/apix', '/v1/api/workspaces/w'])
      expect(parsePoResourcePath(pathname), pathname).toEqual({ status: 'none' });
  });
});
