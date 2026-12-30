import { poApiCallerFrom, type PoApi, type PoApiContext, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_SHELL_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Path } from 'effect';

import {
  GIT_API_BASE_PATH,
  GIT_AUTH_PATH,
  GIT_BRANCHES_PATH,
  GIT_REVIEW_FILE_PATH,
  GIT_REVIEW_PATH,
  GIT_SESSIONS_PATH,
} from '../../../../../constants/git';
import { PoGitExpectedError } from '../../../../../dataTypes/gitErrors';
import { createBranchDiff } from '../../../../../services/branchDiff';
import { generationSignal } from '../../../../../services/generationSignal';
import { createGitAuthStore } from '../../../../../services/gitAuth';
import { createWorktreeGit } from '../../../../../services/gitCli';
import { createGitOperationDependencies } from '../../../../../services/gitDependencies';
import { runGitProgram } from '../../../../../services/gitEffect';
import { createGitSync } from '../../../../../services/gitSync';
import type { GitSyncContext } from '../../../../../services/gitSync/type';
import { borrowGitTelemetry, type GitTelemetry } from '../../../../../services/gitTelemetry';
import { createGitTranslator } from '../../../../../services/gitTranslate';
import { newSessionRequest } from '../../../../../services/newSessionRequest';
import { registryFile } from '../../../../../services/paths';
import { validateParams, executeRunWorktreeTool } from '../../../../../services/runWorktree';
import { GIT_WORKTREE_LIFECYCLE_EVENT } from '../../../../../services/worktreeEvents';
import { validRefName } from '../../../../../services/worktreeNaming';
import type { WorktreeOperationsDeps } from '../../../../../services/worktreeOperations';
import { createWorktreeOperations } from '../../../../../services/worktreeOperations';
import { createWorktreeRegistry } from '../../../../../services/worktreeRegistry';
import type { GitReviewSummary } from '../../../../../types/gitReview';
import type { GitBranchesResponse, GitSessionCreated } from '../../../../../types/gitSessions';

/**
 * The worktree surface the cockpit panel calls.
 *
 * Hub-scoped because worktrees are a property of a repository, not of one
 * session: the panel lists and creates them whether or not the session that
 * made them is focused, and a session-scoped API would disappear with it.
 *
 * The panel names a repository by the hub's opaque id and never by path.
 * `resolveRepository` turns that into an admitted root, so a browser cannot
 * point this at a directory the cockpit was never given.
 */
function badRequest(message: string): Response {
  return Response.json({ error: message }, { status: 400 });
}

function failed(error: unknown): Response {
  if (error instanceof PoGitExpectedError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.retryable ? 503 : 409 });
  }
  // Never the raw message: a git failure can carry a remote URL with a token.
  return Response.json({ error: 'The worktree operation failed.' }, { status: 500 });
}

