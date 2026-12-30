import {
  PO_CHILD_REPORT_CONTRACT,
  PO_ORG_CHART_PROJECTION_CONTRACT,
  PO_POSITIONS_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { createChildReportLedger } from '@agimon-ai/po-session';
import { eq } from 'drizzle-orm';
import { Path, Effect, Exit, FiberMap, FiberSet } from 'effect';

import { networkDrizzle, openNetworkDatabase } from '../../services/networkDatabase';
import { reportStorage } from '../../services/networkDatabase/reports';
import { createPeerInboxRegistry, makeInboxWake, PO_PEER_INBOX_CONTRACT } from '../../services/peerInbox';
import { makePeerPollScheduler } from '../../services/peerInboxApi';
import {
  createPeerReplayGuardAsync,
  createPeerSendBudget,
  PO_PEER_REPLAY_CONTRACT,
  ensurePrivateDirectory,
} from '../../services/peerTransport';
import { openPositionService } from '../../services/positionService/open';
import { POSITION_ADMIN_CONTRACT } from '../../services/positionService/type';
import { authenticatedPeerPostEffect } from '../../services/sealedPeerChannel';
import { createSessionGroupBridge, PO_SESSION_GROUP_BRIDGE_CONTRACT } from '../../services/sessionGroupBridge';
import { createSessionGroupStore } from '../../services/sessionGroups';
import { createSessionPeers, PO_SESSION_PEERS_CONTRACT } from '../../services/sessionPeers';

/**
 * Host links and the group bridge, built once per host (or per level when no host level runs this
 * package). Routes and the session root read them from this root's value; only the host level also
 * publishes them as contracts, because their contracts belong to the host scope.
 */
export default defineRoot(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    // Bridge cleanup can report after the session router has been withdrawn.
    const { context } = host;
    const { homeDirectory } = context;
    if (!homeDirectory) return yield* Effect.die(new Error('Host links require an explicit host home directory.'));
    const environment = context.environment ?? {};
    const directory = path.join(poHomeDirectory(homeDirectory, environment, path), 'session');
    const invocation = yield* PoInvocation;
    // The initial identity write runs during root acquisition, before PoInvocation is bound.
    const run = yield* FiberSet.makeRuntimePromise();
    const peers = yield* Effect.acquireRelease(
      Effect.promise(() => createSessionPeers({ path, fs, homeDirectory, environment, runWrite: run, hostProcess })),
      (value) => Effect.promise(() => value.close()),
    );
    yield* Effect.promise(() => peers.identity());
    yield* Effect.promise(() => ensurePrivateDirectory(path, fs, directory, BACKGROUND_CONTEXT));

    const storage = yield* Effect.acquireRelease(
      Effect.promise(() => openNetworkDatabase(scope, host.scope === 'host')),
      (value) => Effect.sync(() => value.close()),
    );
    const database = storage.connection;
    const groups = yield* Effect.promise(() => createSessionGroupStore({ connection: database }));
    // Snapshots are rebuilt from live sessions and fresh authenticated adverts after a restart.
    const {
      db,
      tables: { groups: registry },
    } = networkDrizzle(database);
    yield* Effect.promise(async () => {
      await db.delete(registry).where(eq(registry.owner_authority, 'session-group-bridge'));
    });
    const chart = () => scope.resolve(PO_ORG_CHART_PROJECTION_CONTRACT);
    const positions =
      host.scope === 'host'
        ? yield* Effect.acquireRelease(
            Effect.promise(() => openPositionService({ connection: database, context, structure: chart })),
            (service) => Effect.promise(async () => service?.close()),
          )
        : undefined;
    if (positions) {
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_POSITIONS_CONTRACT, positions)),
        (release) => Effect.promise(release),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(POSITION_ADMIN_CONTRACT, positions)),
        (release) => Effect.promise(release),
      );
      const stopReady = context.sessionService?.onSessionsReady?.(() => positions.reconcile());
      yield* Effect.addFinalizer(() => Effect.sync(() => stopReady?.()));
    }
    const scheduleRefresh = yield* FiberMap.makeRuntime<never, string, never, void>();
    const bridge = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const value = createSessionGroupBridge({
          groups,
          peers,
          hostCrypto,
          scheduleRefresh: (work) => scheduleRefresh('group-refresh', work),
          runMirrorWrite: run,
          runAdvertPass: async (work) => {
            const exit = await invocation.runExit(work);
            if (Exit.isFailure(exit)) context.onNotice('Group advert pass did not complete.');
          },
          onError: (error) => context.onNotice(`Group bridge failed: ${String(error)}`),
          send: async (hostId, advert) => {
            const config = peers.current();
            const peer = config?.peers.find((entry) => entry.hostId === hostId);
            if (!config || !peer) return;
            const sent = await invocation.runExit(
              authenticatedPeerPostEffect({
                config,
                peer,
                path: '/api/plugins/session-peer/control',
                value: { type: 'groups', groups: advert },
                hostCrypto,
              }),
            );
            if (Exit.isFailure(sent)) throw new Error('Group advert was not confirmed.');
          },
        });
        return value;
      }),
      (value) => Effect.promise(() => value.close()),
    );
    if (host.scope === 'host') {
      const guard = yield* Effect.promise(() => createPeerReplayGuardAsync(database));
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_PEER_REPLAY_CONTRACT, guard)),
        (release) => Effect.promise(release),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_SESSION_PEERS_CONTRACT, peers)),
        (release) => Effect.promise(release),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_SESSION_GROUP_BRIDGE_CONTRACT, bridge)),
        (release) => Effect.promise(release),
      );
      const sessions = context.sessionService;
      if (sessions) {
        const ledger = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createChildReportLedger({
              storage: reportStorage(database),
              sessions,
              onNotice: (text) => context.onNotice(text),
            }),
          ),
          (value) => Effect.promise(() => value.close()),
        );
        yield* Effect.acquireRelease(
          Effect.promise(() => scope.provide(PO_CHILD_REPORT_CONTRACT, ledger)),
          (release) => Effect.promise(release),
        );
      }
    }
    const injected = scope.resolve(PO_PEER_INBOX_CONTRACT);
    const inboxes = injected ?? createPeerInboxRegistry();
    if (!injected) {
      yield* Effect.addFinalizer(() => Effect.sync(() => inboxes.close()));
      if (host.scope === 'host')
        yield* Effect.acquireRelease(
          Effect.promise(() => scope.provide(PO_PEER_INBOX_CONTRACT, inboxes)),
          (release) => Effect.promise(release),
        );
    }
    const schedulePoll = yield* makePeerPollScheduler;
    // The host disposes registrations synchronously. Drain ingress before releasing its scoped fibers.
    let inbox: PoApiHandler | undefined;
    const ownInbox = (handler: PoApiHandler) => (inbox = handler);
    yield* Effect.addFinalizer(() => Effect.promise(() => Promise.resolve(inbox?.close())));
    return {
      peers,
      bridge,
      positions,
      fs,
      hostProcess,
      hostCrypto,
      database,
      directory,
      schedulePoll,
      run,
      ownInbox,
      inboxes,
      wakeInbox: yield* makeInboxWake(context.sessionService, (message) => context.onNotice(message), database),
      sendBudget: createPeerSendBudget(),
    };
  }),
  {
    exclusive: true,
    id: '@agimon-ai/po-network/host',
    inject: [PO_FS_CONTRACT, PO_DB_STATUS_CONTRACT, PO_HOST_CRYPTO_CONTRACT],
  },
);
