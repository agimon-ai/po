import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from '@earendil-works/pi-coding-agent';

import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '../schemas/contextContributions';
import { defineServiceContract } from '../schemas/serverScope';
import { PO_TOOL_OVERRIDES_CONTRACT } from '../schemas/toolOverrides';
import { PO_TOOL_SURFACE_CONTRACT } from '../schemas/toolSurface';
import { PoServerScope } from '../server/serverScope';
import { createPoContextContributionsService } from '../services/contextContributions';
import { createPoToolOverridesService } from '../services/toolOverrides';
import { createPoToolSurface } from '../services/toolSurface';

export const PO_EXTENSION_RUNNER_HOST_ABI_VERSION = 1 as const;
export const PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL = 'po:extension-runner:host:v1:query';
export const PO_EXTENSION_RUNNER_RUNTIME_SERVICE = 'po/runtime';
export const PO_EXTENSION_RUNNER_SESSION_SERVICE = 'po/session';
export const PO_EXTENSION_RUNNER_SERVER_SERVICES = 'po/server-session-services';

/** Read-only access to services already owned by this session's server packages. */
export interface PoExtensionRunnerServerServices {
  readonly sessionId: string;
  get<T>(name: string): T | undefined;
}
const HOST_PROTOCOL = 'po.extension-runner.host';
const DEFAULT_HOST_SOURCE = '@agimon-ai/po/extension-runner-host';

export type PoExtensionRunnerHostMode = 'composed' | 'standalone';

export interface PoExtensionRunnerRuntimeService {
  readonly abiVersion: typeof PO_EXTENSION_RUNNER_HOST_ABI_VERSION;
  readonly hostId: string;
  readonly generation: string;
  readonly mode: PoExtensionRunnerHostMode;
}

export interface PoExtensionRunnerSessionService {
  readonly sessionId: string;
  readonly generation: string;
  readonly reason: SessionStartEvent['reason'];
  readonly context: ExtensionContext;
  /** This session's admitted environment: its own in a server, the process's in a terminal. */
  readonly environment: Readonly<Record<string, string | undefined>>;
}

export const PO_EXTENSION_RUNNER_RUNTIME_CONTRACT = defineServiceContract<PoExtensionRunnerRuntimeService>()(
  PO_EXTENSION_RUNNER_RUNTIME_SERVICE,
  {
    scope: 'session',
    description: 'The Pi extension runner host: its ABI version, host id, generation and mode.',
  },
);
export const PO_EXTENSION_RUNNER_SESSION_CONTRACT = defineServiceContract<PoExtensionRunnerSessionService>()(
  PO_EXTENSION_RUNNER_SESSION_SERVICE,
  {
    scope: 'session',
    description: 'The Pi session the extension runner currently serves; rebound on every session start.',
  },
);
export const PO_EXTENSION_RUNNER_SERVER_SERVICES_CONTRACT = defineServiceContract<PoExtensionRunnerServerServices>()(
  PO_EXTENSION_RUNNER_SERVER_SERVICES,
  { scope: 'session', description: "Read-only access to the services of this session's server packages." },
);

type SessionEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * Admitted environments of sessions sharing this process, by session id.
 *
 * A server runs many sessions' Pi extensions in one process, so `process.env` is
 * the server's, not any session's. Held on a global symbol because extension
 * packages can load their own copy of this module.
 */
function sessionEnvironments(): Map<string, { readonly environment: SessionEnvironment }> {
  const key = Symbol.for('po.extension-runner.session-environments.v1');
  const shared = globalThis as typeof globalThis & {
    [key]?: Map<string, { readonly environment: SessionEnvironment }>;
  };
  return (shared[key] ??= new Map());
}

/**
 * Binds a session id to its admitted environment until the returned release runs.
 *
 * The newest registration wins: a reopened session can start before its previous host has
 * finished closing, and that late release must not unbind the new one.
 */
export function registerPoSessionEnvironment(sessionId: string, environment: SessionEnvironment): () => void {
  const registration = { environment };
  const environments = sessionEnvironments();
  environments.set(sessionId, registration);
  return () => {
    if (environments.get(sessionId) === registration) environments.delete(sessionId);
  };
}

/** Only return admitted values. Terminal hosts can supply their own environment explicitly. */
export function readPoSessionEnvironment(
  sessionId: string | undefined,
  fallback: SessionEnvironment = {},
): SessionEnvironment {
  return (sessionId === undefined ? undefined : sessionEnvironments().get(sessionId)?.environment) ?? fallback;
}

export interface PoExtensionRunnerHostConnection {
  /** The runner's service scope: Pi extensions resolve, bind and watch contracts here. */
  readonly root: PoServerScope;
  readonly runtime: PoExtensionRunnerRuntimeService;
  /** Releases this consumer's lease. It never disposes a composed host. */
  dispose(): Promise<void>;
}

export interface PoExtensionRunnerHostController {
  readonly root: PoServerScope;
  readonly runtime: PoExtensionRunnerRuntimeService;
  /** Closes the host: the session generation, then the runner scope. */
  shutdown(): Promise<void>;
}

