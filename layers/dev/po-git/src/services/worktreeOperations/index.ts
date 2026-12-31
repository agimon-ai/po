import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoSessionDeliveryService } from '@agimon-ai/po-session';
import { ConeFolder, profilePath, SparsePolicy, SparoError, type GitEngineService } from '@agimon-ai/po-sparo';
import { Cause, Effect, Schema } from 'effect';

import { PoGitExpectedError, HubUnavailableError } from '../../dataTypes/gitErrors';
import { WORKTREE_RECORD_VERSION } from '../../types/worktreeRegistry';
import type { WorktreeRecord, WorktreeWorkflow } from '../../types/worktreeRegistry';
import { revision, trackBranch } from '../gitCli';
import { workspaceChanges, workspaceHistory } from '../gitCli/evidence';
import { joined, runGitProgram } from '../gitEffect';
import { createGitFs, requireGitHost } from '../gitHostCapabilities';
import { registryFile, worktreesRoot } from '../paths';
import { repositoryId, repositoryLabel, shortId } from '../repositoryIdentity';
import { createWorktreeRift } from '../riftCli';
import { createWorktreeConfigReader, validSparseProfile } from '../worktreeConfig';
import type { WorktreeConfig } from '../worktreeConfig/type';
import { MAX_WORKTREE_MESSAGE_BYTES, type WorktreeMessageInbox, type WorktreeMessageParty } from '../worktreeEvents';
import { planPrune, reconcile, refuseClose, refuseSpawn, validRefName, worktreeDirectory } from '../worktreeNaming';
import { createWorktreeRegistry } from '../worktreeRegistry';
import type {
  SpawnOptions,
  WorktreeClosePins,
  WorktreeClosePreview,
  WorktreeContext,
  WorktreeOperations,
  WorktreeOperationsDeps,
} from './shared';
import { pruneIds } from './shared';

export {
  pruneIds,
  type SpawnOptions,
  type SpawnWorktreeRequest,
  type WorktreeClosePins,
  type WorktreeClosePreview,
  type WorktreeContext,
  type WorktreeOperations,
  type WorktreeOperationsDeps,
} from './shared';

const GIT_WORKTREE_DELEGATION_KIND = 'git.worktree.delegation';
const GIT_WORKTREE_MESSAGE_KIND = 'git.worktree.message';
const GIT_WORKTREE_REPORT_KIND = 'git.worktree.report';

const staleApproval = (): PoGitExpectedError =>
  new PoGitExpectedError({
    code: 'approval_stale',
    detail: 'The worktree changed after the person approved this action. Nothing ran.',
    retryable: false,
    recovery: 'Call the action again so the person approves the current state.',
  });

