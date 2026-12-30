import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import { createArtifactsApi } from '@agimon-ai/po-artifact/artifactsApi';
import {
  poApiCallerFrom,
  poSessionStarterFrom,
  type PoApi,
  type PoApiHandler,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';
import {
  PO_PERSONAL_SPACE,
  poSpaceCallerOf,
  type FileSystem,
  type PoSpaceCaller,
  type PoSpacePickerSession,
  type PoSpaceService,
  type PoSpaceSessionDirectory,
} from '@agimon-ai/po-core/platform';
import type { AuditAction, AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { createScaffoldTemplates, isSpaceEligibleTemplate, type ScaffoldLibrary } from '@agimon-ai/po-scaffold';
import type { Path } from 'effect';
import { Hono, type Context as HonoContext } from 'hono';

import { SpaceWriteError } from '../../dataTypes/spaceWriteErrors';
import { API_BASE_PATH } from '../../types/apiRoutes';
import type { SpaceTemplates } from '../../types/space';
import { MAX_SPACE_FILE_BYTES, type StreamingSpaceService, validateRelativePath } from '../space';

export interface SpaceApiOptions {
  readonly path: Path.Path;
  readonly templatesFor?: (person: PoSessionStarter | undefined) => ScaffoldLibrary;
  readonly sessions?: PoSpaceSessionDirectory | (() => PoSpaceSessionDirectory | undefined);
  readonly auditTrail?: () => Pick<AuditTrailService, 'recordCommitted'> | undefined;
}

/**
 * Who asks, from the caller stamps the host verified. A local or unstamped request, or a paired device without a
 * federated person, is the host's owner.
 */
function requestCaller(request: Request): PoSpaceCaller {
  return poSpaceCallerOf(poSessionStarterFrom(poApiCallerFrom(request.headers)));
}

function errorResponse(context: HonoContext, error: unknown): Response {
  if (error instanceof SpaceWriteError) {
    return context.json(
      { code: error.reason, path: error.filePath, error: error.message },
      error.reason === 'exists' ? 409 : 403,
    );
  }
  const status =
    error instanceof ArtifactAccessError
      ? error.status
      : error instanceof Error && 'status' in error && typeof (error as { status: unknown }).status === 'number'
        ? (error as { status: number }).status
        : undefined;
  if (status !== undefined) {
    const message = error instanceof Error ? error.message : 'Space operation failed.';
    return context.json({ error: message }, status as 400 | 403 | 404 | 409 | 412 | 413 | 500 | 503);
  }
  const message = error instanceof Error ? error.message : 'Space operation failed.';
  return context.json({ error: message }, 500);
}

async function sha256Hex(content: string | Uint8Array): Promise<string> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const view = new Uint8Array(bytes.byteLength);
  view.set(bytes);
  const hash = await crypto.subtle.digest('SHA-256', view);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Forward a session-scoped Space request to the artifacts reader with the path rewritten to /preview or /content. */
function rewriteToArtifactRoute(request: Request, targetPath: '/preview' | '/content'): Request {
  const url = new URL(request.url);
  url.pathname = targetPath;
  return new Request(url.toString(), {
    method: request.method,
    headers: request.headers,
  });
}

/** The spaces this caller may use, and one space's files, mutations, trash, and session-scoped readers. */
export function createSpaceApi(
  space: StreamingSpaceService,
  fs: FileSystem | undefined,
  options: SpaceApiOptions,
): Hono {
  const app = new Hono();
  const readSessions = () => (typeof options.sessions === 'function' ? options.sessions() : options.sessions);
  const recordCommitted = (
    request: Request,
    event: {
      space: string;
      path: string;
      action: AuditAction;
      previousSpace?: string;
      previousPath?: string;
      revisionRef?: string;
    },
  ): Promise<void> => {
    const trail = options.auditTrail?.();
    if (!trail) return Promise.resolve();
    return trail
      .recordCommitted({
        resource: { kind: 'space.file', space: event.space, id: event.path },
        ...(event.previousPath
          ? {
              previousResource: {
                kind: 'space.file',
                space: event.previousSpace ?? event.space,
                id: event.previousPath,
              },
            }
          : {}),
        action: event.action,
        producer: 'po-space',
        mutationKey: crypto.randomUUID(),
        ...(event.revisionRef ? { revisionRef: event.revisionRef } : {}),
        caller: poApiCallerFrom(request.headers) ?? null,
      })
      .catch(() => undefined);
  };

  app.get('/spaces', async (context) =>
    context.json({ spaces: await space.spaces(requestCaller(context.req.raw), context.req.raw.signal as AbortSignal) }),
  );

  app.get('/templates', async (context) => {
    try {
      const { headers, signal } = context.req.raw;
      const caller = poApiCallerFrom(headers);
      const person = poSessionStarterFrom(caller);
      const id = context.req.query('space') ?? PO_PERSONAL_SPACE;
      const selected = (await space.spaces(poSpaceCallerOf(person), signal)).find((entry) => entry.id === id);
      if (!selected) return context.json({ error: 'This space is unavailable.' }, 404);
      if (!options.templatesFor) return context.json({ error: 'Templates are unavailable.' }, 503);
      const sets = await options.templatesFor(person).list(signal);
      const result: SpaceTemplates = {
        templates: sets
          .filter((set) => set.enabled && !set.error)
          .flatMap((set) =>
            set.templates.filter(isSpaceEligibleTemplate).map(({ name, description, variablesSchema }) => ({
              set: set.id,
              setLabel: set.label,
              name,
              description,
              variablesSchema,
            })),
          ),
        writable: selected.capabilities.writeFiles,
        canManage: caller?.locality !== 'remote' || caller.access !== 'member',
      };
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/from-template', async (context) => {
    const changed = () =>
      context.json({ code: 'changed', error: 'The template changed. Check the destination again.' }, 409);
    try {
      const { headers, signal } = context.req.raw;
      const person = poSessionStarterFrom(poApiCallerFrom(headers));
      const caller = poSpaceCallerOf(person);
      const body: unknown = await context.req.json().catch(() => undefined);
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return context.json({ error: 'A template and variables are required.' }, 400);
      const {
        space: id,
        set,
        boilerplate,
        variables,
        preview,
        expectedPath,
        expectedPin,
      } = body as Record<string, unknown>;
      if (
        typeof id !== 'string' ||
        typeof set !== 'string' ||
        typeof boilerplate !== 'string' ||
        !variables ||
        typeof variables !== 'object' ||
        Array.isArray(variables) ||
        (preview !== true && typeof expectedPath !== 'string')
      )
        return context.json({ error: 'A Space, template, variables and preview or expected path are required.' }, 400);
      const selected = (await space.spaces(caller, signal)).find((entry) => entry.id === id);
      if (!selected) return context.json({ error: 'This space is unavailable.' }, 404);
      if (!selected.capabilities.writeFiles) throw new SpaceWriteError({ reason: 'read-only' });
      if (!options.templatesFor || !fs) return context.json({ error: 'Templates are unavailable.' }, 503);
      const opened = await options
        .templatesFor(person)
        .openTemplate({ set, kind: 'boilerplate', name: boilerplate }, signal)
        .catch(() => undefined);
      if (!opened || !isSpaceEligibleTemplate(opened.template)) return changed();
      const templates = createScaffoldTemplates({
        path: options.path,
        fs,
        readTemplate: (file) => opened.source.readTemplate(file),
        ...(opened.source.write ? { write: opened.source.write } : {}),
        setName: set,
      });
      const definitions = await templates.list().catch(() => undefined);
      if (!definitions?.some((template) => template.name === boilerplate && isSpaceEligibleTemplate(template)))
        return changed();
      const plan = await templates
        .plan({ boilerplate, variables: variables as Record<string, unknown>, destination: 'space' }, signal)
        .catch((error: unknown) => {
          throw new ArtifactAccessError({
            message: error instanceof Error ? error.message : 'Could not plan this template.',
            status: 400,
          });
        });
      if (plan.files.length !== 1) return changed();
      const file = plan.files[0]!;
      const path = validateRelativePath(file.path);
      const pin = {
        sourceId: opened.template.sourceId ?? opened.source.id,
        origin: opened.template.origin ?? opened.view.origin,
        digest: await sha256Hex(file.content),
      };
      if (preview === true) return context.json({ path, pin });
      if (path !== expectedPath) return changed();
      if (expectedPin !== undefined) {
        const candidatePin = expectedPin as Record<string, unknown>;
        if (
          typeof candidatePin !== 'object' ||
          candidatePin === null ||
          candidatePin.sourceId !== pin.sourceId ||
          candidatePin.origin !== pin.origin ||
          candidatePin.digest !== pin.digest
        ) {
          return changed();
        }
      }
      const created = await space.createFile(caller, id, path, file.content, signal);
      await recordCommitted(context.req.raw, {
        space: id,
        path,
        action: 'create',
        revisionRef: pin.digest.slice(0, 16),
      });
      return context.json(created, 201);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/spaces', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { label?: unknown };
      if (typeof body.label !== 'string') return context.json({ error: 'Space label is required.' }, 400);
      const created = await space.createSpace(
        requestCaller(context.req.raw),
        body.label,
        context.req.raw.signal as AbortSignal,
      );
      return context.json({ space: created }, 201);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.patch('/spaces/:id', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { label?: unknown };
      if (typeof body.label !== 'string') return context.json({ error: 'Space label is required.' }, 400);
      const updated = await space.renameSpace(
        requestCaller(context.req.raw),
        context.req.param('id'),
        body.label,
        context.req.raw.signal as AbortSignal,
      );
      return context.json({ space: updated });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.delete('/spaces/:id', async (context) => {
    try {
      const expectedDigest = context.req.query('expectedInventoryDigest') || undefined;
      const result = await space.deleteSpace(
        requestCaller(context.req.raw),
        context.req.param('id'),
        expectedDigest,
        context.req.raw.signal as AbortSignal,
      );
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get('/', async (context) => {
    const id = context.req.query('space') ?? PO_PERSONAL_SPACE;
    const caller = requestCaller(context.req.raw);
    const signal = context.req.raw.signal as AbortSignal;
    if (fs) {
      try {
        const listed = await space.list(caller, id, signal);
        return context.json(listed);
      } catch (error) {
        return errorResponse(context, error);
      }
    }
    const location = await space.resolve(caller, id, signal);
    if (!location) return context.json({ error: 'This space is unavailable.' }, 404);
    return createArtifactsApi(options.path, location.root, { fs }).fetch(context.req.raw);
  });

  app.on('GET', ['/preview', '/content'], async (context) => {
    const id = context.req.query('space') ?? PO_PERSONAL_SPACE;
    const location = await space.resolve(requestCaller(context.req.raw), id, context.req.raw.signal as AbortSignal);
    // Unknown and refused spaces look the same, so a caller learns nothing about spaces it may not use.
    if (!location) return context.json({ error: 'This space is unavailable.' }, 404);
    return createArtifactsApi(options.path, location.root, { fs }).fetch(context.req.raw);
  });

  app.post('/folders', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { space?: unknown; path?: unknown };
      if (typeof body.path !== 'string') return context.json({ error: 'Folder path is required.' }, 400);
      const id = typeof body.space === 'string' && body.space.length > 0 ? body.space : PO_PERSONAL_SPACE;
      const folder = await space.createFolder(
        requestCaller(context.req.raw),
        id,
        body.path,
        context.req.raw.signal as AbortSignal,
      );
      await recordCommitted(context.req.raw, { space: id, path: folder.path, action: 'create' });
      return context.json({ folder }, 201);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.put('/content', async (context) => {
    try {
      const id = context.req.query('space') ?? PO_PERSONAL_SPACE;
      const filePath = context.req.query('path');
      if (!filePath) return context.json({ error: 'File path is required.' }, 400);
      const expectedSha256 = context.req.header('x-expected-sha256') || undefined;
      const createOnly = context.req.header('x-create-only') === 'true';
      const raw = context.req.raw;
      const length = raw.headers.get('content-length');
      if (length !== null && !/^[0-9]+$/u.test(length)) return context.json({ error: 'Invalid Content-Length.' }, 400);
      const contentLength = length === null ? undefined : Number(length);
      if (contentLength !== undefined && contentLength > MAX_SPACE_FILE_BYTES)
        return context.json({ error: 'File exceeds the 32 MiB Space limit.' }, 413);
      const caller = requestCaller(raw);
      const options = { ...(expectedSha256 ? { expectedSha256 } : {}), ...(createOnly ? { createOnly } : {}) };
      const signal = raw.signal as AbortSignal;
      const result = space.writeStream
        ? await space.writeStream(
            caller,
            id,
            filePath,
            { body: raw.body ?? new Blob().stream(), contentLength },
            options,
            signal,
          )
        : await space.writeFile(caller, id, filePath, new Uint8Array(await raw.arrayBuffer()), options, signal);
      if (!expectedSha256 || result.sha256 !== expectedSha256)
        await recordCommitted(raw, {
          space: id,
          path: filePath,
          action: createOnly ? 'create' : 'update',
          ...(result && typeof result === 'object' && 'sha256' in result && typeof result.sha256 === 'string'
            ? { revisionRef: result.sha256.slice(0, 16) }
            : {}),
        });
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/rename', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as {
        space?: unknown;
        fromPath?: unknown;
        toPath?: unknown;
      };
      if (typeof body.fromPath !== 'string' || typeof body.toPath !== 'string')
        return context.json({ error: 'fromPath and toPath are required.' }, 400);
      const id = typeof body.space === 'string' && body.space.length > 0 ? body.space : PO_PERSONAL_SPACE;
      const result = await space.renameEntry(
        requestCaller(context.req.raw),
        id,
        body.fromPath,
        body.toPath,
        context.req.raw.signal as AbortSignal,
      );
      if (body.fromPath !== result.path) {
        await recordCommitted(context.req.raw, {
          space: id,
          path: result.path,
          previousSpace: id,
          previousPath: body.fromPath,
          action: 'move',
        });
      }
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/move', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as {
        fromSpace?: unknown;
        fromPath?: unknown;
        toSpace?: unknown;
        toPath?: unknown;
      };
      if (typeof body.fromPath !== 'string' || typeof body.toSpace !== 'string')
        return context.json({ error: 'fromPath and toSpace are required.' }, 400);
      const fromSpace =
        typeof body.fromSpace === 'string' && body.fromSpace.length > 0 ? body.fromSpace : PO_PERSONAL_SPACE;
      const toPath = typeof body.toPath === 'string' && body.toPath.length > 0 ? body.toPath : undefined;
      const result = await space.moveEntry(
        requestCaller(context.req.raw),
        fromSpace,
        body.fromPath,
        body.toSpace,
        toPath,
        context.req.raw.signal as AbortSignal,
      );
      await recordCommitted(context.req.raw, {
        space: body.toSpace,
        path: result.path,
        previousSpace: fromSpace,
        previousPath: body.fromPath,
        action: result.partial ? 'copy' : 'move',
      });
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.delete('/content', async (context) => {
    try {
      const id = context.req.query('space') ?? PO_PERSONAL_SPACE;
      const entryPath = context.req.query('path');
      if (!entryPath) return context.json({ error: 'Path is required.' }, 400);
      const expectedDigest = context.req.query('expectedInventoryDigest') || undefined;
      const result = await space.deleteEntry(
        requestCaller(context.req.raw),
        id,
        entryPath,
        expectedDigest,
        context.req.raw.signal as AbortSignal,
      );
      await recordCommitted(context.req.raw, {
        space: id,
        path: result.trashEntry.originalPath ?? entryPath,
        action: 'trash',
      });
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get('/trash', async (context) => {
    try {
      const entries = await space.listTrash(requestCaller(context.req.raw), context.req.raw.signal as AbortSignal);
      return context.json({ entries });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/trash/:entryId/restore', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { renameOnConflict?: unknown };
      const result = await space.restoreTrash(
        requestCaller(context.req.raw),
        context.req.param('entryId'),
        { renameOnConflict: body.renameOnConflict === true },
        context.req.raw.signal as AbortSignal,
      );
      if (
        result.restoredKind !== 'space' &&
        'spaceId' in result &&
        'path' in result &&
        typeof result.path === 'string'
      ) {
        await recordCommitted(context.req.raw, {
          space: result.spaceId,
          path: result.path,
          action: 'restore',
        });
      }
      return context.json(result);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.delete('/trash/:entryId', async (context) => {
    try {
      await space.purgeTrash(
        requestCaller(context.req.raw),
        context.req.param('entryId'),
        context.req.raw.signal as AbortSignal,
      );
      return context.json({ ok: true });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post('/picker-sessions', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { spaceId?: unknown; path?: unknown };
      if (typeof body.spaceId !== 'string' || !body.spaceId || typeof body.path !== 'string' || !body.path)
        return context.json({ error: 'spaceId and path are required.' }, 400);
      const sessionDirectory = readSessions();
      if (!sessionDirectory)
        return context.json({ error: 'Session eligibility directory is unavailable on this host.' }, 503);
      const caller = requestCaller(context.req.raw);
      const signal = context.req.raw.signal as AbortSignal;
      const resolved = await space.resolve(caller, body.spaceId, signal);
      if (!resolved) return context.json({ error: 'This space is unavailable.' }, 404);
      const discoverable = await sessionDirectory.listForCaller(caller, signal);
      const sessions: PoSpacePickerSession[] = [];
      for (const candidate of discoverable) {
        const check = await space.checkSessionEligibility(caller, body.spaceId, body.path, candidate.target, signal);
        sessions.push({
          id: candidate.id,
          name: candidate.name,
          detail: candidate.detail,
          state: candidate.state,
          ...(candidate.workspaceId ? { workspaceId: candidate.workspaceId } : {}),
          eligible: check.eligible,
          ...(check.ineligibleReason ? { ineligibleReason: check.ineligibleReason } : {}),
        });
      }
      return context.json({ sessions });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get('/sessions/:sessionId/preview', async (context) => {
    try {
      const sessionDirectory = readSessions();
      if (!sessionDirectory) return context.json({ error: 'This space is unavailable.' }, 404);
      const caller = requestCaller(context.req.raw);
      const signal = context.req.raw.signal as AbortSignal;
      const spaceId = context.req.query('space') ?? PO_PERSONAL_SPACE;
      const filePath = context.req.query('path');
      if (!filePath) return context.json({ error: 'Path is required.' }, 400);
      const target = await sessionDirectory.resolveTarget(caller, context.req.param('sessionId'), signal);
      if (!target) return context.json({ error: 'This space is unavailable.' }, 404);
      const resolved = await space.resolveForSession(caller, spaceId, filePath, target, signal);
      if (!resolved) return context.json({ error: 'This space is unavailable.' }, 404);
      return createArtifactsApi(options.path, resolved.location.root, { fs }).fetch(
        rewriteToArtifactRoute(context.req.raw, '/preview'),
      );
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get('/sessions/:sessionId/content', async (context) => {
    try {
      const sessionDirectory = readSessions();
      if (!sessionDirectory) return context.json({ error: 'This space is unavailable.' }, 404);
      const caller = requestCaller(context.req.raw);
      const signal = context.req.raw.signal as AbortSignal;
      const spaceId = context.req.query('space') ?? PO_PERSONAL_SPACE;
      const filePath = context.req.query('path');
      if (!filePath) return context.json({ error: 'Path is required.' }, 400);
      const target = await sessionDirectory.resolveTarget(caller, context.req.param('sessionId'), signal);
      if (!target) return context.json({ error: 'This space is unavailable.' }, 404);
      const resolved = await space.resolveForSession(caller, spaceId, filePath, target, signal);
      if (!resolved) return context.json({ error: 'This space is unavailable.' }, 404);
      return createArtifactsApi(options.path, resolved.location.root, { fs }).fetch(
        rewriteToArtifactRoute(context.req.raw, '/content'),
      );
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  return app;
}

export function createSpaceHttpApi(
  space: PoSpaceService | undefined,
  fs: FileSystem | undefined,
  options: SpaceApiOptions,
): PoApi {
  return {
    basePath: API_BASE_PATH,
    start(): PoApiHandler {
      // A level without the host's binding answers plainly instead of failing the whole plugin.
      if (!space)
        return {
          fetch: () => Response.json({ error: 'Spaces are available only on the host.' }, { status: 503 }),
          close: () => undefined,
        };
      const app = createSpaceApi(space, fs, options);
      return { fetch: (request) => app.fetch(request), close: () => undefined };
    },
  };
}
