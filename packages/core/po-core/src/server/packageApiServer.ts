import { OperationCancelledError } from '@agimon-ai/po-logsink/telemetry/core';
import { Effect, Exit } from 'effect';

import { PackageApiRequestFailure } from '../dataTypes/packageApiServerErrors';
import type { PoDirectEventBus, PoHubSessionService } from '../exports/hubChannel';
import { PO_API_ROUTE_PREFIX, type PoApi, type PoApiContext, type PoApiHandler } from '../exports/packageApi';
import type { PoPlatform } from '../exports/platform';
import type { PoPluginRegistry } from '../exports/pluginProtocol';
import {
  createPoServerHost,
  type CreatePoServerHostOptions,
  type LoadedServerPackage,
  type PoServerPackageFailure,
  PoServerScope,
} from '../exports/serverPlugin';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import { PO_PROFILE_LAUNCH_GRANTS_CONTRACT } from '../schemas/profileLaunchGrants';
import type { ReconcilePackageOutcome, ScopePublicationCoordinator } from '../schemas/serverPublication';
import { singleFailure } from '../services/effectBoundary';
import { createFileAccess, PO_FILE_ACCESS_CONTRACT } from '../services/fileAccess';
import { requirePath } from '../services/platformFiles/path';
import { runCleanups } from '../services/pluginLifecycle';
import type { PoTraceContext } from '../services/poTelemetry';
import { observe, type ServerTelemetry } from '../services/serverTelemetry';
import { PO_SESSION_TEMP_DIR, prepareSessionEnvironment } from '../services/sessionFiles';
import { validatedTraceContext, withValidatedTraceHeaders } from '../services/traceContext';
import { exposeSessionService, type SessionProfileSource } from './exposeSessionService';
import { type DispatchSession, reloadingResponse, waitForSessionDispatch } from './packageApiAdmission';
import { sessionFilesApi } from './sessionFilesApi';
/** Fast bodies already have a request span. A completion span per call dominated sampled API traffic. */
export const COMPLETION_SPAN_MIN_DURATION_MS = 1000;
/** A body this large is worth a span however fast it flushed: big bodies drive heap spikes. */
export const COMPLETION_SPAN_MIN_BYTES = 1024 * 1024;

/** A coarse body class, so a size can be attributed without recording a path or file name. */
export function contentClass(contentType: string | null): string {
  const type = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === '') return 'none';
  if (type.startsWith('image/')) return 'image';
  if (type.endsWith('json')) return 'json';
  if (type.startsWith('text/')) return 'text';
  return 'binary';
}

