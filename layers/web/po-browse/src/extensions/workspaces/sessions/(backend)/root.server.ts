import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  PO_ENVIRONMENT_CONTRACT,
  type EffectiveEnvironment,
  type SessionEnvironment,
} from '@agimon-ai/po-environment/contract';
import { Cause, Context, Effect, Fiber, Option, Path } from 'effect';

import hostRoot from '../../../(backend)/root.server';
import { LIVE_VIEW_CLIENT_EVENT } from '../../../../constants/poBrowse';
import {
  BROWSE_ARTIFACTS_CONTRACT,
  BROWSE_CONTRACT,
  BROWSE_MANAGER_CONTRACT,
  BROWSE_PROFILE_RUNTIME_CONTRACT,
} from '../../../../schemas/contracts';
import { createBrowseService, runProvider } from '../../../../services/browse';
import type { PoBrowseService } from '../../../../services/browse/type';
import type { BrowseManager } from '../../../../services/browseManager/type';
import { createBrowserNamespace } from '../../../../services/browserNamespace';
import { ownedPageInspector } from '../../../../services/browserNamespace/live';
import type { BrowseHost } from '../../../../services/browseRuntime/type';
import { createBrowseBinder } from '../../../../services/browseSession';
import { createDaemonClient, type DaemonClient } from '../../../../services/daemonClient';
import { createIdentityControls, type IdentityControls } from '../../../../services/identityControls';
import { createProfileBrowser } from '../../../../services/profileBrowserAdapter';
import type { EnvironmentBindingView } from '../../../../services/profileBrowserAdapter/type';
import { downloadsDirectory, screenshotsDirectory } from '../../../../services/snapshotFiles';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SESSION_ROOT_ID = '@agimon-ai/po-browse/session';
const SESSION_CLOSE_WAIT_BUDGET = '10 seconds';

interface BrowseSessionRoot {
  readonly browse: BrowseHost;
  readonly liveView: DaemonClient;
  readonly screenshotsDir: () => Promise<string | undefined>;
  readonly identities: IdentityControls | undefined;
  readonly service: PoBrowseService;
}

/** The same Effect key `defineRoot` builds for `SESSION_ROOT_ID`, so the root's own service reads its value. */
const SessionRootValue = Context.Service<PoRootIdentity<typeof SESSION_ROOT_ID>, BrowseSessionRoot>(SESSION_ROOT_ID);

// The host mounts a root's services on top of its value (Layer.provideMerge(services, root.layer)), so this
// read is satisfied at runtime. PoRootGate does not grant a root's own identity to its services, so the
// requirement is narrowed here.
const readService = Effect.map(SessionRootValue, (root) => root.service) as unknown as Effect.Effect<PoBrowseService>;

/**
 * Contributes `browser` to code mode and publishes the live-view reader for the hub channel.
 * Code mode is followed softly rather than through the root's `inject`, which would hold every
 * po-browse session surface until po-codemode mounts. The session's profile runtime is read the
 * same way on every call, so a session without po-profile browses unbound.
 * Screenshots, recordings and downloads land in the session's artifacts when the host has them.
 * Other extensions drive this session's browser through the `po/browse` service, which binds
 * their own run to the same `browser` namespace. When the session ends it lets go of the hub's
 * browsers and of every bound browser it still holds in the host's `po/browse-manager`.
 */
