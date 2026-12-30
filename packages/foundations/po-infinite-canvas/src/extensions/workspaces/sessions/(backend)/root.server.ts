import type { ArtifactStorage } from '@agimon-ai/po-artifact';
import { ARTIFACTS_SERVICE } from '@agimon-ai/po-artifact';
import { PO_AUTHOR_CONTRACT, type PoAuthorService } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_PERSON_COLOR_SCHEME_CONTRACT } from '@agimon-ai/po-core/personColorScheme';
import { PO_SESSION_TEMP_DIR, type PoElectronService, type PoPageCaptureService } from '@agimon-ai/po-core/platform';
import {
  defineRoot,
  defineService,
  PoInvocation,
  runCleanups,
  type PoServiceIdentity,
} from '@agimon-ai/po-core/pluginAbi';
import {
  defineServiceContract,
  PO_AUDIT_TRAIL_CONTRACT,
  PO_ELECTRON_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_HOST_CONFIG_CONTRACT,
  PO_PAGE_CAPTURE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Effect, Layer, Option, type Scope } from 'effect';

import {
  CANVAS_FILE_SUFFIX,
  CANVAS_PACKAGE_NAME,
  INFINITE_CANVAS_CHANGED_EVENT,
  INFINITE_CANVAS_TYPE,
} from '../../../../constants/infiniteCanvas';
import { electronPageCapture } from '../../../../services/canvasExport';
import { createCanvasNamespace } from '../../../../services/canvasNamespace';
import { createCanvasOperations } from '../../../../services/canvasService';
import { PO_INFINITE_CANVAS_CONTRACT } from '../../../../services/canvasService/type';
import { createCanvasSettleHook } from '../../../../services/canvasSettleHook';
import { CanvasSession, unavailableCanvasService } from './_lib/canvasSession';
import { createCanvasApi } from './api/infinite-canvas/_lib/canvasApi';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

// ponytail: the po-artifact build in this tree does not ship ARTIFACTS_CONTRACT yet. Scopes resolve by
// contract name, so this narrow view of 'po/artifacts' reads the same binding; switch to ARTIFACTS_CONTRACT
// from @agimon-ai/po-artifact once its dist exports it.

const ARTIFACTS_VIEW_CONTRACT = defineServiceContract<Pick<ArtifactStorage, 'workflowVisible'>>()(ARTIFACTS_SERVICE, {
  scope: 'host',
  description: 'Artifact storage workflow visibility, read by the infinite canvas.',
});

/** `canvas.directory` from the session's config snapshot; po-config already validated its shape. */
function canvasDirectory(config: unknown): string | undefined {
  if (typeof config !== 'object' || config === null || !('getSnapshot' in config)) return undefined;
  const read: unknown = config.getSnapshot;
  if (typeof read !== 'function') return undefined;
  const snapshot: unknown = read.call(config);
  if (typeof snapshot !== 'object' || snapshot === null || !('settings' in snapshot)) return undefined;
  const settings: unknown = snapshot.settings;
  if (typeof settings !== 'object' || settings === null || !('canvas' in settings)) return undefined;
  const canvas: unknown = settings.canvas;
  if (typeof canvas !== 'object' || canvas === null || !('directory' in canvas)) return undefined;
  return typeof canvas.directory === 'string' ? canvas.directory : undefined;
}
/**
 * The session's one `po/infinite-canvas`, shared by the HTTP route and the `canvas` namespace. Registers the
 * `infinite-canvas` Author canvas type softly, so this package still mounts where Author is absent.
 */
const buildCanvasSession: Effect.Effect<
  CanvasSession,
  never,
  PoServiceIdentity<'po/server-host'> | PoServiceIdentity<'po/server-scope'> | PoInvocation | Path.Path | Scope.Scope
