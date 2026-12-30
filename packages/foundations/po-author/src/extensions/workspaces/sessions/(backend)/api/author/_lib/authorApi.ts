import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { PoApi, PoApiContext, PoApiHandler, PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import {
  poSpaceCallerOf,
  type FileSystem,
  type PoGuardedFiles,
  type PoSpaceService,
  type PoSpaceSessionDirectory,
} from '@agimon-ai/po-core/platform';
import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { Hono } from 'hono';

import { createAuthorBridgeState, type AuthorBridgeState } from '../../../../../../../models/authorBridgeState';
import {
  createAuthorCanvasRegistry,
  type AuthorCanvasRegistry,
} from '../../../../../../../services/authorCanvasRegistry';
import type { AuthorCatalog } from '../../../../../../../services/authorCatalog/type';
import type { AuthorSpaceResolutionContext } from '../../../../../../../services/structuredDocuments/document';
import { routes } from '../../../../../../../types/apiRoutes';
import {
  API_BASE_PATH,
  type AuthorAnnotationsView,
  type AuthorCaptureView,
  type AuthorSessionView,
} from '../../../../../../../types/authorApi';
import type { AuthorOpenCanvas } from '../../../../../../../types/webAuthor';
import { createAuthorBridgeApi } from './authorBridgeApi';
import { createAuthorDocumentApi } from './authorDocumentApi';

export interface AuthorApiOptions {
  sessionId?: string;
  cwd?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  workflowVisible?: ArtifactWorkflowVisibility;
  fileSystem?: FileSystem;
  path?: AuthorSpaceResolutionContext['path'];
  guardedFiles?: PoGuardedFiles;
  space?: PoSpaceService;
  sessions?: PoSpaceSessionDirectory;
  startedBy?: PoSessionStarter;
  readState?: () => Omit<AuthorSessionView, 'sessionId'>;
  /** The session's feedback ledger snapshot; sessions without an agent have none and answer an empty list. */
  readAnnotations?: () => readonly AuthorCaptureView[];
  registry?: AuthorCanvasRegistry;
  invocation?: PoInvocationService;
  auditTrail?: () => AuditTrailService | undefined;
}

const inactiveState = (): Omit<AuthorSessionView, 'sessionId'> => ({ activation: 'inactive', capabilityCount: 0 });
const createBridge = (invocation?: PoInvocationService): AuthorBridgeState => {
  if (invocation === undefined) throw new Error('Author bridge requires an admitted runtime invocation.');
  return createAuthorBridgeState({
    now: Date.now,
    issueToken: () => crypto.randomUUID(),
    invocation,
    scheduleTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
  });
};

export function createAuthorApi(options: AuthorApiOptions = {}): Hono {
  if (options.cwd === undefined && options.space === undefined)
    throw new Error('Author requires the session working directory.');
  const app = new Hono();
  const registry =
    options.registry ??
    createAuthorCanvasRegistry(
      options.cwd,
      () => createBridge(options.invocation),
      options.sessionId,
      options.environment,
      options.workflowVisible,
      options.fileSystem,
      () => ({
        path: options.path,
        guardedFiles: options.guardedFiles,
        space: options.space,
        requester: poSpaceCallerOf(options.startedBy),
        sessionTarget: {
          sessionId: options.sessionId ?? '',
          starter: poSpaceCallerOf(options.startedBy),
          audience: { visibility: 'private', sharedWithOthers: false },
        },
      }),
    );
  app.get(routes.state.path, (context) =>
    context.json({
      sessionId: options.sessionId ?? null,
      ...(options.readState ?? inactiveState)(),
    } satisfies AuthorSessionView),
  );
  app.get(routes.annotations.path, (context) =>
    context.json({ captures: [...(options.readAnnotations?.() ?? [])] } satisfies AuthorAnnotationsView),
  );
  app.route('/', createAuthorBridgeApi(registry));
  app.route(
    '/',
    createAuthorDocumentApi({
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      workflowVisible: options.workflowVisible,
      fileSystem: options.fileSystem,
      path: options.path,
      guardedFiles: options.guardedFiles,
      space: options.space,
      sessions: options.sessions,
      startedBy: options.startedBy,
      open: (path, signal, alias) => registry.open(path, signal, alias),
      auditTrail: options.auditTrail,
    }),
  );
  return app;
}

export function createAuthorPackageApi(
  path: NonNullable<AuthorSpaceResolutionContext['path']>,
  guardedFiles?: PoGuardedFiles,
  fileSystem?: FileSystem,
  invocation?: PoInvocationService,
): PoApi {
  return {
    basePath: API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      // One server hosts many sessions, so its own directory is never a session's project.
      if (context.cwd === undefined) throw new Error('Author requires the session working directory.');
      const registry = createAuthorCanvasRegistry(
        context.cwd,
        () => createBridge(invocation),
        context.sessionId,
        context.environment,
        undefined,
        fileSystem,
        () => ({ path, ...(guardedFiles === undefined ? {} : { guardedFiles }) }),
      );
      const app = createAuthorApi({
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        cwd: context.cwd,
        path,
        ...(guardedFiles === undefined ? {} : { guardedFiles }),
        ...(fileSystem === undefined ? {} : { fileSystem }),
        ...(context.environment === undefined ? {} : { environment: context.environment }),
        ...(invocation === undefined ? {} : { invocation }),
        registry,
      });
      return { fetch: (request) => app.fetch(request), close: () => registry.dispose() };
    },
  };
}