export interface InstallPoExtensionRunnerHostOptions {
  readonly mode: PoExtensionRunnerHostMode;
  readonly environment?: SessionEnvironment;
  readonly source?: string;
}

interface HostQuery {
  readonly protocol: typeof HOST_PROTOCOL;
  readonly abiVersion: typeof PO_EXTENSION_RUNNER_HOST_ABI_VERSION;
  readonly kind: 'query';
  readonly requestId: string;
  readonly source: string;
  readonly accept: (response: unknown) => void;
}

interface HostResponder {
  readonly protocol: typeof HOST_PROTOCOL;
  readonly abiVersion: typeof PO_EXTENSION_RUNNER_HOST_ABI_VERSION;
  readonly hostId: string;
  readonly root: PoServerScope;
  readonly runtime: PoExtensionRunnerRuntimeService;
  readonly ready: Promise<void>;
  acquire(): PoExtensionRunnerHostConnection;
  shutdown(): Promise<void>;
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

function asHostQuery(value: unknown): HostQuery | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.protocol !== HOST_PROTOCOL ||
    value.abiVersion !== PO_EXTENSION_RUNNER_HOST_ABI_VERSION ||
    value.kind !== 'query' ||
    typeof value.requestId !== 'string' ||
    value.requestId.length === 0 ||
    typeof value.source !== 'string' ||
    value.source.length === 0 ||
    typeof value.accept !== 'function'
  ) {
    return undefined;
  }
  return value as unknown as HostQuery;
}

/** Extension packages can load their own copy of this module, so the scope is checked by shape, not class. */
function isServiceScope(value: unknown): value is PoServerScope {
  return (
    isRecord(value) &&
    typeof value.resolve === 'function' &&
    typeof value.bind === 'function' &&
    typeof value.lookup === 'function' &&
    typeof value.watch === 'function'
  );
}

function asHostResponder(value: unknown): HostResponder {
  if (!isRecord(value)) throw new Error('The Po extension runner host returned an invalid discovery response.');
  if (value.protocol !== HOST_PROTOCOL) {
    throw new Error('The Po extension runner host returned an invalid protocol identifier.');
  }
  if (value.abiVersion !== PO_EXTENSION_RUNNER_HOST_ABI_VERSION) {
    throw new Error(
      `The Po extension runner host ABI is incompatible: expected ${String(PO_EXTENSION_RUNNER_HOST_ABI_VERSION)}, received ${String(value.abiVersion)}.`,
    );
  }
  if (typeof value.hostId !== 'string' || value.hostId.length === 0) {
    throw new Error('The Po extension runner host returned an invalid host identifier.');
  }
  if (!isServiceScope(value.root)) {
    throw new Error('The Po extension runner host returned a value that is not a service scope.');
  }
  if (
    !isRecord(value.runtime) ||
    value.runtime.abiVersion !== PO_EXTENSION_RUNNER_HOST_ABI_VERSION ||
    value.runtime.hostId !== value.hostId ||
    typeof value.acquire !== 'function' ||
    typeof value.shutdown !== 'function' ||
    !isRecord(value.ready) ||
    typeof value.ready.then !== 'function'
  ) {
    throw new Error('The Po extension runner host returned incomplete runtime metadata.');
  }
  return value as unknown as HostResponder;
}

function discoverHosts(pi: Pick<ExtensionAPI, 'events'>, source: string): HostResponder[] {
  const responses: HostResponder[] = [];
  const request: HostQuery = {
    protocol: HOST_PROTOCOL,
    abiVersion: PO_EXTENSION_RUNNER_HOST_ABI_VERSION,
    kind: 'query',
    requestId: `${source}:${crypto.randomUUID()}`,
    source,
    accept(response) {
      responses.push(asHostResponder(response));
    },
  };
  pi.events.emit(PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL, request);
  return responses;
}

function exactlyOneHost(responses: readonly HostResponder[], source: string): HostResponder | undefined {
  if (responses.length <= 1) return responses[0];
  const hostIds = responses.map(({ hostId }) => hostId).join(', ');
  throw new Error(`Multiple Po extension runner hosts answered ${source}: ${hostIds}.`);
}

/**
 * Installs the sole service scope for one Pi extension runner.
 *
 * The versioned EventBus query is intentional: Pi may hand independently
 * loaded factories different ExtensionAPI wrapper objects, while their event
 * buses still address the same runner.
 */
