import {
  PO_SHARE_FILE_REMOTE_OFF_MESSAGE,
  poApiCallerFrom,
  type PoApi,
  type PoApiContext,
} from '@agimon-ai/po-core/packageApi';
import type { PoApiCaller } from '@agimon-ai/po-core/packageApi';
import {
  PO_PERSONAL_SPACE,
  poSpaceCallerOf,
  type FileSystem,
  type PoSpaceCaller,
  type PoSpaceInfo,
  type PoSpaceService,
} from '@agimon-ai/po-core/platform';
import type { AuditTrailService, PoWorkspaceCache } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Result } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { Hono, type Context as HonoContext } from 'hono';

import { MAX_PREVIEW_BYTES } from '../../constants/artifacts';
import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { ArtifactReadFailure } from '../../dataTypes/artifactsApiErrors';
import { MAX_CONTENT_BYTES, MAX_RANGED_VIDEO_BYTES } from '../../schemas/fileLimits';
import { routes } from '../../types/apiRoutes';
import type { ArtifactPreview, ArtifactReadOptions, ArtifactWorkflowVisibility } from '../../types/artifacts';
import {
  artifactFileSystemAvailable,
  artifactRoot,
  isArtifactAccessError,
  openArtifactDownload,
  readArtifactBytes,
  resolveArtifactRevealPath,
} from '../artifactFiles';
import type { ArtifactPath } from '../artifactFiles/artifactPaths';
import { discoverArtifacts, type ArtifactInvocation } from '../artifactFiles/discovery';
import { type ArtifactReader, createArtifactReader } from '../artifactFiles/reader';
import type { ArtifactLink } from '../artifactLinks/type';
import type { ArtifactStorage } from '../artifacts/type';

