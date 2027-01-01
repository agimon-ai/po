import {
  PO_APPROVAL_PROGRESS_CONTRACT,
  PO_APPROVAL_WAIT_CONTRACT,
  PO_DELEGATION_AUTHORITY_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_CONTRACT, PO_DB_STATUS_CONTRACT, usePoDb } from '@agimon-ai/po-db';
import { Cause, Deferred, Effect, Exit, Logger, Path, Queue } from 'effect';
import { Digest } from 'effect/crypto';

import { createApprovalRoot } from '../../../services/approvalRoot';
import { APPROVAL_ROOT_CONTRACT, type ApprovalRoot } from '../../../services/approvalRoot/type';
import { removeApprovalSession, createApprovalStore } from '../../../services/approvalStore';
import type { ApprovalStore } from '../../../services/approvalStore/type';
import { createApprovalProgress } from './progress';
import { createApprovalWaits } from './waits';

const SAFE_SESSION_ID = /^[a-zA-Z0-9_-]+$/u;
const MAX_PINNED_ARTIFACT_BYTES = 2 * 1024 * 1024;

export async function readSessionArtifactBytes(
  path: Pick<Path.Path, 'resolve' | 'isAbsolute' | 'basename' | 'sep'>,
  fs: FileSystem,
  agentDirectory: string,
  sessionId: string,
  relativePath: string,
  sessions?: readonly { sessionId: string; environment?: Readonly<Record<string, string | undefined>> }[],
): Promise<Uint8Array | undefined> {
  if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
  if (
    !relativePath ||
    relativePath.includes('\0') ||
    /^(?:[a-zA-Z]:|[/\\])/u.test(relativePath) ||
    path.isAbsolute(relativePath)
  )
    return undefined;
  const normalized = relativePath.replace(/\\/gu, '/');
  if (normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return undefined;
  // Only the matching live scope carries the host-admitted folder. Never retry a bad pin at the default.
  const session = sessions?.find((entry) => entry.sessionId === sessionId);
  if (sessions && !session) return undefined;
  const environment = session?.environment;
  const pinned = environment?.PO_SESSION_ARTIFACT_DIR;
  if (
    pinned !== undefined &&
    (pinned.includes('\0') ||
      !path.isAbsolute(pinned) ||
      path.resolve(pinned) !== pinned ||
      path.basename(pinned) !== sessionId)
  )
    return undefined;
  const artifactRoot =
    pinned ?? path.resolve(environment?.PI_CODING_AGENT_DIR ?? agentDirectory, 'po-artifacts', sessionId);
  const candidate = path.resolve(artifactRoot, normalized);
  if (candidate !== artifactRoot && !candidate.startsWith(`${artifactRoot}${path.sep}`)) return undefined;
  const canonicalRoot = await fs.canonicalPath(artifactRoot, BACKGROUND_CONTEXT);
  if (!canonicalRoot.ok) return undefined;
  const canonicalFile = await fs.canonicalPath(candidate, BACKGROUND_CONTEXT);
  if (!canonicalFile.ok) return undefined;
  // Only Windows treats backslashes as separators. On POSIX they can be literal filename bytes.
  const canonical = (value: string) => (path.sep === '\\' ? value.replaceAll('/', path.sep) : value);
  if (!canonical(canonicalFile.value).startsWith(`${canonical(canonicalRoot.value)}${path.sep}`)) return undefined;
  const reader = await fs.openBinaryReader(canonicalFile.value, {}, BACKGROUND_CONTEXT);
  if (!reader.ok) return undefined;
  try {
    const info = await reader.value.info(BACKGROUND_CONTEXT);
    if (!info.ok || info.value.size > MAX_PINNED_ARTIFACT_BYTES) return undefined;
    const data = await reader.value.read(0, info.value.size, BACKGROUND_CONTEXT);
    return data.ok ? data.value : undefined;
  } finally {
    await reader.value.close(BACKGROUND_CONTEXT);
  }
}

/**
 * The shared database backs the host approval queue, bound as

 * `APPROVAL_ROOT_CONTRACT`. Only a Node host with a home serves it; elsewhere, or without `po/db`, sessions find no
 * root and the gate refuses `human` calls as it always has. `po/db-status` is read, not injected, so a scope without it
 * never waits on it.
 */
export const createApprovalGlobalRoot = Effect.gen(function* () {
  const serverHost = yield* PO_SERVER_HOST_CONTRACT;
  if (serverHost.scope !== 'host') return undefined;
  const host = serverHost.context;
  if (host.homeDirectory === undefined) return undefined;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  // A platform service the host publishes before packages install; a host without it keeps no queue, and its
  // sessions must not wait for it.
  const fs = scope.resolve(PO_FS_CONTRACT);
  if (fs === undefined) return undefined;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const invocation = yield* PoInvocation;
  const loggers = new Set(yield* Logger.CurrentLoggers);
  loggers.delete(Logger.defaultLogger);
  const poHome = poHomeDirectory(host.homeDirectory, host.environment ?? {}, path);
  const approvalDir = path.join(poHome, 'approval');
  const agentDir = host.environment?.PI_CODING_AGENT_DIR ?? path.join(poHome, 'agent');
  // A host reload rebinds live sessions during scope.provide, before invocation admission opens.
  const attachments = yield* Queue.unbounded<Effect.Effect<void>>();
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(attachments), (drain) => Effect.forkChild(drain, { startImmediately: true })),
    ),
  );
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  let current: ApprovalRoot | undefined;
  const first = yield* Deferred.make<void>();
  const settle = () => void run(Deferred.succeed(first, undefined));
  const notice = (error: unknown) => {
    try {
      host.onNotice(`Approval: ${error instanceof Error ? error.message : String(error)}`);
    } catch (cause) {
      // The host may fence its notice sink before outstanding queue writes settle.
      void run(Effect.logError('Approval queue notice unavailable', error, cause));
    }
  };
  const build = (store: ApprovalStore) => {
    const delegationAuthority = scope.resolve(PO_DELEGATION_AUTHORITY_CONTRACT);
    return createApprovalRoot({
      invocation,
      enqueueAttach: (drain) => Queue.offerUnsafe(attachments, drain),
      store,
      sha256Hex: async (bytes) => {
        const result = await invocation.runExit(digest.digestHex(Digest.sha256, bytes));
        if (Exit.isFailure(result)) throw Cause.squash(result.cause);
        return result.value;
      },
      fs,
      fsContext: BACKGROUND_CONTEXT,
      snapshotDirectory: path.join(approvalDir, 'snapshots'),
      readSessionArtifact: (sessionId, relativePath) =>
        readSessionArtifactBytes(path, fs, agentDir, sessionId, relativePath, host.sessionService?.scopes?.()),
      ...(delegationAuthority === undefined ? {} : { delegationAuthority }),
      ...(host.sessionService === undefined ? {} : { sessions: host.sessionService }),
      ...(host.setSessionPendingApprovals === undefined
        ? {}
        : { setPendingCount: host.setSessionPendingApprovals.bind(host) }),
      onTelemetry: (event, fields) => {
        if (loggers.size === 0) return;
        const attributes: Record<string, string | number | boolean> = { 'service.name': 'po-approval' };
        for (const key of [
          'kind',
          'operationKind',
          'requirement',
          'decision',
          'channel',
          'actorKind',
          'waitMs',
          'hasContentDigest',
        ]) {
          const value = fields[key];
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
            attributes[key] = value;
        }
        void invocation.runExit(
          Effect.logDebug(event).pipe(
            Effect.annotateLogs(attributes),
            Effect.provideService(Logger.CurrentLoggers, loggers),
          ),
        );
      },
      onError: notice,
    });
  };
  // The live generation's teardown, awaited on close so it runs before the lifetime fibers are interrupted.
  let active: Deferred.Deferred<void> | undefined;
  let removeWaits: ((id: string) => void) | undefined;
  const stop = usePoDb(scope, {
    onSessionRemoved: (id, tx) => {
      removeWaits?.(id);
      return removeApprovalSession(id, tx);
    },

    onBind: async (namespace) => {
      const store = await createApprovalStore({ database: namespace });
      let created: ApprovalRoot | undefined;
      let release: (() => Promise<void> | void) | undefined;
      let releaseProgress: (() => Promise<void> | void) | undefined;
      let releaseWaits: () => Promise<void> | void;
      try {
        const waits = await createApprovalWaits(store, notice);
        created = build(waits.store);
        removeWaits = waits.remove;
        release = await scope.provide(APPROVAL_ROOT_CONTRACT, created);
        releaseProgress = await scope.provide(PO_APPROVAL_PROGRESS_CONTRACT, createApprovalProgress(created));
        const queue = created;
        releaseWaits = await scope.provide(PO_APPROVAL_WAIT_CONTRACT, {
          read: (id) => (current === queue ? waits.read(id) : undefined),
        });
      } catch (error) {
        await releaseProgress?.();
        await release?.();
        created?.dispose();
        await store.close();
        throw error;
      }
      const live = created;
      current = live;
      settle();
      const closed = Deferred.makeUnsafe<void>();
      active = closed;
      // The binding is withdrawn first, so no session reaches a queue that is closing.
      return async () => {
        if (current === live) current = undefined;
        try {
          try {
            try {
              try {
                await releaseWaits();
              } finally {
                await releaseProgress?.();
              }
            } finally {
              await release();
            }
          } finally {
            await live.quiesce();
          }
        } finally {
          try {
            live.dispose();
          } finally {
            try {
              await store.close();
            } finally {
              Deferred.doneUnsafe(closed, Exit.void);
              if (active === closed) active = undefined;
            }
          }
        }
      };
    },
    onUnavailable: (message, error) => {
      notice(`the approval queue is unavailable: ${message}${error instanceof Error ? `: ${error.message}` : ''}`);
      settle();
    },
  });
  // Provider readiness is not a namespace grant. Keep following for a later admitted binding,
  // but never block installation or publish a queue without one.
  if (scope.resolve(PO_DB_SCOPED_CONTRACT) === undefined) {
    if (scope.resolve(PO_DB_STATUS_CONTRACT)?.status === 'ready')
      notice('the approval queue is unavailable: no scoped database grant');
    settle();
  }
  // The root owns its queue. It closes with this plugin generation, not with the shared Effect runtime, which stays
  // alive while a session still runs the old build: a rebuilt host must never open a second queue beside it.

  let retiring: Promise<void> | undefined;
  const retire = (): Promise<void> =>
    (retiring ??= run(
      Effect.gen(function* () {
        stop();
        const currentActive = active;
        if (currentActive) yield* Deferred.await(currentActive);
      }),
    ));
  scope.own(retire);
  yield* Effect.addFinalizer(() => Effect.promise(retire));
  yield* Deferred.await(first);
  // Methods survive late database bindings, but must never reach a different plugin generation.
  return () => (retiring === undefined ? current : undefined);
});
