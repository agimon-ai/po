import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_DB_ADAPTER_CONTRACT,
  PO_DB_SOURCES_CONTRACT,
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Option, Path } from 'effect';

import { PO_DB_FILE, PO_DB_HOST_SCHEMA } from '../../constants/db';
import type { DbOpenError } from '../../dataTypes/poDbErrors';
import {
  PO_DB_CONTRACT,
  PO_DB_SCOPED_PROVIDER,
  PO_DB_READINESS_CONTRACT,
  PO_DB_STATUS_CONTRACT,
} from '../../schemas/contracts';
import { openPoDbWithAdapter } from '../../services/poDb/open';
import type { PoDbHandle, PoDbStatus } from '../../services/poDb/type';
import { namespaceReadiness } from '../../services/usePoDb/readiness';
import { namespaceFactory } from '../../services/usePoDb/scoped';

/**
 * The process's one Po database, bound as `po/db` at the host level: `<po home>/db/po.sqlite` through the host's
 * SQLite opener, or the shared database of a configured adapter (Postgres), which needs no home directory.
 *
 * Workspaces and sessions resolve the host binding through the server scope, so the process keeps a single
 * connection. The root always publishes `po/db-status` once the open settles (ready, no_home or open_failed) so
 * consumers report unavailability instead of waiting; the scope closing unbinds both and then closes the database.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    if (host.scope !== 'host') return undefined;
    const adapter = yield* PO_DB_ADAPTER_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const publishStatus = (status: PoDbStatus) =>
      Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_DB_STATUS_CONTRACT, status)),
        (release) => Effect.promise(release),
      );
    const homeDirectory = host.context.homeDirectory;
    const local = adapter.dialect === 'sqlite';
    if (local && homeDirectory === undefined) {
      yield* publishStatus({ status: 'unavailable', reason: 'no_home' });
      return undefined;
    }
    const path = yield* Path.Path;
    const target = local
      ? (() => {
          const directory = path.join(
            poHomeDirectory(homeDirectory!, host.context.environment ?? {}, path),
            PO_DB_FILE[0],
          );
          return { kind: 'sqlite-file' as const, directory, file: PO_DB_FILE[1] };
        })()
      : { kind: 'remote' as const, schema: PO_DB_HOST_SCHEMA };
    let outcome!: Exit.Exit<PoDbHandle, DbOpenError>;
    yield* openPoDbWithAdapter(adapter, target, scope.resolve(PO_FS_CONTRACT)).pipe(
      Effect.exit,
      Effect.flatMap((exit) => {
        outcome = exit;
        return Effect.annotateCurrentSpan('db.outcome', Exit.isSuccess(exit) ? 'opened' : 'failed');
      }),
      Effect.withSpan('po_db.open', {}, { captureStackTrace: false }),
    );
    if (Exit.isFailure(outcome)) {
      const failure = Cause.findErrorOption(outcome.cause);
      const error = Option.isSome(failure) ? failure.value.rejection : Cause.squash(outcome.cause);
      yield* publishStatus({ status: 'unavailable', reason: 'open_failed', error });
      return undefined;
    }
    const handle = yield* Effect.acquireRelease(Effect.succeed(outcome.value), (opened) =>
      Effect.promise(() => opened.close()),
    );
    const sources = yield* Effect.serviceOption(PO_DB_SOURCES_CONTRACT);
    const readiness = namespaceReadiness(handle, (message) => host.context.onNotice?.(message));
    if (Option.isSome(sources)) {
      yield* Effect.acquireRelease(
        Effect.sync(() => sources.value.follow(readiness.apply)),
        (stop) => Effect.sync(stop),
      );
      yield* Effect.promise(() => sources.value.refresh());
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_DB_READINESS_CONTRACT, { ready: readiness.ready })),
        (release) => Effect.promise(release),
      );
    }
    // A descendant can enter migrate during this publication, before PoInvocation is admitted.
    // Keep the provider's transactional Promise boundary callable during dependent root setup.
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(PO_DB_CONTRACT, handle)),
      (release) => Effect.promise(release),
    );
    const namespaces = namespaceFactory(handle, readiness.ready);
    yield* Effect.addFinalizer(() => Effect.promise(() => namespaces.close()));
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(PO_DB_SCOPED_PROVIDER, namespaces)),
      (release) => Effect.promise(release),
    );
    yield* publishStatus({ status: 'ready' });
    return handle;
  }),
  {
    id: '@agimon-ai/po-db/host',
    // One live generation only: a reload stops the old one first instead of running two side by side.
    exclusive: true,
    inject: [PO_DB_ADAPTER_CONTRACT],
  },
);