export interface PackageApiServerOptions {
  sessionId: string;
  workspaceId?: string;
  readonly workspaceKind?: 'session';
  workspaceRoot?: string;
  sessionContext?: PoApiContext['sessionContext'];
  clientPlugins?: PoApiContext['clientPlugins'];
  homeDirectory?: string;
  mountChannel?: CreatePoServerHostOptions['mountChannel'];
  cwd: string;
  /** Admitted environment for APIs serving this session. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Same host-admitted directory used by the execution host. */
  readonly artifactDirectory?: string;
  /** Lifecycle-owned direct events shared with the hub. */
  readonly directEvents: PoDirectEventBus;
  readonly computerUse?: PoApiContext['computerUse'];
  readonly clientDevices?: PoApiContext['clientDevices'];
  /** Bound to this session's id and cwd by the host. */
  readonly shareFile?: PoApiContext['shareFile'];
  readonly shareRegisteredFile?: PoApiContext['shareRegisteredFile'];
  readonly mediaArbitration?: PoApiContext['mediaArbitration'];
  readonly executionBudget?: PoApiContext['executionBudget'];
  readonly peerAgents?: PoApiContext['peerAgents'];
  readonly requestApi?: PoApiContext['requestApi'];
  /** Publishes this session's activity line through the hub; bound to this session only. */
  readonly publishActivity?: PoApiContext['publishActivity'];
  /** Publishes the workflow runs listed under this session; bound to this session only. */
  readonly publishWorkflows?: PoApiContext['publishWorkflows'];
  /** Publishes this session's per-source ask count through the hub; bound to this session only. */
  readonly publishAsks?: PoApiContext['publishAsks'];
  /** Publishes this session's independent Voice presence through the hub; bound to this session only. */
  readonly publishVoicePresence?: PoApiContext['publishVoicePresence'];
  /** Publishes this session's own summary through the hub and its record; bound to this session only. */
  readonly publishSummary?: PoApiContext['publishSummary'];
  /** Publishes this session's own member-set status through the hub and its record; bound to this session only. */
  readonly publishStatus?: PoApiContext['publishStatus'];
  /** Host coordination bound to this session; Node server only. */
  readonly coordination?: PoApiContext['coordination'];
  /** Who started this session, as the host recorded it. */
  readonly startedBy?: PoApiContext['startedBy'];
  internalToken?: string;
  hubToken?: string;
  /** Shared exact-scope dispatch table, so session packages can mount plugin methods. */
  pluginRegistry?: PoPluginRegistry;
  sessionService?: PoHubSessionService;
  /** Active profile name of this session (or getter), used to distinguish own vs foreign profile launches. */
  sessionProfile?: SessionProfileSource;
  apis: readonly PoApi[];
  /** Server packages to install; each registers its own APIs through the host. */
  packages?: readonly (PoEffectServerPlugin | LoadedServerPackage)[];
  /** Publishes the session's own services into its scope root before any package installs. */
  preparePackages?: (scope: PoServerScope) => Promise<void>;
  /** The startup selection owns initial publication. Subsequent scope mutations use this coordinator. */
  publicationCoordinator?: ScopePublicationCoordinator;
  /** The hub's workspace or global scope; the session's own scope opens below it and closes with it. */
  parentScope?: PoServerScope;
  /** Host capabilities for the session scope root, injected by the composition root. */
  platform: PoPlatform;
  quiesceSession?: () => Promise<void>;
  activatePackages?: (installedPackages: readonly string[]) => Promise<void>;
  dispatchSession?: DispatchSession;
  /** Legacy synchronous guard for callers without a selection barrier. */
  canDispatch?: () => boolean;
  telemetry?: ServerTelemetry;
  onNotice: (message: string) => void;
}

export interface PackageApiServer {
  /** Dispatches an already-authenticated request without crossing a transport boundary. */
  readonly operation?: (basePath: string, method: string, path: string) => string | undefined;
  readonly request: (...args: Parameters<PoApiHandler['fetch']>) => Promise<Response>;
  /** Whether a package of this session injects one of `names`, so a shared reload withdrawing it restarts that package. */
  readonly injectsAny?: (names: ReadonlySet<string>) => boolean;
  /** Reconciles packages with per-package rollback; a declared package with a failed build keeps running. */
  readonly reconcile?: (
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
    declared: readonly string[],
  ) => Promise<PackageReconcileResult>;
  close(): Promise<void>;
}

