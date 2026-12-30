import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_ISOLATE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_MCP_INSPECTOR_CONTRACT, type PoMcpDiagnosticCode } from '@agimon-ai/po-session/mcpOutbound';
import { Effect, Result } from 'effect';
import { Check } from 'typebox/value';

import { BrainInputError, BrainNotFoundError, BrainPromptConflict } from '../../dataTypes/brainErrors';
import { brainSimulationSchema } from '../../schemas/apiContracts';
import { routes, type BrainHealth } from '../../types/apiRoutes';
import {
  latentGraph,
  lifecycleGraph,
  peersGraph,
  promptGraph,
  type BrainSessionGraph,
  type BrainSessionGraphKind,
} from '../../types/brainGraph';
import {
  brainLifecycle,
  brainMcpNodeDetail,
  brainPreviewPrompt,
  brainPrompt,
  brainPromptText,
  brainSkills,
  brainSkillsGraph,
  createBrain,
  sessionPeerGraph,
  visibleCodemodeEntries,
} from '../brain';
import type { Brain, BrainNamespaceOptions, BrainSessionReads } from '../brain/type';
import { brainSimulationContracts } from '../brainSimulation';
import type { BrainSimulation } from '../brainSimulation/type';
import { runHelp, readHelpBody, helpIo, type HelpInvocation } from '../helpEffects';
import { IMPROVEMENT_LIST_LIMIT, improvementStoreContract, readImprovementProposals } from '../improvementStore';
import type { ImprovementStore } from '../improvementStore/type';
import { WorkspaceEngine } from '../workspaceEngine';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/** Session reads beyond the agent: the latent catalog and the proposal store, each absent when unbound. */
export interface BrainApiExtras {
  readonly latent?: (signal: AbortSignal) => Promise<readonly PoLatentOffer[]> | undefined;
  readonly store?: () => ImprovementStore | undefined;
}

const SESSION_PATHS = Object.freeze<readonly (readonly [string, BrainSessionGraphKind])[]>([
  [routes.lifecycle.path, 'lifecycle'],
  [routes.prompt.path, 'prompt'],
  [routes.skills.path, 'skills'],
]);
// The code-mode reads, served over HTTP with the same validation and results.
const READ_PATHS = Object.freeze<string[]>([
  routes.promptSummary.path,
  routes.promptText.path,
  routes.previewPrompt.path,
  routes.skillsSummary.path,
  routes.nodeDetail.path,
]);
// Enough for the largest valid preview; counted while reading, so a body without content-length is bounded too.
const MAX_PREVIEW_BODY = 4_200_000;
// Simulation accepts just one boolean. Bound actual bytes regardless of Content-Length.
const MAX_SIMULATION_BODY = 4096;
const NO_STORE = { 'cache-control': 'no-store' };