export async function installPoExtensionRunnerHost(
  pi: ExtensionAPI,
  options: InstallPoExtensionRunnerHostOptions,
): Promise<PoExtensionRunnerHostController> {
  const source = options.source ?? DEFAULT_HOST_SOURCE;
  const existing = exactlyOneHost(discoverHosts(pi, source), source);
  if (existing) throw new Error(`A Po extension runner host is already installed: ${existing.hostId}.`);

  const runtime: PoExtensionRunnerRuntimeService = Object.freeze({
    abiVersion: PO_EXTENSION_RUNNER_HOST_ABI_VERSION,
    hostId: `po-extension-runner:${crypto.randomUUID()}`,
    generation: `po-runtime:${crypto.randomUUID()}`,
    mode: options.mode,
  });
  // One scope per runner: it outlives each Pi session, whose services are rebound on every start.
  const root = await PoServerScope.open('session');
  let releaseSession: (() => Promise<void>) | undefined;
  let sessionGeneration = 0;
  let leaseCount = 0;
  let shutdownPromise: Promise<void> | undefined;
  // Session starts run one after another, and shutdown waits for the one in flight.
  let lane: Promise<void> = Promise.resolve();

  const startSession = async (event: SessionStartEvent, context: ExtensionContext): Promise<void> => {
    // Pi owns its listener table and can retain this callback across a replacement. A start delivered
    // after finalization belongs to the stale graph and must not revive or fail the next one.
    if (shutdownPromise) return;
    await releaseSession?.();
    releaseSession = undefined;
    sessionGeneration += 1;
    const sessionId = context.sessionManager.getSessionId();
    const generation = `${runtime.generation}:${String(sessionGeneration)}`;
    const releases = [
      await root.bind(
        PO_EXTENSION_RUNNER_SESSION_CONTRACT,
        Object.freeze({
          sessionId,
          generation,
          reason: event.reason,
          context,
          environment: readPoSessionEnvironment(sessionId, options.environment),
        }),
      ),
      await root.bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, createPoContextContributionsService(generation)),
      await root.bind(
        PO_TOOL_SURFACE_CONTRACT,
        createPoToolSurface({
          generation,
          allTools: () => pi.getAllTools().map((tool) => tool.name),
          activeTools: () => pi.getActiveTools(),
          setActiveTools: (names) => pi.setActiveTools(names),
        }),
      ),
    ];
    releaseSession = async () => {
      for (const release of releases.reverse()) await release();
    };
  };

  const controller: PoExtensionRunnerHostController = {
    root,
    runtime,
    shutdown() {
      shutdownPromise ??= lane
        .catch(() => undefined) // A failed start was already reported to Pi; shutdown proceeds.
        .then(() => root.dispose());
      return shutdownPromise;
    },
  };

  const responder: HostResponder = {
    protocol: HOST_PROTOCOL,
    abiVersion: PO_EXTENSION_RUNNER_HOST_ABI_VERSION,
    hostId: runtime.hostId,
    root,
    runtime,
    ready: Promise.resolve(),
    acquire() {
      if (shutdownPromise) throw new Error(`The Po extension runner host is shutting down: ${runtime.hostId}.`);
      leaseCount += 1;
      let released = false;
      return {
        root,
        runtime,
        async dispose() {
          if (released) return;
          released = true;
          leaseCount -= 1;
          if (options.mode === 'standalone' && leaseCount === 0) await controller.shutdown();
        },
      };
    },
    shutdown: () => controller.shutdown(),
  };
  try {
    await root.bind(PO_EXTENSION_RUNNER_RUNTIME_CONTRACT, runtime);
    await root.bind(PO_TOOL_OVERRIDES_CONTRACT, createPoToolOverridesService(runtime.generation));
    const disposeQuerySubscription = pi.events.on(PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL, (value) => {
      const query = asHostQuery(value);
      if (query) query.accept(responder);
    });
    root.own(disposeQuerySubscription);
    pi.on('session_start', (event, context) => {
      lane = lane.catch(() => undefined).then(() => startSession(event, context));
      return lane;
    });
    if (options.mode === 'standalone') {
      pi.on('session_shutdown', () => {
        disposeQuerySubscription();
      });
    }
  } catch (error) {
    await controller.shutdown();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  return controller;
}

/** Resolves the composed host installed by the canonical runtime. */
export function connectPoExtensionRunnerHost(
  pi: Pick<ExtensionAPI, 'events'>,
  source: string,
): Promise<PoExtensionRunnerHostConnection>;
export function connectPoExtensionRunnerHost(
  pi: Pick<ExtensionAPI, 'events'>,
  source: string,
  options: { readonly optional: true },
): Promise<PoExtensionRunnerHostConnection | undefined>;
export async function connectPoExtensionRunnerHost(
  pi: Pick<ExtensionAPI, 'events'>,
  source: string,
  options?: { readonly optional: true },
): Promise<PoExtensionRunnerHostConnection | undefined> {
  const responder = exactlyOneHost(discoverHosts(pi, source), source);
  if (!responder) {
    // Vanilla Pi plugins do not install a Po host. Optional discovery permits only
    // that absence, never an invalid or ambiguous responder.
    if (options?.optional) return undefined;
    throw new Error(
      'The composed Po extension runner host is unavailable. Ensure extensionRunnerHost is the first extension.',
    );
  }
  await responder.ready;
  return responder.acquire();
}

/** Ends the host discovered on this runner. Repeated finalization is a no-op. */
export async function finalizePoExtensionRunnerHost(pi: Pick<ExtensionAPI, 'events'>, source: string): Promise<void> {
  const responder = exactlyOneHost(discoverHosts(pi, source), source);
  await responder?.shutdown();
}
