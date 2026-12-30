import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoBrowserTab } from '@agimon-ai/po-core/platform';
import {
  defineChannel,
  defineEffectServerPlugin,
  defineHook,
  defineMethod,
  defineRoot,
  defineRoute,
} from '@agimon-ai/po-core/pluginAbi';
import {
  defineServerMethod,
  PO_BROWSER_SESSION_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_ENVIRONMENT_CONTRACT,
  type EffectiveEnvironment,
  type SessionEnvironment,
} from '@agimon-ai/po-environment/contract';
import { Cause, Deferred, Effect, Schedule } from 'effect';

import { BROWSE_REMOTE_PATH } from '../../constants/poBrowse';
import { browseFrameMethod } from '../../schemas/browseMethods';
import { PO_BROWSE_REMOTE_CONTRACT } from '../../schemas/browseRemote';
import { browseActivityChannelType, type BrowseActivityPayload } from '../../types/webBrowseActivity';
import { createEdgeBrowserNamespace } from '../edgeBrowserNamespace';
import type { EdgeBrowserEnvironmentBinding, EdgeBrowserEnvironmentGuard } from '../edgeBrowserNamespace/type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.
const POLL_INTERVAL_MS = 2_000;

/** What tells the channel to look again: tools in flight, and a nudge when one starts or ends. */
export interface EdgeBrowseWatch {
  tools: number;
  wake?: () => void;
  rebind?: () => void;
}

/**
 * The edge browser has no daemon; observe the host's connected browser without keeping it alive. The timer runs only
 * while a tool is in flight or the browser is open, so an idle session object can still be put to sleep.
 */
