import {
  PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT,
  PO_CHILD_SESSION_LABELS_CONTRACT,
} from '@agimon-ai/po-core/childSession';
import { PoHeadlessHost, type PoHeadlessHook, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { PO_EDIT_PRESENCE_CONTRACT, type PoEditPresence } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { FileTagCrypto, ResolveInputPathOptions } from '@agimon-ai/po-hashline/files';
import { Context, Effect, Option, Path } from 'effect';

import { PO_FILE_EDIT_CHANGES_CONTRACT } from '../../../../../schemas/fileEditChanges';
import { createSessionPresence, type SessionPresence } from '../../../../../services/editPresence';
import { createFileEditSession, type FileEditSession } from '../../../../../services/fileEditSession';
import { createFileEditStorage } from '../../../../../services/fileEditStorage';
import { createWorkspaceFileProvider } from '../../../../../services/workspaceFileResource';
import type { PresenceFiles } from '../../../../../types/presenceFiles';

export interface FileEditServerScope extends FileEditSession {
  readonly presence?: SessionPresence;
}

export interface FileEditServerRuntimeId {
  readonly _poFileEditServerRuntime: true;
}

/** The session's file-edit runtime, private to this package's routed files. */
export const FileEditServerRuntime = Context.Service<FileEditServerRuntimeId, FileEditServerScope>(
  '@agimon-ai/po-file-edit/session-runtime',
);

interface PresenceDependencies {
  readonly path: Path.Path;
  readonly hostCrypto: FileTagCrypto;
  readonly hostRuntime?: ResolveInputPathOptions;
  readonly invocation?: PoInvocation['Service'];
  readonly agent: Pick<PoHeadlessHostService, 'context'> | undefined;
  readonly host: Pick<PoServerHostService, 'context'>;
  readonly scope: Pick<PoServerScopeService, 'resolve'>;
}

function createPresence(
  { agent, host, scope, path, hostCrypto, hostRuntime, invocation }: PresenceDependencies,
  presence: PoEditPresence,
  files: PresenceFiles,
) {
  if (!agent) return undefined;
  const execution = agent.context;
  return createSessionPresence({
    path,
    hostCrypto,
    hostRuntime,
    invocation,
    presence,
    sessionId: execution.sessionId,
    cwd: execution.cwd,
    files,
    audit: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
    workflowStep: execution.sessionContext?.provenance === WORKFLOW_STEP_SESSION_PROVENANCE,
    isLive: () => host.context.sessionService?.isLive(execution.sessionId) ?? true,
    // Read per label: child session labels are optional and may rebind while the session runs.
    labelFor: (runId) => scope.resolve(PO_CHILD_SESSION_LABELS_CONTRACT)?.labelFor(runId),
    onError: (error) =>
      host.context.onNotice(`Edit presence failed: ${error instanceof Error ? error.message : String(error)}`),
  });
}

/**
 * Builds the session's file-edit runtime: edit tracking, the review API, and edit presence while a
 * hub presence ledger is bound. Presence follows the ledger as it appears, is replaced, and leaves.
 */
export const createFileEditServerRuntime = (fs: FileSystem | undefined) =>
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const invocation = yield* PoInvocation;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // A session served without an agent still mounts the review API, so the headless host is optional and
    // cannot be injected (an inject waits for it). This is the package's owner view, so anything registered
    // through it carries this package's identity.
    const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
    const fileSystem = fs ?? (yield* PO_FS_CONTRACT);
    if (fileSystem === undefined) throw new Error('File-edit session requires the po/fs file system.');
    const path = yield* Path.Path;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const hostRuntime = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_RUNTIME_CONTRACT));
    const shell =
      Option.getOrUndefined(yield* Effect.serviceOption(PO_SHELL_CONTRACT)) ?? scope.resolve(PO_SHELL_CONTRACT);
    const guardedFiles =
      Option.getOrUndefined(yield* Effect.serviceOption(PO_GUARDED_FILES_CONTRACT)) ??
      scope.resolve(PO_GUARDED_FILES_CONTRACT) ??
      hostRuntime?.guardedFiles;
    const storage = createFileEditStorage(path, fileSystem, scope, { shell, guardedFiles });
    const audit = () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT);
    const runtime = createFileEditSession({ agent, host, invocation, audit }, fileSystem, storage);
    const workspaceId = host.context.workspaceId;
    const workspaceRoot = host.context.workspaceRoot ?? agent?.context.cwd ?? host.context.cwd;
    const stopWorkspaceProvider =
      workspaceId && workspaceRoot
        ? scope.follow(PO_AUDIT_RESOURCE_CONTRACT, (registry) =>
            registry.register(
              createWorkspaceFileProvider({
                path,
                workspaceId,
                rootPath: workspaceRoot,
                files: storage.presenceFiles(),
              }),
            ),
          )
        : () => undefined;
    let presence: SessionPresence | undefined;
    let closed = false;
    const stopPresence = scope.follow(PO_EDIT_PRESENCE_CONTRACT, (ledger) => {
      if (closed) return;
      const bound = createPresence(
        { agent, host, scope, path, hostCrypto, hostRuntime, invocation },
        ledger,
        storage.presenceFiles(),
      );
      if (!bound) return;
      presence = bound;
      const stopHooks = scope.follow(PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT, (registry) => {
        const registration = registry.register(bound.childHooks);
        return () => registration.dispose();
      });
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        stopHooks();
        if (presence === bound) presence = undefined;
        bound.dispose();
      };
    });
    const changes = runtime.changes;
    if (changes !== undefined) {
      // Derived from the runtime and present only with an agent, so it is bound here rather than as a root service.
      const withdraw = yield* Effect.promise(() => scope.provide(PO_FILE_EDIT_CHANGES_CONTRACT, changes));
      yield* Effect.addFinalizer(() => Effect.promise(withdraw));
    }
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        closed = true;
        return runCleanups(
          [() => stopWorkspaceProvider(), () => stopPresence(), () => runtime.onDispose()],
          'File-edit root cleanup failed.',
        );
      }),
    );
    const value: FileEditServerScope = {
      ...runtime,
      get presence() {
        return presence;
      },
    };
    return value;
  });

/** The runtime's hook for `event`; only built when the session has an agent, which creates both hooks. */
export function trackingHook<E extends 'tool_execution_start' | 'tool_execution_end'>(
  runtime: FileEditServerScope,
  event: E,
): PoHeadlessHook<E> {
  const hook = runtime.hooks?.find((candidate): candidate is PoHeadlessHook<E> => candidate.event === event);
  if (hook === undefined) throw new Error(`File-edit session has no ${event} hook without an agent.`);
  return hook;
}
