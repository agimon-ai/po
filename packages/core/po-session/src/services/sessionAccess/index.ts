import {
  parsePoResourcePath,
  PO_API_CALLER_HEADERS,
  poApiCallerFrom,
  type PoFederationCaller,
  type SessionAccessLevel,
  type SessionActor,
  type SessionShare,
} from '@agimon-ai/po-core/packageApi';

import type { MemberRouteNeed, SessionAccessPorts } from './type';

const RANK: Record<SessionAccessLevel, number> = { none: 0, view: 1, interact: 2, own: 3 };
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/u;
/** Most teammates one session can name. A team is small; this only bounds a stored record. */
const MAX_GRANTS = 64;

/** Validate stored and incoming grants. Older records without named viewers remain readable. */
export function parseSessionShare(value: unknown): SessionShare | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { visibility, view, interact } = value as Record<string, unknown>;
  if (visibility !== 'private' && visibility !== 'team') return undefined;
  for (const subjects of [interact, view === undefined ? [] : view]) {
    if (
      !Array.isArray(subjects) ||
      subjects.length > MAX_GRANTS ||
      !subjects.every((subject): subject is string => typeof subject === 'string' && SUBJECT.test(subject))
    )
      return undefined;
  }
  return {
    visibility,
    ...(view === undefined ? {} : { view: [...new Set(view as string[])] }),
    interact: [...new Set(interact as string[])],
  };
}

/**
 * Who a request acts as, read only from the stamps the host's own proxy wrote. A request with no stamp at all came
 * from the computer itself. Stamps that contradict each other name nobody.
 */
export function sessionActorFrom(headers: Headers, teamMode: boolean): SessionActor {
  if (!PO_API_CALLER_HEADERS.some((name) => headers.has(name))) return { kind: 'host' };
  const caller = poApiCallerFrom(headers);
  // Stamps that do not agree name nobody. A personal host has only its own person; a team host admits no one unnamed.
  if (headers.has('x-po-api-caller-account-relay')) {
    if (!caller?.accountRelay) return { kind: 'refused' };
    const { issuer, subject, org } = caller.accountRelay;
    return teamMode ? { kind: 'member', issuer, subject, org } : { kind: 'host', person: { issuer, subject, org } };
  }
  if (caller === undefined) return teamMode ? { kind: 'refused' } : { kind: 'host' };
  if (caller.locality === 'local') return { kind: 'host' };
  if (caller.access === 'member')
    return caller.principal && caller.org
      ? { kind: 'member', issuer: caller.principal.issuer, subject: caller.principal.subject, org: caller.org }
      : { kind: 'refused' };
  if (caller.access === 'owner')
    return caller.principal && caller.org
      ? { kind: 'host', person: { ...caller.principal, org: caller.org } }
      : { kind: 'host' };
  // An unstamped remote caller is a personal host's paired device. A team host admits nobody it cannot name.
  return teamMode ? { kind: 'refused' } : { kind: 'host' };
}

/** The session a request path addresses, or undefined when it addresses none or its ids cannot be read. */
export function sessionOfRoute(pathname: string): string | undefined {
  const path = parsePoResourcePath(pathname);
  return path.status === 'ok' && path.resource.kind === 'session' ? path.resource.sessionId : undefined;
}

/**
 * What a teammate's request needs. Only what is listed here is reachable; a new route is denied until it is added.
 * `pathname` is the request path as the server routes it.
 */