> = Effect.gen(function* () {
  const invocation = yield* PoInvocation;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  // Optional: the canvas also mounts where no session agent is bound.
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const { environment, directEvents } = host.context;
  const homeDirectory = host.context.homeDirectory ?? agent?.context.configHomeDirectory;
  const artifactEnvironment =
    environment === undefined
      ? homeDirectory
        ? Object.freeze({ HOME: homeDirectory })
        : undefined
      : environment.HOME || !homeDirectory
        ? environment
        : Object.freeze({ ...environment, HOME: homeDirectory });
  // One server hosts many sessions, so its own directory is never a session's workspace.
  const cwd = agent?.context.cwd ?? host.context.cwd;
  const sessionId = agent?.context.sessionId ?? host.context.sessionId;
  const fileSystem = scope.resolve(PO_FS_CONTRACT);
  const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
  let disposed = false;
  let author: PoAuthorService | undefined;
  let pageCapture: PoPageCaptureService | undefined;
  let electron: PoElectronService | undefined;
  const workflowVisible = (relativePath: string, kind: Parameters<ArtifactStorage['workflowVisible']>[1]) =>
    !disposed && scope.resolve(ARTIFACTS_VIEW_CONTRACT)?.workflowVisible(relativePath, kind) === true;
  const temporaryDirectory = environment?.[PO_SESSION_TEMP_DIR];
  // Po Desktop's own Electron renders a temp file; elsewhere a bound po/page-capture (the dev layer's Chrome) does.
  const capture = (): PoPageCaptureService | undefined =>
    (electron && fileSystem && temporaryDirectory
      ? electronPageCapture(electron, { fileSystem }, temporaryDirectory)
      : undefined) ?? pageCapture;
  const operations =
    cwd === undefined || fileSystem === undefined
      ? undefined
      : createCanvasOperations({
          invocation,
          files: {
            path: yield* Path.Path,
            cwd,
            fileSystem,
            ...(guardedFiles === undefined ? {} : { guardedFiles }),
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(artifactEnvironment === undefined ? {} : { environment: artifactEnvironment }),
            workflowVisible,
          },
          logger: {
            warn: (message, error) =>
              host.context.onNotice(
                `${message}${error === undefined ? '' : `: ${error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error)}`}`,
              ),
          },
          author: () => author,
          // Read per export: config may rebind while the session runs.
          directory: () => canvasDirectory(scope.resolve(PO_HOST_CONFIG_CONTRACT)),
          capture,
          // Read per export: the person's scheme follows their latest message.
          colorScheme: () => scope.resolve(PO_PERSON_COLOR_SCHEME_CONTRACT)?.read(),
          // Optional: resolved per mutation so audit trail can mount before or after canvas.
          auditTrail: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
        });
  const service = operations?.service;
  const stopPublishing =
    service !== undefined && sessionId !== undefined
      ? service.subscribe((change) => {
          if (disposed) return;
          directEvents?.publish(INFINITE_CANVAS_CHANGED_EVENT, sessionId, change);
        })
      : undefined;
  const assertAvailable = () => {
    if (disposed) throw new Error('Infinite canvas session is disposed.');
  };
  const stops: (() => void | Promise<void>)[] = [];
  stops.push(
    scope.follow(PO_AUTHOR_CONTRACT, (current) => {
      author = current;
      const registration = current.registerCanvasType({
        type: INFINITE_CANVAS_TYPE,
        match: (path) => path.toLowerCase().endsWith(CANVAS_FILE_SUFFIX),
      });
      return () => {
        registration.dispose();
        if (author === current) author = undefined;
      };
    }),
    scope.follow(PO_PAGE_CAPTURE_CONTRACT, (current) => {
      pageCapture = current;
      return () => {
        if (pageCapture === current) pageCapture = undefined;
      };
    }),
    scope.follow(PO_ELECTRON_CONTRACT, (current) => {
      electron = current;
      return () => {
        if (electron === current) electron = undefined;
      };
    }),
  );
  if (service !== undefined && sessionId !== undefined) {
    stops.push(
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const lifetime = new AbortController();
        const registration = codemode.register(
          CANVAS_PACKAGE_NAME,
          createCanvasNamespace({
            sessionId,
            service,
            assertAvailable() {
              lifetime.signal.throwIfAborted();
              assertAvailable();
              agent?.assertActive(CANVAS_PACKAGE_NAME);
            },
          }),
        );
        return () => {
          lifetime.abort();
          registration.dispose();
        };
      }),
    );
    if (agent !== undefined && operations !== undefined) {
      const settle = createCanvasSettleHook({
        read: (path, signal) => service.read(path, signal),
        subscribe: (listener) => service.subscribe(listener),
        readRevision: (path, signal) => operations.readRevision(path, signal),
        subscribeSummary: (listener) => operations.subscribeSummary(listener),
      });
      const registration = agent.registerHook(settle.hook);
      stops.push(() => {
        registration.dispose();
        settle.dispose();
      });
    }
  }
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      disposed = true;
      return runCleanups([() => stopPublishing?.(), ...stops.toReversed()], 'Infinite canvas cleanup failed.');
    }),
  );
  return { service, api: operations === undefined ? undefined : createCanvasApi(operations.service, operations) };
});

const sessionLayer = Layer.effect(CanvasSession, buildCanvasSession);
const contractLayer = defineService(
  PO_INFINITE_CANVAS_CONTRACT,
  Effect.map(CanvasSession, (canvas) => canvas.service ?? unavailableCanvasService()),
);

const services = [Layer.provideMerge(contractLayer, sessionLayer)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-infinite-canvas/session',
  exclusive: false,
  inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
  services,
});