export function createGitApi(
  openDirectory?: (path: string) => Promise<void>,
  dependencies: Partial<WorktreeOperationsDeps> = {},
  translate?: GitSyncContext['t'],
  telemetry?: GitTelemetry,
): PoApi {
  return {
    basePath: GIT_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      if (context.directEvents === undefined) throw new Error('Git hub API requires the direct event bus.');
      const directEvents = context.directEvents;
      const publishLifecycle = (sessionId: string, repositoryRoot: string): void => {
        directEvents.publish(GIT_WORKTREE_LIFECYCLE_EVENT, sessionId, { version: 1 as const, repositoryRoot });
      };
      /** Records a sync or worktree change by name and error code, for Logsink. */
      const tracked = <T>(operation: string, work: () => Promise<T>): Promise<T> =>
        telemetry ? telemetry.track(operation, work) : work();
      const { invocation, host: gitHost } = dependencies;
      const lifetime = new AbortController();
      const signal = dependencies.signal ? AbortSignal.any([dependencies.signal, lifetime.signal]) : lifetime.signal;
      const git = createWorktreeGit(context.environment, invocation, signal, gitHost);
      const operations = createWorktreeOperations({
        telemetry,
        ...dependencies,
        signal,
        git,
        sessionService: context.sessionService,
        ...(context.homeDirectory === undefined ? {} : { homeDir: context.homeDirectory }),
        ...(context.environment === undefined ? {} : { environment: context.environment }),
      });

      const sync = createGitSync({
        invocation,
        host: gitHost,
        homeDir: context.homeDirectory ?? context.environment?.HOME ?? '',
        baseEnv: context.environment ?? {},
        async reapplySparse(cwd, signal) {
          const records = await createWorktreeRegistry(
            await registryFile(cwd, context.homeDirectory, context.environment, gitHost),
            { host: gitHost },
          ).list();
          const record = records.find((entry) => entry.path === cwd && entry.sessionId === context.sessionId);
          if (record?.sparseProfile)
            await operations.reapply({ cwd, sessionId: context.sessionId }, record.id, { signal });
        },
      });
      const sessionCommand = async (request: Request, url: URL): Promise<Response | undefined> => {
        if (!['/session-worktrees', '/sync'].includes(url.pathname)) return undefined;
        if (context.scope !== 'session' || !context.cwd || !context.sessionId)
          return Response.json({ error: 'This route belongs to a session.' }, { status: 404 });
        if (request.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
        const caller = { cwd: context.cwd, sessionId: context.sessionId };
        const body: unknown = await request.json().catch(() => undefined);
        if (typeof body !== 'object' || body === null || Array.isArray(body))
          return badRequest('A command is required.');
        const command = body as Record<string, unknown>;
        if (url.pathname === '/sync') {
          if (
            Object.keys(command).some((key) => !['action', 'force'].includes(key)) ||
            (command.force !== undefined && typeof command.force !== 'boolean')
          )
            return badRequest('Unknown sync command field.');
          const records = await createWorktreeRegistry(
            await registryFile(caller.cwd, context.homeDirectory, context.environment, gitHost),
            { host: gitHost },
          ).list();
          const recordedBaseRef = records.find((entry) => entry.sessionId === caller.sessionId)?.baseRef;
          const auth = await createGitAuthStore(
            context.homeDirectory ?? context.environment?.HOME ?? '',
            context.environment,
            gitHost,
          ).read(context.sessionContext?.workspaceRoot ?? caller.cwd);
          const syncContext = {
            ...caller,
            auth,
            recordedBaseRef,
            signal: request.signal,
            ...(translate ? { t: translate } : {}),
          };
          if (command.action === 'pull') return Response.json(await tracked('pull', () => sync.pull(syncContext)));
          if (command.action === 'push')
            return Response.json(await tracked('push', () => sync.push(syncContext, command.force === true)));
          if (command.action === 'rebase')
            return Response.json(await tracked('rebase', () => sync.rebase(syncContext)));
          if (command.action === 'abort-rebase')
            return Response.json(await tracked('abort-rebase', () => sync.abortRebase(syncContext)));
          return badRequest('Unknown sync command.');
        }
        if (
          Object.keys(command).some(
            (key) =>
              !['action', 'branch', 'baseRef', 'sparseProfile', 'reservationId', 'id', 'force', 'folders'].includes(
                key,
              ),
          )
        )
          return badRequest('Unknown command field.');
        if (
          command.reservationId !== undefined &&
          (typeof command.reservationId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(command.reservationId))
        )
          return badRequest('Invalid reservation.');
        if (command.action === 'create') {
          if (typeof command.branch !== 'string') return badRequest('A branch is required.');
          const branch = command.branch;
          const result = await tracked('create', () =>
            operations.spawn(
              caller,
              {
                branch,
                ...(command.baseRef === undefined ? {} : { baseRef: command.baseRef as string }),
                ...(command.sparseProfile === undefined ? {} : { sparseProfile: command.sparseProfile as string }),
                ...(command.reservationId === undefined ? {} : { reservationId: command.reservationId as string }),
              },
              { signal: request.signal },
            ),
          );
          return Response.json({ worktree: result });
        }
        if (command.action === 'close' && typeof command.id === 'string') {
          const id = command.id;
          return Response.json({
            worktree: await tracked('close', () => operations.close(caller, id, command.force === true)),
          });
        }
        if (!['profiles', 'expand', 'reapply'].includes(String(command.action)))
          return badRequest('Unknown worktree command.');
        const result = await executeRunWorktreeTool(validateParams(body), operations, caller, {
          signal: request.signal,
          ...(telemetry === undefined ? {} : { telemetry }),
        });
        return Response.json(result.details);
      };

      /**
       * The new-session dialog's routes: the workspace's branches, and a top-level
       * worktree session on one. Workspace-mounted only, and always rooted at the
       * mount's own workspace, so a request can never name another directory.
       */
      const newSession = async (request: Request, url: URL): Promise<Response | undefined> => {
        const isBranches = request.method === 'GET' && url.pathname === GIT_BRANCHES_PATH;
        const isCreate = request.method === 'POST' && url.pathname === GIT_SESSIONS_PATH;
        const isDelete = request.method === 'DELETE' && url.pathname === GIT_BRANCHES_PATH;
        const isOpen = request.method === 'POST' && url.pathname === `${GIT_BRANCHES_PATH}/open`;
        if (!isBranches && !isCreate && !isDelete && !isOpen) return undefined;
        const workspaceRoot = context.scope === 'workspace' ? context.workspaceRoot : undefined;
        if (workspaceRoot === undefined)
          return Response.json({ error: 'This route belongs to a workspace.' }, { status: 404 });
        if (isBranches) {
          const repositoryRoot = await git.repositoryRoot(workspaceRoot);
          const branches: GitBranchesResponse =
            repositoryRoot === undefined
              ? { repository: false, local: [], remote: [] }
              : {
                  repository: true,
                  ...(await git.listBranches(repositoryRoot)),
                  ...(await operations.profiles({ cwd: repositoryRoot }, url.searchParams.get('baseRef') ?? undefined, {
                    signal: request.signal,
                  })),
                };
          return Response.json(branches);
        }
        if (isDelete || isOpen) {
          if (isOpen && poApiCallerFrom(request.headers)?.locality !== 'local')
            return Response.json({ error: 'Opening Finder is only available on the host.' }, { status: 403 });
          const body: unknown = await request.json().catch(() => undefined);
          const branch = typeof body === 'object' && body !== null ? (body as { branch?: unknown }).branch : undefined;
          if (typeof branch !== 'string' || !validRefName(branch))
            return badRequest('A valid branch name is required.');
          const repositoryRoot = await git.repositoryRoot(workspaceRoot);
          if (repositoryRoot === undefined) return badRequest('This workspace is not a git checkout.');
          const branches = await git.listBranches(repositoryRoot);
          const local = branches.local.find((item) => item.name === branch);
          if (local === undefined)
            return Response.json({ error: 'That local branch no longer exists.' }, { status: 404 });
          if (isOpen) {
            if (local.checkedOutAt === undefined)
              return Response.json({ error: 'This branch has no checked-out folder.' }, { status: 409 });
            if (openDirectory === undefined)
              return Response.json({ error: 'Finder is not available on this host.' }, { status: 409 });
            try {
              await openDirectory(local.checkedOutAt);
              return Response.json({ opened: true });
            } catch {
              context.onNotice('Git could not open the checked-out branch folder in Finder.');
              return Response.json({ error: 'The branch folder could not be opened in Finder.' }, { status: 409 });
            }
          }
          if (local.checkedOutAt !== undefined || branches.current === branch)
            return Response.json({ error: 'Close this branch’s worktree before deleting it.' }, { status: 409 });
          if (!(await git.deleteBranch({ repositoryRoot, branch })))
            return Response.json(
              { error: 'Git refused to delete this branch. It may contain unmerged commits or be checked out.' },
              { status: 409 },
            );
          return Response.json({ deleted: true });
        }
        const parsed = newSessionRequest(await request.json().catch(() => undefined));
        if ('error' in parsed) return badRequest(parsed.error);
        const record = await tracked('spawn', () =>
          operations.spawn(
            { cwd: workspaceRoot },
            {
              branch: parsed.branch,
              ...(parsed.sparseProfile === undefined ? {} : { sparseProfile: parsed.sparseProfile }),
              checkout: parsed.mode === 'existing-branch' ? 'existing' : 'new',
              ...(parsed.mode === 'existing-branch' && parsed.remote !== undefined ? { remote: parsed.remote } : {}),
              ...(parsed.mode === 'new-branch' && parsed.baseRef !== undefined ? { baseRef: parsed.baseRef } : {}),
              ...(parsed.name === undefined ? {} : { name: parsed.name }),
              ...(parsed.selection === undefined ? {} : { selection: parsed.selection }),
            },
            { signal: request.signal },
          ),
        );
        publishLifecycle(record.sessionId, record.repositoryRoot);
        const created: GitSessionCreated = { sessionId: record.sessionId, worktreeId: record.id };
        return Response.json(created, { status: 201 });
      };

      /** The admitted root for a request, or a response explaining why not. */
      const rootOf = (url: URL): string | Response => {
        const repositoryId = url.searchParams.get('repositoryId');
        if (repositoryId === null || repositoryId === '') return badRequest('A repositoryId is required.');
        const root = context.resolveRepository?.(repositoryId);
        if (root === undefined) return badRequest('That repository is not admitted to this cockpit.');
        return root;
      };

      const homeDir = context.homeDirectory ?? context.environment?.HOME;
      const gitAuth = homeDir === undefined ? undefined : createGitAuthStore(homeDir, context.environment, gitHost);
      const branchDiff = createBranchDiff(context.environment, invocation, undefined, gitHost);
      type Pending = { controller: AbortController; users: number; result: ReturnType<typeof branchDiff.review> };
      const pendingReviews = new Map<string, Pending>();

      /**
       * A workspace's remote auth. Workspace mounts only, so the step-up gate on
       * `PUT /api/workspaces/<id>/plugins/git/auth` is the one way to write it.
       * The view never carries the token.
       */
      const auth = async (request: Request, url: URL): Promise<Response | undefined> => {
        if (url.pathname !== GIT_AUTH_PATH) return undefined;
        if (context.scope !== 'workspace')
          return Response.json({ error: 'This route belongs to a workspace.' }, { status: 404 });
        if (request.method !== 'GET' && request.method !== 'PUT')
          return Response.json({ error: 'Use GET or PUT.' }, { status: 405 });
        if (gitAuth === undefined) throw new Error('Git auth requires the admitted host home directory.');
        const root = rootOf(url);
        if (root instanceof Response) return root;
        if (request.method === 'GET') return Response.json(await gitAuth.view(root));
        try {
          return Response.json(await gitAuth.save(root, await request.json().catch(() => undefined)));
        } catch (error) {
          // The settings page shows this next to the field, so it gets the plain
          // sentence and its recovery, not the tool-facing `[code]` form.
          if (error instanceof PoGitExpectedError && error.code === 'invalid_request') {
            const text = error.message.replace(/^\[[a-z_]+\] /u, '').replace('\nRecovery: ', ' ');
            return Response.json({ error: text, code: error.code }, { status: 400 });
          }
          throw error;
        }
      };

      /**
       * The session's change against its base. Session mounts only, rooted at the
       * session's own checkout; a file is served only when it is in the change set
       * computed for the request. Overlapping requests share an in-flight snapshot.
       */
      const review = async (request: Request, url: URL): Promise<Response | undefined> => {
        if (url.pathname !== GIT_REVIEW_PATH && url.pathname !== GIT_REVIEW_FILE_PATH) return undefined;
        const cwd = context.scope === 'session' ? context.cwd : undefined;
        if (cwd === undefined) return Response.json({ error: 'This route belongs to a session.' }, { status: 404 });
        if (request.method !== 'GET') return Response.json({ error: 'Use GET.' }, { status: 405 });
        if (homeDir === undefined) throw new Error('Git review requires the admitted host home directory.');
        const registry = createWorktreeRegistry(await registryFile(cwd, homeDir, context.environment, gitHost), {
          host: gitHost,
        });
        const recordedBaseRef = (await registry.list()).find(
          (record) => record.sessionId === context.sessionId,
        )?.baseRef;
        const key = JSON.stringify([cwd, recordedBaseRef ?? null]);
        // Each waiter owns a lease, not the process shared with other requests.
        const result = await runGitProgram(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const previous = pendingReviews.get(key);
              if (previous) {
                previous.users++;
                return previous;
              }
              const controller = new AbortController();
              const entry: Pending = {
                controller,
                users: 1,
                result: branchDiff
                  .review(cwd, { recordedBaseRef, signal: AbortSignal.any([signal, controller.signal]) })
                  .finally(() => {
                    if (pendingReviews.get(key) === entry) pendingReviews.delete(key);
                  }),
              };
              pendingReviews.set(key, entry);
              return entry;
            }),
            (entry) => Effect.tryPromise({ try: () => entry.result, catch: (cause) => new Cause.UnknownError(cause) }),
            (entry) =>
              Effect.promise(async () => {
                if (--entry.users || pendingReviews.get(key) !== entry) return;
                pendingReviews.delete(key);
                entry.controller.abort();
                await entry.result.catch((error: unknown) => {
                  if (entry.controller.signal.aborted && error instanceof Error && error.name === 'AbortError') return;
                  const detail = error instanceof Error ? error.name : typeof error;
                  context.onNotice(`git review cleanup failed (${detail})`);
                });
              }),
          ),
          invocation,
          request.signal,
        );
        if (url.pathname === GIT_REVIEW_PATH) {
          const outside: GitReviewSummary = { repository: false, files: [] };
          return Response.json(result?.summary ?? outside);
        }
        const filePath = url.searchParams.get('path') ?? '';
        if (result === undefined || !result.summary.files.some((file) => file.path === filePath)) {
          return Response.json({ error: 'That file is not part of this review.' }, { status: 404 });
        }
        return Response.json(await branchDiff.fileDiff(result, filePath, request.signal));
      };

      return {
        async fetch(request: Request) {
          const url = new URL(request.url);
          try {
            const answered =
              (await sessionCommand(request, url)) ??
              (await newSession(request, url)) ??
              (await auth(request, url)) ??
              (await review(request, url));
            if (answered !== undefined) return answered;
          } catch (error) {
            context.onNotice(`git request failed: ${(error as Error).name}`);
            return failed(error);
          }
          const root = rootOf(url);
          if (root instanceof Response) return root;
          // The operations layer works from a cwd, and an admitted repository
          // root is one.
          const callerContext = { cwd: root, sessionId: url.searchParams.get('sessionId') ?? '' };
          const isMutation =
            (request.method === 'POST' && url.pathname === '/worktrees') ||
            (request.method === 'DELETE' && /^\/worktrees\/[^/]+$/u.test(url.pathname));
          if (isMutation && callerContext.sessionId === '')
            return badRequest('A sessionId is required for worktree mutations.');

          try {
            if (request.method === 'GET' && url.pathname === '/worktrees') {
              return Response.json({ worktrees: await operations.list(callerContext) });
            }
            if (request.method === 'POST' && url.pathname === '/worktrees') {
              const body = (await request.json()) as {
                branch?: string;
                baseRef?: string;
                name?: string;
                sparseProfile?: string;
              };
              if (typeof body.branch !== 'string' || body.branch.trim() === '') {
                return badRequest('A branch is required.');
              }
              const branch = body.branch;
              const record = await tracked('create', () =>
                operations.spawn(
                  callerContext,
                  {
                    branch,
                    ...(body.sparseProfile === undefined ? {} : { sparseProfile: body.sparseProfile }),
                    ...(body.baseRef === undefined ? {} : { baseRef: body.baseRef }),
                    ...(body.name === undefined ? {} : { name: body.name }),
                  },
                  { signal: request.signal },
                ),
              );
              publishLifecycle(callerContext.sessionId, record.repositoryRoot);
              return Response.json({ worktree: record }, { status: 201 });
            }
            const closing = /^\/worktrees\/([^/]+)$/u.exec(url.pathname);
            if (request.method === 'DELETE' && closing) {
              const id = decodeURIComponent(String(closing[1]));
              const record = await tracked('close', () =>
                operations.close(callerContext, id, url.searchParams.get('force') === 'true'),
              );
              publishLifecycle(callerContext.sessionId, record.repositoryRoot);
              return Response.json({ worktree: record });
            }
            return Response.json({ error: 'No such worktree route.' }, { status: 404 });
          } catch (error) {
            context.onNotice(`worktree request failed: ${(error as Error).name}`);
            return failed(error);
          }
        },
        close() {
          lifetime.abort();
        },
      };
    },
  };
}

export function makeGitApi() {
  return Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const path = yield* Path.Path;
    const signal = generationSignal(invocation);
    const env = Object.fromEntries(
      Object.entries(host.context.environment ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const translate = createGitTranslator(scope);
    return createGitApi(
      async (directoryPath) => {
        // Read at use time: the host shell may come and go.
        const shell = signal.aborted ? undefined : scope.resolve(PO_SHELL_CONTRACT);
        if (shell === undefined) throw new Error('The host shell is unavailable.');
        const result = await shell.exec(
          ['/usr/bin/open', '-a', 'Finder', directoryPath],
          { env, inheritEnv: false },
          withAbortSignal(AbortSignal.any([signal, AbortSignal.timeout(5_000)]), BACKGROUND_CONTEXT),
        );
        if (!result.ok || result.value.exitCode !== 0) throw new Error('Finder could not be opened.');
      },
      createGitOperationDependencies({ scope, host, signal, invocation, path }),
      (key, fallback, vars) => translate(host.context.environment, key, fallback, vars),
      borrowGitTelemetry(invocation),
    );
  });
}

export const api = createGitApi();
export default api;