export function createEdgeBrowseActivityChannel(
  sessionId: string,
  read: () => Promise<(PoBrowserTab & { current: boolean })[] | undefined>,
  watch: EdgeBrowseWatch,
): PoHubChannel {
  return {
    frameType: browseActivityChannelType,
    start(host) {
      let payload: BrowseActivityPayload = { identities: [] };
      let previous: string | undefined = 'unread';
      let polling: Deferred.Deferred<void> | undefined;
      let closed = false;
      let open = false;
      let viewing = false;
      const tick = Effect.tryPromise({ try: read, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
        Effect.flatMap((pages) =>
          Effect.try({
            try: () => {
              if (closed || !viewing) return;
              open = pages !== undefined;
              const next = JSON.stringify(pages);
              if (next === previous) return;
              previous = next;
              const lastUsedAt = Date.now();
              // ponytail: two-second tab polling has no per-action activity clock or frames.
              // Ceiling: unchanged tabs stay idle even while the agent reads them.
              payload = {
                identities:
                  pages === undefined
                    ? []
                    : [
                        {
                          id: 'remote-browser',
                          name: 'Remote browser',
                          state: 'idle',
                          window: 'headless',
                          profile: false,
                          lastUsedAt,
                          tabs: pages.map((page) => ({
                            id: page.pageId,
                            title: page.title,
                            url: page.url,
                            current: page.current,
                            lastAccessedAt: lastUsedAt,
                          })),
                        },
                      ],
              };
              host.publish(sessionId, payload);
            },
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
        Effect.catch(() => Effect.sync(() => host.onNotice(`browse activity poll failed for ${sessionId}`))),
        Effect.repeat({
          schedule: Schedule.spaced(POLL_INTERVAL_MS),
          while: () => viewing && (open || watch.tools > 0),
        }),
      );
      const stop = () => {
        if (polling) Deferred.doneUnsafe(polling, Effect.void);
        polling = undefined;
      };
      const wake = () => {
        if (!viewing || closed || polling) return;
        const current = Deferred.makeUnsafe<void>();
        polling = current;
        void runAtBoundary(
          tick.pipe(
            Effect.raceFirst(Deferred.await(current)),
            Effect.ensuring(
              Effect.sync(() => {
                if (polling === current) polling = undefined;
              }),
            ),
          ),
        );
      };
      watch.wake = wake;
      // A pending read belongs to the previous browser, not the new binding.
      watch.rebind = () => {
        stop();
        wake();
      };
      return {
        payloadFor: (scope) => (scope.sessionId === sessionId ? payload : undefined),
        viewerChanged(scope, active) {
          if (scope.sessionId !== sessionId || viewing === active) return;
          viewing = active;
          if (active) wake();
          else stop();
        },
        close() {
          closed = true;
          viewing = false;
          if (watch.wake === wake) {
            watch.wake = undefined;
            watch.rebind = undefined;
          }
          stop();
        },
      };
    },
  };
}

type PeekPages = () => Promise<(PoBrowserTab & { current: boolean })[] | undefined>;
type PeekFrame = (pageId: string, since?: number) => Promise<{ seq: number; src?: string } | undefined>;

// The Browser settings page asks the host for its remote browser's use. A host that binds none answers 404, and
// the page shows the local browser settings instead.
const remoteRoute = defineRoute(
  Effect.map(PO_SERVER_SCOPE_CONTRACT, (scope) => ({
    basePath: 'browse',
    start: () => ({
      fetch: async (request: Request) => {
        const remote = scope.resolve(PO_BROWSE_REMOTE_CONTRACT);
        if (!remote || new URL(request.url).pathname !== BROWSE_REMOTE_PATH)
          return Response.json({ error: 'Not found.' }, { status: 404 });
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
        try {
          return Response.json(await remote.read());
        } catch {
          // The host's own error can name internal objects; the page gets a plain sentence.
          return Response.json({ error: "Po could not read today's browser use." }, { status: 503 });
        }
      },
      close: () => undefined,
    }),
  })),
);

/** The session's browser observers and tool watch, live while the host binds a browser session and code mode. */
const sessionRoot = defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const execution = agent.context;
    const retired = yield* Effect.abortSignal;
    const peek: { pages?: PeekPages; frame?: PeekFrame } = {};
    const watch: EdgeBrowseWatch = { tools: 0 };
    let envProvider: SessionEnvironment | undefined;
    let refreshRevision = 0;
    let detachEnvProvider: (() => void) | undefined;
    let unbound = new AbortController();
    let activeEnv:
      | { readonly environmentId: string; readonly generation: number; readonly controller: AbortController }
      | undefined;
    let lastAcceptedGeneration = -1;
    const retireEnvBinding = (reason: string) => {
      if (!activeEnv) return;
      const previous = activeEnv;
      activeEnv = undefined;
      previous.controller.abort(new Error(reason));
      watch.rebind?.();
    };
    const acceptEnvironment = (current: EffectiveEnvironment) => {
      if (current.generation < lastAcceptedGeneration) return;
      if (activeEnv && activeEnv.environmentId === current.profile.id && activeEnv.generation === current.generation)
        return;
      lastAcceptedGeneration = current.generation;
      retireEnvBinding('Environment changed.');
      activeEnv = {
        environmentId: current.profile.id,
        generation: current.generation,
        controller: new AbortController(),
      };
    };
    const stopEnvironment = scope.follow(PO_ENVIRONMENT_CONTRACT, (env) => {
      detachEnvProvider?.();
      unbound.abort();
      unbound = new AbortController();
      envProvider = env;
      lastAcceptedGeneration = -1;
      const providerAbort = new AbortController();
      let disposed = false;
      const sync = () => {
        if (disposed || retired.aborted) return;
        const revision = ++refreshRevision;
        void env.current(providerAbort.signal).then(
          (current) => {
            if (revision === refreshRevision && !disposed && !retired.aborted && envProvider === env)
              acceptEnvironment(current);
          },
          () => {
            if (revision !== refreshRevision || disposed || retired.aborted || envProvider !== env) return;
            refreshRevision++;
            // Fail closed until the next successful refresh or operation boundary.
            retireEnvBinding('Environment refresh failed.');
          },
        );
      };
      const stopSub = env.subscribe(sync);
      const detach = () => {
        if (disposed) return;
        disposed = true;
        stopSub();
        providerAbort.abort();
        if (detachEnvProvider === detach) detachEnvProvider = undefined;
        if (envProvider === env) {
          envProvider = undefined;
          lastAcceptedGeneration = -1;
          retireEnvBinding('Environment provider withdrawn.');
        }
      };
      detachEnvProvider = detach;
      sync();
      return detach;
    });
    const stop = scope.follow(PO_BROWSER_SESSION_CONTRACT, (browser) =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        // Optional host-owned observer, deliberately separate from listPages, which opens and meters.
        const observable = browser as typeof browser & {
          peekPages?: PeekPages;
          peekFrame?: PeekFrame;
          supportsEnvironmentIsolation?: boolean;
          withEnvironment?: EdgeBrowserEnvironmentGuard['withEnvironment'];
          ownsEnvironment?(signal: AbortSignal): boolean;
        };
        const environmentGuard: EdgeBrowserEnvironmentGuard = {
          withEnvironment: observable.withEnvironment?.bind(observable),
          get supportsEnvironmentIsolation() {
            // Fail closed whenever an environment provider is bound and the adapter lacks isolation.
            return (
              envProvider === undefined ||
              observable.supportsEnvironmentIsolation === true ||
              typeof observable.withEnvironment === 'function'
            );
          },
          async resolve(signal?: AbortSignal): Promise<EdgeBrowserEnvironmentBinding> {
            const provider = envProvider;
            if (!provider) {
              return {
                environmentId: '__unbound__',
                generation: 0,
                signal: unbound.signal,
              };
            }
            const revision = refreshRevision;
            const current = await provider.current(signal);
            if (
              provider !== envProvider ||
              revision !== refreshRevision ||
              retired.aborted ||
              current.generation < lastAcceptedGeneration
            ) {
              throw new Error('The session environment changed; retry with fresh browser handles.');
            }
            acceptEnvironment(current);
            if (!activeEnv || activeEnv.controller.signal.aborted) {
              throw new Error('The session environment changed; retry with fresh browser handles.');
            }
            return {
              environmentId: activeEnv.environmentId,
              generation: activeEnv.generation,
              signal: activeEnv.controller.signal,
            };
          },
          isCurrent(bound) {
            if (!envProvider) return bound.environmentId === '__unbound__' && !bound.signal.aborted;
            return (
              activeEnv !== undefined &&
              activeEnv.environmentId === bound.environmentId &&
              activeEnv.generation === bound.generation &&
              !activeEnv.controller.signal.aborted &&
              !bound.signal.aborted
            );
          },
        };
        const observedSignal = () => (envProvider ? activeEnv?.controller.signal : unbound.signal);
        const observe = async <T>(read: () => Promise<T> | undefined) => {
          const signal = observedSignal();
          if (!signal || signal.aborted || !environmentGuard.supportsEnvironmentIsolation) return undefined;
          if (observable.withEnvironment && !observable.ownsEnvironment?.(signal)) return undefined;
          const result = await read();
          return !signal.aborted && signal === observedSignal() ? result : undefined;
        };
        peek.pages = () => observe(() => observable.peekPages?.());
        peek.frame = (id, since) => observe(() => observable.peekFrame?.(id, since));
        // The channel may have started first and read nothing: look again, so a browser left open by an earlier
        // turn shows after the session reopens.
        watch.rebind?.();
        const namespace = createEdgeBrowserNamespace({
          sessionId: execution.sessionId,
          browser,
          ...(environmentGuard ? { environment: environmentGuard } : {}),
          notify: (request) => {
            // Read per call: a language pack or device locale may bind after the session mounts.
            const language = scope.resolve(PO_LANG_CONTRACT);
            const locale = scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read();
            const { title, body } = request.localization ?? {};
            return execution.client.notify({
              ...request,
              // Persist the session-language copy too, not just device push metadata.
              ...(title && language ? { title: language.t(locale, title.key, title.fallback, title.vars) } : {}),
              ...(body && language ? { body: language.t(locale, body.key, body.fallback, body.vars) } : {}),
            });
          },
        });
        const binding = new AbortController();
        const registration = codemode.register('@agimon-ai/po-browse', {
          ...namespace,
          bind(run) {
            agent.assertActive('@agimon-ai/po-browse');
            binding.signal.throwIfAborted();
            return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, binding.signal]) });
          },
        });
        return () => {
          binding.abort();
          peek.pages = undefined;
          peek.frame = undefined;
          watch.rebind?.();
          registration.dispose();
        };
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stop();
        stopEnvironment();
      }),
    );
    return { sessionId: execution.sessionId, peek, watch };
  }),
  { exclusive: false, id: '@agimon-ai/po-browse/edge-session', inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT] },
);