export function memberRouteNeed(method: string, pathname: string): MemberRouteNeed {
  const read = method === 'GET' || method === 'HEAD';
  const path = parsePoResourcePath(pathname);
  if (path.status === 'malformed') return { kind: 'deny' };
  const resource = path.status === 'ok' ? path.resource : undefined;
  if (resource?.kind === 'session') {
    const { sessionId, rest } = resource;
    const need = (level: 'view' | 'interact' | 'own'): MemberRouteNeed => ({ kind: 'session', sessionId, level });
    if (rest === '' || rest === '/') return method === 'DELETE' ? need('own') : read ? need('view') : { kind: 'deny' };
    if (/^\/receipts\/[^/]+$/u.test(rest)) return method === 'GET' ? need('interact') : { kind: 'deny' };
    if (rest === '/summary') return method === 'GET' ? need('view') : { kind: 'deny' };
    if (rest === '/recovery') return method === 'GET' || method === 'POST' ? need('interact') : { kind: 'deny' };
    if (rest === '/access') return read ? need('view') : method === 'PUT' ? need('own') : { kind: 'deny' };
    if (['/avatar', '/file', '/transcript', '/sidebar'].includes(rest)) return read ? need('view') : { kind: 'deny' };
    if (rest === '/plugins' || rest.startsWith('/plugins/')) return need(read ? 'view' : 'interact');
    if (rest === '/groups') return method === 'PUT' ? need('interact') : { kind: 'deny' };
    // Saved history is not attributed to a person yet, so listing or resuming it stays with the host.
    if (rest === '/attachments') return read ? need('view') : method === 'POST' ? need('interact') : { kind: 'deny' };
    if (['/restart', '/revive', '/submit'].includes(rest))
      return method === 'POST' ? need('interact') : { kind: 'deny' };
    if (['/move', '/role'].includes(rest)) return method === 'POST' ? need('own') : { kind: 'deny' };
    return { kind: 'deny' };
  }
  // The team sees every workspace of the host and may start sessions in it; changing one is the owner's.
  const workspaceRest = resource?.kind === 'workspace' ? resource.rest : undefined;
  if (pathname === '/api/workspaces' || workspaceRest === '') return read ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/session-summaries' && method === 'GET') return { kind: 'allow' };
  if (pathname === '/api/workspace-coordination' && method === 'GET') return { kind: 'allow' };
  if (pathname === '/api/profile-organization' && method === 'GET') return { kind: 'allow' };
  if (workspaceRest === '/sessions') return read || method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  if (/^\/api\/session-groups\/[^/]+$/u.test(pathname))
    return method === 'PATCH' || method === 'DELETE' ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/sessions') return method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  // Self-only person routes resolve identity from trusted stamps, never a requested person id.
  if (pathname === '/api/plugins/profile/me' || pathname === '/api/plugins/profile/me/avatar')
    return method === 'GET' || method === 'PUT' ? { kind: 'allow' } : { kind: 'deny' };
  // Verified Space routes for teammates: exact paths/methods only (never a blanket plugin prefix).
  if (pathname === '/api/plugins/space/templates') return method === 'GET' ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/plugins/space/from-template') return method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/plugins/space/spaces')
    return method === 'GET' || method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  if (/^\/api\/plugins\/space\/spaces\/[^/]+$/u.test(pathname))
    return method === 'PATCH' || method === 'DELETE' ? { kind: 'allow' } : { kind: 'deny' };
  if (
    pathname === '/api/plugins/space' ||
    pathname === '/api/plugins/space/' ||
    pathname === '/api/plugins/space/preview'
  )
    return read ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/plugins/space/content')
    return read || method === 'PUT' || method === 'DELETE' ? { kind: 'allow' } : { kind: 'deny' };
  if (
    pathname === '/api/plugins/space/folders' ||
    pathname === '/api/plugins/space/rename' ||
    pathname === '/api/plugins/space/move' ||
    pathname === '/api/plugins/space/picker-sessions'
  )
    return method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  if (pathname === '/api/plugins/space/trash') return read ? { kind: 'allow' } : { kind: 'deny' };
  if (/^\/api\/plugins\/space\/trash\/[^/]+\/restore$/u.test(pathname))
    return method === 'POST' ? { kind: 'allow' } : { kind: 'deny' };
  if (/^\/api\/plugins\/space\/trash\/[^/]+$/u.test(pathname))
    return method === 'DELETE' ? { kind: 'allow' } : { kind: 'deny' };
  const spaceSession = /^\/api\/plugins\/space\/sessions\/([^/]+)\/(?:preview|content)$/u.exec(pathname);
  if (spaceSession) {
    if (!read) return { kind: 'deny' };
    try {
      return { kind: 'session', sessionId: decodeURIComponent(spaceSession[1]!), level: 'view' };
    } catch {
      return { kind: 'deny' };
    }
  }
  // Which models and providers the host has, so a teammate can choose one. Their credentials stay the owner's.
  if (/^\/api\/plugins\/po\/(?:providers|models)(?:\/|$)/u.test(pathname))
    return read ? { kind: 'allow' } : { kind: 'deny' };
  if (
    read &&
    (pathname === '/api/compositions' ||
      pathname === '/api/compositions/remote' ||
      pathname === '/api/web-plugin-inventory' ||
      pathname === '/bundle-manifest.json' ||
      pathname.startsWith('/api/web-plugins/') ||
      pathname.startsWith('/bundle-assets/'))
  )
    return { kind: 'allow' };
  if (pathname === '/api/telemetry/browser' && method === 'POST') return { kind: 'allow' };
  return { kind: 'deny' };
}

