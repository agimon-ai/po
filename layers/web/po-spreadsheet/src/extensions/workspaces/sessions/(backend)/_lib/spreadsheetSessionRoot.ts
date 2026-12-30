import { artifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_AUTHOR_CONTRACT } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { BACKGROUND_CONTEXT, getOrThrow, replaceRootBoundFile } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_TRAIL_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { SPREADSHEET_CANVAS_TYPE, SPREADSHEET_SUFFIX } from '../../../../../constants/spreadsheet';
import { SPREADSHEET_ENGINE_CONTRACT } from '../../../../../schemas/contracts';
import { createSpreadsheetApi } from '../../../../../services/spreadsheetApi';
import { createSpreadsheetEngine } from '../../../../../services/spreadsheetEngine/host';
import { createSpreadsheetNamespace } from '../../../../../services/spreadsheetNamespace';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const GUIDE = 'src/prompts/codemode-how-to-author-spreadsheet/SKILL.md';
// safety-cap: 25 MiB workbook save cap
const WORKBOOK_SAFETY_BYTES = 25 * 1024 * 1024;

/**
 * The session's one spreadsheet API, shared by the route the canvas calls and the `spreadsheet`
 * namespace, so both edit the same open workbooks through one queue and one save fence. Also
 * registers `.xlsx` canvases with Author, softly, so this package still mounts where Author is absent.
 */
export interface SpreadsheetSessionRoot {
  readonly fetch: ((request: Request) => Promise<Response>) | undefined;
}

export const createSpreadsheetSessionRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const invocation = yield* PoInvocation;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  // The local disk's descriptor-checked saves where the host has one, else the injected file system.
  const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
  const { cwd, sessionId, environment, homeDirectory } = host.context;
  let disposed = false;
  const read = async (path: string) => getOrThrow(await fs.readBinaryFile(path, BACKGROUND_CONTEXT));
  // One server hosts many sessions, so its own directory is never a session's workspace.
  const api =
    cwd === undefined
      ? undefined
      : createSpreadsheetApi({
          invocation,
          path,
          onNotice: (message) => {
            void invocation.runExit(Effect.logWarning(message));
          },
          cwd,
          // The host-admitted environment and homeDirectory name the artifact folder, as for Author.
          ...(sessionId === undefined || environment === undefined
            ? {}
            : { artifactRoot: artifactRoot(path, sessionId, environment, homeDirectory) }),
          files: {
            canonical: async (path) => getOrThrow(await fs.canonicalPath(path, BACKGROUND_CONTEXT)),
            size: async (path) => getOrThrow(await fs.fileInfo(path, BACKGROUND_CONTEXT)).size,
            read,
          },
          // Author's own save: replaces an existing file under the root only while its SHA-256 still matches.
          save: ({ root, relative, bytes, expectedSha256 }) =>
            replaceRootBoundFile({
              path,
              root,
              relativePath: relative,
              bytes,
              expectedSha256,
              maxBytes: WORKBOOK_SAFETY_BYTES,
              guardedFiles,
              fileSystem: fs,
            }),
          // A host engine (the edge's engine Worker) when bound, else the package's own.
          engine:
            scope.resolve(SPREADSHEET_ENGINE_CONTRACT) ??
            (yield* createSpreadsheetEngine(read, scope.resolve(PO_WORKER_THREADS_CONTRACT))),
          // Optional: resolved per save so audit trail can mount before or after spreadsheet.
          auditTrail: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
        });
  const fetch =
    api === undefined
      ? undefined
      : async (request: Request) => {
          request.signal.throwIfAborted();
          const response = await api.app.fetch(request);
          request.signal.throwIfAborted();
          return response;
        };
  // Author and codemode may bind after this package mounts; follow re-registers whenever either changes.
  const follows = [
    scope.follow(PO_AUTHOR_CONTRACT, (author) => {
      const registration = author.registerCanvasType({
        type: SPREADSHEET_CANVAS_TYPE,
        match: (path) => path.toLowerCase().endsWith(SPREADSHEET_SUFFIX),
        guide: {
          name: `codemode-how-to-author-${SPREADSHEET_CANVAS_TYPE}`,
          description:
            'Read and edit an Excel workbook canvas (.xlsx) through webmcp: cells and formulas, rows, columns and sheets, with protected sheets kept read-only.',
          kind: 'skill',
          path: packageResource.path(import.meta.url, GUIDE),
          read: () => packageResource.read(import.meta.url, GUIDE),
        },
      });
      return () => registration.dispose();
    }),
  ];
  if (fetch !== undefined && sessionId !== undefined)
    follows.push(
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const registration = codemode.register(
          '@agimon-ai/po-spreadsheet',
          createSpreadsheetNamespace({
            sessionId,
            assertAvailable: () => {
              if (disposed) throw new Error('Spreadsheet session is unavailable.');
            },
            request: async (path, init) => {
              const request = new Request(new URL(path, 'http://localhost'), init);
              request.signal.throwIfAborted();
              const response = await api!.fetchAsAssistant(request);
              request.signal.throwIfAborted();
              return response;
            },
          }),
        );
        return () => registration.dispose();
      }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      disposed = true;
      for (const stop of follows.reverse()) stop();
      if (api) yield* api.close;
    }),
  );
  const root: SpreadsheetSessionRoot = { fetch };
  return root;
});
