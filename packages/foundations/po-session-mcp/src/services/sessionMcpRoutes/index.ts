import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { sessionMcpPath } from '@agimon-ai/po-contract/sessionMcpRoutePaths';
import {
  REMOTE_CONVERSATION_SESSION_PROVENANCE,
  type PoHubSessionReservations,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { SessionMcpHubPort, SessionMcpHubSessionPort } from '@agimon-ai/po-core/sessionMcpContract';
import {
  SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY,
  SESSION_MCP_AUTHORIZE_ROUTE,
  SESSION_MCP_TOKEN_ROUTE,
  SESSION_MCP_PATTERN,
  SESSION_MCP_URL_TOKEN_PATTERN,
  SESSION_MCP_SERVER_PATTERN,
  SESSION_MCP_SERVER_URL_TOKEN_PATTERN,
  SESSION_MCP_SERVERS_PATTERN,
  SESSION_MCP_ACTIVITY_PATTERN,
  SESSION_MCP_CONFIG_PATTERN,
  SESSION_MCP_CLIENTS_PATTERN,
  SESSION_MCP_CONVERSATIONS_PATTERN,
  SESSION_MCP_OAUTH_PATTERN,
  SESSION_MCP_SERVER_OAUTH_PATTERN,
  SESSION_MCP_AUTHORIZATION_SERVER_PATTERN,
  SESSION_MCP_SERVER_AUTHORIZATION_SERVER_PATTERN,
  SESSION_MCP_PROTECTED_RESOURCE_PATTERN,
  SESSION_MCP_SERVER_PROTECTED_RESOURCE_PATTERN,
} from '@agimon-ai/po-core/sessionMcpContract';
import { Cause, type Context, Effect, Exit, Result, type Path } from 'effect';

import { SESSION_MCP_ORIGIN_UNAVAILABLE } from '../../constants/sessionMcp';
import { ListMcpServersError } from '../../dataTypes/ListMcpServersError';
import { SessionMcpConversationError } from '../../dataTypes/SessionMcpConversationError';
import { SessionMcpOAuthError } from '../../dataTypes/SessionMcpOAuthError';
import type {
  SessionMcpActivitySnapshot,
  SessionMcpAvailableSkill,
  SessionMcpAvailableTool,
  SessionMcpConnectionGrant,
} from '../../types/sessionMcpActivity';
import type { SessionMcpActivityLedger } from '../sessionMcpActivity/type';
import {
  createSessionMcpAuthorizationService,
  defaultSessionMcpToolPrefix,
  sessionMcpRouting,
  sessionMcpToolPrefix,
  type SessionMcpAuthorizationBinding,
  type SessionMcpAuthorizationService,
  type SessionMcpClient,
} from '../sessionMcpAuthorization';
import { opaque } from '../sessionMcpAuthorization/opaque';
import type { SessionMcpConversationStore } from '../sessionMcpConversations';
import { nodeSessionMcpDirectories } from '../sessionMcpFiles';
import type { SessionMcpDirectories } from '../sessionMcpFiles/type';
import {
  createSessionMcpHttpHandler,
  SESSION_MCP_EXTRA_TOOLS,
  type SessionMcpBaseline,
  type SessionMcpHttpHandler,
  type SessionMcpOperationRegistry,
} from '../sessionMcpHandler';
import type { SessionMcpRegistrationStore, SessionMcpServerRecord } from '../sessionMcpRegistrationStore';

/**
 * An OAuth resource as it can be logged: the URL with any URL-token segment and every query value
 * redacted, so a mismatch in origin, path, trailing slash or query is visible without a secret.
 */
function describeResource(resource: string): string {
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    return 'a resource that is not a URL';
  }
  const token = SESSION_MCP_URL_TOKEN_PATTERN.exec(parsed.pathname);
  const pathname = token === null ? parsed.pathname : parsed.pathname.slice(0, -token[3]!.length) + '<token>';
  const query = [...parsed.searchParams.keys()].map((key) => `${key}=<redacted>`).join('&');
  return `${parsed.origin}${pathname}${query === '' ? '' : `?${query}`}${parsed.hash === '' ? '' : '#<redacted>'}`;
}

function redactUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/giu, '$1***@');
}

export interface SessionMcpRoutesOptions {
  readonly path: Path.Path;
  readonly headlessHub: SessionMcpHubPort;
  readonly invocation?: Context.Service.Shape<typeof PoInvocation>;
  readonly publicOrigin: () => string | undefined;
  readonly publicOriginRevision?: () => number;
  readonly authorization?: SessionMcpAuthorizationService;
  /** Host synchronous crypto service used when constructing the default authorization service. */
  readonly hostCrypto?: PoHostCryptoService;
  readonly registrationStore?: SessionMcpRegistrationStore;
  readonly conversationStore?: SessionMcpConversationStore;
  readonly activityStore?: SessionMcpActivityLedger;
  /** The host's directory tree. Defaults to the local disk, which a host without one must replace. */
  readonly directories?: SessionMcpDirectories;
  /**
   * Where OAuth is served. `global` (the default) is one `/oauth/*` pair and one discovery document for the whole
   * origin. `session` serves each session its own pair under `<session MCP path>/oauth/*`, with its own issuer and
   * discovery document, for a host that keeps many sessions behind one origin. In `session` mode the global
   * endpoints are not served, and a client is accepted only at the endpoints of the session it is bound to.
   */
  readonly oauthRouting?: 'global' | 'session';
  /** Pin public endpoints and issued audiences to this organization. */
  readonly organizationId?: string;
  readonly isSessionPersisted?: (sessionId: string, cwd: string) => boolean;
  readonly onNotice?: (message: string) => void;
}