export default defineRoot(
  Effect.gen(function* () {
    const { browse } = yield* hostRoot.tag;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const paths = yield* Path.Path;
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const { sessionId, directEvents, environment } = host.context;
    const retired = yield* Effect.abortSignal;
    const reportFailure = () => host.context.onNotice('Session browser cleanup failed.');
    if (sessionId && browse.observeCleanup && agent.context?.session?.appendMessage) {
      const lifetime = yield* Effect.scope;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          browse.observeCleanup!('po-' + sessionId, (text) => {
            if (retired.aborted) return;
            // Inform the next model step without waking an idle session or blocking the registry.
            const notice = Effect.tryPromise({
              try: () => agent.context.session.appendMessage!({ type: 'browse-cleanup', text, display: false }),
              catch: (cause) => new Cause.UnknownError(cause),
            }).pipe(Effect.catch(() => Effect.sync(() => host.context.onNotice('Browser cleanup notice failed.'))));
            void runProvider(Effect.forkIn(notice, lifetime, { startImmediately: true }));
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
    }
    if (sessionId && browse.recoverRetirement && browse.isOwnerClosing?.('po-' + sessionId)) {
      const recovery = Effect.tryPromise({
        try: () => browse.recoverRetirement!(sessionId),
        catch: (cause) => new Cause.UnknownError(cause),
      }).pipe(Effect.catch(() => Effect.sync(reportFailure)));
      yield* Effect.forkIn(recovery, browse.observers, { startImmediately: true });
    }
    const invalidate = () => {
      if (sessionId && !retired.aborted) {
        const release = Effect.tryPromise({
          try: () => browse.closeOwnedPages(sessionId),
          catch: (cause) => new Cause.UnknownError(cause),
        }).pipe(Effect.catch(() => Effect.sync(reportFailure)));
        void runProvider(Effect.forkIn(release, browse.observers, { startImmediately: true }));
      }
    };
    let envProvider: SessionEnvironment | undefined;
    let detachEnvProvider: (() => void) | undefined;
    let activeEnv:
      | { readonly environmentId: string; readonly generation: number; readonly controller: AbortController }
      | undefined;
    let lastAcceptedGeneration = -1;
    const retireEnvBinding = (reason: string) => {
      if (!activeEnv) return;
      const previous = activeEnv;
      activeEnv = undefined;
      previous.controller.abort(new Error(reason));
      invalidate();
    };
    const acceptEnvironment = (current: EffectiveEnvironment) => {
      // Discard out-of-order late reads from earlier generations.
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
    const currentEnvBinding = (): EnvironmentBindingView | undefined => {
      const bound = activeEnv;
      if (!bound) return undefined;
      return {
        environmentId: bound.environmentId,
        generation: bound.generation,
        signal: bound.controller.signal,
        current: () => activeEnv === bound && !bound.controller.signal.aborted,
      };
    };
    const stopEnvironment = scope.follow(PO_ENVIRONMENT_CONTRACT, (env) => {
      detachEnvProvider?.();
      envProvider = env;
      lastAcceptedGeneration = -1;
      const providerAbort = new AbortController();
      let disposed = false;
      const sync = () => {
        if (disposed || retired.aborted) return;
        void env.current(providerAbort.signal).then(
          (current) => {
            if (!disposed && !retired.aborted && envProvider === env) acceptEnvironment(current);
          },
          () => {
            // Re-checked at the next invalidation or boundary read.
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
    yield* Effect.addFinalizer(() => Effect.sync(stopEnvironment));
    // One binding per session, so a person's relaunch and the agent's calls share its lock and fence.
    const profile = createProfileBrowser(
      () => scope.resolve(BROWSE_PROFILE_RUNTIME_CONTRACT),
      invalidate,
      currentEnvBinding,
    );
    const artifactFolder = (folder: (fs: FileSystem, paths: Path.Path, root: string) => Promise<string>) => () =>
      runProvider(
        Effect.gen(function* () {
          const artifacts = scope.resolve(BROWSE_ARTIFACTS_CONTRACT);
          const fs = scope.resolve(PO_FS_CONTRACT);
          if (!sessionId || !artifacts || !fs) return undefined;
          const root = yield* Effect.tryPromise({
            try: () => artifacts.rootForSession(sessionId, environment ?? {}),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          return root === undefined
            ? undefined
            : yield* Effect.tryPromise({
                try: () => folder(fs, paths, root),
                catch: (cause) => new Cause.UnknownError(cause),
              });
        }),
        retired,
      );
    const screenshotsDir = artifactFolder(screenshotsDirectory);
    const namespace = createBrowserNamespace(
      paths,
      browse,
      profile,
      screenshotsDir,
      artifactFolder(downloadsDirectory),
      retired,
    );
    if (sessionId !== undefined) {
      let manager: BrowseManager | undefined;
      let generation: symbol | undefined;
      let closing = false;
      const pendingReleases = new Set<Promise<void>>();
      const releaseManager = (target: BrowseManager, mounted: symbol): void => {
        const pending = target.releaseSession(sessionId, mounted);
        pendingReleases.add(pending);
        void pending.then(
          () => {
            pendingReleases.delete(pending);
          },
          () => {
            if (!closing) {
              pendingReleases.delete(pending);
              reportFailure();
            }
          },
        );
      };
      const stopManager = scope.follow(BROWSE_MANAGER_CONTRACT, (current) => {
        const mounted = current.mountSession(sessionId);
        manager = current;
        generation = mounted;
        return () => {
          if (manager === current && generation === mounted) {
            manager = undefined;
            generation = undefined;
          }
          releaseManager(current, mounted);
        };
      });
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closing = true;
          profile.released();
          // Start both fences synchronously. The deadline applies to the session's
          // wait only. The host observes late failures until its own shutdown.
          const work: Promise<void>[] = [browse.closeOwnedPages(sessionId, true), ...pendingReleases];
          if (manager && generation) work.push(manager.releaseSession(sessionId, generation));
          const cleanup = Effect.partition(
            work,
            (pending) => Effect.tryPromise({ try: () => pending, catch: (cause) => new Cause.UnknownError(cause) }),
            {
              concurrency: 'unbounded',
            },
          ).pipe(
            Effect.map(([, failures]) => {
              if (failures.length) reportFailure();
            }),
          );
          const observer = yield* Effect.forkIn(cleanup, browse.observers, { startImmediately: true });
          const result = yield* Fiber.await(observer).pipe(Effect.timeoutOption(SESSION_CLOSE_WAIT_BUDGET));
          if (Option.isNone(result))
            host.context.onNotice('Session browser cleanup is still running after the shutdown wait.');
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopManager));
    }
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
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
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopCodemode));
    const liveView = createDaemonClient(
      { ...browse, closing: AbortSignal.any([browse.closing, retired]) },
      sessionId && environment?.PO_BROWSE_FRAME_PUSH === '1'
        ? { owner: 'po-' + sessionId, binding: currentEnvBinding }
        : undefined,
    );
    if (sessionId) directEvents?.publish(LIVE_VIEW_CLIENT_EVENT, sessionId, liveView);
    const value: BrowseSessionRoot = {
      browse,
      liveView,
      screenshotsDir,
      identities:
        sessionId === undefined ? undefined : createIdentityControls(browse, profile, `po-${sessionId}`, retired),
      service: createBrowseService(
        createBrowseBinder(namespace, sessionId),
        ownedPageInspector(browse, sessionId, retired),
      ),
    };
    return value;
  }),
  {
    id: SESSION_ROOT_ID,
    // Stop the previous session generation before publishing a reader with the same owner ID.
    exclusive: true,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PoHeadlessHost],
    services: [defineService(BROWSE_CONTRACT, readService)],
  },
);