export interface PackageReconcileResult {
  readonly outcomes: readonly ReconcilePackageOutcome[];
  readonly installed: readonly string[];
  readonly removed: readonly string[];
  readonly failed: readonly PoServerPackageFailure[];
  readonly borrowed?: readonly string[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A thrown value as an Error, keeping a non-Error value as its cause. */
const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(describeError(error), { cause: error });

function responseWithCompletion(response: Response, complete: (bytes: number) => void): Response {
  if (response.body === null) {
    complete(0);
    return response;
  }
  const reader = response.body.getReader();
  let completed = false;
  let bytes = 0;
  const finish = (): void => {
    if (completed) return;
    completed = true;
    complete(bytes);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          finish();
          controller.close();
        } else {
          bytes += result.value.byteLength;
          controller.enqueue(result.value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(body, response);
}

/** Installs session packages and dispatches authenticated package API calls in-process. */
export async function serveSessionApis(options: PackageApiServerOptions): Promise<PackageApiServer> {
  if (options.environment === undefined)
    throw new Error('Session package API server requires an admitted environment.');
  if (options.directEvents === undefined) throw new Error('Session package API server requires direct events.');
  let phaseStarted = performance.now();
  options = { ...options, environment: await prepareSessionEnvironment(options) };
  const packages = options.packages ?? [];
  // Without a level above it, a session that mounts nothing has nothing to route.
  const routesNothing = !options.preparePackages && !options.parentScope && !options.publicationCoordinator;
  const emptyServer = (): PackageApiServer => ({
    request: async () => Response.json({ error: 'No package APIs are mounted.' }, { status: 404 }),
    close: () => Promise.resolve(),
  });
  if (options.apis.length === 0 && packages.length === 0 && routesNothing) return emptyServer();
  const owningSessionService = options.sessionService;
  const communication = owningSessionService?.bindCommunication?.(options.sessionId);
  let scope: PoServerScope | undefined;
  const exposedSessionService = exposeSessionService(owningSessionService, options.sessionId, {
    sessionProfile: options.sessionProfile,
    resolveLaunchGrants: () => scope?.resolve(PO_PROFILE_LAUNCH_GRANTS_CONTRACT),
  });
  const context: PoApiContext = {
    scope: 'session',
    sessionId: options.sessionId,
    ...(options.startedBy === undefined ? {} : { startedBy: options.startedBy }),
    workspaceId: options.workspaceId,
    ...(options.workspaceKind === undefined ? {} : { workspaceKind: options.workspaceKind }),
    workspaceRoot: options.workspaceRoot,
    ...(options.sessionContext === undefined ? {} : { sessionContext: options.sessionContext }),
    homeDirectory: options.homeDirectory ?? options.platform.homeDirectory,
    cwd: options.cwd,
    environment: options.environment,
    ...(options.clientPlugins === undefined ? {} : { clientPlugins: options.clientPlugins }),
    directEvents: options.directEvents,
    ...(options.clientDevices === undefined ? {} : { clientDevices: options.clientDevices }),
    ...(options.computerUse === undefined ? {} : { computerUse: options.computerUse }),
    ...(options.shareFile === undefined ? {} : { shareFile: options.shareFile }),
    ...(options.shareRegisteredFile === undefined ? {} : { shareRegisteredFile: options.shareRegisteredFile }),
    ...(options.mediaArbitration === undefined ? {} : { mediaArbitration: options.mediaArbitration }),
    ...(options.executionBudget === undefined ? {} : { executionBudget: options.executionBudget }),
    ...(options.peerAgents === undefined ? {} : { peerAgents: options.peerAgents }),
    ...(options.requestApi === undefined ? {} : { requestApi: options.requestApi }),
    ...(options.publishActivity === undefined ? {} : { publishActivity: options.publishActivity }),
    ...(options.publishWorkflows === undefined ? {} : { publishWorkflows: options.publishWorkflows }),
    ...(options.publishAsks === undefined ? {} : { publishAsks: options.publishAsks }),
    ...(options.publishVoicePresence === undefined ? {} : { publishVoicePresence: options.publishVoicePresence }),
    ...(options.publishSummary === undefined ? {} : { publishSummary: options.publishSummary }),
    ...(options.publishStatus === undefined ? {} : { publishStatus: options.publishStatus }),
    ...(options.coordination === undefined ? {} : { coordination: options.coordination }),
    ...(options.internalToken === undefined ? {} : { internalToken: options.internalToken }),
    ...(options.hubToken === undefined ? {} : { hubToken: options.hubToken }),
    ...(exposedSessionService === undefined ? {} : { sessionService: exposedSessionService }),
    ...(communication === undefined ? {} : { sessionCommunication: communication }),
    onNotice: options.onNotice,
  };
  const host = createPoServerHost({
    scope: 'session',
    context,
    mountChannel: options.mountChannel,
    ...(options.pluginRegistry === undefined ? {} : { pluginRegistry: options.pluginRegistry }),
  });
  // The session's own folder, its workspace and the temp folders of every session under this Po home;
  // extensions open their own beside these.
  const path = requirePath(options.platform.path);
  const fileAccess = createFileAccess(path);
  const tempDirectory = options.environment[PO_SESSION_TEMP_DIR];
  const sessionsTemp =
    tempDirectory !== undefined && path.basename(path.dirname(tempDirectory)) === 'sessions'
      ? path.dirname(tempDirectory)
      : tempDirectory;
  for (const directory of [options.cwd, options.workspaceRoot, sessionsTemp])
    if (directory !== undefined && path.isAbsolute(directory)) fileAccess.register(directory);
  // One routine success for the initial mount. Preserve slow installs, reloads and all failures.
  let recordedStartup = false;
  const installOptions = (failed?: PoServerPackageFailure[], borrowed?: string[]) => ({
    ...(borrowed === undefined ? {} : { onPackageBorrowed: (name: string) => borrowed.push(name) }),
    onNotice: options.onNotice,
    ...(failed === undefined ? {} : { onPackageFailed: (failure: PoServerPackageFailure) => failed.push(failure) }),
    onPackageSettled: (report: { packageName: string; outcome: string; durationMs: number }) => {
      if (!options.telemetry) return;
      if (!failed && report.outcome === 'installed' && report.durationMs < 50) {
        if (recordedStartup) return;
        recordedStartup = true;
      }
      observe(
        options.telemetry.recordEvent('po_server.package_install', {
          session_id: options.sessionId,
          'package.name': report.packageName,
          'package.outcome': report.outcome,
          duration_ms: report.durationMs,
          scope: 'session',
        }),
        options.onNotice,
      );
    },
  });
  // Every step runs even when an earlier one fails, so a failed scope never leaves the host mounted.
  const teardown = (): Promise<void> =>
    runCleanups(
      [options.quiesceSession, () => scope?.dispose(), () => communication?.close(), () => host.dispose()],
      'Package APIs did not close cleanly',
    );
  // Parallel mounts buffer settlement reports, so the first report is not a start timestamp.
  const phaseEnded = (phase: string) => {
    const telemetry = options.telemetry;
    if (!telemetry?.recordDebug || telemetry.isLevelEnabled?.('debug') === false) return;
    const now = performance.now();
    const duration = now - phaseStarted;
    phaseStarted = now;
    observe(
      Promise.resolve().then(() =>
        telemetry.recordDebug('po_server.session_activation_phase', {
          session_id: options.sessionId,
          phase,
          duration_ms: duration,
        }),
      ),
      options.onNotice,
    );
  };
  try {
    // Registered first, so no package can claim the host's own base path.
    host.registerApi(sessionFilesApi(fileAccess, options.cwd, options.platform));
    for (const api of options.apis) host.registerApi(api);
    // The session's own level of the server IoC tree; it closes with the hub level it opens below.
    scope = await PoServerScope.open('session', options.parentScope);
    await scope.serve({ host, platform: options.platform });
    await scope.bind(PO_FILE_ACCESS_CONTRACT, fileAccess);
    phaseEnded('session_scope');
    await options.preparePackages?.(scope);
    phaseEnded('package_preparation');
    // Deferred selection may reuse the install options. Only time the initial plan.
    let initialPlan = true;
    const installed = await scope.install(packages, {
      ...installOptions(),
      onPlanReady: () => {
        if (initialPlan) phaseEnded('package_admission');
        initialPlan = false;
      },
    });
    phaseEnded('package_mounts');
    await options.activatePackages?.(installed);
    phaseEnded('package_activation');
    if (options.publicationCoordinator) scope.setPublicationCoordinator(options.publicationCoordinator);
  } catch (error) {
    // The startup failure stays the primary error; cleanup failures travel beside it.
    await teardown().catch((cleanupError: unknown) => {
      const errors = cleanupError instanceof AggregateError ? cleanupError.errors : [cleanupError];
      throw new AggregateError([error, ...errors], error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    });
    throw asError(error);
  }
  if (host.mounted().length === 0 && routesNothing) {
    await teardown();
    return emptyServer();
  }
  const sessionScope = scope;
  const reconcile: NonNullable<PackageApiServer['reconcile']> = async (next, declared) => {
    const failed: PoServerPackageFailure[] = [];
    const borrowed: string[] = [];
    await sessionScope.reload(next, installOptions(failed, borrowed));
    const removed = sessionScope.packageNames().filter((name) => !declared.includes(name));
    return {
      installed: await sessionScope.uninstall(removed),
      outcomes: sessionScope.outcomes(declared, failed, borrowed, removed),
      removed,
      failed,
      ...(borrowed.length ? { borrowed } : {}),
    };
  };

  const canDispatch = () => options.canDispatch?.() !== false && options.dispatchSession?.canDispatch() !== false;
  const dispatch = async (
    ...[request, admittedMember, transport]: Parameters<PoApiHandler['fetch']>
  ): Promise<Response> => {
    if (!canDispatch() && options.dispatchSession) {
      const refusal = await waitForSessionDispatch(options.dispatchSession, request.signal);
      if (refusal) return refusal;
    }
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (!canDispatch()) return reloadingResponse('Session selection is not ready.');
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${PO_API_ROUTE_PREFIX}/`))
      return Response.json({ error: 'Not found.' }, { status: 404 });
    const rest = url.pathname.slice(PO_API_ROUTE_PREFIX.length + 1);
    const slash = rest.indexOf('/');
    const basePath = slash === -1 ? rest : rest.slice(0, slash);
    // The session's own API, else the nearest level above it that serves one.
    const handler = sessionScope.apiHandler(basePath);
    if (handler === undefined)
      return Response.json({ error: `No API '${basePath}' in this session.` }, { status: 404 });
    url.pathname = slash === -1 ? '/' : rest.slice(slash);
    // Keys the telemetry allowlist keeps: the API's name, and its contract route id (else the bare method).
    const owner = sessionScope.apiOwner(basePath);
    const spanAttributes = {
      'api.name': basePath,
      'api.operation': sessionScope.apiOperation(basePath, request.method, url.pathname) ?? request.method,
      ...(owner === undefined ? {} : { 'api.package': owner.packageName }),
      ...(owner?.version === undefined ? {} : { 'api.version': owner.version }),
    };
    const startedAt = performance.now();
    const parent = validatedTraceContext(request.headers.get('traceparent'));
    let childContext: PoTraceContext | undefined;
    let response: Response;
    try {
      const invoke = async (context?: PoTraceContext): Promise<Response> => {
        if (request.signal.aborted) return new Response(null, { status: 499 });
        if (!canDispatch() || sessionScope.apiHandler(basePath) !== handler) {
          // The API swapped generations between lookup and dispatch: a swap gap the client may retry.
          return reloadingResponse('Session selection changed before dispatch.');
        }
        childContext = context;
        // The handler sees this request span (or the validated parent), never caller trace state or baggage.
        const headers = withValidatedTraceHeaders(request.headers, context ?? parent);
        const incoming = new Request(new Request(url, request), { headers });
        // The handler owns cooperative cancellation via incoming.signal. Still await its settlement.
        const result = await runPoBoundaryPromise(
          Effect.tryPromise({
            try: async () => handler.fetch(incoming, admittedMember, transport),
            catch: (cause) => new PackageApiRequestFailure({ cause }),
          }).pipe(Effect.exit),
        );
        if (Exit.isSuccess(result)) return result.value;
        const failure = singleFailure(result.cause)?.error;
        if (!(failure instanceof PackageApiRequestFailure)) {
          throw new Error('Package API request failed.', { cause: result.cause });
        }
        const error = failure.cause;
        if (incoming.signal.aborted && (error === incoming.signal.reason || error instanceof OperationCancelledError)) {
          return new Response(null, { status: 499 });
        }
        throw asError(error);
      };
      response = options.telemetry
        ? await options.telemetry.runInSpan('po_server.package_api.request', spanAttributes, invoke, parent)
        : await invoke();
    } catch (error) {
      options.onNotice(`package API '${basePath}' failed on ${url.pathname} (${describeError(error)})`);
      response = Response.json({ error: `The '${basePath}' API failed.` }, { status: 500 });
    }
    // A long poll waits before its headers; only time spent after them is a slow flush.
    const headersAt = performance.now();
    return responseWithCompletion(response, (responseBytes) => {
      if (!options.telemetry) return;
      const now = performance.now();
      const durationMs = Math.round(now - startedAt);
      // Keep completion spans for failures, slow body flushes, or large bodies.
      if (
        response.status < 400 &&
        now - headersAt < COMPLETION_SPAN_MIN_DURATION_MS &&
        responseBytes < COMPLETION_SPAN_MIN_BYTES
      )
        return;
      const requestBytes = Number(request.headers.get('content-length'));
      observe(
        options.telemetry.runInSpan(
          'po_server.package_api.complete',
          {
            ...spanAttributes,
            status_code: response.status,
            duration_ms: durationMs,
            response_bytes: responseBytes,
            response_kind: contentClass(response.headers.get('content-type')),
            ...(Number.isFinite(requestBytes) && requestBytes > 0 ? { request_bytes: requestBytes } : {}),
          },
          async () => undefined,
          childContext ?? parent,
        ),
        options.onNotice,
      );
    });
  };
  let closePromise: Promise<void> | undefined;

  return {
    operation: (basePath, method, path) => scope?.apiOperation(basePath, method, path),
    request: dispatch,
    reconcile,
    injectsAny: (names) => sessionScope.injectsAny(names),
    close: () => {
      closePromise ??= teardown();
      return closePromise;
    },
  };
}