const activityChannel = defineChannel(
  Effect.map(sessionRoot.tag, ({ sessionId, peek, watch }): PoHubChannel =>
    createEdgeBrowseActivityChannel(sessionId, async () => peek.pages?.(), watch),
  ),
);

// The picture the Browser panel shows for a clicked tab. `closed` ends the panel's polling.
const frameMethod = defineMethod(
  Effect.map(sessionRoot.tag, ({ peek }) =>
    defineServerMethod(browseFrameMethod, async ({ tabId, since }) => {
      try {
        const frame = await peek.frame?.(tabId, since);
        if (!frame) return { state: 'closed' as const };
        return frame.src === undefined
          ? { state: 'unchanged' as const, seq: frame.seq }
          : { state: 'ok' as const, src: frame.src, seq: frame.seq };
      } catch {
        // A stuck or failed capture: the panel keeps its last picture and asks again.
        return { state: 'error' as const };
      }
    }),
  ),
);

const toolStartHook = defineHook(
  Effect.map(sessionRoot.tag, ({ watch }) => ({
    name: 'browse-watch-tool-start',
    description: 'Increment the active-tool count and wake browser activity polling when a tool starts.',
    event: 'tool_execution_start' as const,
    handle: () => {
      watch.tools += 1;
      watch.wake?.();
    },
  })),
);

const toolEndHook = defineHook(
  Effect.map(sessionRoot.tag, ({ watch }) => ({
    name: 'browse-watch-tool-end',
    description: 'Decrement the active-tool count and wake browser activity polling when a tool finishes.',
    event: 'tool_execution_end' as const,
    handle: () => {
      watch.tools = Math.max(0, watch.tools - 1);
      watch.wake?.();
    },
  })),
);

/**
 * po-browse for hosts without browse-tool (the Cloudflare Worker): `browser` in code mode, backed by
 * the host's `po/browser-session`. Sessions on hosts that bind no browser session get nothing.
 * The browser outlives this plugin on purpose: the host's idle window closes it, so a restarted
 * session object can reconnect to it.
 */
export const edgeBrowsePlugin = defineEffectServerPlugin({
  name: '@agimon-ai/po-browse',
  host: { roots: [], contributions: { api: [remoteRoute] } },
  session: {
    roots: [sessionRoot],
    contributions: {
      channels: [activityChannel],
      methods: [frameMethod],
      hooks: [toolStartHook, toolEndHook],
    },
  },
});