async function readArtifactResponse(
  invocation: ArtifactInvocation | undefined,
  kind: 'preview' | 'content',
  read: () => Promise<Response>,
): Promise<Response> {
  if (!invocation) return read();
  const operation = Effect.tryPromise({
    try: read,
    catch: (cause) => new ArtifactReadFailure({ cause }),
  }).pipe(Effect.catch(({ cause }) => (isArtifactAccessError(cause) ? Effect.fail(cause) : Effect.die(cause))));
  const exit = await invocation.runExit(
    Effect.gen(function* () {
      // The span ends with no response or error payload; only the HTTP status is exported.
      let outcome: Exit.Exit<Response, ArtifactAccessError> | undefined;
      yield* Effect.gen(function* () {
        outcome = yield* Effect.exit(operation);
        const reason =
          Exit.isFailure(outcome) && outcome.cause.reasons.length === 1 ? outcome.cause.reasons[0] : undefined;
        const status = Exit.isSuccess(outcome)
          ? outcome.value.status
          : reason && Cause.isFailReason(reason)
            ? reason.error.status
            : 500;
        yield* Effect.annotateCurrentSpan('http.response.status_code', status);
      }).pipe(Effect.withSpan(`po_artifact.${kind}`, {}, { captureStackTrace: false }));
      return yield* outcome!;
    }),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  const [reason] = exit.cause.reasons;
  if (exit.cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) throw reason.error;
  throw new Error('The artifact could not be read.');
}

const INVALID_ARTIFACT_PATH = 'Invalid artifact path.';
export function createArtifactsApi(
  path: ArtifactPath,
  root: string,
  options: {
    reader?: ArtifactReader;
    previewCache?: Pick<PoWorkspaceCache, 'getOrCompute'>;
    temporaryRoot?: string;
    workflowVisible?: ArtifactWorkflowVisibility;
    workflowPolicyRevision?: () => number;
    fs?: FileSystem | NonNullable<FileSystem['artifactFiles']>;
    readOptions?: ArtifactReadOptions;
    /** The spaces a session file can move to, listed as the channel does so a refresh never drops them. */
    spaces?: (signal: AbortSignal) => Promise<readonly PoSpaceInfo[]> | undefined;
    /** The child sessions this session may read, decided by the host for this session alone. */
    linked?: () => Promise<readonly ArtifactLink[]>;
    invocation?: ArtifactInvocation;
  } = {},
): Hono {
  const reader = options.reader ?? createArtifactReader(path, options.fs);
  const app = new Hono();
  // Only the temporary folder is fully visible; the artifact root keeps the workflow privacy policy.
  const selected = async (
    scope: string | undefined,
    requested?: string,
  ): Promise<{
    root: string;
    path: string | undefined;
    visible?: ArtifactWorkflowVisibility;
    readOptions?: ArtifactReadOptions;
  }> => {
    if (scope === undefined || scope === 'artifacts')
      return { root, path: requested, visible: options.workflowVisible, readOptions: options.readOptions };
    if (scope === 'linked') {
      // `<child id>/<path in that child's folder>`. An id outside the host's link set reads as missing.
      const [id, ...rest] = (requested ?? '').split('/');
      const link = (await options.linked?.())?.find((candidate) => candidate.id === id);
      if (!link) throw new ArtifactAccessError({ message: 'The artifact no longer exists.', status: 404 });
      // No read options: a child's symlinks are not this session's to follow.
      return { root: link.root, path: rest.join('/'), visible: options.workflowVisible };
    }
    if (scope !== 'temporary') throw new ArtifactAccessError({ message: 'Invalid file scope.', status: 400 });
    if (!options.temporaryRoot || !artifactFileSystemAvailable(options.fs))
      throw new ArtifactAccessError({ message: 'Temporary files are not available on this host.', status: 503 });
    if (requested && /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(requested))
      throw new ArtifactAccessError({ message: INVALID_ARTIFACT_PATH, status: 400 });
    return { root: options.temporaryRoot, path: requested, visible: () => true };
  };
  app.onError((error, context) =>
    context.json(
      isArtifactAccessError(error)
        ? { error: error.message, ...(error.code ? { code: error.code } : {}) }
        : { error: 'The artifact could not be read.' },
      isArtifactAccessError(error) ? error.status : 500,
    ),
  );
  app.get(routes.list.path, async (context) => {
    const scope = context.req.query('scope');
    if (scope === 'linked') {
      const linkedStarted = performance.now();
      const signal = context.req.raw.signal as AbortSignal;
      for (let attempt = 0; attempt < 3; attempt++) {
        const revBefore = options.workflowPolicyRevision?.();
        const links = (await options.linked?.()) ?? [];
        // A child whose folder cannot be read lists nothing; the others still show.
        const lists = await discoverArtifacts(options.invocation, links, signal, (link, childSignal) =>
          reader.list(
            link.root,
            options.workflowVisible,
            childSignal,
            options.workflowPolicyRevision ? { workflowPolicyRevision: options.workflowPolicyRevision } : undefined,
          ),
        );
        const revAfter = options.workflowPolicyRevision?.();
        if (revBefore !== undefined && revAfter !== revBefore && attempt < 2) continue;
        options.readOptions?.onListTiming?.({
          scope: 'linked',
          localWalkMs: 0,
          linkedFanoutMs: performance.now() - linkedStarted,
          spacesMs: 0,
          symlinkOpenMs: 0,
          cacheHit: false,
        });
        return context.json({
          items: lists
            .flatMap((list, index) => list.items.map((item) => ({ ...item, path: `${links[index]!.id}/${item.path}` })))
            .sort((left, right) => right.modifiedAt - left.modifiedAt),
          linked: links.map(({ id, name, removedAt }) => ({
            id,
            name,
            ...(removedAt === undefined ? {} : { removedAt }),
          })),
          ...(lists.some((list) => list.truncated) ? { truncated: true } : {}),
        });
      }
    }
    const { root: listed, visible, readOptions } = await selected(scope);
    const mergedReadOptions: ArtifactReadOptions = {
      ...readOptions,
      ...(options.workflowPolicyRevision ? { workflowPolicyRevision: options.workflowPolicyRevision } : {}),
    };
    const signal = context.req.raw.signal as AbortSignal;
    const spacesStarted = performance.now();
    const [snapshot, spaces] = await Promise.all([
      // An aborted refetch stops walking instead of piling up behind the next one.
      reader.list(listed, visible, signal, mergedReadOptions),
      scope === undefined || scope === 'artifacts' ? options.spaces?.(signal) : undefined,
    ]);
    if (options.readOptions?.onListTiming && (scope === undefined || scope === 'artifacts')) {
      options.readOptions.onListTiming({
        scope: 'artifacts',
        localWalkMs: 0,
        linkedFanoutMs: 0,
        spacesMs: performance.now() - spacesStarted,
        symlinkOpenMs: 0,
        cacheHit: false,
      });
    }
    return context.json(
      {
        ...snapshot,
        ...(spaces ? { spaces } : {}),
        ...(options.temporaryRoot ? { temporaryRoot: options.temporaryRoot } : {}),
      },
      snapshot.error === undefined ? 200 : 500,
    );
  });
  const preview = async (context: HonoContext) => {
    const requested = context.req.query('path');
    const {
      root: opened,
      path: relative,
      visible,
      readOptions,
    } = await selected(context.req.query('scope'), requested);
    const file = await reader.open(opened, relative, visible, readOptions);
    try {
      // Answer the path that was asked for: a linked file's carries its session.
      const preview: ArtifactPreview = { path: requested ?? file.path, content: '', mimeType: file.mimeType };
      if (file.stat.size > MAX_PREVIEW_BYTES) {
        return context.json({
          ...preview,
          unavailable: true,
          reason: 'This artifact is too large for a text preview.',
        });
      }
      const bytes = await readArtifactBytes(file.handle, MAX_PREVIEW_BYTES + 1);
      if (bytes.byteLength > MAX_PREVIEW_BYTES)
        return context.json({
          ...preview,
          unavailable: true,
          reason: 'This artifact is too large for a text preview.',
        });
      if (bytes.subarray(0, 8192).includes(0))
        return context.json({ ...preview, unavailable: true, reason: 'This artifact is binary.' });
      return context.json({ ...preview, content: new TextDecoder().decode(bytes) });
    } finally {
      await file.handle.close();
    }
  };
  app.get(routes.preview.path, (context) =>
    readArtifactResponse(options.invocation, 'preview', () => preview(context)),
  );
  const content = async (context: HonoContext) => {
    const signal = context.req.raw.signal as AbortSignal;
    if (signal.aborted) return new Response(null, { status: 499 });
    const {
      root: opened,
      path: relative,
      visible,
      readOptions,
    } = await selected(context.req.query('scope'), context.req.query('path'));
    const file = await reader.open(opened, relative, visible, readOptions);
    let streaming = false;
    try {
      const range = context.req.header('range');
      // Videos past the download cap (computer-use recordings) are served only in bounded ranges.
      const ranged =
        file.stat.size > MAX_CONTENT_BYTES &&
        file.mimeType.startsWith('video/') &&
        file.stat.size <= MAX_RANGED_VIDEO_BYTES &&
        range !== undefined;
      if (file.stat.size > MAX_CONTENT_BYTES && !ranged)
        throw new ArtifactAccessError({ message: 'This artifact is too large to download.', status: 413 });
      let version =
        'versionToken' in file.stat && typeof file.stat.versionToken === 'string'
          ? '"' + file.stat.versionToken + '"'
          : `"${file.stat.dev}-${file.stat.ino}-${file.stat.size}-${file.stat.mtimeMs}-${file.stat.ctimeMs}"`;
      let image: Uint8Array | undefined;
      let mimeType = file.mimeType;
      if (context.req.query('preview') === 'image') {
        if (!/^image\/(png|jpeg|webp|bmp|gif|avif)$/u.test(mimeType)) return new Response(null, { status: 415 });
        if (signal.aborted) return new Response(null, { status: 499 });
        const original = await readArtifactBytes(file.handle, file.stat.size);
        const after = await file.handle.stat();
        if (
          original.length !== file.stat.size ||
          after.size !== file.stat.size ||
          after.mtimeMs !== file.stat.mtimeMs ||
          after.ctimeMs !== file.stat.ctimeMs
        )
          return new Response(null, { status: 412 });
        const fingerprint = Hex.encode(
          new Uint8Array(await crypto.subtle.digest('SHA-256', original.buffer as ArrayBuffer)),
        );
        const key = { namespace: `preview.${mimeType.slice(6)}`, version: 1, fingerprint };
        const produce = async (active: AbortSignal) => {
          const { resizeImage } = await import('@agimon-ai/po-core/images');
          active.throwIfAborted();
          const resized = await resizeImage(original, file.mimeType, {
            maxWidth: 1200,
            maxHeight: 1600,
            maxBytes: 1024 * 1024,
            jpegQuality: 82,
          });
          if (!resized || resized.width > 1200 || resized.height > 1600)
            throw new ArtifactAccessError({ message: 'This image cannot be previewed.', status: 400 });
          return { bytes: Result.getOrThrow(Base64.decodeLenient(resized.data)), contentType: resized.mimeType };
        };
        const fitted = options.previewCache
          ? await options.previewCache.getOrCompute(key, produce, { signal })
          : await produce(signal);
        image = fitted.bytes;
        mimeType = fitted.contentType;
        version = `"preview-${Hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', image.slice())))}"`;
      }
      const total = image?.length ?? file.stat.size;
      const name = encodeURIComponent(path.basename(file.path)).replace(
        /[!'()*]/gu,
        (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const headers = new Headers({
        'content-type': mimeType,
        'content-disposition': `attachment; filename*=UTF-8''${name}`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'accept-ranges': 'bytes',
        etag: version,
      });
      const expectedVersion = context.req.header('if-match');
      if (expectedVersion !== undefined && expectedVersion !== version)
        return new Response(null, { status: 412, headers });
      let start = 0;
      let end = total - 1;
      if (range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
        if (
          !match ||
          (!match[1] && !match[2]) ||
          total === 0 ||
          [match[1], match[2]].some((value) => value !== '' && !Number.isSafeInteger(Number(value)))
        ) {
          headers.set('content-range', `bytes */${total}`);
          return new Response(null, { status: 416, headers });
        }
        if (match[1] === '') {
          const suffix = Number(match[2]);
          start = suffix > 0 ? Math.max(0, total - suffix) : total;
        } else {
          start = Number(match[1]);
          end = match[2] === '' ? end : Math.min(end, Number(match[2]));
        }
        if (start > end || start >= total) {
          headers.set('content-range', `bytes */${total}`);
          return new Response(null, { status: 416, headers });
        }
        if (ranged) end = Math.min(end, start + MAX_CONTENT_BYTES - 1);
        headers.set('content-range', `bytes ${start}-${end}/${total}`);
      }
      if (image) {
        headers.set('content-length', String(end - start + 1));
        return new Response(context.req.raw.method === 'HEAD' ? null : image.slice(start, end + 1), {
          status: range === undefined ? 200 : 206,
          headers,
        });
      }
      // Check the first read before committing headers. Later changes must fail the stream,
      // never complete a response assembled from different revisions.
      const readChunk = async () => {
        const size = Math.min(512 * 1024, end - start + 1);
        const bytes = await readArtifactBytes(file.handle, size, start);
        const after = await file.handle.stat();
        if (
          bytes.byteLength !== size ||
          after.size !== file.stat.size ||
          after.mtimeMs !== file.stat.mtimeMs ||
          after.ctimeMs !== file.stat.ctimeMs
        )
          return undefined;
        start += size;
        return bytes;
      };
      const length = end - start + 1;
      if (context.req.raw.method === 'HEAD') {
        headers.set('content-length', String(length));
        return new Response(null, { status: range === undefined ? 200 : 206, headers });
      }
      if (signal.aborted) return new Response(null, { status: 499 });
      const first = await readChunk();
      if (signal.aborted) return new Response(null, { status: 499 });
      if (!first) return new Response(null, { status: 412, headers });
      headers.set('content-length', String(length));
      const init = { status: range === undefined ? 200 : 206, headers };
      if (start > end) return new Response(first.slice(), init);
      let closing: Promise<void> | undefined;
      let abort: () => void;
      const close = () => {
        signal.removeEventListener('abort', abort);
        return (closing ??= file.handle.close());
      };
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            // A disconnected client may never pull or cancel a backpressured body.
            abort = () => {
              controller.error(signal.reason);
              void close().catch(() => undefined);
            };
            signal.addEventListener('abort', abort, { once: true });
            controller.enqueue(first);
          },
          async pull(controller) {
            try {
              const bytes = await readChunk();
              if (closing) return;
              if (!bytes) throw new Error('The artifact changed during download.');
              controller.enqueue(bytes);
              if (start > end) {
                controller.close();
                await close();
              }
            } catch (error) {
              await close();
              throw error;
            }
          },
          cancel: close,
        },
        { highWaterMark: 0 },
      );
      const response = new Response(body, init);
      streaming = true;
      return response;
    } finally {
      if (!streaming) await file.handle.close();
    }
  };
  app.get(routes.content.path, (context) =>
    readArtifactResponse(options.invocation, 'content', () => content(context)),
  );
  return app;
}

/**
 * Move one current-session artifact into a space; po-space does the move. The body names only a session-relative
 * path, or 503 when po-space is not selected. The caller is who the session acts for, never request input.
 */
export interface MoveArtifactAuditOptions {
  readonly invocation?: ArtifactInvocation | undefined;
  readonly trail?: AuditTrailService | (() => AuditTrailService | undefined);
  readonly sessionId?: string;
  readonly caller?: PoApiCaller | null;
  readonly mutationKey?: string;
}

export async function moveArtifactToSpace(
  sessionRoot: string,
  storage: Pick<ArtifactStorage, 'workflowVisible'>,
  space: PoSpaceService | undefined,
  requested: unknown,
  signal: AbortSignal = new AbortController().signal,
  id: string = PO_PERSONAL_SPACE,
  caller: PoSpaceCaller = {},
  audit?: MoveArtifactAuditOptions,
): Promise<{ path: string; reference: string; partial?: string }> {
  if (typeof requested !== 'string') throw new ArtifactAccessError({ message: INVALID_ARTIFACT_PATH, status: 400 });
  if (!space) throw new ArtifactAccessError({ message: 'Spaces are unavailable on this host.', status: 503 });
  const moved = await space.moveIn(
    caller,
    id,
    { root: sessionRoot, path: requested, visible: storage.workflowVisible },
    signal,
  );
  const trail = typeof audit?.trail === 'function' ? audit.trail() : audit?.trail;
  if (trail) {
    const mutationKey = audit?.mutationKey ?? crypto.randomUUID();
    const sessionId = audit?.sessionId;
    await trail
      .recordCommitted({
        resource: { kind: 'space.file', space: id, id: moved.path },
        ...(sessionId ? { previousResource: { kind: 'artifact.file', scope: sessionId, id: requested } } : {}),
        action: moved.partial ? 'copy' : 'move',
        producer: 'po-artifact',
        mutationKey,
        ...(audit?.caller !== undefined ? { caller: audit.caller } : {}),
      })
      .catch(() => {
        void audit?.invocation?.runExit(
          Effect.logWarning('Artifact move succeeded but its audit record could not be saved.'),
        );
      });
  }
  return moved;
}

function isLocalCaller(headers: Headers): boolean {
  return poApiCallerFrom(headers)?.locality === 'local';
}

function isShareOwnerCaller(headers: Headers): boolean {
  const caller = poApiCallerFrom(headers);
  return (
    caller !== undefined && (caller.locality === 'local' || (caller.access !== 'member' && caller.via === undefined))
  );
}

function mapShareError(error: unknown): ArtifactAccessError {
  if (isArtifactAccessError(error)) return error;
  if (error instanceof Error) {
    if (error.message === PO_SHARE_FILE_REMOTE_OFF_MESSAGE)
      return new ArtifactAccessError({
        message: 'Turn on Remote Access on the host to create a link.',
        status: 503,
        code: 'remote_off',
      });
    if (/already shares \d+ files/u.test(error.message))
      return new ArtifactAccessError({
        message: 'This session already has too many active share links. Try again later.',
        status: 429,
        code: 'quota_exceeded',
      });
  }
  return new ArtifactAccessError({ message: 'Could not create a share link for this artifact.', status: 503 });
}

export function createArtifactApi(
  path: ArtifactPath,
  storage?: ArtifactStorage,
  space: () => PoSpaceService | undefined = () => undefined,
  revealFile?: () => ((absolutePath: string, signal?: AbortSignal) => Promise<void>) | undefined,
  invocation?: ArtifactInvocation,
  auditTrail?: () => AuditTrailService | undefined,
  previewCache?: PoWorkspaceCache,
  fallbackFiles?: ArtifactStorage['fs'],
): PoApi {
  return {
    basePath: 'artifacts',
    start(context: PoApiContext) {
      const { sessionId, workspaceId } = context;
      if (!sessionId) throw new Error('Artifacts requires a session identity.');
      // Idle sessions need neither a router nor a projection of the admitted environment.
      const buildApp = () => {
        const environment = context.environment;
        const root = artifactRoot(path, sessionId, environment ?? {}, context.homeDirectory);
        const caller = poSpaceCallerOf(context.startedBy);
        const links = storage?.linked;
        const app = createArtifactsApi(path, root, {
          reader: storage?.reader,
          previewCache,
          temporaryRoot: environment?.PO_SESSION_TEMP_DIR,
          invocation,
          workflowVisible: storage?.workflowVisible,
          workflowPolicyRevision: storage?.workflowPolicyRevision,
          fs: storage?.fs ?? fallbackFiles,
          readOptions: { followFileSymlinks: true },
          spaces: (signal) => space()?.spaces(caller, signal),
          // The parent is this mount's own session, never a value from the request.
          ...(links ? { linked: () => links(sessionId, workspaceId) } : {}),
        });
        app.get(routes.actions.path, (request) => {
          const headers = request.req.raw.headers;
          const reveal = Boolean(storage) && isLocalCaller(headers) && revealFile?.() !== undefined;
          const share = Boolean(storage) && isShareOwnerCaller(headers) && context.shareRegisteredFile !== undefined;
          request.header('cache-control', 'no-store');
          return request.json({ reveal, share });
        });
        app.post(routes.reveal.path, async (request) => {
          if (!storage) throw new ArtifactAccessError({ message: 'Artifacts are unavailable here.', status: 404 });
          if (!isLocalCaller(request.req.raw.headers))
            throw new ArtifactAccessError({ message: 'Artifacts can only be revealed on this computer.', status: 403 });
          const reveal = revealFile?.();
          if (!reveal)
            throw new ArtifactAccessError({ message: 'Desktop reveal is unavailable on this host.', status: 503 });
          const body: unknown = await request.req.json().catch(() => undefined);
          const requested = typeof body === 'object' && body !== null ? (body as { path?: unknown }).path : undefined;
          if (typeof requested !== 'string' || !requested)
            throw new ArtifactAccessError({ message: INVALID_ARTIFACT_PATH, status: 400 });
          const targetPath = await resolveArtifactRevealPath(path, root, requested, storage.fs);
          try {
            await reveal(targetPath, request.req.raw.signal as AbortSignal);
          } catch (error) {
            if (isArtifactAccessError(error)) throw error;
            throw new ArtifactAccessError({ message: 'The artifact could not be revealed.', status: 503 });
          }
          return request.json({ ok: true as const });
        });
        app.post(routes.share.path, async (request) => {
          if (!storage) throw new ArtifactAccessError({ message: 'Artifacts are unavailable here.', status: 404 });
          if (!isShareOwnerCaller(request.req.raw.headers))
            throw new ArtifactAccessError({ message: 'Only the host owner can share temporary links.', status: 403 });
          if (typeof context.shareRegisteredFile !== 'function')
            throw new ArtifactAccessError({ message: 'Temporary links are unavailable on this host.', status: 503 });
          const body: unknown = await request.req.json().catch(() => undefined);
          const requested = typeof body === 'object' && body !== null ? (body as { path?: unknown }).path : undefined;
          if (typeof requested !== 'string' || !requested)
            throw new ArtifactAccessError({ message: INVALID_ARTIFACT_PATH, status: 400 });
          const open = () =>
            openArtifactDownload(path, root, requested, storage.fs, storage.workflowVisible, MAX_CONTENT_BYTES);
          // Validate path, symlink policy, workflow visibility, and size before minting.
          const probe = await open();
          await probe.close();
          let shared;
          try {
            shared = await context.shareRegisteredFile({
              fileName: path.basename(requested),
              open,
            });
          } catch (error) {
            throw mapShareError(error);
          }
          request.header('cache-control', 'no-store');
          return request.json({
            url: shared.url,
            expiresAt: shared.expiresAt,
            maxDownloads: shared.maxDownloads,
          });
        });
        app.post(routes.move.path, async (request) => {
          if (!storage) throw new ArtifactAccessError({ message: 'Artifacts are unavailable here.', status: 404 });
          const body: unknown = await request.req.json().catch(() => undefined);
          const { path: requested, space: id } = (typeof body === 'object' && body !== null ? body : {}) as {
            path?: unknown;
            space?: unknown;
          };
          if (id !== undefined && typeof id !== 'string')
            throw new ArtifactAccessError({ message: 'Invalid space.', status: 400 });
          return request.json(
            await moveArtifactToSpace(
              root,
              storage,
              space(),
              requested,
              request.req.raw.signal as AbortSignal,
              id ?? PO_PERSONAL_SPACE,
              caller,
              {
                trail: auditTrail,
                invocation,
                sessionId,
                caller: poApiCallerFrom(request.req.raw.headers) ?? null,
              },
            ),
          );
        });
        return app;
      };
      let app: ReturnType<typeof buildApp> | undefined;
      return { fetch: (request) => (app ??= buildApp()).fetch(request), close: () => undefined };
    },
  };
}