export function createBrainApi(
  service: Brain,
  simulation?: () => BrainSimulation | undefined,
  session?: (kind: BrainSessionGraphKind, signal: AbortSignal) => BrainSessionGraph | undefined,
  /** The live session's prompt and skill reads; undefined when the host has none. */
  reads?: () => BrainSessionReads | undefined,
  peers?: BrainNamespaceOptions['peers'],
  invocation?: HelpInvocation,
  generation?: AbortSignal,
  extras?: BrainApiExtras,
): PoApi {
  return {
    basePath: 'brain',
    start({ scope }) {
      const lifetime = new AbortController();
      const run = (request: Request, program: Effect.Effect<Response, Error>) =>
        runHelp(
          invocation,
          program,
          AbortSignal.any([request.signal, lifetime.signal, ...(generation ? [generation] : [])]),
        );
      const guard = (request: Request) => {
        request.signal.throwIfAborted();
        if (lifetime.signal.aborted) throw new Error('Brain API is closed.');
      };
      /** Bad input is 400 and an out-of-date view 409, with the same message code mode gives. A host failure stays one. */
      const answer = (
        request: Request,
        read: (live: BrainSessionReads) => unknown,
        supported: (live: BrainSessionReads) => boolean = () => true,
      ) => {
        const live = reads?.();
        guard(request);
        if (!live || !supported(live)) return new Response(null, { status: 404, headers: NO_STORE });
        try {
          const result = read(live);
          guard(request);
          return Response.json(result, { headers: NO_STORE });
        } catch (error) {
          guard(request);
          if (error instanceof BrainInputError) return new Response(error.message, { status: 400, headers: NO_STORE });
          if (error instanceof BrainNotFoundError)
            return new Response(error.message, { status: 404, headers: NO_STORE });
          if (error instanceof BrainPromptConflict)
            return new Response(error.message, { status: 409, headers: NO_STORE });
          if (error instanceof Error) throw error;
          throw new Error('Brain API read failed.', { cause: error });
        }
      };
      return {
        fetch(request) {
          guard(request);
          const { pathname, searchParams } = new URL(request.url);
          if (
            pathname === routes.latent.path ||
            pathname === routes.health.path ||
            pathname === routes.proposals.path
          ) {
            if (scope !== 'session') return new Response(null, { status: 404, headers: NO_STORE });
            if (request.method !== 'GET') return new Response(null, { status: 405, headers: NO_STORE });
            if (pathname === routes.proposals.path) {
              const store = extras?.store?.();
              if (!store)
                return new Response('Self-improve proposals need po/db, which this host does not provide.', {
                  status: 503,
                  headers: NO_STORE,
                });
              const raw = searchParams.get('limit');
              const limit = raw === null ? undefined : /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
              if (limit !== undefined && !(limit >= 1 && limit <= IMPROVEMENT_LIST_LIMIT))
                return new Response(`limit must be an integer from 1 to ${IMPROVEMENT_LIST_LIMIT}.`, {
                  status: 400,
                  headers: NO_STORE,
                });
              // The same call selfImprove.proposals() makes, so both answer the same redacted, bounded list.
              return run(
                request,
                helpIo(() => readImprovementProposals(store, limit === undefined ? {} : { limit })).pipe(
                  Effect.map((result) => {
                    guard(request);
                    return Response.json(result, { headers: NO_STORE });
                  }),
                ),
              );
            }
            return run(
              request,
              helpIo(async () => extras?.latent?.(request.signal)).pipe(
                Effect.map((offers) => {
                  guard(request);
                  if (pathname === routes.latent.path)
                    return offers
                      ? Response.json({ kind: 'latent', ...latentGraph(offers) }, { headers: NO_STORE })
                      : new Response(null, { status: 404, headers: NO_STORE });
                  const live = reads?.();
                  const { revision, ready, diagnostics } = brainSkills(
                    live?.inspectCapabilities?.(),
                    undefined,
                    live?.namespaces?.(),
                  );
                  guard(request);
                  const health: BrainHealth = {
                    skills: { revision, ready, diagnostics },
                    latent: {
                      available: offers !== undefined,
                      sources: new Set((offers ?? []).map((offer) => offer.source)).size,
                      offers: offers?.length ?? 0,
                    },
                    store: { available: extras?.store?.() !== undefined },
                  };
                  return Response.json(health, { headers: NO_STORE });
                }),
              ),
            );
          }
          if (pathname === routes.peers.path) {
            if (scope !== 'session') return new Response(null, { status: 404, headers: NO_STORE });
            if (request.method !== 'GET') return new Response(null, { status: 405, headers: NO_STORE });
            const signal = AbortSignal.any([request.signal, lifetime.signal, ...(generation ? [generation] : [])]);
            return run(
              request,
              helpIo(async () => peers?.(signal)).pipe(
                Effect.map((snapshot) => {
                  guard(request);
                  return Response.json(peersGraph(snapshot, true), { headers: NO_STORE });
                }),
              ),
            );
          }
          if (READ_PATHS.includes(pathname)) {
            if (scope !== 'session') return new Response(null, { status: 404 });
            const preview = pathname === routes.previewPrompt.path;
            if (request.method !== (preview ? 'POST' : 'GET')) return new Response(null, { status: 405 });
            if (pathname === routes.promptSummary.path)
              return answer(request, (live) => brainPrompt(live.inspectPrompt?.(), live.inspectPrompt !== undefined));
            if (pathname === routes.skillsSummary.path)
              return answer(request, (live) =>
                brainSkills(live.inspectCapabilities?.(), searchParams.get('name') ?? undefined, live.namespaces?.()),
              );
            if (pathname === routes.nodeDetail.path) {
              const rawRev = searchParams.get('revision') ?? '';
              const input = {
                nodeId: searchParams.get('nodeId') ?? '',
                revision: /^\d+$/u.test(rawRev) ? Number(rawRev) : rawRev,
              };
              return answer(request, (live) => brainMcpNodeDetail(live, input));
            }
            if (!preview) {
              const raw = searchParams.get('revision') ?? '';
              const input = {
                revision: /^\d+$/u.test(raw) ? Number(raw) : raw,
                section: searchParams.get('section') ?? undefined,
                contribution: searchParams.get('contribution') ?? undefined,
              };
              return answer(
                request,
                (live) => brainPromptText(live, input),
                (live) => Boolean(live.inspectPrompt && live.readPromptText),
              );
            }
            if (Number(request.headers.get('content-length') ?? 0) > MAX_PREVIEW_BODY)
              return new Response('Preview body is too large.', { status: 413, headers: NO_STORE });
            return run(
              request,
              Effect.gen(function* () {
                const bytes = request.body ? yield* readHelpBody(request.body, MAX_PREVIEW_BODY) : new Uint8Array();
                guard(request);
                if (bytes === undefined)
                  return new Response('Preview body is too large.', { status: 413, headers: NO_STORE });
                const parsed = yield* Effect.result(
                  Effect.try({
                    try: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
                    catch: () => new BrainInputError({ message: 'Invalid JSON body.' }),
                  }),
                );
                if (Result.isFailure(parsed))
                  return new Response('Invalid JSON body.', { status: 400, headers: NO_STORE });
                const body = parsed.success;
                return answer(
                  request,
                  (live) => brainPreviewPrompt(live, body),
                  (live) => Boolean(live.previewPrompt),
                );
              }),
            );
          }
          const sessionKind = SESSION_PATHS.find(([path]) => path === pathname)?.[1];
          if (sessionKind) {
            if (scope !== 'session') return new Response(null, { status: 404 });
            if (request.method !== 'GET') return new Response(null, { status: 405 });
            const result = session?.(sessionKind, request.signal);
            guard(request);
            return result ? Response.json(result, { headers: NO_STORE }) : new Response(null, { status: 404 });
          }
          if (pathname === routes.simulation.path) {
            if (request.method !== 'GET' && request.method !== 'PUT') return new Response(null, { status: 405 });
            const state = simulation?.();
            if (!state) return new Response('Simulation is unavailable for this scope.', { status: 409 });
            if (request.method === 'GET') return Response.json(state.simulation(request.signal));
            return run(
              request,
              Effect.gen(function* () {
                const result = yield* Effect.result(
                  request.body ? readHelpBody(request.body, MAX_SIMULATION_BODY) : Effect.succeed(new Uint8Array()),
                );
                guard(request);
                if (Result.isFailure(result)) return new Response('Invalid JSON body.', { status: 400 });
                if (result.success === undefined)
                  return new Response('Simulation body is too large.', { status: 413, headers: NO_STORE });
                const bytes = result.success;
                const parsed = yield* Effect.result(
                  Effect.try({
                    try: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
                    catch: () => new BrainInputError({ message: 'Invalid JSON body.' }),
                  }),
                );
                guard(request);
                if (Result.isFailure(parsed)) return new Response('Invalid JSON body.', { status: 400 });
                const body = parsed.success;
                // Resolve again after reading: disposal or replacement must not mutate a stale state.
                if (simulation?.() !== state) throw new Error('Brain simulation scope is unavailable or disposed.');
                if (!Check(brainSimulationSchema, body))
                  return new Response('Expected {enabled:boolean}.', { status: 400 });
                return Response.json(state.setSimulation({ enabled: body.enabled }, request.signal));
              }),
            );
          }
          if (request.method !== 'GET') return new Response(null, { status: 405 });
          switch (pathname) {
            case routes.services.path:
              return Response.json(service.services(request.signal));
            case routes.slots.path:
              return Response.json(service.slots(request.signal));
            default:
              return new Response(null, { status: 404 });
          }
        },
        close() {
          lifetime.abort(new Error('Brain API is closed.'));
        },
      };
    },
  };
}

