import { forwardSessionPreview, type PreviewOperation } from '../devProxyForward/session';
import { parseProxyPath, validateTargetPort } from '../devProxyPolicy';
import type { DevProxyStoreAsync } from '../devProxyStore';

export type RemoteSource = { kind: 'owner' } | { kind: 'relay'; orgId: string; hostId: string; generation: number };
interface Scope {
  authority: string;
  actor: string;
  orgId: string;
  workspaceId: string;
  sessionId: string;
  incarnation: number;
  workspaceRevision: string;
}
interface Grant extends Scope, PreviewOperation {
  approvedOperation: 'remote.preview';
  trustClass: 'trusted-session';
  expiresAt: number;
}
export interface SessionRemoteHost {
  scope: Scope;
  source: RemoteSource;
  targets: Pick<DevProxyStoreAsync, 'find'>;
  reservedPorts(): readonly number[];
  /** Current verified host grant, never deserialized from the request. */
  grant(): Grant | undefined;
  /** Session loopback only. Must not follow redirects. */
  transport(operation: Readonly<PreviewOperation>, signal: AbortSignal): Promise<Response>;
}

/** One admitted session. Neither owner login nor relay membership grants port access. */
export function createSessionRemoteRuntime(host: SessionRemoteHost) {
  const scope = { ...host.scope };
  const expected = { ...host.source };
  return async (request: Request, source: RemoteSource, revalidate: () => Promise<boolean>): Promise<Response> => {
    const deny = () => new Response(null, { status: 403 });
    const { method, signal } = request;
    if (
      source.kind !== expected.kind ||
      (source.kind === 'relay' &&
        (expected.kind !== 'relay' ||
          source.orgId !== expected.orgId ||
          source.orgId !== scope.orgId ||
          source.hostId !== expected.hostId ||
          source.generation !== expected.generation)) ||
      (method !== 'GET' && method !== 'HEAD') ||
      request.headers.has('upgrade') ||
      request.headers.has('service-worker')
    )
      return deny();
    const url = new URL(request.url);
    const parsed = parseProxyPath(url.pathname);
    if (parsed.kind !== 'match') return deny();
    const { name } = parsed;
    const port = host.targets.find(name)?.port;
    if (port === undefined) return deny();
    const operation = Object.freeze({ name, port, method, path: parsed.upstreamPath + url.search });
    const live = () => {
      const grant = host.grant();
      return (
        !signal.aborted &&
        !!grant &&
        grant.trustClass === 'trusted-session' &&
        grant.approvedOperation === 'remote.preview' &&
        Number.isSafeInteger(grant.expiresAt) &&
        grant.expiresAt > Date.now() &&
        Number.isSafeInteger(scope.incarnation) &&
        scope.incarnation > 0 &&
        grant.incarnation === scope.incarnation &&
        (['authority', 'actor', 'orgId', 'workspaceId', 'sessionId', 'workspaceRevision'] as const).every(
          (key) => !!scope[key] && scope[key] === grant[key],
        ) &&
        grant.name === name &&
        grant.port === port &&
        grant.method === method &&
        grant.path === operation.path &&
        validateTargetPort(port, host.reservedPorts()).ok &&
        host.targets.find(name)?.port === port
      );
    };
    try {
      return await forwardSessionPreview(operation, (op) => host.transport(op, signal), live, revalidate);
    } catch {
      return new Response(null, { status: 502 });
    }
  };
}
