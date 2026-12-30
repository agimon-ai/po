import type { ActivityDestination, Destination, DestinationKind, DestinationLayout, SessionDestination } from './type';

export type * from './type';

/** The first path segment of every destination. */
export const DESTINATION_ROUTES = {
  home: '/',
  quickChat: '/quick',
  orgChart: '/org-chart',
  session: '/session',
  workspace: '/workspace',
  settings: '/settings',
  page: '/page',
  plugins: '/plugins',
  organization: '/organization',
} as const satisfies Record<DestinationKind, string>;

const KINDS = Object.keys(DESTINATION_ROUTES) as DestinationKind[];
/** Nothing may follow these. */
const LEAF_KINDS: readonly DestinationKind[] = ['home', 'quickChat', 'orgChart'];
/** These mean nothing without an id. */
const ID_KINDS: readonly DestinationKind[] = ['session', 'workspace', 'page'];

const ACTIVITY_PROTOCOL = 'po:';
const ACTIVITY_HOST = 'session-activity';

/** Which destination a pathname or route template belongs to, without reading or checking its ids. */
export function destinationKindFromWebPath(pathname: string): DestinationKind | undefined {
  return KINDS.find((kind) => {
    const route = DESTINATION_ROUTES[kind];
    return pathname === route
      ? !ID_KINDS.includes(kind)
      : !LEAF_KINDS.includes(kind) && pathname.startsWith(`${route}/`);
  });
}

/** The web router reads each search value as JSON when it can, so an id such as `123` must be quoted to stay text. */
function workspaceSearch(workspaceId: string | undefined): string {
  if (!workspaceId) return '';
  let value = workspaceId;
  try {
    JSON.parse(workspaceId);
    value = JSON.stringify(workspaceId);
  } catch {
    // Not JSON, so the router already reads it as text.
  }
  return `?${new URLSearchParams({ workspace: value }).toString()}`;
}

function workspaceFromSearch(search: string): { workspaceId?: string } {
  const values = new URLSearchParams(search).getAll('workspace');
  const [text] = values;
  if (values.length !== 1 || !text) return {};
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    // Plain text is the usual form.
  }
  return typeof value === 'string' && value ? { workspaceId: value } : {};
}

function routePath(route: string, ...ids: (string | undefined)[]): string {
  return [route, ...ids.filter((id) => id !== undefined).map(encodeURIComponent)].join('/');
}

/** The path the web router itself writes. A session's host and id share one segment: `/session/<host>%2F<id>`. */
export function destinationToWebPath(destination: Destination): string {
  const route = DESTINATION_ROUTES[destination.kind];
  switch (destination.kind) {
    case 'home':
    case 'quickChat':
    case 'orgChart':
      return route;
    case 'session': {
      const { hostId, sessionId, tabId } = destination;
      return routePath(route, hostId === undefined ? sessionId : `${hostId}/${sessionId}`, tabId);
    }
    case 'workspace':
      return routePath(route, destination.workspaceId);
    case 'settings':
      return routePath(route, destination.section) + workspaceSearch(destination.workspaceId);
    case 'page':
      return routePath(route, destination.pageId) + workspaceSearch(destination.workspaceId);
    case 'plugins':
      return routePath(route, destination.pluginId) + workspaceSearch(destination.workspaceId);
    case 'organization':
      return routePath(route, destination.section);
  }
}

function decodeIds(path: string): string[] | undefined {
  try {
    const ids = path.split('/').slice(1).map(decodeURIComponent);
    return ids.includes('') ? undefined : ids;
  } catch {
    // A malformed escape names nothing.
    return undefined;
  }
}

function sessionFromIds(ids: readonly string[], layout: DestinationLayout): SessionDestination | undefined {
  let hostId: string | undefined;
  let rest = ids;
  if (layout === 'cloud') {
    // The host and id arrive as `<host>%2F<id>`, or as `<host>/<id>` once the assets layer has redirected the escape.
    const [first = ''] = ids;
    const slash = first.indexOf('/');
    const parts = slash < 0 ? ids : [first.slice(0, slash), first.slice(slash + 1), ...ids.slice(1)];
    if (parts.length > 1) {
      hostId = parts[0];
      rest = parts.slice(1);
    }
  }
  const [sessionId, tabId] = rest;
  if (!sessionId || hostId === '' || rest.length > 2) return undefined;
  return {
    kind: 'session',
    ...(hostId === undefined ? {} : { hostId }),
    sessionId,
    ...(tabId === undefined ? {} : { tabId }),
  };
}

/**
 * Reads a same-origin path, with or without its search and hash. Search values other than `workspace` are view state
 * and stay with the router. Anything that is not exactly a destination is undefined.
 */
export function destinationFromWebPath(
  path: string,
  { layout }: { readonly layout: DestinationLayout },
): Destination | undefined {
  const [beforeHash = ''] = path.split('#', 1);
  const [pathname = ''] = beforeHash.split('?', 1);
  const kind = destinationKindFromWebPath(pathname);
  if (kind === undefined) return undefined;
  const ids = decodeIds(pathname.slice(DESTINATION_ROUTES[kind].length));
  if (ids === undefined) return undefined;
  if (kind === 'session') return sessionFromIds(ids, layout);
  if (ids.length > 1) return undefined;
  const [id] = ids;
  const workspace = () => workspaceFromSearch(beforeHash.slice(pathname.length));
  switch (kind) {
    case 'home':
    case 'quickChat':
    case 'orgChart':
      return { kind };
    case 'workspace':
      return id === undefined ? undefined : { kind, workspaceId: id };
    case 'page':
      return id === undefined ? undefined : { kind, pageId: id, ...workspace() };
    case 'settings':
      return { kind, ...(id === undefined ? {} : { section: id }), ...workspace() };
    case 'plugins':
      return { kind, ...(id === undefined ? {} : { pluginId: id }), ...workspace() };
    case 'organization':
      if (id === undefined) return { kind };
      return id === 'members' || id === 'invitations' ? { kind, section: id } : undefined;
  }
}

/** The app link behind a Live Activity. It opens the session itself, so a tab is not carried. */
export function destinationToActivityUrl({ hostId, sessionId }: ActivityDestination): string {
  return `${ACTIVITY_PROTOCOL}//${ACTIVITY_HOST}?hostRef=${encodeURIComponent(hostId)}&sessionId=${encodeURIComponent(sessionId)}`;
}

/** Accepts only the exact link `destinationToActivityUrl` writes. The caller still has to know and trust the host. */
export function destinationFromActivityUrl(url: string): ActivityDestination | undefined {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== ACTIVITY_PROTOCOL ||
      parsed.hostname !== ACTIVITY_HOST ||
      parsed.pathname ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      parsed.port
    )
      return undefined;
    const keys = [...parsed.searchParams.keys()];
    const hostId = parsed.searchParams.get('hostRef');
    const sessionId = parsed.searchParams.get('sessionId');
    return keys.length === 2 && hostId && sessionId ? { kind: 'session', hostId, sessionId } : undefined;
  } catch {
    // A malformed external link has no destination.
    return undefined;
  }
}