/** What one routed Brain mount reads: its own scope and server host, plus the session agent at session level. */
export interface BrainApiMount {
  readonly invocation?: HelpInvocation;
  readonly proposals?: { read(): ImprovementStore | undefined };
  readonly scope: PoServerScopeService;
  readonly host: Pick<PoServerHostService, 'context'>;
  readonly agent?: PoHeadlessHostService;
}

/** The Brain route at host or workspace level. */
export const brainRoute = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  return brainApiForScope({ scope, host, invocation: yield* PoInvocation });
});

/** The Brain route at session level, with the session's agent. */
export const brainSessionRoute = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const agent = yield* PoHeadlessHost;
  const proposals = yield* Effect.serviceOption(improvementStoreContract);
  return brainApiForScope({
    scope,
    host,
    agent,
    invocation: yield* PoInvocation,
    ...(proposals._tag === 'Some' ? { proposals: proposals.value } : {}),
  });
});

/**
 * The agent reads Brain uses, each bound to the live agent. The host is a class instance, so spreading it
 * would drop every method and report a false coverage gap.
 */
function agentReads(agent: PoHeadlessHostService): BrainSessionReads {
  return {
    inspectCapabilities: () => agent.inspectCapabilities(),
    ...(agent.inspectSessionMcp ? { inspectSessionMcp: () => agent.inspectSessionMcp?.() } : {}),
    ...(agent.inspectPrompt ? { inspectPrompt: () => agent.inspectPrompt!() } : {}),
    ...(agent.readPromptText ? { readPromptText: (input) => agent.readPromptText!(input) } : {}),
    ...(agent.previewPrompt ? { previewPrompt: (input) => agent.previewPrompt!(input) } : {}),
    ...(agent.toolSurface ? { readToolSurface: () => agent.toolSurface?.readSurface() } : {}),
  };
}

