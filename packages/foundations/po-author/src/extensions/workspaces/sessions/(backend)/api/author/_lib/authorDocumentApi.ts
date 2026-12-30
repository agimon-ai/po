import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import { poApiCallerFrom, poSessionStarterFrom, type PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import {
  poSpaceCallerOf,
  replaceRootBoundFile,
  RootBoundReplaceError,
  type FileSystem,
  type PoGuardedFiles,
  type PoSpaceCaller,
  type PoSpaceService,
  type PoSpaceSessionDirectory,
  type PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { Base64 } from 'effect/encoding';
import { Hono } from 'hono';
import { getMimeType } from 'hono/utils/mime';

import { DocumentRequestError } from '../../../../../../../dataTypes/DocumentRequestError';
import {
  parseStructuredDocument,
  preflightStructuredDocument,
  serializeStructuredDocument,
} from '../../../../../../../services/structuredDocuments';
import {
  AUTHOR_DOCUMENT_MAX_BYTES,
  inspectSource,
  readDocument,
  readSourceSlice,
  resolveDocument,
  type AuthorSpaceResolutionContext,
} from '../../../../../../../services/structuredDocuments/document';
import { routes } from '../../../../../../../types/apiRoutes';
import type { AuthorOpenFileResult } from '../../../../../../../types/author';
import type {
  CsvDialect,
  DocumentOperation,
  StructuredDocumentFormat,
} from '../../../../../../../types/structuredDocuments';

export { AUTHOR_DOCUMENT_MAX_BYTES } from '../../../../../../../services/structuredDocuments/document';

interface DocumentRequest {
  path?: unknown;
  alias?: unknown;
  format?: unknown;
  operations?: unknown;
  preflightDigest?: unknown;
  csvDialect?: unknown;
}

export interface AuthorDocumentApiOptions {
  cwd?: string;
  /** Admits the session's artifact folder beside the working tree. */
  sessionId?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  workflowVisible?: ArtifactWorkflowVisibility;
  fileSystem?: FileSystem;
  /** The host's descriptor-checked local disk; saves use it instead of `fileSystem` when bound. */
  path?: AuthorSpaceResolutionContext['path'];
  guardedFiles?: PoGuardedFiles;
  space?: PoSpaceService;
  sessions?: PoSpaceSessionDirectory;
  startedBy?: PoSessionStarter;
  resolveSessionTarget?: (
    requester: PoSpaceCaller,
    signal: AbortSignal,
  ) => Promise<PoSpaceSessionTarget | undefined> | PoSpaceSessionTarget | undefined;
  open?: (path: string, signal?: AbortSignal, alias?: string) => Promise<AuthorOpenFileResult>;
  auditTrail?: () => AuditTrailService | undefined;
}

const FORMATS = Object.freeze(['markdown-slides', 'csv', 'pptx', 'xlsx']);

function errorResponse(
  context: { json: (value: unknown, status: DocumentRequestError['status'] | 422 | 500) => Response },
  error: unknown,
): Response {
  const message = error instanceof Error ? error.message : 'Document operation failed.';
  // A refusal names its own status; anything else is a request the document cannot satisfy.
  return context.json(
    { error: message },
    error instanceof DocumentRequestError || error instanceof RootBoundReplaceError ? error.status : 422,
  );
}

function requestFormat(value: unknown): StructuredDocumentFormat {
  if (typeof value !== 'string' || !FORMATS.includes(value as StructuredDocumentFormat))
    throw new Error('A supported format is required.');
  return value as StructuredDocumentFormat;
}

function requestOperations(value: unknown): DocumentOperation[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100_000) throw new Error('A bounded operations array is required.');
  return value.map((operation) => {
    if (
      typeof operation !== 'object' ||
      operation === null ||
      typeof (operation as Record<string, unknown>).fragmentId !== 'string' ||
      typeof (operation as Record<string, unknown>).replacement !== 'string'
    ) {
      throw new Error('Each operation requires string fragmentId and replacement fields.');
    }
    return operation as DocumentOperation;
  });
}

async function bodyOf(request: Request): Promise<DocumentRequest> {
  const body = (await request.json()) as unknown;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('A JSON object is required.');
  return body as DocumentRequest;
}

export function createAuthorDocumentApi(options: AuthorDocumentApiOptions = {}): Hono {
  const app = new Hono();
  const spaceContextFor = async (request: Request): Promise<AuthorSpaceResolutionContext> => {
    if (!options.space) return { path: options.path, guardedFiles: options.guardedFiles, signal: request.signal };
    const requester = poSpaceCallerOf(poSessionStarterFrom(poApiCallerFrom(request.headers)));
    const signal = request.signal;
    let sessionTarget: PoSpaceSessionTarget | undefined;
    if (options.resolveSessionTarget) {
      sessionTarget = await options.resolveSessionTarget(requester, signal);
    } else if (options.sessions && options.sessionId) {
      sessionTarget = await options.sessions.resolveTarget(requester, options.sessionId, signal);
    } else {
      sessionTarget = {
        sessionId: options.sessionId ?? '',
        starter: poSpaceCallerOf(options.startedBy),
        audience: { visibility: 'private', sharedWithOthers: false },
      };
    }
    return {
      path: options.path,
      guardedFiles: options.guardedFiles,
      space: options.space,
      requester,
      ...(sessionTarget ? { sessionTarget } : {}),
      signal,
    };
  };

  app.get(routes.file.path, async (context) => {
    try {
      const spaceContext = await spaceContextFor(context.req.raw);
      const source = await resolveDocument(
        options.cwd,
        context.req.query('path'),
        options.sessionId,
        options.environment,
        options.fileSystem,
        spaceContext,
      );
      const slice = await readSourceSlice(
        source,
        { range: context.req.header('range'), ifMatch: context.req.header('if-match') },
        options.workflowVisible,
        options.fileSystem,
      );
      const headers = new Headers({
        'Content-Type': getMimeType(source.path) ?? 'application/octet-stream',
        ...(slice.sha256 === undefined ? {} : { 'X-File-SHA256': slice.sha256 }),
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
        ETag: slice.version,
      });
      if (slice.status === 412) return new Response(null, { status: 412, headers });
      if (slice.status === 416) {
        headers.set('Content-Range', `bytes */${slice.totalBytes}`);
        return new Response(null, { status: 416, headers });
      }
      if (slice.status === 206) headers.set('Content-Range', `bytes ${slice.start}-${slice.end}/${slice.totalBytes}`);
      headers.set('Content-Length', String(slice.bytes.byteLength));
      return new Response(slice.bytes as Uint8Array<ArrayBuffer>, { status: slice.status, headers });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.put(routes.fileWrite.path, async (context) => {
    try {
      const requested = context.req.query('path');
      const spaceContext = await spaceContextFor(context.req.raw);
      const source = await resolveDocument(
        options.cwd,
        requested,
        options.sessionId,
        options.environment,
        options.fileSystem,
        spaceContext,
      );
      if (source.kind === 'artifact')
        throw new DocumentRequestError({ message: 'Artifacts are read-only.', status: 403 });
      const expectedSha256 = context.req.header('X-Expected-SHA256');
      if (expectedSha256 === undefined || !/^[a-f0-9]{64}$/.test(expectedSha256))
        throw new DocumentRequestError({ message: 'X-Expected-SHA256 is required.', status: 400 });
      const chunks: Uint8Array[] = [];
      let length = 0;
      const reader = context.req.raw.body?.getReader();
      if (reader !== undefined) {
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            length += part.value.byteLength;
            if (length > AUTHOR_DOCUMENT_MAX_BYTES) {
              await reader.cancel();
              throw new DocumentRequestError({ message: 'File exceeds the save limit.', status: 413 });
            }
            chunks.push(part.value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (source.kind === 'space') {
        if (!source.writable) throw new DocumentRequestError({ message: 'This space is read-only.', status: 403 });
        if (!options.space)
          throw new DocumentRequestError({ message: 'Spaces are unavailable in this session.', status: 404 });
        try {
          const written = await options.space.writeFile(
            spaceContext?.requester ?? {},
            source.spaceId,
            source.relative,
            bytes,
            { expectedSha256 },
            context.req.raw.signal,
          );
          if (written.sha256 !== expectedSha256)
            await options
              .auditTrail?.()
              ?.recordCommitted({
                resource: { kind: 'space.file', space: source.spaceId, id: source.relative },
                action: 'update',
                producer: 'po-author',
                mutationKey: crypto.randomUUID(),
                revisionRef: written.sha256.slice(0, 16),
                caller: poApiCallerFrom(context.req.raw.headers) ?? null,
              })
              .catch(() => undefined);
          return new Response(null, { status: 204, headers: { 'X-File-SHA256': written.sha256 } });
        } catch (error) {
          if (error instanceof ArtifactAccessError)
            throw new DocumentRequestError({ message: error.message, status: error.status });
          if (
            error instanceof Error &&
            'status' in error &&
            typeof (error as { status: unknown }).status === 'number'
          ) {
            throw new DocumentRequestError({
              message: error.message,
              status: (error as { status: number }).status as DocumentRequestError['status'],
            });
          }
          throw error instanceof Error ? error : new Error('The space write failed.', { cause: error });
        }
      }
      if (!options.path) throw new Error('Author requires the host Path service.');
      const sha256 = await replaceRootBoundFile({
        path: options.path,
        root: source.root,
        relativePath: requested!,
        expectedSha256,
        bytes,
        maxBytes: AUTHOR_DOCUMENT_MAX_BYTES,
        signal: context.req.raw.signal,
        guardedFiles: options.guardedFiles,
        fileSystem: options.fileSystem,
      });
      if (sha256 !== expectedSha256)
        await options
          .auditTrail?.()
          ?.recordCommitted({
            resource: { kind: 'file', path: source.realPath },
            action: 'update',
            producer: 'po-author',
            mutationKey: crypto.randomUUID(),
            revisionRef: sha256.slice(0, 16),
            caller: poApiCallerFrom(context.req.raw.headers) ?? null,
          })
          .catch(() => undefined);
      return new Response(null, { status: 204, headers: { 'X-File-SHA256': sha256 } });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post(routes.documentsOpen.path, async (context) => {
    try {
      const body = await bodyOf(context.req.raw);
      if (body.format === undefined && options.open !== undefined) {
        return context.json(
          await options.open(body.path as string, context.req.raw.signal, body.alias as string | undefined),
        );
      }
      const spaceContext = await spaceContextFor(context.req.raw);
      if (body.format === undefined) {
        const source = await resolveDocument(
          options.cwd,
          body.path,
          options.sessionId,
          options.environment,
          options.fileSystem,
          spaceContext,
        );
        const { byteLength, sourceSha256 } = await inspectSource(source, options.workflowVisible, options.fileSystem);
        return context.json({
          path: body.path as string,
          byteLength,
          ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
        } satisfies AuthorOpenFileResult);
      }
      const bytes = await readDocument(
        options.cwd,
        body.path,
        options.sessionId,
        options.environment,
        options.workflowVisible,
        options.fileSystem,
        spaceContext,
      );
      return context.json(
        await parseStructuredDocument(requestFormat(body.format), bytes, body.csvDialect as Partial<CsvDialect>),
      );
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post(routes.documentsPreflight.path, async (context) => {
    try {
      const body = await bodyOf(context.req.raw);
      const spaceContext = await spaceContextFor(context.req.raw);
      const bytes = await readDocument(
        options.cwd,
        body.path,
        options.sessionId,
        options.environment,
        options.workflowVisible,
        options.fileSystem,
        spaceContext,
      );
      return context.json(
        await preflightStructuredDocument(
          requestFormat(body.format),
          bytes,
          requestOperations(body.operations),
          body.csvDialect as Partial<CsvDialect>,
        ),
      );
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post(routes.documentsSerialize.path, async (context) => {
    try {
      const body = await bodyOf(context.req.raw);
      if (typeof body.preflightDigest !== 'string') throw new Error('A preflight report digest is required.');
      const spaceContext = await spaceContextFor(context.req.raw);
      const bytes = await readDocument(
        options.cwd,
        body.path,
        options.sessionId,
        options.environment,
        options.workflowVisible,
        options.fileSystem,
        spaceContext,
      );
      const serialized = await serializeStructuredDocument(
        requestFormat(body.format),
        bytes,
        requestOperations(body.operations),
        body.preflightDigest,
        body.csvDialect as Partial<CsvDialect>,
      );
      return context.json({
        bytes: Base64.encode(serialized.bytes),
        encoding: 'base64',
        manifest: serialized.manifest,
        operationLog: serialized.operationLog,
      });
    } catch (error) {
      return errorResponse(context, error);
    }
  });
  return app;
}