/** Federation exposes chat only, never the broader local teammate route permissions. */
export function remoteChatNeed(operation: string): 'view' | 'interact' | undefined {
  if (['join', 'read', 'attachment', 'observe'].includes(operation)) return 'view';
  return operation === 'post' ? 'interact' : undefined;
}

/** A location selects a session only. The destination must still authenticate and authorize every request. */
export function remoteChatRoute(method: string, url: URL) {
  const path = parsePoResourcePath(url.pathname);
  if (path.status !== 'ok' || path.resource.kind !== 'session' || url.search) return undefined;
  const { workspaceId, sessionId, rest } = path.resource;
  const operation = /^\/chat\/([a-z]+)$/u.exec(rest)?.[1];
  const need = operation === undefined ? undefined : remoteChatNeed(operation);
  if (operation === undefined || !need || method !== (operation === 'join' ? 'GET' : 'POST')) return undefined;
  if ([workspaceId, sessionId].some((id) => /[/\\\p{Cc}]/u.test(id))) return undefined;
  return { workspaceId, sessionId, operation, need };
}

/** The one place that decides who may reach a session, for HTTP, sockets and lists alike. */
export function createSessionAccess(ports: SessionAccessPorts) {
  function level(actor: SessionActor, sessionId: string): SessionAccessLevel {
    if (actor.kind === 'refused') return 'none';
    // At the computer everything is reachable: its files are. Checked before the starter, which walks the session's ancestry.
    if (actor.kind === 'host' && !actor.person) return 'own';
    const starter = ports.starter(sessionId);
    if (actor.kind === 'host') {
      // Away from it, the owner sees a teammate's session only as any teammate would, and keeps everything else the host holds.
      const person = actor.person;
      if (!person || !starter || starter.issuer !== person.issuer || starter.org !== person.org) return 'own';
      if (starter.subject === person.subject) return 'own';
      return shared(sessionId, person.subject);
    }
    if (!ports.member(actor)) return 'none';
    // Work nobody is recorded for belongs to the host: it is never handed to a teammate.
    if (!starter) return 'none';
    // Everything a teammate reaches was started in their own team, so an id from another team finds nothing.
    if (starter.issuer !== actor.issuer || starter.org !== actor.org) return 'none';
    if (starter.subject === actor.subject) return 'own';
    return shared(sessionId, actor.subject);
  }
  function shared(sessionId: string, subject: string): SessionAccessLevel {
    const share = ports.share(sessionId);
    if (share === undefined) return 'none';
    if (share.interact.includes(subject)) return 'interact';
    return share.visibility === 'team' || share.view?.includes(subject) ? 'view' : 'none';
  }
  return {
    /** Only the exact chat route after destination proof and workspace checks may admit C4. */
    remoteActor(
      caller: Partial<PoFederationCaller> | undefined,
      proof?: 'verified-chat',
    ): Exclude<SessionActor, { kind: 'host' }> {
      const issuer = caller?.principal?.issuer;
      const subject = caller?.principal?.subject;
      const org = caller?.org;
      if (
        (caller?.via !== undefined &&
          (proof !== 'verified-chat' ||
            typeof caller.via?.callingHostId !== 'string' ||
            !caller.via.callingHostId.trim() ||
            typeof caller.via.grantId !== 'string' ||
            !caller.via.grantId.trim())) ||
        typeof caller?.device?.keyId !== 'string' ||
        !caller.device.keyId.trim() ||
        typeof issuer !== 'string' ||
        !issuer.trim() ||
        typeof subject !== 'string' ||
        !subject.trim() ||
        typeof org !== 'string' ||
        !org.trim()
      )
        return { kind: 'refused' };
      const actor = { kind: 'member' as const, issuer, subject, org };
      return ports.member(actor) === true ? actor : { kind: 'refused' };
    },
    actorFrom: (headers: Headers): SessionActor => sessionActorFrom(headers, ports.teamMode()),
    level,
    /** False once a teammate left the team. The host itself is always current. */
    current: (actor: SessionActor): boolean =>
      actor.kind === 'host' || (actor.kind === 'member' && ports.member(actor)),
    permits: (actor: SessionActor, sessionId: string, need: Exclude<SessionAccessLevel, 'none'>): boolean =>
      RANK[level(actor, sessionId)] >= RANK[need],
  };
}