export interface SessionMcpRoutes {
  handlePublic(request: Request): Promise<Response | undefined>;
  handleHost(request: Request): Promise<Response | undefined>;
  readonly reservations: PoHubSessionReservations;
  closeSessionBinding(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

function json(status: number, value: unknown): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

function oauthError(error: unknown): Response {
  if (error instanceof SessionMcpOAuthError)
    return json(error.code === 'invalid_client' ? 401 : 400, {
      error: error.code,
      error_description: error.message,
    });
  return json(400, { error: 'invalid_request', error_description: 'The OAuth request was invalid.' });
}

function trustedOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname === '/' && url.search === '' && url.hash === ''
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function serverPath(workspaceId: string, serverId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/mcp-servers/${encodeURIComponent(serverId)}/mcp`;
}

function parseStringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : undefined;
}

function defaultClientName(origin: string): string {
  return `ChatGPT · ${new URL(origin).hostname}`;
}

function formString(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

function publicClient(client: SessionMcpClient, binding: SessionMcpAuthorizationBinding): Record<string, unknown> {
  return {
    clientId: client.clientId,
    name: client.name,
    redirectUri: client.redirectUri,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    createdAt: client.createdAt,
    scope: binding.scope,
    routing: sessionMcpRouting(binding.routing),
    tools: binding.tools,
    skills: binding.skills,
    audience: binding.audience,
    ...(binding.toolPrefix === undefined ? {} : { toolPrefix: binding.toolPrefix }),
    ...(binding.serverId === undefined ? {} : { serverId: binding.serverId }),
    ...(binding.bindingRevision === undefined ? {} : { bindingRevision: binding.bindingRevision }),
  };
}

/** Canonicalizes an intended directory without creating it or accepting symlink aliases. */
async function executionDirectory(path: Path.Path, directories: SessionMcpDirectories, value: string): Promise<string> {
  if (!path.isAbsolute(value) || value.includes('\0') || value.length > 4096)
    throw new SessionMcpConversationError({
      code: 'INVALID_EXECUTION_DIRECTORY',
      message: 'Choose an absolute execution directory.',
    });
  const unresolved = (): SessionMcpConversationError =>
    new SessionMcpConversationError({
      code: 'INVALID_EXECUTION_DIRECTORY',
      message: 'The execution directory cannot be resolved.',
    });
  let ancestor = path.resolve(value);
  const suffix: string[] = [];
  for (;;) {
    let resolved: string | undefined;
    try {
      resolved = await directories.resolve(ancestor);
    } catch {
      throw unresolved();
    }
    if (resolved !== undefined) return path.join(resolved, ...suffix);
    if (path.dirname(ancestor) === ancestor) throw unresolved();
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
}

/** A path segment as a client wrote it, or undefined when its percent escapes are malformed. */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}${SESSION_MCP_AUTHORIZE_ROUTE}`,
    token_endpoint: `${issuer}${SESSION_MCP_TOKEN_ROUTE}`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post'],
  };
}

function overlappingDirectories(path: Path.Path, left: string, right: string): boolean {
  const contained = (root: string, target: string): boolean => {
    const relative = path.relative(root, target);
    return (
      relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
    );
  };
  return contained(left, right) || contained(right, left);
}

/** Routes the process-local session MCP authority and revokes every grant with its live incarnation. */
export function createSessionMcpRoutes(options: SessionMcpRoutesOptions): SessionMcpRoutes {
  const authorization =
    options.authorization ??
    createSessionMcpAuthorizationService(
      options.hostCrypto === undefined ? undefined : { hostCrypto: options.hostCrypto },
    );
  const directories = options.directories ?? nodeSessionMcpDirectories();
  const { organizationId } = options;
  const sessionScopedOAuth = organizationId !== undefined || options.oauthRouting === 'session';
  const sessionPath = (workspaceId: string, sessionId: string) =>
    sessionMcpPath(workspaceId, sessionId, organizationId);
  /** What the endpoints and the issuer hang off: the origin, or one session's MCP path. */
  const oauthBase = (origin: string, workspaceId: string, sessionId: string): string =>
    sessionScopedOAuth ? `${origin}${sessionPath(workspaceId, sessionId)}` : origin;
  // ponytail: Catalog baselines last one parent incarnation; persist snapshots only if clients must avoid a refresh after restart.
  const incarnations = new Map<
    string,
    {
      host: SessionMcpHubSessionPort['host'];
      workspaceId?: string;
      generation: number;
      handlers: Map<string, SessionMcpHttpHandler>;
      operations: SessionMcpOperationRegistry;
      baselines: Map<string, SessionMcpBaseline>;
    }
  >();
  let nextGeneration = 1;
  const mutatingServers = new Set<string>();
  const computeImpactToken = (clients: readonly Record<string, unknown>[]): string => {
    const canonical = [...clients]
      .map((c) => ({
        clientId: typeof c.clientId === 'string' ? c.clientId : '',
        tokenEndpointAuthMethod: typeof c.tokenEndpointAuthMethod === 'string' ? c.tokenEndpointAuthMethod : '',
        scope: typeof c.scope === 'string' ? c.scope : '',
        routing: typeof c.routing === 'string' ? c.routing : '',
      }))
      .sort((a, b) => a.clientId.localeCompare(b.clientId))
      .map((c) => `${c.clientId}:${c.tokenEndpointAuthMethod}:${c.scope}:${c.routing}`)
      .join('\n');
    return sha256(canonical);
  };
  const normalizeOptionalClientName = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined;
    let clean = '';
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (code >= 0x20 && code !== 0x7f) clean += raw[i];
    }
    const trimmed = clean.trim().slice(0, 80);
    return trimmed.length > 0 ? trimmed : undefined;
  };
  let publishPending = (): void => {};
  const bumpActivity = (workspaceId: string | undefined, sessionId: string): void => {
    if (workspaceId !== undefined)
      options.headlessHub.bumpRevision?.(`workspace:${workspaceId}:session-mcp:${sessionId}`);
  };
  const bumpSession = (sessionId: string): void => {
    bumpActivity(incarnations.get(sessionId)?.workspaceId, sessionId);
    for (const record of options.conversationStore?.list() ?? []) {
      if (record.parentSessionId === sessionId) bumpActivity(record.workspaceId, record.id);
    }
  };

  const revokeIncarnation = (sessionId: string, generation: number): void => {
    authorization.revokeSessionGeneration(sessionId, generation);
  };
  const abortOperations = (operations: SessionMcpOperationRegistry): void => {
    for (const operation of operations.values()) operation.controller.abort();
    operations.clear();
  };
  const register = (session: SessionMcpHubSessionPort): boolean => {
    const current = incarnations.get(session.id);
    if (current?.host === session.host) return false;
    if (current !== undefined) {
      revokeIncarnation(session.id, current.generation);
      abortOperations(current.operations);
    }
    incarnations.set(session.id, {
      host: session.host,
      workspaceId: session.workspaceId,
      generation: nextGeneration++,
      handlers: new Map(),
      baselines: new Map(),
      operations: new Map(),
    });
    return true;
  };
  for (const session of options.headlessHub.snapshot()) register(session);
  const unsubscribe = options.headlessHub.onEvent((event) => {
    if (event.kind === 'upsert') {
      if (register(event.session)) publishPending();
      bumpSession(event.session.id);
    }
    if (event.kind === 'removed') {
      const current = incarnations.get(event.sessionId);
      if (current !== undefined) {
        revokeIncarnation(event.sessionId, current.generation);
        abortOperations(current.operations);
      }
      bumpSession(event.sessionId);
      incarnations.delete(event.sessionId);
    }
  });

  // The exported reservation snapshot is synchronous. It revokes in-memory authority
  // immediately; HTTP handlers and shutdown await the queued disk removals.
  let registrationRemovals: Promise<boolean>[] = [];
  const revokedRegistrations = new Set<string>();
  const removeRegistration = (clientId: string): void => {
    if (!options.registrationStore || revokedRegistrations.has(clientId)) return;
    revokedRegistrations.add(clientId);
    registrationRemovals.push(
      options.registrationStore.remove(clientId).then((ok) => {
        if (ok) revokedRegistrations.delete(clientId);
        return ok;
      }),
    );
  };
  const flushRegistrationRemovals = async (): Promise<void> => {
    // Every concurrent request joins the same in-flight removals, not just the first waiter.
    const pending = [...registrationRemovals];
    const saved = await Promise.all(pending);
    if (saved.some((ok) => !ok)) throw new Error('Session MCP credential revocation could not be saved.');
    registrationRemovals = registrationRemovals.filter((job) => !pending.includes(job));
  };
  let observedOrigin: string | undefined;
  let observedOriginRevision: number | undefined;
  let originObserved = false;
  const origin = (): string | undefined => {
    const current = trustedOrigin(options.publicOrigin());
    const revision = options.publicOriginRevision?.();
    if (
      (originObserved && current !== observedOrigin) ||
      (revision !== undefined && observedOriginRevision !== undefined && revision !== observedOriginRevision)
    ) {
      for (const client of authorization.listClients()) {
        const binding = authorization.readAuthorizationBinding(client.clientId);
        authorization.revokeClient(client.clientId);
        if (binding !== undefined) bumpSession(binding.sessionId);
        removeRegistration(client.clientId);
      }
      // Revoke dormant persisted registrations on origin change too.
      for (const registration of options.registrationStore?.registrations() ?? []) {
        removeRegistration(registration.client.clientId);
      }
      for (const incarnation of incarnations.values()) {
        incarnation.handlers.clear();
        incarnation.baselines.clear();
        abortOperations(incarnation.operations);
      }
    }
    observedOrigin = current;
    observedOriginRevision = revision;
    originObserved = true;
    restorePersistedRegistrations(current);
    return current;
  };
  const target = (workspaceId: string, sessionId: string) => {
    // Remote MCP clients cannot inherit a grant, including through conversation child routing.
    if (options.headlessHub.computerUse?.ownsSession?.(sessionId)) return undefined;
    const session = options.headlessHub.session(sessionId);
    const incarnation = incarnations.get(sessionId);
    return session !== undefined && session.workspaceId === workspaceId && incarnation?.host === session.host
      ? { session, generation: incarnation.generation }
      : undefined;
  };
  const restorePersistedRegistrations = (configuredOrigin: string | undefined): void => {
    if (configuredOrigin === undefined) return;
    for (const registration of options.registrationStore?.registrations() ?? []) {
      if (revokedRegistrations.has(registration.client.clientId)) continue;
      const serverId = registration.binding.serverId;
      let expectedAudience: string;
      let targetSessionId = registration.binding.sessionId;
      if (serverId !== undefined) {
        const server = options.registrationStore?.readServer(serverId);
        if (
          server === undefined ||
          server.workspaceId !== registration.workspaceId ||
          options.registrationStore?.isDeletedServer(serverId)
        ) {
          removeRegistration(registration.client.clientId);
          continue;
        }
        targetSessionId = server.targetSessionId;
        expectedAudience = `${configuredOrigin}${serverPath(registration.workspaceId, serverId)}`;
      } else {
        expectedAudience = `${configuredOrigin}${sessionPath(registration.workspaceId, registration.binding.sessionId)}`;
      }
      if (registration.binding.audience !== expectedAudience) {
        removeRegistration(registration.client.clientId);
        continue;
      }
      const resolved = target(registration.workspaceId, targetSessionId);
      if (resolved !== undefined) {
        const aligned =
          targetSessionId === registration.binding.sessionId
            ? registration
            : { ...registration, binding: { ...registration.binding, sessionId: targetSessionId } };
        authorization.restorePersistentRegistration(aligned, resolved.generation);
      }
    }
  };

  const requireStore = (): SessionMcpConversationStore => {
    if (!options.conversationStore)
      throw new SessionMcpConversationError({
        code: 'CONVERSATION_ROUTING_UNAVAILABLE',
        message: 'Persistent conversation routing is unavailable.',
      });
    return options.conversationStore;
  };
  const publishedBindings = new Map<string, string>();
  publishPending = () => {
    if (!options.conversationStore) return;
    try {
      const records = options.conversationStore.list();
      for (const record of records) {
        const binding = JSON.stringify([record.state, record.workspaceId]);
        if (publishedBindings.get(record.id) !== binding) {
          publishedBindings.set(record.id, binding);
          bumpActivity(record.workspaceId, record.id);
        }
      }
      for (const parent of options.headlessHub.snapshot())
        options.headlessHub.setPendingSessionSetups?.(
          parent.id,
          records
            .filter((record) => record.parentSessionId === parent.id && record.state === 'pending')
            .map((record) => ({
              id: record.id,
              name: `conversation ${record.id.slice(0, 8)}`,
              createdAt: record.createdAt,
              status:
                provision.has(record.id) || recoveries.has(record.id)
                  ? ('provisioning' as const)
                  : record.failureCode === undefined
                    ? ('interrupted' as const)
                    : ('failed' as const),
              ...(record.setupKind === undefined ? {} : { setupKind: record.setupKind }),
              ...(record.failureCode === undefined ? {} : { errorCode: record.failureCode }),
              ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
            })),
        );
    } catch (error) {
      // Best-effort status mirror, called from listeners and finally blocks: throwing here would mask the caller's
      // own error. A failing store is not lost: the routes that read it surface the same failure in their responses.
      options.onNotice?.(error instanceof Error ? error.message : 'Conversation bindings are unavailable.');
    }
  };
  const readReservation = (id: string, parentSessionId: string) => {
    origin();
    const record = requireStore().get(id, parentSessionId);
    const binding = authorization.readAuthorizationBinding(record.clientId);
    const parent = target(record.parentWorkspaceId, parentSessionId);
    if (
      !parent ||
      binding?.routing !== 'conversation' ||
      binding.sessionId !== parentSessionId ||
      binding.sessionGeneration !== parent.generation
    )
      throw new SessionMcpConversationError({
        code: 'SESSION_UNAVAILABLE',
        message: 'The connection that owns this setup is no longer active.',
        bindingId: id,
      });
    return { record, parent };
  };
  const reservations: PoHubSessionReservations = {
    read(id, parentSessionId) {
      const { record } = readReservation(id, parentSessionId);
      return { sessionId: record.id, ...(record.cwd === undefined ? {} : { cwd: record.cwd }) };
    },
    async prepare(id, parentSessionId, suppliedDirectory) {
      const { record, parent } = readReservation(id, parentSessionId);
      const cwd = await executionDirectory(options.path, directories, suppliedDirectory);
      const parentRoot =
        options.headlessHub.workspaces().find((workspace) => workspace.id === parent.session.workspaceId)?.root ??
        parent.session.cwd;
      const occupied = [
        parentRoot,
        ...options.headlessHub
          .snapshot()
          .filter((session) => session.id !== id)
          .map((session) => session.cwd),
        ...requireStore()
          .list()
          .filter((entry) => entry.id !== id && entry.state !== 'closed' && entry.cwd !== undefined)
          .map((entry) => entry.cwd!),
      ];
      const canonicalOccupied = await Promise.all(
        occupied.map((directory) => executionDirectory(options.path, directories, directory)),
      );
      if (canonicalOccupied.some((directory) => overlappingDirectories(options.path, cwd, directory)))
        throw new SessionMcpConversationError({
          code: 'EXECUTION_DIRECTORY_SHARED',
          message: 'Choose a separate checkout, not a directory shared with another session.',
          bindingId: id,
        });
      if (record.state === 'bound' && record.cwd !== cwd)
        throw new SessionMcpConversationError({
          code: 'SESSION_TARGET_FIXED',
          message: 'An initialized session cannot change its directory.',
          bindingId: id,
        });
      await requireStore().prepare(id, parentSessionId, cwd);
      publishPending();
      return { sessionId: id, cwd };
    },
    async complete(id, parentSessionId): Promise<PoHubSessionScope> {
      const { record } = readReservation(id, parentSessionId);
      const child = options.headlessHub.session(id);
      if (
        !record.cwd ||
        !child?.workspaceId ||
        child.parentSessionId !== parentSessionId ||
        (record.setupKind === 'managed-worktree' && child.workspaceId !== record.parentWorkspaceId) ||
        (await executionDirectory(options.path, directories, child.cwd)) !== record.cwd ||
        options.isSessionPersisted?.(id, child.cwd) === false
      )
        throw new SessionMcpConversationError({
          code: 'SESSION_SETUP_INCOMPLETE',
          message:
            'The reserved session is not durably ready. Recover the existing setup instead of creating another checkout.',
          bindingId: id,
        });
      await requireStore().bind(id, parentSessionId, child.workspaceId);
      publishPending();
      return { sessionId: id, workspaceId: child.workspaceId, cwd: child.cwd };
    },
  };
  const provision = new Map<string, Promise<PoHubSessionScope>>();
  const recoveries = new Map<string, Promise<PoHubSessionScope>>();
  const lifetime = new AbortController();
  const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error), { cause: error }));
  const startSetup = (
    id: string,
    parentSessionId: string,
    code: 'SESSION_UNAVAILABLE' | 'SESSION_WORKTREE_PROVISION_FAILED',
    prepare: () => Promise<unknown>,
    complete: () => Promise<PoHubSessionScope>,
  ) => {
    lifetime.signal.throwIfAborted();
    const pending = provision.get(id);
    if (pending) return pending;
    const fail = () => requireStore().fail(id, parentSessionId, code);
    const run = async () => {
      if (!options.invocation) {
        try {
          await prepare();
          return await complete();
        } catch (error) {
          await fail();
          throw error;
        }
      }
      // The provider receives cancellation directly. Never interrupt the durable failure write.
      const exit = await options.invocation.runExit(
        Effect.tryPromise(prepare).pipe(
          Effect.andThen(() => Effect.tryPromise(complete)),
          Effect.tapError(() => Effect.tryPromise(fail)),
          Effect.mapError((error) => asError(error.cause)),
          Effect.uninterruptible,
        ),
      );
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    };
    // Register before the provider can re-enter. Keep the entry until failure is durable.
    const setup = Promise.resolve()
      .then(run)
      .finally(() => {
        provision.delete(id);
        publishPending();
      });
    provision.set(id, setup);
    publishPending();
    return setup;
  };
  const prepareDirectory = async (
    id: string,
    parentSessionId: string,
    directory: string,
  ): Promise<PoHubSessionScope> => {
    // A mistyped existing-directory choice must not permanently reserve a nonexistent path.
    const canonical = await executionDirectory(options.path, directories, directory);
    if (!(await directories.isDirectory(canonical))) throw new Error('The execution directory is not a directory.');
    const { record: current } = readReservation(id, parentSessionId);
    if (provision.has(id) && current.setupKind === 'managed-worktree')
      throw new SessionMcpConversationError({
        code: 'SESSION_TARGET_FIXED',
        message: 'This setup belongs to a managed worktree.',
        bindingId: id,
      });
    lifetime.signal.throwIfAborted();
    const selected = await requireStore().selectSetup(id, parentSessionId, 'existing-directory');
    if (selected.setupKind !== 'existing-directory')
      throw new SessionMcpConversationError({
        code: 'SESSION_TARGET_FIXED',
        message: 'This setup belongs to a managed worktree.',
        bindingId: id,
      });
    const prepared = await reservations.prepare(id, parentSessionId, canonical);
    return startSetup(
      id,
      parentSessionId,
      'SESSION_UNAVAILABLE',
      async () => {
        if (options.headlessHub.session(id)) return;
        const record = requireStore().get(id, parentSessionId);
        if (record.state === 'bound' || options.isSessionPersisted?.(id, prepared.cwd))
          throw new SessionMcpConversationError({
            code: 'SESSION_UNAVAILABLE',
            message: 'Resume the existing session in Po. It will not be recreated automatically.',
            bindingId: id,
          });
        if (!(await directories.isDirectory(prepared.cwd)))
          throw new Error('The execution directory is not a directory.');
        lifetime.signal.throwIfAborted();
        await options.headlessHub.sessionService.create({
          cwd: prepared.cwd,
          name: 'conversation ' + id.slice(0, 8),
          parentSessionId,
          sessionProvenance: REMOTE_CONVERSATION_SESSION_PROVENANCE,
          reservationId: id,
        });
      },
      () => reservations.complete(id, parentSessionId),
    );
  };
  // Directory validation happens before a reservation can join a shared setup.
  // Drain that phase too, so shutdown cannot remove a store under an atomic write.
  const directoryRequests = new Set<Promise<PoHubSessionScope>>();
  const setupDirectory = async (id: string, parentSessionId: string, directory: string) => {
    lifetime.signal.throwIfAborted();
    const setup = prepareDirectory(id, parentSessionId, directory);
    directoryRequests.add(setup);
    try {
      return await setup;
    } finally {
      directoryRequests.delete(setup);
    }
  };
  const provisionConversationWorktree = async (
    record: Awaited<ReturnType<SessionMcpConversationStore['reserve']>>,
    signal?: AbortSignal,
  ): Promise<PoHubSessionScope> => {
    const pending = provision.get(record.id);
    if (pending) return pending;
    readReservation(record.id, record.parentSessionId);
    const cancellation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    return startSetup(
      record.id,
      record.parentSessionId,
      'SESSION_WORKTREE_PROVISION_FAILED',
      () => requireStore().selectSetup(record.id, record.parentSessionId, 'managed-worktree'),
      async () => {
        try {
          cancellation.throwIfAborted();
          const child = await options.headlessHub.sessionService.provisionReservedWorktree?.({
            reservationId: record.id,
            parentSessionId: record.parentSessionId,
            signal: cancellation,
          });
          if (child === undefined || child.sessionId !== record.id)
            throw new Error('Automatic worktree provisioning did not create the reserved session.');
          return child;
        } catch (error) {
          if (error instanceof SessionMcpConversationError) throw error;
          options.onNotice?.(
            `session MCP worktree provisioning failed for reservation ${record.id}: ${error instanceof Error ? redactUrlCredentials(error.message) : 'Automatic worktree provisioning failed.'}`,
          );
          throw new SessionMcpConversationError({
            code: 'SESSION_WORKTREE_PROVISION_FAILED',
            message:
              'An automatic worktree could not be created for this conversation. Resolve the host Git setup, then retry.',
            bindingId: record.id,
          });
        }
      },
    );
  };
  const publicRoutes = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const configuredOrigin = origin();
    await flushRegistrationRemovals();
    // Check the original path, including discovery issuers, before resolving a client or spending a code.
    const apiPath = url.pathname.replace(/^\/\.well-known\/oauth-(?:protected-resource|authorization-server)/u, '');
    if (organizationId !== undefined) {
      const match = /^\/api\/orgs\/[^/]+\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp(?=-app|\/|$)/u.exec(apiPath);
      if (!match || url.origin !== configuredOrigin) return undefined;
      const workspace = decodeSegment(match[1]);
      const session = decodeSegment(match[2]);
      if (workspace === undefined || session === undefined || match[0] !== sessionPath(workspace, session))
        return undefined;
    } else if (apiPath.startsWith('/api/orgs/')) return undefined;
    const signedMcpMatch = SESSION_MCP_URL_TOKEN_PATTERN.exec(url.pathname);
    const mcpMatch = SESSION_MCP_PATTERN.exec(url.pathname) ?? signedMcpMatch;
    const signedServerMatch = SESSION_MCP_SERVER_URL_TOKEN_PATTERN.exec(url.pathname);
    const serverMatch = SESSION_MCP_SERVER_PATTERN.exec(url.pathname) ?? signedServerMatch;
    if (mcpMatch !== null || serverMatch !== null) {
      if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
      const isStableServer = serverMatch !== null;
      const workspaceId = decodeURIComponent((isStableServer ? serverMatch[1] : mcpMatch![1])!);
      const serverId = isStableServer ? decodeURIComponent(serverMatch[2]!) : undefined;
      let sessionId: string;
      let canonicalPath: string;
      let pathToken: string | undefined;
      if (isStableServer) {
        if (mutatingServers.has(serverId!)) {
          return json(503, { error: 'This MCP server is currently updating. Retry shortly.' });
        }
        const server = options.registrationStore?.readServer(serverId!);
        if (
          server === undefined ||
          server.workspaceId !== workspaceId ||
          options.registrationStore?.isDeletedServer(serverId!)
        ) {
          return json(404, { error: 'MCP server not found.' });
        }
        sessionId = server.targetSessionId;
        canonicalPath = serverPath(workspaceId, serverId!);
        pathToken = signedServerMatch?.[3];
        if (target(workspaceId, sessionId) === undefined) {
          return json(503, {
            error:
              'The target session for this MCP server is unavailable. Resume it in Po; no other session will be used.',
          });
        }
      } else {
        sessionId = decodeURIComponent(mcpMatch![2]!);
        canonicalPath = sessionPath(workspaceId, sessionId);
        pathToken = signedMcpMatch?.[3];
      }
      const presentation = url.pathname.startsWith(`${canonicalPath}-app`) ? 'app' : 'pure';
      const basePath = presentation === 'app' ? `${canonicalPath}-app` : canonicalPath;
      const exactPath = pathToken === undefined ? basePath : `${basePath}/${pathToken}`;
      if (url.pathname !== exactPath || url.search !== '') return json(404, { error: 'Not found.' });
      const audience = `${configuredOrigin}${canonicalPath}`;
      const resource = `${configuredOrigin}${exactPath}`;
      const incarnation = target(workspaceId, sessionId) === undefined ? undefined : incarnations.get(sessionId);
      const handlers = incarnation?.handlers;
      const cachedHandler = pathToken === undefined ? handlers?.get(resource) : undefined;
      const handler =
        cachedHandler ??
        createSessionMcpHttpHandler({
          audience,
          presentation,
          baselines: incarnation?.baselines ?? new Map(),
          authorization,
          onNotice: options.onNotice,
          onInvocation: (invocation) => {
            if (invocation.sessionId === undefined || invocation.conversationDigest === undefined) return;
            const conversation = options.conversationStore?.find(
              invocation.clientId,
              invocation.parentSessionId,
              invocation.conversationDigest,
            );
            if (
              conversation?.state !== 'bound' ||
              conversation.id !== invocation.sessionId ||
              conversation.workspaceId === undefined
            )
              return;
            options.activityStore?.record(
              conversation.workspaceId,
              conversation.id,
              authorization.readClient(invocation.clientId)?.name ?? 'remote agent',
              invocation,
            );
            bumpActivity(conversation.workspaceId, conversation.id);
          },
          ...(pathToken === undefined ? {} : { pathToken, operations: incarnation?.operations }),
          resolveConversation: async (grant, digest, reserve, signal) => {
            const store = requireStore();
            let record = reserve
              ? await store.reserve(grant.clientId, sessionId, workspaceId, digest)
              : store.find(grant.clientId, sessionId, digest);
            if (!record)
              throw new SessionMcpConversationError({
                code: 'SESSION_UNAVAILABLE',
                message: 'This conversation binding is unavailable. It will not be recreated automatically.',
              });
            const restoring = recoveries.get(record.id);
            if (restoring) await restoring;
            else {
              const existing = record.workspaceId === undefined ? undefined : target(record.workspaceId, record.id);
              if (record.state === 'closed' || (record.state === 'bound' && !existing)) {
                if (
                  options.headlessHub.session(record.id) ||
                  !record.cwd ||
                  options.isSessionPersisted?.(record.id, record.cwd) !== false
                )
                  throw new SessionMcpConversationError({
                    code: 'SESSION_UNAVAILABLE',
                    message: 'The bound session is unavailable. Resume it in Po; no other session will be used.',
                    bindingId: record.id,
                  });
                if (record.setupKind === undefined && record.cwd !== undefined)
                  throw new SessionMcpConversationError({
                    code: 'SESSION_TARGET_FIXED',
                    message: 'This existing setup has no verified provider. Recover it without changing its ownership.',
                    bindingId: record.id,
                  });
                record = await store.recover(record.id, sessionId);
                const recovery =
                  record.setupKind === 'existing-directory' && record.cwd
                    ? setupDirectory(record.id, sessionId, record.cwd)
                    : provisionConversationWorktree(record, signal);
                recoveries.set(record.id, recovery);
                publishPending();
                try {
                  await recovery;
                } finally {
                  if (recoveries.get(record.id) === recovery) recoveries.delete(record.id);
                  publishPending();
                }
              }
            }
            record = store.find(grant.clientId, sessionId, digest)!;
            if (record.state === 'pending') {
              publishPending();
              if (record.workspaceId !== undefined && options.isSessionPersisted?.(record.id, record.cwd!) !== false)
                throw new SessionMcpConversationError({
                  code: 'SESSION_UNAVAILABLE',
                  message: 'The bound session is unavailable. Resume it in Po; no other session will be used.',
                  bindingId: record.id,
                });
              const pending = provision.get(record.id);
              if (pending) await pending;
              else if (record.setupKind === 'existing-directory' && record.cwd)
                await setupDirectory(record.id, sessionId, record.cwd);
              else await provisionConversationWorktree(record, signal);
              record = store.find(grant.clientId, sessionId, digest);
              if (!record || record.state !== 'bound')
                throw new SessionMcpConversationError({
                  code: 'SESSION_WORKTREE_PROVISION_FAILED',
                  message: 'The automatic worktree setup did not complete. Retry after resolving the host Git setup.',
                });
            }
            const child = record.workspaceId === undefined ? undefined : target(record.workspaceId, record.id);
            if (
              !child ||
              child.session.parentSessionId !== sessionId ||
              (await executionDirectory(options.path, directories, child.session.cwd)) !== record.cwd ||
              !(await directories.exists(child.session.cwd))
            )
              throw new SessionMcpConversationError({
                code: 'SESSION_UNAVAILABLE',
                message: 'The bound session is unavailable. Resume it in Po; no other session will be used.',
                bindingId: record.id,
              });
            return {
              sessionId: record.id,
              generation: child.generation,
              toolSurface: child.session.host.mcpSurface,
              agentLocked: () => child.session.host.runtime.agentLocked(),
            };
          },
          onVerified: async (grant) => {
            if (options.registrationStore === undefined) return;
            const active = target(workspaceId, sessionId);
            if (active === undefined || grant.sessionGeneration !== active.generation || grant.clientId === '') {
              throw new Error('The session grant is no longer active.');
            }
            if (authorization.readClient(grant.clientId)?.tokenEndpointAuthMethod !== 'client_secret_post') return;
            const registration = authorization.persistentRegistration(grant.clientId, workspaceId, Date.now());
            if (registration === undefined || !(await options.registrationStore.save(registration))) {
              throw new Error('The verified Session MCP client could not be saved.');
            }
          },
          ...(pathToken === undefined
            ? { resourceMetadataUrl: `${configuredOrigin}/.well-known/oauth-protected-resource${basePath}` }
            : {}),
          resolveSession: (grantedSessionId) => {
            if (isStableServer) {
              if (mutatingServers.has(serverId!)) return undefined;
              const liveServer = options.registrationStore?.readServer(serverId!);
              if (liveServer === undefined || liveServer.targetSessionId !== grantedSessionId) return undefined;
            }
            if (grantedSessionId !== sessionId) return undefined;
            const resolved = target(workspaceId, sessionId);
            return resolved === undefined
              ? undefined
              : {
                  sessionId,
                  generation: resolved.generation,
                  toolSurface: resolved.session.host.mcpSurface,
                  agentLocked: () => resolved.session.host.runtime.agentLocked(),
                };
          },
        });
      if (pathToken === undefined) handlers?.set(resource, handler);
      return handler(new Request(resource, request));
    }

    const protectedMatch =
      SESSION_MCP_PROTECTED_RESOURCE_PATTERN.exec(url.pathname) ??
      SESSION_MCP_SERVER_PROTECTED_RESOURCE_PATTERN.exec(url.pathname);
    if (protectedMatch !== null && request.method === 'GET') {
      if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
      return json(200, {
        resource: `${configuredOrigin}${protectedMatch[1]}`,
        authorization_servers: [
          sessionScopedOAuth ? `${configuredOrigin}${protectedMatch[1].replace(/-app$/u, '')}` : configuredOrigin,
        ],
        bearer_methods_supported: ['header'],
      });
    }
    if (
      !sessionScopedOAuth &&
      url.pathname === SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY &&
      request.method === 'GET'
    ) {
      if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
      return json(200, authorizationServerMetadata(configuredOrigin));
    }
    const metadataMatch = sessionScopedOAuth
      ? (SESSION_MCP_AUTHORIZATION_SERVER_PATTERN.exec(url.pathname) ??
        SESSION_MCP_SERVER_AUTHORIZATION_SERVER_PATTERN.exec(url.pathname))
      : null;
    if (metadataMatch !== null && request.method === 'GET') {
      if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
      const workspaceId = decodeSegment(metadataMatch[2]);
      const targetId = decodeSegment(metadataMatch[3]);
      if (workspaceId === undefined || targetId === undefined) return undefined;
      return json(200, authorizationServerMetadata(`${configuredOrigin}${metadataMatch[1]}`));
    }
    // Session mode serves only the endpoints under a session's own path, each for the session it names.
    const scopedOAuth = sessionScopedOAuth
      ? (SESSION_MCP_OAUTH_PATTERN.exec(url.pathname) ?? SESSION_MCP_SERVER_OAUTH_PATTERN.exec(url.pathname))
      : null;
    const oauthEndpoint = sessionScopedOAuth
      ? scopedOAuth?.[4]
      : url.pathname === SESSION_MCP_AUTHORIZE_ROUTE
        ? 'authorize'
        : url.pathname === SESSION_MCP_TOKEN_ROUTE
          ? 'token'
          : undefined;
    /** Whether the client is not bound to the session whose endpoint was called. Unknown clients are too. */
    const outsideScope = (binding: SessionMcpAuthorizationBinding | undefined): boolean => {
      if (scopedOAuth === null) return false;
      const workspaceId = decodeSegment(scopedOAuth[2]);
      const sessionId = decodeSegment(scopedOAuth[3]);
      return (
        binding === undefined ||
        configuredOrigin === undefined ||
        workspaceId === undefined ||
        sessionId === undefined ||
        binding.sessionId !== sessionId ||
        binding.audience !== oauthBase(configuredOrigin, workspaceId, sessionId)
      );
    };
    if (oauthEndpoint === 'authorize' && request.method === 'GET') {
      if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
      const clientId = url.searchParams.get('client_id') ?? '';
      const client = authorization.readClient(clientId);
      const binding = authorization.readAuthorizationBinding(clientId);
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      if (
        client === undefined ||
        client.tokenEndpointAuthMethod !== 'client_secret_post' ||
        binding === undefined ||
        redirectUri !== client.redirectUri
      ) {
        return oauthError(new SessionMcpOAuthError({ code: 'invalid_client', message: 'Unknown client or callback.' }));
      }
      if (outsideScope(binding))
        return oauthError(new SessionMcpOAuthError({ code: 'invalid_client', message: 'Unknown client or callback.' }));
      const callback = new URL(client.redirectUri);
      const state = url.searchParams.get('state');
      try {
        const boundSession = options.headlessHub.session(binding.sessionId);
        const boundIncarnation = incarnations.get(binding.sessionId);
        const expectedAudience =
          boundSession?.workspaceId === undefined
            ? undefined
            : binding.serverId !== undefined
              ? `${configuredOrigin}${serverPath(boundSession.workspaceId, binding.serverId)}`
              : `${configuredOrigin}${sessionPath(boundSession.workspaceId, binding.sessionId)}`;
        if (
          expectedAudience === undefined ||
          binding.audience !== expectedAudience ||
          boundIncarnation?.host !== boundSession?.host ||
          binding.sessionGeneration !== boundIncarnation?.generation
        ) {
          authorization.revokeClient(clientId);
          bumpSession(binding.sessionId);
          throw new SessionMcpOAuthError({
            code: 'invalid_grant',
            message: 'The preauthorized session is no longer active.',
          });
        }
        if (url.searchParams.get('response_type') !== 'code')
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'Only the code response type is supported.',
          });
        const resource = url.searchParams.get('resource');
        if (
          url.searchParams.getAll('resource').length > 1 ||
          (resource !== null && resource !== binding.audience && resource !== `${binding.audience}-app`)
        ) {
          // The requested URL can carry a URL token, which is redacted.
          options.onNotice?.(
            `session MCP authorize refused: client ${clientId} is bound to session ${binding.sessionId}, expecting ${binding.audience} but the connector asked for ${describeResource(resource ?? '')}`,
          );
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message:
              "The requested resource is not preauthorized. The connector's MCP URL must be the session URL this client was created for.",
          });
        }
        const code = authorization.issueAuthorizationCode({
          clientId,
          redirectUri,
          codeChallenge: url.searchParams.get('code_challenge') ?? '',
          codeChallengeMethod: url.searchParams.get('code_challenge_method') as 'S256',
        });
        callback.searchParams.set('code', code.code);
      } catch (error) {
        callback.searchParams.set('error', error instanceof SessionMcpOAuthError ? error.code : 'invalid_request');
        callback.searchParams.set(
          'error_description',
          error instanceof Error ? error.message : 'The OAuth request was invalid.',
        );
      }
      if (state !== null) callback.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { location: callback.href, 'cache-control': 'no-store' } });
    }
    if (oauthEndpoint === 'token' && request.method === 'POST') {
      try {
        const form = await request.formData();
        const grantType = formString(form, 'grant_type');
        const clientId = formString(form, 'client_id');
        const clientSecret = formString(form, 'client_secret');
        const resource = form.get('resource');
        const binding = authorization.readAuthorizationBinding(clientId);
        // Before any code is spent: a client calling another session's endpoint keeps its code.
        if (outsideScope(binding))
          throw new SessionMcpOAuthError({ code: 'invalid_client', message: 'Unknown client or callback.' });
        if (
          form.getAll('resource').length > 1 ||
          (resource !== null &&
            (typeof resource !== 'string' ||
              (resource !== binding?.audience && resource !== `${binding?.audience}-app`)))
        )
          throw new SessionMcpOAuthError({
            code: 'invalid_request',
            message: 'The requested resource is not preauthorized.',
          });
        if (binding?.serverId !== undefined && mutatingServers.has(binding.serverId)) {
          return json(503, { error: 'This MCP server is currently updating. Retry shortly.', code: 'SERVER_BUSY' });
        }
        const result =
          grantType === 'authorization_code'
            ? authorization.exchangeToken({
                grantType,
                clientId,
                clientSecret,
                code: formString(form, 'code'),
                redirectUri: formString(form, 'redirect_uri'),
                codeVerifier: formString(form, 'code_verifier'),
              })
            : grantType === 'refresh_token'
              ? authorization.exchangeToken({
                  grantType,
                  clientId,
                  clientSecret,
                  refreshToken: formString(form, 'refresh_token'),
                })
              : (() => {
                  throw new SessionMcpOAuthError({
                    code: 'unsupported_grant_type',
                    message: 'The grant type is not supported.',
                  });
                })();
        return json(200, {
          access_token: result.accessToken,
          refresh_token: result.refreshToken,
          token_type: result.tokenType,
          expires_in: result.expiresIn,
        });
      } catch (error) {
        return oauthError(error);
      }
    }
    return undefined;
  };

  let closing: Promise<void> | undefined;
  const close = async () => {
    try {
      unsubscribe();
      lifetime.abort();
      for (const [sessionId, incarnation] of incarnations) {
        revokeIncarnation(sessionId, incarnation.generation);
        abortOperations(incarnation.operations);
      }
      incarnations.clear();
      await Promise.allSettled([...directoryRequests, ...provision.values(), ...recoveries.values()]);
      await flushRegistrationRemovals();
    } finally {
      await options.activityStore?.close();
    }
  };
  try {
    publishPending();
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return {
    reservations,
    async closeSessionBinding(sessionId) {
      await options.conversationStore?.closeSession(sessionId);
      publishPending();
    },
    handlePublic: publicRoutes,
    async handleHost(request) {
      const url = new URL(request.url);
      origin();
      await flushRegistrationRemovals();
      const serversMatch = SESSION_MCP_SERVERS_PATTERN.exec(url.pathname);
      if (serversMatch !== null) {
        const workspaceId = decodeURIComponent(serversMatch[1]!);
        const serverId = serversMatch[2] === undefined ? undefined : decodeURIComponent(serversMatch[2]);
        const action = serversMatch[3];
        if (!options.registrationStore) {
          return json(503, { error: 'Durable MCP servers require persistent host state.' });
        }
        const configuredOrigin = origin();
        const serverClients = (id: string) => {
          const byId = new Map<string, Record<string, unknown>>();
          for (const client of authorization.listClients()) {
            const binding = authorization.readAuthorizationBinding(client.clientId);
            if (binding?.serverId === id) byId.set(client.clientId, publicClient(client, binding));
          }
          for (const registration of options.registrationStore?.registrations() ?? []) {
            if (registration.binding.serverId !== id || byId.has(registration.client.clientId)) continue;
            byId.set(registration.client.clientId, {
              ...publicClient(registration.client, { ...registration.binding, sessionGeneration: 0 }),
              dormant: true,
            });
          }
          return [...byId.values()];
        };
        const serializeServer = (record: SessionMcpServerRecord) => {
          const live = target(record.workspaceId, record.targetSessionId);
          const pathUrl = serverPath(record.workspaceId, record.serverId);
          const clients = serverClients(record.serverId);
          return {
            serverId: record.serverId,
            workspaceId: record.workspaceId,
            targetSessionId: record.targetSessionId,
            bindingRevision: record.bindingRevision,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            targetStatus: live === undefined ? ('unavailable' as const) : ('live' as const),
            ...(live === undefined ? {} : { targetSessionName: live.session.name }),
            ...(configuredOrigin === undefined
              ? {}
              : {
                  audience: `${configuredOrigin}${pathUrl}`,
                  mcpUrl: `${configuredOrigin}${pathUrl}`,
                  mcpAppUrl: `${configuredOrigin}${pathUrl}-app`,
                }),
            clients,
          };
        };
        const isServerBusy = (record: SessionMcpServerRecord): boolean => {
          const clientIds = new Set<string>();
          for (const client of authorization.listClients()) {
            if (authorization.readAuthorizationBinding(client.clientId)?.serverId === record.serverId) {
              clientIds.add(client.clientId);
            }
          }
          for (const reg of options.registrationStore?.registrations() ?? []) {
            if (reg.binding.serverId === record.serverId) clientIds.add(reg.client.clientId);
          }
          const sourceIncarnation = incarnations.get(record.targetSessionId);
          if (sourceIncarnation !== undefined) {
            for (const op of sourceIncarnation.operations.values()) {
              try {
                const owner = JSON.parse(op.owner) as unknown[];
                if (typeof owner[0] === 'string' && clientIds.has(owner[0])) return true;
              } catch (error) {
                options.onNotice?.(
                  `session MCP operation owner could not be parsed; treating server ${record.serverId} as busy: ${error instanceof Error ? error.message : String(error)}`,
                );
                return true;
              }
            }
          }
          for (const conv of options.conversationStore?.list() ?? []) {
            if (clientIds.has(conv.clientId) && (provision.has(conv.id) || recoveries.has(conv.id))) return true;
          }
          return false;
        };

        if (serverId === undefined && request.method === 'GET') {
          const sessionFilter = url.searchParams.get('sessionId');
          const store = options.registrationStore;
          const read = () =>
            store
              .servers()
              .filter(
                (record) =>
                  record.workspaceId === workspaceId &&
                  (sessionFilter === null || record.targetSessionId === sessionFilter),
              )
              .map(serializeServer);
          if (options.invocation === undefined) return json(200, { servers: read() });
          request.signal.throwIfAborted();
          let outcome: Result.Result<ReturnType<typeof read>, ListMcpServersError> | undefined;
          await options.invocation.runExit(
            Effect.try({
              try: read,
              catch: (cause) => new ListMcpServersError({ cause }),
            }).pipe(
              Effect.result,
              Effect.flatMap((result) => {
                outcome = result;
                // Start tracing only after the read settles so a broken tracer cannot suppress it.
                return Effect.void.pipe(
                  Effect.withSpan(
                    'po_session_mcp.list_servers',
                    { attributes: { outcome: Result.isSuccess(result) ? 'success' : 'failure' } },
                    { captureStackTrace: false },
                  ),
                );
              }),
            ),
            { signal: request.signal },
          );
          // An aborted request must not dispatch a read after its invocation has stopped.
          if (outcome === undefined) {
            request.signal.throwIfAborted();
            throw new Error('Could not list MCP servers.');
          }
          if (Result.isFailure(outcome)) {
            const { cause } = outcome.failure;
            throw cause instanceof Error ? cause : new Error('Could not list MCP servers.', { cause });
          }
          return json(200, { servers: outcome.success });
        }
        if (serverId === undefined && request.method === 'POST') {
          if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return json(400, { error: 'Invalid server request.' });
          }
          const targetSessionId =
            typeof body === 'object' &&
            body !== null &&
            typeof (body as Record<string, unknown>).targetSessionId === 'string'
              ? ((body as Record<string, unknown>).targetSessionId as string)
              : '';
          if (targetSessionId.trim() === '') return json(400, { error: 'A targetSessionId is required.' });
          if (target(workspaceId, targetSessionId) === undefined) return json(404, { error: 'Session not found.' });
          const now = Date.now();
          let nextId = opaque(18);
          while (options.registrationStore.readServer(nextId) || options.registrationStore.isDeletedServer(nextId)) {
            nextId = opaque(18);
          }
          const record: SessionMcpServerRecord = {
            serverId: nextId,
            workspaceId,
            targetSessionId,
            bindingRevision: 1,
            createdAt: now,
            updatedAt: now,
          };
          if (!(await options.registrationStore.saveServer(record))) {
            return json(500, { error: 'MCP server registration could not be saved.' });
          }
          bumpSession(targetSessionId);
          return json(201, { server: serializeServer(record) });
        }
        if (serverId !== undefined && action === undefined && request.method === 'DELETE') {
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return json(400, { error: 'expectedBindingRevision and expectedClientIds are required.' });
          }
          const input = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
          const expectedBindingRevision =
            typeof input.expectedBindingRevision === 'number' && Number.isSafeInteger(input.expectedBindingRevision)
              ? input.expectedBindingRevision
              : undefined;
          const expectedClientIds =
            Array.isArray(input.expectedClientIds) &&
            input.expectedClientIds.every((id): id is string => typeof id === 'string')
              ? input.expectedClientIds
              : undefined;
          if (expectedBindingRevision === undefined || expectedClientIds === undefined) {
            return json(400, { error: 'expectedBindingRevision and expectedClientIds are required.' });
          }
          if (mutatingServers.has(serverId)) {
            return json(409, {
              error: 'Another mutation is already in progress for this MCP server.',
              code: 'SERVER_BUSY',
            });
          }
          mutatingServers.add(serverId);
          try {
            const existing = options.registrationStore.readServer(serverId);
            if (
              existing === undefined ||
              existing.workspaceId !== workspaceId ||
              options.registrationStore.isDeletedServer(serverId)
            ) {
              return json(404, { error: 'MCP server not found.' });
            }
            if (isServerBusy(existing)) {
              return json(409, {
                error: 'Wait for active MCP calls and setups to finish before deleting this server.',
                code: 'SERVER_BUSY',
              });
            }
            const currentClientIds = serverClients(serverId)
              .map((entry) => entry.clientId)
              .filter((id): id is string => typeof id === 'string')
              .sort();
            const reviewedClientIds = [...new Set(expectedClientIds)].sort();
            if (
              existing.bindingRevision !== expectedBindingRevision ||
              currentClientIds.length !== reviewedClientIds.length ||
              currentClientIds.some((id, index) => id !== reviewedClientIds[index])
            ) {
              return json(409, {
                error: 'This MCP server changed since you reviewed it. Refresh and review again before deleting.',
                code: 'STALE_DELETE_REVIEW',
              });
            }
            if (!(await options.registrationStore.deleteServer(serverId))) {
              return json(500, { error: 'MCP server deletion could not be saved.' });
            }
            authorization.revokeServerClients(serverId);
            const inc = incarnations.get(existing.targetSessionId);
            if (inc !== undefined) {
              inc.handlers.clear();
              for (const cid of currentClientIds) {
                for (const presentation of ['pure', 'app']) inc.baselines.delete(JSON.stringify([presentation, cid]));
              }
            }
            for (const cid of currentClientIds) await options.conversationStore?.closeClient(cid);
            bumpSession(existing.targetSessionId);
            publishPending();
            return json(200, { ok: true });
          } finally {
            mutatingServers.delete(serverId);
          }
        }
        if (serverId !== undefined && action === 'move-preview' && request.method === 'POST') {
          const existing = options.registrationStore.readServer(serverId);
          if (
            existing === undefined ||
            existing.workspaceId !== workspaceId ||
            options.registrationStore.isDeletedServer(serverId)
          ) {
            return json(404, { error: 'MCP server not found.' });
          }
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return json(400, { error: 'Invalid move preview request.' });
          }
          const destinationSessionId =
            typeof body === 'object' &&
            body !== null &&
            typeof (body as Record<string, unknown>).destinationSessionId === 'string'
              ? ((body as Record<string, unknown>).destinationSessionId as string)
              : '';
          if (destinationSessionId.trim() === '') return json(400, { error: 'A destinationSessionId is required.' });
          if (destinationSessionId === existing.targetSessionId) {
            return json(400, { error: 'Choose a different destination session.' });
          }
          const dest = target(workspaceId, destinationSessionId);
          if (dest === undefined) return json(404, { error: 'Destination session not found.' });
          let destinationRevision: number;
          try {
            destinationRevision = dest.session.host.mcpSurface.readSurface().revision;
          } catch {
            return json(409, { error: 'Destination session capability surface is not ready.' });
          }
          const src = target(workspaceId, existing.targetSessionId);
          let sourceRevision: number | undefined;
          if (src !== undefined) {
            try {
              sourceRevision = src.session.host.mcpSurface.readSurface().revision;
            } catch {
              sourceRevision = undefined;
            }
          }
          const clients = serverClients(serverId);
          const impactToken = computeImpactToken(clients);
          const oauthReauthRequired = clients.some((c) => c.tokenEndpointAuthMethod === 'client_secret_post');
          const pathUrl = serverPath(workspaceId, serverId);
          return json(200, {
            preview: {
              serverId,
              bindingRevision: existing.bindingRevision,
              impactToken,
              ...(configuredOrigin === undefined
                ? {}
                : { mcpUrl: `${configuredOrigin}${pathUrl}`, mcpAppUrl: `${configuredOrigin}${pathUrl}-app` }),
              source: {
                sessionId: existing.targetSessionId,
                name: src?.session.name ?? existing.targetSessionId,
                live: src !== undefined,
                ...(sourceRevision === undefined ? {} : { revision: sourceRevision }),
              },
              destination: {
                sessionId: destinationSessionId,
                name: dest.session.name,
                live: true,
                revision: destinationRevision,
              },
              affectedClients: clients,
              busy: mutatingServers.has(serverId) || isServerBusy(existing),
              changes: {
                access:
                  'Connected clients will follow the destination session live tools, skills, and Code Mode settings.',
                workingContext: 'Future calls will run in the destination session working directory and history.',
                approvals: 'Approval prompts and restrictions will follow the destination session rules.',
                oauthReauthRequired,
              },
            },
          });
        }
        if (serverId !== undefined && action === 'move' && request.method === 'POST') {
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return json(400, { error: 'Invalid move request.' });
          }
          const input = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
          const destinationSessionId = typeof input.destinationSessionId === 'string' ? input.destinationSessionId : '';
          const expectedBindingRevision =
            typeof input.expectedBindingRevision === 'number' ? input.expectedBindingRevision : undefined;
          const expectedDestinationRevision =
            typeof input.expectedDestinationRevision === 'number' ? input.expectedDestinationRevision : undefined;
          const expectedSourceRevision =
            typeof input.expectedSourceRevision === 'number' ? input.expectedSourceRevision : undefined;
          const expectedImpactToken =
            typeof input.expectedImpactToken === 'string' && input.expectedImpactToken.trim() !== ''
              ? input.expectedImpactToken.trim()
              : undefined;
          if (
            destinationSessionId.trim() === '' ||
            expectedBindingRevision === undefined ||
            expectedDestinationRevision === undefined ||
            expectedImpactToken === undefined
          ) {
            return json(400, {
              error:
                'destinationSessionId, expectedBindingRevision, expectedDestinationRevision, and expectedImpactToken are required.',
            });
          }
          if (mutatingServers.has(serverId)) {
            return json(409, {
              error: 'Another mutation is already in progress for this MCP server.',
              code: 'SERVER_BUSY',
            });
          }
          mutatingServers.add(serverId);
          try {
            const existing = options.registrationStore.readServer(serverId);
            if (
              existing === undefined ||
              existing.workspaceId !== workspaceId ||
              options.registrationStore.isDeletedServer(serverId)
            ) {
              return json(404, { error: 'MCP server not found.' });
            }
            if (destinationSessionId === existing.targetSessionId) {
              return json(400, { error: 'Choose a different destination session.' });
            }
            if (existing.bindingRevision !== expectedBindingRevision) {
              return json(409, {
                error: 'The MCP server binding changed since preview. Refresh before retrying.',
                code: 'STALE_BINDING_REVISION',
              });
            }
            if (isServerBusy(existing)) {
              return json(409, {
                error: 'Wait for active MCP calls and conversation setups to finish before moving this server.',
                code: 'SERVER_BUSY',
              });
            }
            const currentImpactToken = computeImpactToken(serverClients(serverId));
            if (currentImpactToken !== expectedImpactToken) {
              return json(409, {
                error: 'Connected clients changed since preview. Review again before moving.',
                code: 'STALE_CLIENT_IMPACT',
              });
            }
            const dest = target(workspaceId, destinationSessionId);
            if (dest === undefined) return json(404, { error: 'Destination session not found.' });
            let currentDestRevision: number;
            try {
              currentDestRevision = dest.session.host.mcpSurface.readSurface().revision;
            } catch {
              return json(409, { error: 'Destination session capability surface is not ready.' });
            }
            if (currentDestRevision !== expectedDestinationRevision) {
              return json(409, {
                error: 'The destination session changed since preview. Review again before moving.',
                code: 'STALE_DESTINATION_REVISION',
              });
            }
            const src = target(workspaceId, existing.targetSessionId);
            if (src !== undefined && expectedSourceRevision !== undefined) {
              let currentSourceRevision: number | undefined;
              try {
                currentSourceRevision = src.session.host.mcpSurface.readSurface().revision;
              } catch {
                currentSourceRevision = undefined;
              }
              if (currentSourceRevision !== expectedSourceRevision) {
                return json(409, {
                  error: 'The source session changed since preview. Review again before moving.',
                  code: 'STALE_SOURCE_REVISION',
                });
              }
            }
            const previousTargetSessionId = existing.targetSessionId;
            const updated = await options.registrationStore.moveServer({
              serverId,
              expectedBindingRevision,
              targetSessionId: destinationSessionId,
              updatedAt: Date.now(),
            });
            if (updated === undefined) {
              return json(500, { error: 'MCP server move could not be saved; the previous binding remains active.' });
            }
            const currentDest = target(workspaceId, destinationSessionId);
            if (currentDest !== undefined) {
              authorization.rebindServerClients(
                serverId,
                destinationSessionId,
                currentDest.generation,
                updated.bindingRevision,
              );
            } else {
              // Destination became unavailable after durable save; revoke in-memory bindings and wait for restore.
              for (const client of authorization.listClients()) {
                if (authorization.readAuthorizationBinding(client.clientId)?.serverId === serverId) {
                  authorization.revokeClient(client.clientId);
                }
              }
            }
            incarnations.get(previousTargetSessionId)?.handlers.clear();
            incarnations.get(previousTargetSessionId)?.baselines.clear();
            incarnations.get(destinationSessionId)?.handlers.clear();
            incarnations.get(destinationSessionId)?.baselines.clear();
            bumpSession(previousTargetSessionId);
            bumpSession(destinationSessionId);
            return json(200, {
              server: serializeServer(updated),
              movedFrom: previousTargetSessionId,
              movedTo: destinationSessionId,
            });
          } finally {
            mutatingServers.delete(serverId);
          }
        }
        return json(405, { error: 'Method not allowed.' });
      }
      const configMatch = SESSION_MCP_CONFIG_PATTERN.exec(url.pathname);
      const match = SESSION_MCP_CLIENTS_PATTERN.exec(url.pathname);
      const conversationMatch = SESSION_MCP_CONVERSATIONS_PATTERN.exec(url.pathname);
      const activityMatch = SESSION_MCP_ACTIVITY_PATTERN.exec(url.pathname);
      if (configMatch === null && match === null && conversationMatch === null && activityMatch === null)
        return undefined;
      const routeMatch = configMatch ?? match ?? conversationMatch ?? activityMatch!;
      const workspaceId = decodeURIComponent(routeMatch[1]);
      const sessionId = decodeURIComponent(routeMatch[2]);
      const clientId = match?.[3] === undefined ? undefined : decodeURIComponent(match[3]);
      const resolved = target(workspaceId, sessionId);
      if (activityMatch !== null) {
        if (request.method !== 'GET') return json(405, { error: 'Method not allowed.' });
        const beforeText = url.searchParams.get('before');
        const before = beforeText === null ? undefined : Number(beforeText);
        if (
          [...url.searchParams.keys()].some((key) => key !== 'before') ||
          (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))
        )
          return json(400, { error: 'Invalid history cursor.' });
        if (options.headlessHub.computerUse?.ownsSession?.(sessionId))
          return json(404, { error: 'Session not found.' });
        if (!options.activityStore) return json(503, { error: 'MCP call history is unavailable in this host.' });
        try {
          const readSurfaceCatalog = (hostTarget: ReturnType<typeof target>) => {
            if (hostTarget === undefined)
              return { available: false, tools: [], skills: [] as SessionMcpAvailableSkill[] };
            try {
              const surface = hostTarget.session.host.mcpSurface.readSurface();
              const tools = [
                ...surface.tools.map((tool) => ({
                  name: tool.name,
                  label: tool.label,
                  description: tool.description,
                  inputSchema: tool.parameters,
                })),
                ...SESSION_MCP_EXTRA_TOOLS.map((tool) => ({
                  name: tool.name,
                  label: tool.title ?? tool.name,
                  description: tool.description ?? '',
                  inputSchema: tool.inputSchema,
                })),
              ];
              const skills: SessionMcpAvailableSkill[] = surface.skills.map((skill) => ({
                name: skill.name,
                description: skill.description,
                uri: skill.uri,
              }));
              return { available: true, tools, skills };
            } catch {
              return { available: false, tools: [], skills: [] as SessionMcpAvailableSkill[] };
            }
          };

          const conversation = options.conversationStore
            ?.list()
            .find((entry) => entry.id === sessionId && entry.state === 'bound' && entry.workspaceId === workspaceId);

          if (conversation !== undefined) {
            const history = await options.activityStore.read(workspaceId, sessionId, before);
            const parent = target(conversation.parentWorkspaceId, conversation.parentSessionId);
            const bindings = authorization.listClients().flatMap((client) => {
              const binding = authorization.readAuthorizationBinding(client.clientId);
              return binding !== undefined &&
                client.clientId === conversation.clientId &&
                binding.sessionId === conversation.parentSessionId &&
                binding.sessionGeneration === parent?.generation
                ? [{ client, binding }]
                : [];
            });
            let available = false;
            let tools: SessionMcpAvailableTool[] = [];
            let skills: SessionMcpAvailableSkill[] = [];
            if (resolved !== undefined && bindings.length > 0) {
              const catalog = readSurfaceCatalog(resolved);
              available = catalog.available;
              if (catalog.available) {
                tools = catalog.tools.flatMap((tool) => {
                  const connections = bindings
                    .filter(({ binding }) => binding.scope === 'session' || binding.tools.includes(tool.name))
                    .map(({ client }) => client.name);
                  return connections.length === 0 ? [] : [{ ...tool, connections }];
                });
                skills = catalog.skills.filter((skill) =>
                  bindings.some(({ binding }) => binding.scope === 'session' || binding.skills.includes(skill.name)),
                );
              }
            }
            const first = bindings[0];
            const toolPrefix = first?.binding.toolPrefix;
            const snapshot: SessionMcpActivitySnapshot = {
              ...history,
              enabled: true,
              mode: 'conversation_child',
              available,
              tools,
              skills,
              ...(toolPrefix === undefined ? {} : { toolPrefix }),
              ...(first
                ? {
                    boundClient: {
                      clientId: first.client.clientId,
                      name: first.client.name,
                      ...(toolPrefix === undefined ? {} : { toolPrefix }),
                    },
                  }
                : {}),
            };
            return json(200, snapshot);
          }

          // Direct session mode: surface unprefixed export catalog + isolated per-connection grants for single_session clients.
          const directBindings = authorization.listClients().flatMap((client) => {
            const binding = authorization.readAuthorizationBinding(client.clientId);
            return binding !== undefined &&
              sessionMcpRouting(binding.routing) === 'single_session' &&
              binding.sessionId === sessionId &&
              binding.sessionGeneration === resolved?.generation
              ? [{ client, binding }]
              : [];
          });
          const history = await options.activityStore.read(workspaceId, sessionId, before);
          if (history.total === 0 && directBindings.length === 0) {
            return json(200, {
              enabled: false,
              available: false,
              tools: [],
              skills: [],
              calls: [],
              total: 0,
            } satisfies SessionMcpActivitySnapshot);
          }
          const catalog = readSurfaceCatalog(resolved);
          const exportTools: SessionMcpAvailableTool[] = catalog.tools.map((tool) => ({
            ...tool,
            connections: directBindings
              .filter(({ binding }) => binding.scope === 'session' || binding.tools.includes(tool.name))
              .map(({ client }) => client.name),
          }));
          const connections: SessionMcpConnectionGrant[] = directBindings.map(({ client, binding }) => ({
            clientId: client.clientId,
            name: client.name,
            routing: sessionMcpRouting(binding.routing),
            scope: binding.scope,
            ...(binding.toolPrefix === undefined ? {} : { toolPrefix: binding.toolPrefix }),
            ...(binding.serverId === undefined ? {} : { serverId: binding.serverId }),
            tools: catalog.available
              ? catalog.tools
                  .filter((tool) => binding.scope === 'session' || binding.tools.includes(tool.name))
                  .map((tool) => ({
                    ...tool,
                    connections: [client.name],
                  }))
              : [],
            skills: catalog.available
              ? catalog.skills.filter((skill) => binding.scope === 'session' || binding.skills.includes(skill.name))
              : [],
          }));
          const snapshot: SessionMcpActivitySnapshot = {
            ...history,
            enabled: directBindings.length > 0 || history.total > 0,
            mode: 'direct_session',
            available: catalog.available,
            tools: exportTools,
            skills: catalog.skills,
            exportCatalog: {
              available: catalog.available,
              tools: exportTools,
              skills: catalog.skills,
            },
            connections,
          };
          return json(200, snapshot);
        } catch {
          return json(503, { error: 'MCP call history could not be read. Check the host storage.' });
        }
      }
      if (resolved === undefined) return json(404, { error: 'Session not found.' });
      if (conversationMatch !== null) {
        const id = conversationMatch[3] === undefined ? undefined : decodeURIComponent(conversationMatch[3]);
        try {
          if (request.method === 'GET' && id === undefined)
            return json(200, {
              conversations: requireStore()
                .list()
                .filter((record) => record.parentSessionId === sessionId && record.state !== 'closed')
                .map(({ conversationDigest: _digest, clientId: _clientId, ...record }) => record),
            });
          if (id !== undefined && request.method === 'DELETE') {
            const record = requireStore().get(id, sessionId);
            if (record.state !== 'pending' || options.headlessHub.session(id))
              return json(409, { error: 'Remove the existing session instead.' });
            await requireStore().closeSession(id);
            publishPending();
            return json(200, { ok: true });
          }
          if (id !== undefined && request.method === 'POST') {
            const body: unknown = await request.json();
            if (typeof body !== 'object' || body === null || !('cwd' in body) || typeof body.cwd !== 'string')
              return json(400, { error: 'An execution directory is required.' });
            return json(200, { session: await setupDirectory(id, sessionId, body.cwd) });
          }
          return json(405, { error: 'Method not allowed.' });
        } catch (error) {
          return json(409, {
            error:
              error instanceof SessionMcpConversationError
                ? error.message
                : 'Session setup failed. Recover the existing setup before retrying.',
            ...(error instanceof SessionMcpConversationError ? { code: error.code } : {}),
          });
        }
      }
      if (configMatch !== null) {
        if (request.method !== 'GET') return json(405, { error: 'Method not allowed.' });
        const configuredOrigin = origin();
        if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
        let surface;
        try {
          surface = resolved.session.host.mcpSurface.readSurface();
        } catch {
          return json(409, { error: 'The session capability surface is not ready.' });
        }
        if (surface.tools.some((tool) => SESSION_MCP_EXTRA_TOOLS.some((wrapper) => wrapper.name === tool.name)))
          return json(409, { error: 'The session capability surface contains a reserved remote tool name.' });
        const oauth = oauthBase(configuredOrigin, workspaceId, sessionId);
        const servers = (options.registrationStore?.servers() ?? [])
          .filter((record) => record.workspaceId === workspaceId && record.targetSessionId === sessionId)
          .map((record) => {
            const pathUrl = serverPath(workspaceId, record.serverId);
            return {
              serverId: record.serverId,
              bindingRevision: record.bindingRevision,
              audience: `${configuredOrigin}${pathUrl}`,
              mcpUrl: `${configuredOrigin}${pathUrl}`,
              mcpAppUrl: `${configuredOrigin}${pathUrl}-app`,
            };
          });
        const unavailable = resolved.session.host.host?.inspectSessionMcp?.()?.unavailable ?? [];
        return json(200, {
          audience: `${configuredOrigin}${sessionPath(workspaceId, sessionId)}`,
          mcpUrl: `${configuredOrigin}${sessionPath(workspaceId, sessionId)}`,
          mcpAppUrl: `${configuredOrigin}${sessionPath(workspaceId, sessionId)}-app`,
          authorizationEndpoint: `${oauth}${SESSION_MCP_AUTHORIZE_ROUTE}`,
          tokenEndpoint: `${oauth}${SESSION_MCP_TOKEN_ROUTE}`,
          tools: [
            ...surface.tools.map(({ name, label, description }) => ({ name, label, description })),
            ...SESSION_MCP_EXTRA_TOOLS.map(({ name, title, description }) => ({
              name,
              label: title ?? name,
              description,
            })),
          ],
          skills: surface.skills,
          servers,
          unavailable,
        });
      }
      if (clientId === undefined && request.method === 'GET') {
        return json(200, {
          clients: authorization.listClients().flatMap((client) => {
            const binding = authorization.readAuthorizationBinding(client.clientId);
            return binding?.sessionId === sessionId ? [publicClient(client, binding)] : [];
          }),
        });
      }
      if (clientId === undefined && request.method === 'POST') {
        const configuredOrigin = origin();
        if (configuredOrigin === undefined) return json(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE });
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json(400, { error: 'Invalid client request.' });
        }
        if (typeof body !== 'object' || body === null) return json(400, { error: 'Invalid client request.' });
        const input = body as Record<string, unknown>;
        if (
          input.routing !== undefined &&
          input.routing !== 'session' &&
          input.routing !== 'conversation' &&
          input.routing !== 'single_session'
        )
          return json(400, { error: 'Session MCP routing is not supported.' });
        const routing = sessionMcpRouting(input.routing ?? 'single_session');
        if (!options.registrationStore || (routing === 'conversation' && !options.conversationStore))
          return json(503, { error: 'This Session MCP routing requires persistent host state.' });
        if (input.toolPrefix !== undefined && typeof input.toolPrefix !== 'string')
          return json(400, { error: 'Tool prefix must be a string.' });
        // Fixed at creation: session names can be renamed or empty later.
        const toolPrefix = input.toolPrefix?.trim() || defaultSessionMcpToolPrefix(resolved.session.name);
        try {
          sessionMcpToolPrefix(toolPrefix);
        } catch (error) {
          return json(400, { error: (error as Error).message });
        }
        const requestedScope = input.scope;
        if (requestedScope !== undefined && requestedScope !== 'session' && requestedScope !== 'restricted') {
          return json(400, { error: 'Authorization scope is not supported.' });
        }
        const scope = requestedScope === 'session' ? 'session' : 'restricted';
        const hasTools = Object.hasOwn(input, 'tools');
        const hasSkills = Object.hasOwn(input, 'skills');
        const tools = parseStringArray(input.tools);
        const skills = parseStringArray(input.skills);
        const authMethod = input.authMethod;
        const apiKey = authMethod === 'api_key';
        const urlToken = authMethod === 'url_token';
        const nonOAuthCredential = apiKey || urlToken;
        if (authMethod !== undefined && authMethod !== 'oauth' && !nonOAuthCredential)
          return json(400, { error: 'Authentication method is not supported.' });
        if (nonOAuthCredential && (scope !== 'session' || Object.hasOwn(input, 'redirectUri')))
          return json(400, { error: 'Signed URLs and API keys require session scope and no redirectUri.' });
        if (!nonOAuthCredential && typeof input.redirectUri !== 'string')
          return json(400, { error: 'A redirectUri is required.' });
        if (scope === 'session' && (hasTools || hasSkills)) {
          return json(400, { error: 'Session scope cannot include capability grants.' });
        }
        if (scope === 'restricted' && (typeof input.name !== 'string' || !tools || !skills)) {
          return json(400, { error: 'Restricted scope requires a name, tools, and skills.' });
        }
        if (scope === 'restricted') {
          let surface;
          try {
            surface = resolved.session.host.mcpSurface.readSurface();
          } catch {
            return json(409, { error: 'The session capability surface is not ready.' });
          }
          if (surface.tools.some((tool) => SESSION_MCP_EXTRA_TOOLS.some((wrapper) => wrapper.name === tool.name)))
            return json(409, { error: 'The session capability surface contains a reserved remote tool name.' });
          const activeTools = new Set([
            ...surface.tools.map((tool) => tool.name),
            ...SESSION_MCP_EXTRA_TOOLS.map((tool) => tool.name),
          ]);
          const activeSkills = new Set(surface.skills.map((skill) => skill.name));
          if (tools!.some((name) => !activeTools.has(name)) || skills!.some((name) => !activeSkills.has(name)))
            return json(400, { error: 'Every requested grant must be active in the session.' });
        }
        const requestedServerId = typeof input.serverId === 'string' ? input.serverId.trim() : undefined;
        const serverReservationId =
          requestedServerId !== undefined && requestedServerId !== '' ? requestedServerId : undefined;
        if (serverReservationId !== undefined) {
          if (scope !== 'session') {
            return json(400, { error: 'Durable MCP servers only accept session-scoped clients.' });
          }
          if (mutatingServers.has(serverReservationId)) {
            return json(409, {
              error: 'Another mutation is already in progress for this MCP server.',
              code: 'SERVER_BUSY',
            });
          }
          mutatingServers.add(serverReservationId);
        }
        try {
          let boundServer: SessionMcpServerRecord | undefined;
          if (serverReservationId !== undefined) {
            boundServer = options.registrationStore.readServer(serverReservationId);
            if (
              boundServer === undefined ||
              boundServer.workspaceId !== workspaceId ||
              boundServer.targetSessionId !== sessionId ||
              options.registrationStore.isDeletedServer(serverReservationId)
            ) {
              return json(404, { error: 'MCP server not found for this session.' });
            }
          }
          const customName = normalizeOptionalClientName(input.name);
          const client = authorization.createClient(
            urlToken
              ? { name: customName ?? defaultClientName(configuredOrigin), authMethod: 'url_token' }
              : apiKey
                ? { name: customName ?? 'API key', authMethod: 'api_key' }
                : {
                    name:
                      scope === 'session'
                        ? (customName ?? defaultClientName(configuredOrigin))
                        : (input.name as string),
                    redirectUri: input.redirectUri as string,
                  },
          );
          const audience =
            boundServer !== undefined
              ? `${configuredOrigin}${serverPath(workspaceId, boundServer.serverId)}`
              : `${configuredOrigin}${sessionPath(workspaceId, sessionId)}`;
          try {
            const binding =
              scope === 'session'
                ? authorization.createAuthorizationBinding({
                    clientId: client.clientId,
                    sessionId,
                    sessionGeneration: resolved.generation,
                    audience,
                    scope: 'session',
                    routing,
                    toolPrefix,
                    ...(boundServer === undefined
                      ? {}
                      : { serverId: boundServer.serverId, bindingRevision: boundServer.bindingRevision }),
                  })
                : authorization.createAuthorizationBinding({
                    clientId: client.clientId,
                    sessionId,
                    sessionGeneration: resolved.generation,
                    audience,
                    scope: 'restricted',
                    routing,
                    toolPrefix,
                    tools: [...new Set(tools!)],
                    skills: [...new Set(skills!)],
                  });
            const connectionUrl = urlToken ? `${audience}/${authorization.issueUrlToken(client.clientId)}` : undefined;
            if (nonOAuthCredential) {
              const registration = authorization.persistentRegistration(client.clientId, workspaceId, Date.now());
              if (registration === undefined || !(await options.registrationStore.save(registration))) {
                authorization.revokeClient(client.clientId);
                return json(500, { error: 'Session MCP credential could not be saved.' });
              }
            }
            bumpSession(sessionId);
            return json(201, {
              client: {
                ...publicClient(client, binding),
                ...(connectionUrl === undefined
                  ? { clientSecret: client.clientSecret }
                  : { connectionUrl, mcpAppConnectionUrl: `${audience}-app${connectionUrl.slice(audience.length)}` }),
              },
            });
          } catch (error) {
            authorization.revokeClient(client.clientId);
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        } catch (error) {
          return oauthError(error);
        } finally {
          if (serverReservationId !== undefined) mutatingServers.delete(serverReservationId);
        }
      }
      if (clientId !== undefined && request.method === 'DELETE') {
        const binding = authorization.readAuthorizationBinding(clientId);
        const persisted = options.registrationStore
          ?.registrations()
          .find((entry) => entry.client.clientId === clientId && entry.workspaceId === workspaceId);
        if (binding?.sessionId !== sessionId && persisted?.binding.sessionId !== sessionId) {
          return json(404, { error: 'Client not found.' });
        }
        if (options.registrationStore !== undefined && !(await options.registrationStore.remove(clientId))) {
          return json(500, { error: 'Client revocation could not be saved.' });
        }
        authorization.revokeClient(clientId);
        for (const presentation of ['pure', 'app'])
          incarnations.get(sessionId)?.baselines.delete(JSON.stringify([presentation, clientId]));
        await options.conversationStore?.closeClient(clientId);
        bumpSession(sessionId);
        publishPending();
        return json(200, { ok: true });
      }
      return json(405, { error: 'Method not allowed.' });
    },
    close: () => (closing ??= close()),
  };
}