/** The session API and tools share the same browser ownership and pending requests. */
export function createAuthorSessionApi(
  cwd: string | undefined,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
  /** Receives every change to the open canvases, and the empty list at start; the root hands it to `po/author`. */
  publishCanvases?: (canvases: Omit<AuthorOpenCanvas, 'type'>[]) => void,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
  spaceOptions?: {
    space?: PoSpaceService;
    sessions?: PoSpaceSessionDirectory;
    startedBy?: PoSessionStarter;
    path?: AuthorSpaceResolutionContext['path'];
    guardedFiles?: PoGuardedFiles;
    isDisposed?: () => boolean;
    readAnnotations?: () => readonly AuthorCaptureView[];
    invocation?: PoInvocationService;
    auditTrail?: () => AuditTrailService | undefined;
  },
): { api: PoApi; catalog: AuthorCatalog } {
  const registry = createAuthorCanvasRegistry(
    cwd,
    () => createBridge(spaceOptions?.invocation),
    sessionId,
    environment,
    workflowVisible,
    fileSystem,
    () => ({
      path: spaceOptions?.path,
      guardedFiles: spaceOptions?.guardedFiles,
      space: spaceOptions?.space,
      requester: poSpaceCallerOf(spaceOptions?.startedBy),
      sessionTarget: {
        sessionId,
        starter: poSpaceCallerOf(spaceOptions?.startedBy),
        audience: { visibility: 'private', sharedWithOthers: false },
      },
    }),
  );
  if (publishCanvases !== undefined) {
    registry.onChange(() => publishCanvases(registry.openCanvases()));
    publishCanvases([]);
  }
  return {
    catalog: {
      open: (path, signal, alias) => registry.open(path, signal, alias),
      async describe(signal, alias) {
        signal?.throwIfAborted();
        return registry.describe(alias);
      },
      execute: (input, signal) => registry.invoke(input, signal),
    },
    api: {
      basePath: API_BASE_PATH,
      start() {
        const app = createAuthorApi({
          cwd,
          sessionId,
          environment,
          registry,
          workflowVisible,
          fileSystem,
          path: spaceOptions?.path,
          guardedFiles: spaceOptions?.guardedFiles,
          space: spaceOptions?.space,
          sessions: spaceOptions?.sessions,
          startedBy: spaceOptions?.startedBy,
          readAnnotations: spaceOptions?.readAnnotations,
          ...(spaceOptions?.invocation === undefined ? {} : { invocation: spaceOptions.invocation }),
          auditTrail: spaceOptions?.auditTrail,
        });
        return {
          fetch: (request) => (spaceOptions?.isDisposed?.() ? new Response(null, { status: 403 }) : app.fetch(request)),
          close: () => registry.dispose(),
        };
      },
    },
  };
}
