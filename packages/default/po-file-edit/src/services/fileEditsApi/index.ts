import { poApiCallerFrom, type PoApi, type PoApiContext, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { Hono } from 'hono';

import { routes } from '../../types/apiRoutes';
import type { FileEditVersion } from '../../types/domain';
import type { IFileEditPaths } from '../../types/fileEditPaths';
import {
  API_BASE_PATH,
  type FileEditsDetailView,
  type FileEditsPreviewView,
  type FileEditsSaveView,
  PATH_QUERY_PARAM,
} from '../../types/fileEditsApi';
import type { FileEditStorage, ReadableRoots } from '../../types/fileEditStorage';
import type { SnapshotStorePort } from '../../types/snapshotStore';
import type { ITimelineStore } from '../../types/timelineStore';
import type { WorkingFilesPort } from '../../types/workingFiles';
import { runFileEdit, fileIo, timelineWarning } from '../fileEditIo';
import { isInside, MAX_WORKING_BYTES, toCumulativeView, toVersionView } from '../fileEditsViews';

export { MAX_WORKING_BYTES } from '../fileEditsViews';

/**
 * This package's HTTP surface: one file's history, and the manual save.
 *
 * Routes are relative to the mount its host gives it, so nothing here repeats
 * where it was mounted. The host is one session's own server, which is what
 * makes the session id and working directory available without the page
 * supplying either: a page names a file, never a session's private paths.
 *
 * The detail route answers everything a reader needs to open a changed file,
 * because splitting it would make the page stitch three responses together for
 * one click. The save route is the only mutation, and it refuses unless the
 * reader proves they were looking at the content that is still on disk. The
 * preview route is the read-only way in to a file the session never changed,
 * bounded by the working directory instead of by the timeline.
 *
 * What a request may do is decided here and is the same on every host. The
 * host's files come in through the storage the API is given.
 */

export interface FileEditsApiOptions {
  invocation?: PoInvocation['Service'];
  /** The session these routes answer for; absent when the host is the hub. */
  sessionId?: string;
  /** The session's working directory, which relative paths are shown against. */
  cwd?: string;
  /**
   * Po-owned folders outside the working directory that the preview route may
   * also read, such as the plans directory. Rechecked on each preview.
   */
  readableRoots?: ReadableRoots;
  timeline?: ITimelineStore;
  snapshots?: SnapshotStorePort;
  paths?: IFileEditPaths;
  /** The host's files. */
  storage: FileEditStorage;
  files?: WorkingFilesPort;
  audit?: () => AuditTrailService | undefined;
}

export function createFileEditsApi(options: FileEditsApiOptions): Hono {
  const { storage } = options;
  const { path } = storage;
  const timeline = options.timeline ?? storage.timeline(timelineWarning(options.invocation));
  const snapshots = options.snapshots ?? storage.snapshots();
  const paths = options.paths ?? storage.paths();
  const files = options.files ?? storage.workingFiles();
  const cwd = options.cwd ?? '';
  const app = new Hono();

  // The routes and the extension run in different processes, so this half
  // opens the same two locations from the same inputs rather than sharing an
  // instance with the half that writes them.
  //
  // Only what this function built gets pointed at them. A store handed in
  // through the options arrives already configured, and repointing it would
  // make the option a lie: the caller would be injecting a store the routes
  // then read somewhere else entirely.
  if (options.sessionId !== undefined && cwd !== '') {
    const sessionKey = paths.sessionKey(options.sessionId);
    let initializing: Promise<void> | undefined;
    app.use(async (_context, next) => {
      initializing ??= (async () => {
        if (options.timeline === undefined) timeline.initialize(await paths.timelinePath(cwd, sessionKey));
        if (options.snapshots === undefined) snapshots.initialize(await paths.snapshotsPath(cwd, sessionKey));
      })();
      await initializing;
      await next();
    });
  }

  /**
   * The file a request names, rejected unless this session actually recorded a
   * change to it. That check is the authorization: these routes read and write
   * whatever path they are handed, so the timeline is what bounds them to files
   * the session already touched.
   */
  const recordedVersions = async (filePath: string | undefined): Promise<FileEditVersion[] | undefined> => {
    if (filePath === undefined || filePath === '') return undefined;
    const versions = await timeline.versions(path.resolve(cwd, filePath));
    return versions.length === 0 ? undefined : versions;
  };

  const isInsideSession = async (filePath: string): Promise<boolean> => {
    if (cwd === '') return false;
    const root = path.resolve(cwd);
    return isInside(path, root, filePath) && (await files.isRealPathInside(root, filePath));
  };

  /** The Po-owned folder holding the file, checked the same two ways as the working directory. */
  const readableRootOf = async (filePath: string): Promise<string | undefined> => {
    for (const root of (await options.readableRoots?.()) ?? []) {
      const resolved = path.resolve(root);
      if (isInside(path, resolved, filePath) && (await files.isRealPathInside(resolved, filePath))) return resolved;
    }
    return undefined;
  };
  app.get(routes.detail.path, async (context) => {
    const requested = context.req.query(PATH_QUERY_PARAM);
    const versions = await recordedVersions(requested);
    if (versions === undefined || requested === undefined) {
      return context.json({ error: 'This session recorded no changes to that file.' }, 404);
    }
    const filePath = path.resolve(cwd, requested);
    // A directly recorded outside file remains viewable. An inside path is not a grant to an outside symlink target.
    const allowedRoot = cwd !== '' && isInside(path, path.resolve(cwd), filePath) ? path.resolve(cwd) : undefined;
    const working = await files.readWorking(filePath, allowedRoot);
    const body: FileEditsDetailView = {
      path: filePath,
      relPath: cwd === '' ? filePath : path.relative(cwd, filePath),
      versions: await runFileEdit(
        options.invocation,
        Effect.forEach(versions, (version) => fileIo(() => toVersionView(version, snapshots)), { concurrency: 4 }),
      ),
      cumulative: await toCumulativeView(versions, working, snapshots),
      working,
    };
    return context.json(body);
  });

  /**
   * The file a request names, read only, for a file the timeline knows nothing
   * about: a path the agent read but never changed is still a path the reader
   * clicked, and refusing it would leave the link dead.
   *
   * The working directory is the boundary here, since the timeline is not.
   * Containment is checked lexically and again on the real path, so a symlink
   * inside the tree cannot hand out something beyond it, and a host that gave
   * these routes no working directory has no boundary to enforce and so serves
   * nothing.
   */
  app.get(routes.preview.path, async (context) => {
    const requested = context.req.query(PATH_QUERY_PARAM);
    if (requested === undefined || requested === '' || requested.includes('\0')) {
      return context.json({ error: 'A preview names a path.' }, 400);
    }
    if (cwd === '') return context.json({ error: 'This session has no working directory to read from.' }, 403);
    const root = path.resolve(cwd);
    const filePath = path.resolve(root, requested);
    const inSession = await isInsideSession(filePath);
    const allowedRoot = inSession ? root : await readableRootOf(filePath);
    if (allowedRoot === undefined) {
      return context.json({ error: 'The path leaves the session directory.' }, 403);
    }
    const body: FileEditsPreviewView = {
      path: filePath,
      // A file in a Po-owned folder has no useful path relative to the project.
      relPath: inSession ? path.relative(root, filePath) : filePath,
      working: await files.readWorking(filePath, allowedRoot),
    };
    return context.json(body);
  });

  app.put(routes.save.path, async (context) => {
    let request: unknown;
    try {
      request = await context.req.json();
    } catch {
      return context.json({ error: 'The save body is not JSON.' }, 400);
    }
    if (
      typeof request !== 'object' ||
      request === null ||
      Array.isArray(request) ||
      !('path' in request) ||
      typeof request.path !== 'string' ||
      !('content' in request) ||
      typeof request.content !== 'string' ||
      !('expectedHash' in request) ||
      typeof request.expectedHash !== 'string'
    ) {
      return context.json({ error: 'A save names a path, the content to write and the hash it was read at.' }, 400);
    }
    const { path: requested, content, expectedHash } = request;
    if ((await recordedVersions(requested)) === undefined) {
      return context.json({ error: 'This session recorded no changes to that file.' }, 404);
    }
    const filePath = path.resolve(cwd, requested);
    if (!(await isInsideSession(filePath))) {
      return context.json({ error: 'Files outside the session directory are read-only.' }, 403);
    }
    if (new TextEncoder().encode(content).byteLength > MAX_WORKING_BYTES) {
      return context.json({ error: `The file is larger than ${MAX_WORKING_BYTES} bytes.` }, 413);
    }
    try {
      const outcome = await files.save({ filePath, root: path.resolve(cwd), content, expectedHash });
      switch (outcome.status) {
        case 'saved': {
          const audit = outcome.hash === expectedHash ? undefined : options.audit?.();
          if (audit) {
            try {
              await audit.recordCommitted({
                resource: { kind: 'file', path: filePath },
                action: 'update',
                producer: 'po-file-edit:http',
                mutationKey: crypto.randomUUID(),
                revisionRef: outcome.hash,
                caller: poApiCallerFrom(context.req.raw.headers) ?? null,
              });
            } catch {
              // Audit failures must never fail an already committed HTTP save.
            }
          }
          const body: FileEditsSaveView = { hash: outcome.hash };
          return context.json(body);
        }
        case 'stale':
          return context.json({ error: 'The file changed since it was opened.', hash: outcome.hash }, 409);
        case 'unreadable':
          return context.json({ error: outcome.reason }, 409);
        case 'moved':
          return context.json({ error: 'The file changed before it could be written.' }, 409);
      }
    } catch {
      return context.json({ error: 'The file cannot be safely written.' }, 409);
    }
  });

  app.delete(routes.remove.path, async (context) => {
    const requested = context.req.query(PATH_QUERY_PARAM);
    if ((await recordedVersions(requested)) === undefined || requested === undefined) {
      return context.json({ error: 'This session recorded no changes to that file.' }, 404);
    }
    const filePath = path.resolve(cwd, requested);
    if (!(await isInsideSession(filePath))) {
      return context.json({ error: 'Files outside the session directory are read-only.' }, 403);
    }
    const outcome = await files.remove(filePath, path.resolve(cwd));
    switch (outcome.status) {
      case 'outside':
        return context.json({ error: 'Files outside the session directory are read-only.' }, 403);
      case 'failed':
        return context.json({ error: `The file could not be deleted: ${outcome.reason}` }, 409);
      case 'removed': {
        const audit = options.audit?.();
        if (audit) {
          try {
            await audit.recordCommitted({
              resource: { kind: 'file', path: filePath },
              action: 'delete',
              producer: 'po-file-edit:http',
              mutationKey: crypto.randomUUID(),
              caller: poApiCallerFrom(context.req.raw.headers) ?? null,
            });
          } catch {
            // Audit failures must never fail an already committed HTTP delete.
          }
        }
        return context.body(null, 204);
      }
    }
  });

  return app;
}

/** The named export a host mounts, built over the storage it runs on. */
export function createFileEditsPoApi(
  storage: FileEditStorage,
  invocation?: PoInvocation['Service'],
  audit?: () => AuditTrailService | undefined,
): PoApi {
  return {
    basePath: API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      const environment = context.environment ?? {};
      const cwd = context.cwd;
      const app = createFileEditsApi({
        invocation,
        storage,
        ...(audit ? { audit } : {}),
        paths: storage.paths({ ...environment, HOME: context.homeDirectory ?? environment.HOME }),
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        ...(cwd === undefined
          ? {}
          : {
              cwd,
              readableRoots: storage.readableRoots({
                cwd,
                environment,
                ...(context.homeDirectory === undefined ? {} : { homeDirectory: context.homeDirectory }),
              }),
            }),
      });
      return {
        fetch: (request) => app.fetch(request),
        // Nothing outlives a request here: every route reads, answers and closes.
        close: () => undefined,
      };
    },
  };
}