export function createWorktreeOperations(deps: WorktreeOperationsDeps): WorktreeOperations {
  const { git } = deps;
  const capabilities = () => requireGitHost(deps.host);
  const readConfig =
    deps.worktreeConfig ??
    createWorktreeConfigReader({ readTextFile: (file) => createGitFs(capabilities().fs).readTextFile(file) });
  const rift = deps.rift ?? createWorktreeRift(deps.environment, deps.invocation, deps.signal, deps.host);
  const sessionService = deps.sessionService;
  const now = deps.now ?? (() => new Date());
  const requireSessionService = (): PoHubSessionService => {
    if (sessionService === undefined)
      throw new HubUnavailableError({
        message: 'The cockpit session service is unavailable. Start the cockpit and try again.',
      });
    return sessionService;
  };
  const requireMessageInbox = (): WorktreeMessageInbox => {
    if (deps.messageInbox === undefined)
      throw new HubUnavailableError({
        message: 'The Git message service is unavailable. Start the cockpit and try again.',
      });
    return deps.messageInbox;
  };
  const readSessionDelivery = (): PoSessionDeliveryService | undefined => deps.sessionDelivery?.();
  const requireSessionDelivery = (): PoSessionDeliveryService => {
    const delivery = readSessionDelivery();
    if (delivery === undefined)
      throw new HubUnavailableError({
        message: 'The Session delivery service is unavailable. Start the cockpit and try again.',
      });
    return delivery;
  };
  const probe = {
    alive: (record: WorktreeRecord) => requireSessionService().isLive(record.sessionId),
    exists: (path: string) =>
      createGitFs(capabilities().fs)
        .access(path)
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
            throw error;
          },
        ),
  };
  /** What git lists as worktrees, plus Rift workspaces, which git cannot see. */
  const listedPaths = async (root: string, records: readonly WorktreeRecord[]): Promise<string[]> => {
    const rifts = records.filter((record) => record.backend === 'rift');
    const present = await runGitProgram(
      Effect.forEach(
        rifts,
        (record) =>
          Effect.tryPromise({ try: () => probe.exists(record.path), catch: (cause) => new Cause.UnknownError(cause) }),
        { concurrency: 8 },
      ),
      deps.invocation,
      deps.signal,
    );
    return [...(await git.listWorktreePaths(root)), ...rifts.filter((_, index) => present[index]).map((r) => r.path)];
  };
  const removeCheckout = (root: string, record: Pick<WorktreeRecord, 'path' | 'backend'>, force: boolean) =>
    record.backend === 'rift'
      ? rift.remove(record.path)
      : git.removeWorktree({ repositoryRoot: root, path: record.path, force });

  /**
   * Everything an action needs about the repository it is acting on.
   *
   * Resolved per call rather than cached: a session's cwd is stable, but the
   * worktree registry is shared and another process may have written it since
   * the last call.
   */
  const resolve = async (context: WorktreeContext) => {
    const root = await git.repositoryRoot(context.cwd);
    if (root === undefined) {
      throw new PoGitExpectedError({
        code: 'not_a_repository',
        detail: `${context.cwd} is not inside a git repository.`,
        retryable: false,
        recovery: 'Run this from a repository checkout.',
      });
    }
    const host = capabilities();
    const store = createWorktreeRegistry(await registryFile(root, deps.homeDir, deps.environment, host), {
      invocation: deps.invocation,
      host,
    });
    return { root, store, records: await store.list() };
  };

  const require = (records: readonly WorktreeRecord[], id: string): WorktreeRecord => {
    const record = records.find((entry) => entry.id === id);
    if (record === undefined) {
      throw new PoGitExpectedError({
        code: 'worktree_not_found',
        detail: `No worktree with id ${id}.`,
        retryable: false,
        recovery: 'Call list to see the current ids.',
      });
    }
    return record;
  };

  /**
   * Refuses to destroy or merge a worktree another live session is using.
   *
   * `parentSessionId` records who asked for the worktree. Two sessions in one
   * checkout share this registry, so without the check either could close the
   * other's work in progress by id.
   *
   * Once that session is gone there is no owner left to protect, and refusing
   * would strand the worktree: nothing else could ever close it.
   */
  const requireOwner = (context: WorktreeContext, record: WorktreeRecord, action: string): void => {
    if (record.parentSessionId === context.sessionId) return;
    if (record.parentSessionId === undefined || !requireSessionService().isLive(record.parentSessionId)) return;
    throw new PoGitExpectedError({
      code: 'worktree_not_owned',
      detail: `Worktree ${record.id} belongs to another session.`,
      retryable: false,
      recovery: `Ask the session that created it to ${action} it, or close that session first.`,
    });
  };

  const peerFor = (
    context: WorktreeContext,
    record: WorktreeRecord,
  ): { sessionId: string; party: WorktreeMessageParty } => {
    if (record.parentSessionId === undefined)
      throw new PoGitExpectedError({
        code: 'worktree_peer_unavailable',
        detail: `Worktree ${record.id} was opened on its own and has no parent session to message.`,
        retryable: false,
        recovery: 'Message a worktree this session created.',
      });
    if (context.sessionId === record.parentSessionId) return { sessionId: record.sessionId, party: 'parent' };
    if (context.sessionId === record.sessionId) return { sessionId: record.parentSessionId, party: 'child' };
    throw new PoGitExpectedError({
      code: 'worktree_not_owned',
      detail: `Worktree ${record.id} belongs to another session.`,
      retryable: false,
      recovery: 'Use a worktree owned by this session.',
    });
  };

  const requirePeerLive = (peerSessionId: string): void => {
    if (!requireSessionService().isLive(peerSessionId)) {
      throw new PoGitExpectedError({
        code: 'worktree_peer_unavailable',
        detail: 'The other worktree session is no longer live.',
        retryable: false,
        recovery: 'Start a new worktree session before sending a message.',
      });
    }
  };

  const operation = (options?: SpawnOptions) => ({
    environment: deps.environment ?? {},
    signal: AbortSignal.any([...(deps.signal ? [deps.signal] : []), ...(options?.signal ? [options.signal] : [])]),
  });
  const engine = (): GitEngineService => {
    const service = deps.gitEngine?.();
    if (!service)
      throw new PoGitExpectedError({
        code: 'invalid_request',
        detail: 'Sparse checkout requires po/git-engine.',
        retryable: false,
        recovery: 'Enable the Git engine workspace service.',
      });
    return service;
  };
  const fingerprint = async (
    root: string,
    config: WorktreeConfig,
    ref: string,
    options?: SpawnOptions,
  ): Promise<string> => {
    const policy = config.sparse!;
    const request = operation(options);
    const blobs = await runGitProgram(
      Effect.gen(function* () {
        const names = yield* Effect.tryPromise({
          try: () => engine().profiles(root, policy, request, ref),
          catch: (cause) => new Cause.UnknownError(cause),
        });
        return yield* Effect.forEach(
          names.filter((name) => name !== 'full'),
          Effect.fnUntraced(function* (name: string) {
            const file = profilePath(name, policy);
            const sha = yield* joined((signal) =>
              revision(root, ref + ':' + file, { env: request.environment, signal, host: capabilities() }),
            );
            return [file, sha];
          }),
          { concurrency: 4 },
        );
      }),
      deps.invocation,
      request.signal,
    );
    return sha256(JSON.stringify([policy, blobs]));
  };
  const sparseMutation = async (
    context: WorktreeContext,
    id: string,
    folders: readonly string[] | undefined,
    options?: SpawnOptions,
  ) => {
    const { store, records } = await resolve(context);
    const record = require(records, id);
    if (context.sessionId !== record.sessionId) {
      requireOwner(context, record, folders ? 'expand' : 'reapply');
      // An orphaned parent leaves requireOwner nothing to protect, but the child may still be live and working.
      if (record.parentSessionId !== context.sessionId && requireSessionService().isLive(record.sessionId))
        throw new PoGitExpectedError({
          code: 'worktree_not_owned',
          detail: `Worktree ${record.id} is in use by another live session.`,
          retryable: false,
          recovery: 'Ask that session to change its own sparse checkout.',
        });
    }
    if (!record.sparseProfile)
      throw new PoGitExpectedError({
        code: 'invalid_request',
        detail: 'This worktree has no sparse profile.',
        retryable: false,
        recovery: 'Choose a sparse worktree.',
      });
    const config = await readConfig(record.repositoryRoot);
    if (!config.sparse)
      throw new PoGitExpectedError({
        code: 'invalid_request',
        detail: 'Sparse policy is not configured.',
        retryable: false,
        recovery: 'Restore the worktree sparse configuration.',
      });
    const result = folders
      ? await engine().expand(record.path, folders, config.sparse, operation(options))
      : await engine().reapply(record.path, config.sparse, operation(options));
    const updated = {
      ...record,
      extraFolders: [...new Set([...(record.extraFolders ?? []), ...(folders ?? [])])].sort(),
      sparseFingerprint: await fingerprint(record.path, config, 'HEAD', options),
    };
    await store.replace(records.map((entry) => (entry.id === id ? updated : entry)));
    return { ...updated, coneFolders: result.coneFolders };
  };

  const inspect = async (
    context: WorktreeContext,
    record: WorktreeRecord,
    force: boolean,
  ): Promise<WorktreeClosePreview> => {
    requireOwner(context, record, 'close');
    const present = await probe.exists(record.path);
    // Force already discards uncommitted work, so an unreadable status does not block it.
    const dirtyFiles = present
      ? await git.dirtyFiles(record.path).catch((error: unknown) => {
          if (force && error instanceof PoGitExpectedError && error.code === 'git_status_failed') return undefined;
          throw error;
        })
      : [];
    const refusal = refuseClose({ record, dirtyFiles: dirtyFiles ?? [], force });
    if (refusal !== undefined) {
      throw new PoGitExpectedError({
        code: 'worktree_dirty',
        detail: refusal,
        retryable: false,
        recovery: 'Commit the work, or pass force: true.',
      });
    }
    const head = present
      ? await revision(record.path, 'HEAD', {
          env: deps.environment ?? {},
          signal: operation().signal,
          host: capabilities(),
        }).catch((error: unknown) => {
          deps.telemetry?.failed('worktree_read_head', error);
          return 'unknown';
        })
      : 'absent';
    // requireOwner passed, so a parent other than the caller is gone; the child may still be live.
    const stopsUnownedSession =
      record.parentSessionId !== context.sessionId &&
      record.sessionId !== context.sessionId &&
      requireSessionService().isLive(record.sessionId);
    return {
      record,
      dirtyFiles,
      stopsUnownedSession,
      pins: {
        expectedDirtyDigest: dirtyFiles === undefined ? 'unknown' : sha256(JSON.stringify([...dirtyFiles].sort())),
        expectedHeadSha: head,
        expectedSessionId: stopsUnownedSession ? record.sessionId : 'none',
      },
    };
  };

  const planFor = async (context: WorktreeContext) => {
    const { root, store, records } = await resolve(context);
    const reconciled = await reconcile(records, probe, deps.invocation, deps.signal);
    const gitPaths = await listedPaths(root, reconciled.records);
    const dirtyByPath = new Map<string, readonly string[]>();
    const unknownPaths = new Set<string>();
    const statuses = await runGitProgram(
      Effect.forEach(
        reconciled.records.filter((record) => record.status === 'orphaned'),
        Effect.fnUntraced(function* (record: WorktreeRecord) {
          if (
            !(yield* Effect.tryPromise({
              try: () => probe.exists(record.path),
              catch: (cause) => new Cause.UnknownError(cause),
            }))
          )
            return undefined;
          // Unknown status never authorizes deletion.
          const files = yield* Effect.tryPromise({
            try: () => git.dirtyFiles(record.path),
            catch: (cause) => new Cause.UnknownError(cause),
          }).pipe(Effect.orElseSucceed(() => undefined));
          return { path: record.path, files };
        }),
        { concurrency: 4 },
      ),
      deps.invocation,
      deps.signal,
    );
    for (const status of statuses) {
      if (!status) continue;
      if (status.files) dirtyByPath.set(status.path, status.files);
      else unknownPaths.add(status.path);
    }
    const plan = planPrune({
      records: reconciled.records,
      gitPaths,
      worktreesRoot: worktreesRoot(deps.homeDir, deps.environment, capabilities().path),
      dirtyByPath,
      unknownPaths,
    });
    return { root, store, reconciled, plan };
  };
  const operations: WorktreeOperations = {
    async profiles(context, baseRef, options) {
      if (baseRef !== undefined && !validRefName(baseRef))
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The profile base ref is invalid.',
          retryable: false,
          recovery: 'Use a valid Git ref.',
        });
      const { root } = await resolve(context);
      const config = await readConfig(root);
      if (!config.sparse) return {};
      const ref = baseRef ?? (await git.remoteBaseRef(root)) ?? 'HEAD';
      return {
        sparseProfiles: await engine().profiles(root, config.sparse, operation(options), ref),
        ...(config.defaults?.sparseProfile ? { defaultSparseProfile: config.defaults.sparseProfile } : {}),
      };
    },
    expand: (context, id, folders, options) => sparseMutation(context, id, folders, options),
    reapply: (context, id, options) => sparseMutation(context, id, undefined, options),
    async spawn(context, request, options) {
      const parentSessionId = context.sessionId;
      const parented = parentSessionId === undefined ? {} : { parentSessionId };
      const { root, store, records } = await resolve(context);
      const reservations = request.reservationId === undefined ? undefined : requireSessionService().reservations;
      if (request.reservationId !== undefined && (!reservations || request.task !== undefined))
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'Reserved worktree sessions require host setup and cannot start a task.',
          retryable: false,
          recovery: 'Create the session from its pending setup card.',
        });
      const reserved =
        request.reservationId === undefined ? undefined : reservations!.read(request.reservationId, parentSessionId!);
      const existing =
        reserved === undefined ? undefined : records.find((record) => record.sessionId === reserved.sessionId);
      if (existing) {
        const expectedPath = worktreeDirectory({
          worktreesRoot: worktreesRoot(deps.homeDir, deps.environment, capabilities().path),
          repositoryLabel: repositoryLabel(root, capabilities().path),
          repositoryId: await repositoryId(root, capabilities()),
          branch: request.branch,
          shortId: shortId(reserved!.sessionId),
        });
        if (
          existing.parentSessionId !== parentSessionId ||
          existing.repositoryRoot !== root ||
          existing.branch !== request.branch ||
          existing.path !== expectedPath ||
          existing.path !== reserved?.cwd ||
          (request.baseRef !== undefined && existing.baseRef !== request.baseRef) ||
          !(await probe.exists(existing.path)) ||
          !(await listedPaths(root, records)).includes(existing.path) ||
          (await git.repositoryRoot(existing.path)) !== existing.path ||
          (await git.currentBranch(existing.path)) !== request.branch
        )
          throw new PoGitExpectedError({
            code: 'invalid_request',
            detail: 'The reserved checkout no longer matches this setup.',
            retryable: false,
            recovery: 'Inspect the existing branch and checkout; they will not be replaced.',
          });
        if (!requireSessionService().isLive(existing.sessionId)) {
          const session = await requireSessionService().create({
            cwd: existing.path,
            name: request.name ?? request.branch,
            parentSessionId,
            sessionProvenance: 'worktree',
            reservationId: request.reservationId,
            ...(options?.signal === undefined ? {} : { signal: options.signal }),
          });
          if (session.sessionId !== existing.sessionId)
            throw new Error('The host did not use the reserved session identity.');
        }
        await reservations!.complete(request.reservationId!, parentSessionId!);
        return existing;
      }
      const refusal = refuseSpawn({ branch: request.branch, existing: records });
      if (refusal !== undefined) {
        throw new PoGitExpectedError({
          code: 'worktree_exists',
          detail: refusal,
          retryable: false,
          recovery: 'Pick another branch name, or close it.',
        });
      }
      const taskDelivery = request.task === undefined ? undefined : requireSessionDelivery();
      // Read before any Git state exists, so a broken file refuses the spawn instead of half-running it.
      const config = await readConfig(root);
      const setup = options?.workflow ? undefined : config.setup;
      const sparseProfile = config.sparse ? (config.defaults?.sparseProfile ?? request.sparseProfile) : undefined;
      if (
        request.sparseProfile !== undefined &&
        (!config.sparse ||
          (config.defaults?.sparseProfile !== undefined && request.sparseProfile !== config.defaults.sparseProfile))
      )
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The sparse profile does not match the workspace configuration.',
          retryable: false,
          recovery: 'Use the workspace sparse default.',
        });
      let setupCommand = setup;
      if (setup !== undefined && sparseProfile !== undefined) {
        const cli = deps.sparoCliPath?.();
        if (!cli || !capabilities().path.isAbsolute(cli) || cli.includes('\0'))
          throw new PoGitExpectedError({
            code: 'invalid_request',
            detail: 'The installed Sparo setup CLI is unavailable.',
            retryable: false,
            recovery: 'Repair the plugin installation before creating this checkout.',
          });
        const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
        // Snapshot and validate the policy before any checkout or child exists.
        const policy = JSON.stringify(
          Schema.decodeUnknownSync(SparsePolicy, { onExcessProperty: 'error' })(config.sparse),
        );
        setupCommand = `${quote(cli)} --policy-json ${quote(policy)} install . && ${setup}`;
      }
      const useRift = sparseProfile === undefined && (await rift.enabled(root));
      const existingBranch = request.checkout === 'existing';
      const id = shortId(reserved?.sessionId ?? crypto.randomUUID());
      let path = worktreeDirectory({
        worktreesRoot: worktreesRoot(deps.homeDir, deps.environment, capabilities().path),
        repositoryLabel: repositoryLabel(root, capabilities().path),
        repositoryId: await repositoryId(root, capabilities()),
        branch: request.branch,
        shortId: id,
      });
      if (request.reservationId !== undefined) {
        path = (await reservations!.prepare(request.reservationId, parentSessionId!, path)).cwd;
      }
      const recovering = reserved?.cwd !== undefined && (await probe.exists(path));
      if (
        recovering &&
        (!(useRift ? (await git.repositoryRoot(path)) === path : (await git.listWorktreePaths(root)).includes(path)) ||
          (await git.currentBranch(path)) !== request.branch)
      )
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The reserved checkout no longer matches this setup.',
          retryable: false,
          recovery: 'Inspect the existing directory; it will not be replaced.',
        });
      if (!recovering) {
        if (existingBranch) {
          const branches = await git.listBranches(root);
          const local = branches.local.find((branch) => branch.name === request.branch);
          const available =
            request.remote === undefined
              ? local !== undefined && local.checkedOutAt === undefined
              : local === undefined &&
                branches.remote.some((branch) => branch.remote === request.remote && branch.name === request.branch);
          if (!available)
            throw new PoGitExpectedError({
              code: 'invalid_request',
              detail:
                local?.checkedOutAt === undefined
                  ? `The branch ${request.branch} is not available to check out.`
                  : `The branch ${request.branch} is already checked out at ${local.checkedOutAt}.`,
              retryable: false,
              recovery: 'Pick another branch, or create a new one.',
            });
        } else {
          // ponytail: the branch list caps at 2,000 refs; use show-ref --verify if older duplicates need covering.
          if ((await git.listBranches(root)).local.some((branch) => branch.name === request.branch))
            throw new PoGitExpectedError({
              code: 'invalid_request',
              detail: `The branch ${request.branch} already exists.`,
              retryable: false,
              recovery:
                'Pick another branch name, or ask the person to open the existing branch from the New Session dialog.',
            });
        }
      }
      const baseRef = existingBranch
        ? request.remote === undefined
          ? request.branch
          : `${request.remote}/${request.branch}`
        : (request.baseRef ?? (await git.remoteBaseRef(root)));
      if (baseRef === undefined) {
        throw new PoGitExpectedError({
          code: 'git_failed',
          detail: 'No remote base branch is available for this repository.',
          retryable: false,
          recovery: 'Fetch a remote branch or pass an explicit baseRef.',
        });
      }
      // The worktree and the branch are made by one command, so they are undone
      // by one too. `worktree remove` leaves the branch behind, and a branch
      // nobody asked for is what a failed spawn used to leave on the floor.
      const cancelled = (): boolean => options?.signal?.aborted === true || deps.signal?.aborted === true;
      const rollback = async (): Promise<string> => {
        if (reserved) return ` The reserved checkout at ${path} was retained for recovery.`;
        try {
          await removeCheckout(root, { path, ...(useRift ? { backend: 'rift' as const } : {}) }, true);
        } catch (error) {
          deps.telemetry?.failed('worktree_rollback_checkout', error);
          return ` Cleanup failed. Inspect the checkout at ${path} before retrying.`;
        }
        // A Rift copy has its own `.git`, so its branch went with it.
        if (useRift) return '';
        // A branch that existed before this spawn is never deleted; only one it created is.
        if (existingBranch && request.remote === undefined) return '';
        try {
          const deleted = await git.deleteBranch({ repositoryRoot: root, branch: request.branch });
          return deleted ? '' : ` The branch ${request.branch} has work on it and was kept.`;
        } catch (error) {
          deps.telemetry?.failed('worktree_rollback_branch', error);
          return ` Could not confirm deletion of branch ${request.branch}. Inspect it before retrying.`;
        }
      };

      const workflowBaseCommit = options?.workflow
        ? await revision(root, baseRef, {
            env: deps.environment ?? {},
            signal: operation(options).signal,
            host: capabilities(),
          })
        : undefined;
      options?.onProgress?.(`creating branch ${request.branch}\u2026`);
      let coneFolders: string[] | undefined;
      let sparseFingerprint: string | undefined;
      if (!recovering) {
        if (sparseProfile !== undefined) {
          // Resolve before creating anything so malformed profiles cannot leave a branch behind.
          sparseFingerprint = await fingerprint(root, config, baseRef, options);
          try {
            const result = await engine().create(
              {
                repoRoot: root,
                path,
                branch: request.branch,
                base: baseRef,
                profile: sparseProfile,
                extraFolders: config.defaults?.extraFolders ?? [],
                install: false,
              },
              config.sparse!,
              operation(options),
            );
            coneFolders = result.coneFolders;
            if (existingBranch && request.remote !== undefined)
              await trackBranch(path, request.branch, baseRef, {
                env: deps.environment ?? {},
                signal: operation(options).signal,
                host: capabilities(),
              });
          } catch (error) {
            const kept = await rollback();
            if (kept && error instanceof Error) error.message += kept;
            throw error;
          }
        } else if (useRift)
          await rift.create({
            repositoryRoot: root,
            path,
            branch: request.branch,
            baseRef,
            existing: existingBranch,
            ...(request.remote === undefined ? {} : { remote: request.remote }),
          });
        else if (existingBranch)
          await git.addExistingWorktree({
            repositoryRoot: root,
            path,
            branch: request.branch,
            ...(request.remote === undefined ? {} : { remote: request.remote }),
          });
        else await git.addWorktree({ repositoryRoot: root, path, branch: request.branch, baseRef });
      }

      // Checked here rather than only inside the session call: this is the
      // point where a checkout exists that nothing has recorded yet, which is
      // exactly the state an interrupted spawn used to leave behind.
      if (cancelled()) {
        const kept = await rollback();
        throw new PoGitExpectedError({
          code: 'spawn_cancelled',
          detail: `Cancelled before the session started.${kept}`,
          retryable: false,
          recovery: reserved
            ? 'Retry setup with the same branch to recover the reserved checkout.'
            : 'The worktree was removed; run it again when you are ready.',
        });
      }

      // The worktree exists from here on, so every later failure has to leave
      // it removed or recorded. An unrecorded directory on disk is the one
      // outcome with no way back: nothing would ever list it again.
      options?.onProgress?.('starting session\u2026');
      let sessionId: string;
      try {
        const session = await requireSessionService().create({
          cwd: path,
          name: request.name ?? request.branch,
          ...parented,
          sessionProvenance: 'worktree',
          ...(options?.preset === undefined
            ? request.selection === undefined
              ? {}
              : { selection: request.selection }
            : { selection: { preset: options.preset } }),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
          ...(request.reservationId === undefined ? {} : { reservationId: request.reservationId }),
        });
        sessionId = session.sessionId;
        if (reserved && sessionId !== reserved.sessionId)
          throw new Error('The host did not use the reserved session identity.');
      } catch (error) {
        const kept = await rollback();
        if (cancelled()) {
          throw new PoGitExpectedError({
            code: 'spawn_cancelled',
            detail: `Cancelled while the session was starting.${kept}`,
            retryable: false,
            recovery: reserved
              ? 'Retry setup with the same branch to recover the reserved checkout.'
              : 'The worktree was removed; run it again when you are ready.',
          });
        }
        if (error instanceof HubUnavailableError) {
          throw new PoGitExpectedError({
            code: 'hub_unavailable',
            detail: `${error.message}${kept}`,
            retryable: true,
            recovery: 'Start the cockpit and try again.',
          });
        }
        throw error;
      }

      const record: WorktreeRecord = {
        version: WORKTREE_RECORD_VERSION,
        id,
        branch: request.branch,
        baseRef,
        path,
        repositoryRoot: root,
        sessionId,
        ...parented,
        status: 'running',
        setupStage: setup === undefined ? 'none' : 'unconfirmed',
        ...(sparseProfile === undefined
          ? {}
          : { sparseProfile, extraFolders: config.defaults?.extraFolders ?? [], sparseFingerprint }),
        ...(useRift ? { backend: 'rift' as const } : {}),
        createdAt: now().toISOString(),
        ...(options?.workflow
          ? {
              baseCommit: workflowBaseCommit,
              workflow: { ...options.workflow, state: 'spawned' as const },
            }
          : {}),
      };
      try {
        await store.replace([...records, record]);
      } catch (error) {
        // A live session with no record is the worst outcome available here:
        // it runs, and no id anything can name points at it. The session goes
        // back too, rather than being left for someone to find by hand.
        const closed = await requireSessionService()
          .close(sessionId)
          .then(
            () => true,
            () => false,
          );
        const kept = closed
          ? await rollback()
          : ` Could not confirm closure of session ${sessionId}. Inspect it before removing ${path}.`;
        throw new PoGitExpectedError({
          code: 'registry_write_failed',
          detail: `The worktree was created but the registry could not be written (${(error as Error).message}).${kept}`,
          retryable: closed && !kept,
          recovery: kept
            ? 'Resolve the retained workspace state before retrying.'
            : 'Check the registry file for permissions or free space, then try again.',
        });
      }
      // The child confirms runner.start without acquiring this registry lock.
      // Failed, cancelled, or ambiguous setup retains this registered checkout.
      if (setupCommand !== undefined) {
        try {
          const stage = await deps.startSetup?.(sessionId, setupCommand, operation(options).signal);
          record.setupStage = stage === 'started' || stage === 'failed' ? stage : 'unconfirmed';
        } catch (error) {
          deps.telemetry?.failed('worktree_start_setup', error);
          record.setupStage = operation(options).signal.aborted ? 'unconfirmed' : 'failed';
        }
        await store.replace([...records, record]);
        if (record.setupStage !== 'started')
          options?.onProgress?.(
            `worktree setup ${record.setupStage}; inspect worktree-setup before deciding whether to retry. Do not retry automatically.`,
          );
      }
      const setupStarted = record.setupStage === 'started';
      if (request.task !== undefined && taskDelivery !== undefined) {
        try {
          const receipt = await taskDelivery.deliver({
            recipientKey: sessionId,
            kind: GIT_WORKTREE_DELEGATION_KIND,
            prompt: setupStarted
              ? `${request.task}\n\nThe worktree setup (${setup}) is running as the runner "worktree-setup". Check it with po-runner before relying on installed dependencies or builds.`
              : setup === undefined
                ? request.task
                : `${request.task}\n\nThe worktree setup handoff is ${record.setupStage}. Inspect the runner "worktree-setup" before relying on dependencies or deciding whether to retry. Do not retry automatically.`,
            metadata: {
              worktreeId: record.id,
              fromRole: 'parent',
              text: request.task,
              sentAt: record.createdAt,
            },
          });
          const admission = await taskDelivery.waitForAdmission(receipt.deliveryId);
          if (admission !== 'admitted') {
            throw new PoGitExpectedError({
              code: 'task_delivery_failed',
              detail: `Worktree ${record.id} was created and task delivery ${receipt.deliveryId} was persisted, but admission ${admission === 'recovery_required' ? 'requires recovery' : 'was not confirmed before the timeout'}.`,
              retryable: true,
              recovery:
                admission === 'recovery_required'
                  ? `Call messages from worktree ${record.id} to recover the task in the recipient session. Do not resend it automatically.`
                  : `Check delivery ${receipt.deliveryId} in the sender outbox or call messages from worktree ${record.id} in the recipient session before deciding whether to resend.`,
            });
          }
        } catch (error) {
          if (error instanceof PoGitExpectedError) throw error;
          throw new PoGitExpectedError({
            code: 'task_delivery_failed',
            detail: `Worktree ${record.id} was created, but task delivery failed (${String(error)}).`,
            retryable: true,
            recovery: `Inspect worktree ${record.id} and the sender outbox before using send to deliver the task. Do not recreate the worktree.`,
          });
        }
      }
      if (request.reservationId !== undefined) await reservations!.complete(request.reservationId, parentSessionId!);
      return coneFolders === undefined ? record : { ...record, coneFolders };
    },

    async linkWorkflow(context, id, workflow) {
      const { store, records } = await resolve(context);
      const record = require(records, id);
      if (
        record.parentSessionId !== context.sessionId ||
        record.workflow?.attemptId !== workflow.attemptId ||
        record.workflow.fingerprint !== workflow.fingerprint
      )
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The workflow does not own this checkout.',
          retryable: false,
          recovery: 'Inspect the recorded workflow owner.',
        });
      if (
        (record.workflow.admissionId && record.workflow.admissionId !== workflow.admissionId) ||
        (record.workflow.runId && record.workflow.runId !== workflow.runId) ||
        (record.workflow.state === 'retained' && workflow.state !== 'retained')
      )
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The workflow admission or terminal identity changed.',
          retryable: false,
          recovery: 'Keep and inspect the recorded workflow.',
        });
      const updated = { ...record, workflow };
      await store.replace(records.map((entry) => (entry.id === id ? updated : entry)));
      return updated;
    },

    async close(context, id, force, expectedWorkflow, pins) {
      const { root, store, records } = await resolve(context);
      const record = require(records, id);
      requireOwner(context, record, 'close');
      if (
        expectedWorkflow &&
        (record.status !== 'running' ||
          record.workflow?.state !== 'admitted' ||
          record.sessionId !== expectedWorkflow.sessionId ||
          record.path !== expectedWorkflow.path ||
          (await revision(record.path, 'HEAD', {
            env: deps.environment ?? {},
            signal: operation().signal,
            host: capabilities(),
          })) !== expectedWorkflow.head ||
          record.parentSessionId !== context.sessionId ||
          ['attemptId', 'fingerprint', 'admissionId', 'runId'].some(
            (key) =>
              record.workflow?.[key as keyof WorktreeWorkflow] !== expectedWorkflow[key as keyof WorktreeWorkflow],
          ))
      )
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: 'The workflow checkout evidence changed.',
          retryable: false,
          recovery: 'Keep and inspect this checkout.',
        });
      const preview = await inspect(context, record, force);
      if (
        pins &&
        (Object.keys(preview.pins) as (keyof WorktreeClosePins)[]).some((key) => preview.pins[key] !== pins[key])
      )
        throw staleApproval();
      // The session is stopped before the directory goes. Removing a checkout
      // while a process still holds files open in it is how a half-removed
      // worktree and a stale git administrative entry are made.
      await requireSessionService().close(record.sessionId);
      await removeCheckout(root, record, force);
      await store.replace(records.filter((entry) => entry.id !== id));
      return record;
    },

    async inspectClose(context, id, force) {
      const { records } = await resolve(context);
      return inspect(context, require(records, id), force);
    },
    workspaceHistory: (cwd, signal) => workspaceHistory(cwd, signal, capabilities()),
    async workspaceStatus(cwd, signal) {
      const changes = await workspaceChanges(cwd, signal, capabilities());
      return { dirtyCount: changes.length, changes: changes.slice(0, 20).map((line) => line.slice(0, 160)) };
    },
    async list(context) {
      const { store, records } = await resolve(context);
      const outcome = await reconcile(records, probe, deps.invocation, deps.signal);
      if (!context.inspectionOnly && outcome.changed.length > 0) await store.replace(outcome.records);
      return outcome.records;
    },

    async status(context, id) {
      const { records } = await resolve(context);
      const record = require(records, id);
      const dirtyFiles = !(await probe.exists(record.path))
        ? []
        : context.inspectionOnly
          ? (await workspaceChanges(record.path, deps.signal, capabilities())).map((line) => line.slice(3))
          : await git.dirtyFiles(record.path);
      return { record, dirtyFiles };
    },

    async merge(context, id, message) {
      const { root, records } = await resolve(context);
      const record = require(records, id);
      requireOwner(context, record, 'merge');
      // The merge lands in the parent, so the parent is what must be clean. A
      // dirty parent would mix the person's in-flight edits into a merge commit
      // they did not intend to make.
      const parentDirty = await git.dirtyFiles(root);
      if (parentDirty.length > 0) {
        throw new PoGitExpectedError({
          code: 'worktree_dirty',
          detail: `The parent checkout has ${String(parentDirty.length)} uncommitted file(s): ${parentDirty.slice(0, 10).join(', ')}.`,
          retryable: false,
          recovery: 'Commit or stash the parent checkout first.',
        });
      }
      if (record.backend === 'rift')
        await rift.fetchBranch({ repositoryRoot: root, path: record.path, branch: record.branch });
      await git.mergeBranch({
        repositoryRoot: root,
        branch: record.branch,
        ...(message === undefined ? {} : { message }),
      });
      return record;
    },

    /** Sends only between the parent session and its own worktree session. */
    async send(context, id, message) {
      if (new TextEncoder().encode(message).length > MAX_WORKTREE_MESSAGE_BYTES) {
        throw new PoGitExpectedError({
          code: 'message_too_large',
          detail: `A message may not exceed ${String(MAX_WORKTREE_MESSAGE_BYTES)} bytes.`,
          retryable: false,
          recovery: 'Send a shorter message.',
        });
      }
      const { records } = await resolve(context);
      const record = require(records, id);
      const peer = peerFor(context, record);
      requirePeerLive(peer.sessionId);
      const sentAt = new Date().toISOString();
      const delivery = readSessionDelivery();
      if (delivery !== undefined) {
        const kind = peer.party === 'parent' ? GIT_WORKTREE_MESSAGE_KIND : GIT_WORKTREE_REPORT_KIND;
        const receipt = await delivery.deliver({
          recipientKey: peer.sessionId,
          kind,
          prompt:
            peer.party === 'parent'
              ? `Parent message for worktree ${record.id}:\n\n${message}`
              : `Report from worktree ${record.id}:\n\n${message}`,
          metadata: { worktreeId: record.id, fromRole: peer.party, text: message, sentAt },
        });
        const admission = await delivery.waitForAdmission(receipt.deliveryId);
        if (admission !== 'admitted') {
          throw new PoGitExpectedError({
            code: 'message_delivery_failed',
            detail: `Worktree ${record.id} persisted message delivery ${receipt.deliveryId}, but admission ${admission === 'recovery_required' ? 'requires recovery' : 'was not confirmed before the timeout'}.`,
            retryable: true,
            recovery:
              admission === 'recovery_required'
                ? `Call messages from the recipient session to recover delivery ${receipt.deliveryId}. Do not resend it automatically.`
                : `Check delivery ${receipt.deliveryId} in the sender outbox or call messages from the recipient session before deciding whether to resend.`,
          });
        }
        return;
      }
      requireMessageInbox().send(peer.sessionId, {
        version: 1,
        worktreeId: record.id,
        // peerFor only answers for the worktree's parent or child session, so the caller has one.
        fromSessionId: context.sessionId!,
        from: peer.party,
        text: message,
        sentAt,
      });
    },

    async messages(context, id) {
      const { records } = await resolve(context);
      const record = require(records, id);
      const peer = peerFor(context, record);
      const delivery = readSessionDelivery();
      if (delivery === undefined) return requireMessageInbox().receive(record.id);
      const entries = (await delivery.inbox({ consumed: false, metadata: { worktreeId: record.id } })).filter(
        (entry) =>
          entry.senderKey === peer.sessionId &&
          (entry.state === 'admitted' || entry.state === 'recovery_required') &&
          (peer.party === 'parent'
            ? entry.kind === GIT_WORKTREE_REPORT_KIND
            : entry.kind === GIT_WORKTREE_MESSAGE_KIND || entry.kind === GIT_WORKTREE_DELEGATION_KIND),
      );
      for (const entry of entries) await delivery.consume(entry.deliveryId);
      return entries.map((entry) => ({
        version: 1,
        worktreeId: record.id,
        fromSessionId: entry.senderKey,
        from: peer.party === 'parent' ? ('child' as const) : ('parent' as const),
        text:
          entry.state === 'recovery_required'
            ? `[Recovery required: prompt admission was not confirmed] ${entry.metadata.text ?? entry.prompt}`
            : (entry.metadata.text ?? entry.prompt),
        sentAt: entry.metadata.sentAt ?? '',
      }));
    },

    async previewPrune(context) {
      return (await planFor(context)).plan;
    },

    async prune(context, dryRun, expectedIds) {
      const { root, store, reconciled, plan } = await planFor(context);
      if (dryRun) {
        await store.replace(reconciled.records);
        return plan;
      }
      if (expectedIds !== undefined && pruneIds(plan).join('\n') !== [...expectedIds].sort().join('\n'))
        throw staleApproval();
      for (const record of plan.remove) {
        await removeCheckout(root, record, false);
      }
      // The checkout goes, so the branch it was made for goes with it. Safe
      // delete only: git keeps anything holding commits, and the plan says
      // which ones it kept rather than leaving the reader to notice later.
      for (const record of [...plan.remove, ...plan.forget]) {
        const deleted = await git.deleteBranch({ repositoryRoot: root, branch: record.branch });
        // A Rift branch lives in the removed copy; one in the root exists only if it was merged.
        if (!deleted && record.backend !== 'rift') plan.keptBranches.push(record.branch);
      }
      const dropped = new Set([...plan.remove, ...plan.forget].map((record) => record.id));
      await store.replace(reconciled.records.filter((record) => !dropped.has(record.id)));
      return plan;
    },
  };
  const locked = async <T>(context: WorktreeContext, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    try {
      const { store } = await resolve(context);
      return await store.transaction(
        operation,
        deps.signal && signal ? AbortSignal.any([deps.signal, signal]) : (deps.signal ?? signal),
      );
    } catch (error) {
      if (signal?.aborted && !(error instanceof PoGitExpectedError))
        throw new PoGitExpectedError({
          code: 'spawn_cancelled',
          detail: 'The worktree operation was cancelled.',
          retryable: false,
          recovery: 'Inspect its recorded state before retrying.',
        });
      if (error instanceof SparoError && error.code !== 'COMMAND_FAILED')
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: error.message,
          retryable: false,
          recovery: 'Run sparo init explicitly before sparse checkout, or fix the configured profile.',
        });
      if (['ENOTDIR', 'EACCES', 'EROFS', 'ENOSPC'].includes(String((error as { code?: string }).code)))
        throw new PoGitExpectedError({
          code: 'registry_write_failed',
          detail: 'The worktree registry is not writable.',
          retryable: true,
          recovery: 'Check permissions and free space before retrying.',
        });
      throw error;
    }
  };
  // ponytail: serialize Git lifecycle mutations, not session execution. Keeping
  // the lock across startup avoids a second lease system for partially created trees.
  return {
    ...operations,
    spawn: (context, request, options) => {
      if (sessionService === undefined)
        return Promise.reject(
          new PoGitExpectedError({
            code: 'hub_unavailable',
            detail: 'The cockpit session service is unavailable.',
            retryable: true,
            recovery: 'Use the cockpit worktree tool after its Git server plugin is available.',
          }),
        );
      // Checked before the repository lock, so unsafe input never reaches git at all.
      if (
        (request.sparseProfile !== undefined && !validSparseProfile(request.sparseProfile)) ||
        !validRefName(request.branch) ||
        (request.baseRef !== undefined && !validRefName(request.baseRef))
      )
        return Promise.reject(
          new PoGitExpectedError({
            code: 'invalid_request',
            detail: 'That is not a valid branch name.',
            retryable: false,
            recovery: 'Pick another name.',
          }),
        );
      if (request.reservationId !== undefined && context.sessionId === undefined)
        return Promise.reject(
          new PoGitExpectedError({
            code: 'invalid_request',
            detail: 'A reserved worktree session requires its owning parent.',
            retryable: false,
            recovery: 'Create the session from its pending setup card.',
          }),
        );
      return locked(context, () => operations.spawn(context, request, options), options?.signal);
    },
    expand: (context, id, folders, options) => {
      if (!Array.isArray(folders) || folders.length === 0 || !folders.every(Schema.is(ConeFolder)))
        return Promise.reject(
          new PoGitExpectedError({
            code: 'invalid_request',
            detail: 'Pass nonempty relative cone folders.',
            retryable: false,
            recovery: 'Use repository-relative folders.',
          }),
        );
      return locked(context, () => operations.expand(context, id, folders, options), options?.signal);
    },
    reapply: (context, id, options) => locked(context, () => operations.reapply(context, id, options), options?.signal),
    linkWorkflow: (context, id, workflow) => locked(context, () => operations.linkWorkflow(context, id, workflow)),
    close: (context, id, force, expectedWorkflow, pins) =>
      locked(context, () => operations.close(context, id, force, expectedWorkflow, pins)),
    list: (context) => locked(context, () => operations.list(context)),
    merge: (context, id, message) => locked(context, () => operations.merge(context, id, message)),
    prune: (context, dryRun, expectedIds) => locked(context, () => operations.prune(context, dryRun, expectedIds)),
  };
}