/** Each routed mount reads its own scope, never a captured session or a parent API root. */
export function brainApiForScope(context: BrainApiMount): PoApi {
  let service: Brain | undefined;
  let readSimulation: (() => BrainSimulation | undefined) | undefined;
  let readSession: ((kind: BrainSessionGraphKind, signal: AbortSignal) => BrainSessionGraph) | undefined;
  let readAgent: (() => BrainSessionReads | undefined) | undefined;
  let readPeers: BrainNamespaceOptions['peers'];
  let extras: BrainApiExtras | undefined;
  const { scope } = context;
  // Aborted when this plugin generation closes, so reads in flight stop with the mount.
  const generation = new AbortController();
  {
    service = createBrain({ scope }, scope.level === 'host' ? undefined : scope.resolve(WorkspaceEngine));
    readSimulation = () => {
      if (scope.level === 'host') return undefined;
      const state = scope.resolve(brainSimulationContracts[scope.level]);
      return state?.scopeId === scope.id ? state : undefined;
    };
    if (scope.level === 'session') {
      extras = {
        latent: (signal) => {
          generation.signal.throwIfAborted();
          return scope.resolve(PO_LATENT_CATALOG_CONTRACT)?.list(AbortSignal.any([signal, generation.signal]));
        },
        store: () => {
          generation.signal.throwIfAborted();
          return (context.proposals ?? scope.resolve(improvementStoreContract))?.read();
        },
      };
      readPeers = (signal) => {
        generation.signal.throwIfAborted();
        const local = () => context.host.context.sessionCommunication?.readPeerGraph?.();
        return context.agent ? sessionPeerGraph(scope, context.agent.context.sessionId, local, signal) : local();
      };
      readSession = (kind, signal) => {
        generation.signal.throwIfAborted();
        const agent = context.agent;
        let result: BrainSessionGraph;
        if (kind === 'lifecycle') {
          const snapshot = agent?.inspectLifecycle?.();
          const { revision, ready, hooks, diagnostics } = brainLifecycle(snapshot && { ...snapshot, activities: [] });
          result = {
            revision,
            ready,
            graph: lifecycleGraph({ ready, hooks }, ready ? scope.snapshot().packages : []),
            diagnostics,
          };
        } else if (kind === 'prompt') {
          const { snapshot, diagnostics } = brainPrompt(agent?.inspectPrompt?.(), agent?.inspectPrompt !== undefined);
          result = {
            revision: snapshot?.revision ?? null,
            ready: snapshot !== null,
            graph: promptGraph(snapshot ?? undefined, scope.snapshot().packages),
            contributions: snapshot?.contributions ?? [],
            diagnostics,
          };
        } else {
          const capabilities = agent?.inspectCapabilities();
          const namespaces = visibleCodemodeEntries(
            scope.resolve(PO_CODEMODE_CONTRACT),
            scope.resolve(PO_ISOLATE_CONTRACT),
            agent?.toolSurface?.readSurface().tools ?? [],
          );
          const inspector = scope.resolve(PO_MCP_INSPECTOR_CONTRACT);
          const outbound = inspector?.readOutboundSnapshot();
          const mcpDiagnostics: PoMcpDiagnosticCode[] = inspector
            ? [...(outbound?.diagnostics ?? [])]
            : ['CATALOG_UNAVAILABLE'];
          const sessionReads: BrainSessionReads = {
            ...(agent ? agentReads(agent) : {}),
            ...(outbound ? { inspectOutboundMcp: () => outbound } : {}),
            ...(inspector ? { readOutboundMcpToolDetail: (s, t, r) => inspector.readOutboundToolDetail(s, t, r) } : {}),
          };
          const { revision, ready, diagnostics } = brainSkills(capabilities, undefined, namespaces);
          const graph =
            ready && capabilities && agent
              ? brainSkillsGraph(capabilities.capabilities, scope.snapshot().packages, namespaces, sessionReads)
              : { nodes: [], links: [] };
          const mcpUnavailable = agent?.inspectSessionMcp?.()?.unavailable;
          result = {
            revision,
            ready,
            graph,
            diagnostics,
            ...(mcpDiagnostics.length > 0 ? { mcpDiagnostics } : {}),
            ...(mcpUnavailable && mcpUnavailable.length > 0 ? { mcpUnavailable } : {}),
            ...(ready && capabilities
              ? {
                  capabilities: capabilities.capabilities,
                  namespaces: namespaces.map(({ name, equivalentService, usesServices }) => ({
                    name,
                    ...(equivalentService === undefined ? {} : { equivalentService }),
                    ...(usesServices && usesServices.length > 0 ? { usesServices } : {}),
                  })),
                }
              : {}),
          };
        }
        signal.throwIfAborted();
        generation.signal.throwIfAborted();
        return result;
      };
      readAgent = () => {
        generation.signal.throwIfAborted();
        const agent = context.agent;
        if (!agent) return undefined;
        const inspector = scope.resolve(PO_MCP_INSPECTOR_CONTRACT);
        return {
          ...agentReads(agent),
          ...(inspector
            ? {
                inspectOutboundMcp: () => inspector.readOutboundSnapshot(),
                readOutboundMcpToolDetail: (s, t, r) => inspector.readOutboundToolDetail(s, t, r),
              }
            : {}),
          // The same namespaces brain.skills passes, so HTTP and code mode report the same guides.
          namespaces: () =>
            visibleCodemodeEntries(
              scope.resolve(PO_CODEMODE_CONTRACT),
              scope.resolve(PO_ISOLATE_CONTRACT),
              agent.toolSurface?.readSurface().tools ?? [],
            ),
        };
      };
    }
    // Route contributions do not receive Effect Scope. Retire reads with the owning generation.
    scope.own(() => {
      generation.abort();
      service = undefined;
      readSimulation = undefined;
      readSession = undefined;
      readAgent = undefined;
      readPeers = undefined;
      extras = undefined;
    });
  }
  return createBrainApi(
    {
      services(signal) {
        if (!service) throw new Error('Brain scope is unavailable or disposed.');
        return service.services(signal);
      },
      slots(signal) {
        if (!service) throw new Error('Brain scope is unavailable or disposed.');
        return service.slots(signal);
      },
    },
    () => {
      if (!service) throw new Error('Brain scope is unavailable or disposed.');
      return readSimulation?.();
    },
    (kind, signal) => {
      if (!service) throw new Error('Brain scope is unavailable or disposed.');
      return readSession?.(kind, signal);
    },
    () => {
      if (!service) throw new Error('Brain scope is unavailable or disposed.');
      return readAgent?.();
    },
    (signal) => {
      if (!service) throw new Error('Brain scope is unavailable or disposed.');
      return readPeers?.(signal);
    },
    context.invocation,
    generation.signal,
    {
      latent: (signal) => {
        if (!service) throw new Error('Brain scope is unavailable or disposed.');
        return extras?.latent?.(signal);
      },
      store: () => {
        if (!service) throw new Error('Brain scope is unavailable or disposed.');
        return extras?.store?.();
      },
    },
  );
}
