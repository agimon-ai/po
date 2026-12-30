import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { PoHostCryptoService, PoSqliteContractService } from '@agimon-ai/po-contract';
import type { RemoteOrigin } from '@agimon-ai/po-core/remoteOrigin';
import {
  isPublicSessionMcpRoute,
  isSessionMcpHostRoute,
  isSessionMcpPhoneRoute,
  type PoSessionMcpServer,
} from '@agimon-ai/po-core/sessionMcpContract';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { Cause, Effect, Scope, Exit, type Path } from 'effect';

import { SessionMcpServerError } from '../../dataTypes/SessionMcpServerError';
import { createSessionMcpActivityStore, type SessionMcpActivityHost } from '../sessionMcpActivity';
import { createSessionMcpConversationStore } from '../sessionMcpConversations';
import { fileSystemSessionMcpDirectories, fileSystemSessionMcpFiles } from '../sessionMcpFiles/fileSystem';
import type { SessionMcpFiles } from '../sessionMcpFiles/type';
import { createSessionMcpRegistrationStore } from '../sessionMcpRegistrationStore';
import { createSessionMcpRoutes, type SessionMcpRoutesOptions } from '../sessionMcpRoutes';
import { createTemporaryState, removeTemporaryState, type TemporaryStateHost } from './sync';

function registrationFiles(path: Path.Path, fs: FileSystem, onNotice?: (message: string) => void): SessionMcpFiles {
  const files = fileSystemSessionMcpFiles(path, fs);
  return {
    replace: (file, text) => files.replace(file, text),
    async read(file) {
      try {
        return await files.read(file);
      } catch (error) {
        onNotice?.(
          `session MCP registrations at ${file} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
    },
  };
}

export interface SessionMcpServerOptions {
  readonly path: Path.Path;
  /** Host file system used for stores, directory checks, and temporary state. */
  readonly fs?: FileSystem;
  /** Host SQLite service used for opening standalone activity storage. */
  readonly sqlite?: PoSqliteContractService;
  /** Host synchronous crypto service used by OAuth authorization. */
  readonly hostCrypto?: PoHostCryptoService;
  /** Host temporary directory used when `stateDir` is omitted. */
  readonly temporaryDirectory?: string;
  /** Durable state for verified clients. Without one, each start uses a temporary directory it removes on close. */
  readonly stateDir?: string;
  /** Borrow the host database after migration readiness. Unavailable providers fail startup. */
  readonly activityDb?: () => Promise<ScopedPoDbNamespace>;
  /** The trusted HTTPS origin advertised for the public MCP and OAuth endpoints. */
  readonly publicOrigin?: RemoteOrigin;
  readonly invocation?: SessionMcpRoutesOptions['invocation'];
}

/** Session MCP over local files, for a Node headless server. */
export function createSessionMcpServer(options: SessionMcpServerOptions): PoSessionMcpServer {
  const origin = options.publicOrigin;
  const activityHost: SessionMcpActivityHost | undefined =
    options.fs && options.sqlite ? { path: options.path, fs: options.fs, sqlite: options.sqlite } : undefined;
  const temporaryStateHost = (): TemporaryStateHost => {
    if (!options.fs || options.temporaryDirectory === undefined) {
      throw new Error('Session MCP server requires stateDir or injected fs and temporaryDirectory.');
    }
    return { path: options.path, fs: options.fs, temporaryDirectory: options.temporaryDirectory };
  };
  return {
    isPublicRoute: isPublicSessionMcpRoute,
    isHostRoute: isSessionMcpHostRoute,
    isPhoneRoute: isSessionMcpPhoneRoute,
    async start({ headlessHub, isSessionPersisted, onNotice }) {
      const openRoutes = (
        activityStore: Awaited<ReturnType<typeof createSessionMcpActivityStore>>,
        conversationStore: Awaited<ReturnType<typeof createSessionMcpConversationStore>>,
        registrationStore: Awaited<ReturnType<typeof createSessionMcpRegistrationStore>>,
      ) =>
        createSessionMcpRoutes({
          path: options.path,
          ...(options.fs === undefined ? {} : { directories: fileSystemSessionMcpDirectories(options.fs) }),
          ...(options.hostCrypto === undefined ? {} : { hostCrypto: options.hostCrypto }),
          headlessHub,
          invocation: options.invocation,
          publicOrigin: () => origin?.current(),
          publicOriginRevision: origin === undefined ? undefined : () => origin.revision(),
          onNotice,
          isSessionPersisted,
          activityStore,
          conversationStore,
          registrationStore,
        });
      const invocation = options.invocation;
      let closing: Promise<void> | undefined;
      if (!invocation) {
        // Standalone embedders have no host runtime. Own the same resources in reverse order.
        const tempHost = options.stateDir === undefined ? temporaryStateHost() : undefined;
        const stateDir = options.stateDir ?? (await createTemporaryState(tempHost!));
        let activity: Awaited<ReturnType<typeof createSessionMcpActivityStore>> | undefined;
        let routes: ReturnType<typeof openRoutes> | undefined;
        const release = async () => {
          try {
            if (routes) await routes.close();
            else await activity?.close();
          } finally {
            if (tempHost !== undefined) await removeTemporaryState(tempHost, stateDir);
          }
        };
        try {
          activity = await createSessionMcpActivityStore(stateDir, options.activityDb, activityHost);
          routes = openRoutes(
            activity,
            await createSessionMcpConversationStore(
              options.path,
              stateDir,
              options.fs === undefined ? undefined : fileSystemSessionMcpFiles(options.path, options.fs),
            ),
            await createSessionMcpRegistrationStore({
              path: options.path,
              stateDir,
              onNotice,
              ...(options.fs === undefined ? {} : { files: registrationFiles(options.path, options.fs, onNotice) }),
            }),
          );
          return { ...routes, close: () => (closing ??= release()) };
        } catch (error) {
          await release();
          throw error;
        }
      }
      const scope = Scope.makeUnsafe();
      const release = async () => {
        const exit = await invocation.runExit(Scope.close(scope, Exit.void));
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      };
      const close = () => (closing ??= release());
      const start = Effect.gen(function* () {
        const stateDir =
          options.stateDir ??
          (yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () => createTemporaryState(temporaryStateHost()),
              catch: (cause) => new SessionMcpServerError({ cause }),
            }),
            (directory) => Effect.promise(() => removeTemporaryState(temporaryStateHost(), directory)),
          ));
        const activityStore = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createSessionMcpActivityStore(stateDir, options.activityDb, activityHost),
            catch: (cause) => new SessionMcpServerError({ cause }),
          }),
          (store) => Effect.promise(() => store.close()),
        );
        const conversationStore = yield* Effect.tryPromise({
          try: () =>
            createSessionMcpConversationStore(
              options.path,
              stateDir,
              options.fs === undefined ? undefined : fileSystemSessionMcpFiles(options.path, options.fs),
            ),
          catch: (cause) => new SessionMcpServerError({ cause }),
        });
        const registrationStore = yield* Effect.tryPromise({
          try: () =>
            createSessionMcpRegistrationStore({
              path: options.path,
              stateDir,
              onNotice,
              ...(options.fs === undefined ? {} : { files: registrationFiles(options.path, options.fs, onNotice) }),
            }),
          catch: (cause) => new SessionMcpServerError({ cause }),
        });
        const routes = yield* Effect.acquireRelease(
          Effect.try({
            try: () => openRoutes({ ...activityStore, close: async () => {} }, conversationStore, registrationStore),
            catch: (cause) => new SessionMcpServerError({ cause }),
          }),
          (routes) => Effect.promise(() => routes.close()),
        );
        return { ...routes, close };
      });
      try {
        const exit = await invocation.runExit(start.pipe(Scope.provide(scope)));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          throw error instanceof SessionMcpServerError ? error.cause : error;
        }
        return exit.value;
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}
