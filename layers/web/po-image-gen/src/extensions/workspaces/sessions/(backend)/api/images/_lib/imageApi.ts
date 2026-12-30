import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Effect, Result } from 'effect';

import { ImageArtifactError } from '../../../../../../../dataTypes/imageArtifactErrors';
import {
  imageArtifactIdForCall,
  listImageArtifacts,
  readImageArtifact,
} from '../../../../../../../services/imageArtifacts';
import type { ImageEffectRunner } from '../../../../../../../services/imagegenTool';
import { imageIo, checked } from '../../../../../../../services/imageIo';
import type { createImagePromotion } from '../../../../../../../services/imagePromotion';
import { routes } from '../../../../../../../types/apiRoutes';

/** Owner authentication and session admission are enforced by the host mount. */
export function createImageApi(
  home: string,
  runEffect: ImageEffectRunner,
  promote?: ReturnType<typeof createImagePromotion>,
  lifetime?: AbortSignal,
  owner?: string,
): PoApi {
  return {
    basePath: 'images',
    start(context) {
      if (context.scope !== 'session' || !context.sessionId) throw new Error('Images require a session mount.');
      const sessionId = context.sessionId;
      const controller = new AbortController();
      const signal = lifetime ? AbortSignal.any([lifetime, controller.signal]) : controller.signal;
      return {
        close() {
          controller.abort();
        },
        async fetch(request) {
          const url = new URL(request.url);
          if (request.method !== 'GET' && !(request.method === 'POST' && url.pathname === routes.promoteImage.path))
            return Response.json({ error: 'Method not allowed.' }, { status: 405 });
          const caller = AbortSignal.any([signal, request.signal]);
          const program = Effect.gen(function* () {
            let result;
            if (url.pathname === routes.promoteImage.path) {
              if (request.method !== 'POST') return Response.json({ error: 'Method not allowed.' }, { status: 405 });
              // Small ID-only body. No path, directory, root or session selectors are admitted.
              const stream = request.body;
              if (!stream) return Response.json({ error: 'Provide an image identity.' }, { status: 400 });
              const text = yield* readIdentityBody(stream);
              if (text === undefined) return Response.json({ error: 'Invalid image identity.' }, { status: 400 });
              const parsed = yield* Effect.result(checked(() => JSON.parse(text) as unknown));
              if (Result.isFailure(parsed)) return Response.json({ error: 'Invalid image identity.' }, { status: 400 });
              const body = parsed.success;
              if (
                typeof body !== 'object' ||
                body === null ||
                Array.isArray(body) ||
                Object.keys(body).length !== 1 ||
                !('id' in body) ||
                typeof body.id !== 'string' ||
                !/^[A-Za-z0-9_-]{1,128}$/u.test(body.id) ||
                url.search
              ) {
                return Response.json({ error: 'Provide only an image identity.' }, { status: 400 });
              }
              if (!promote || (owner !== undefined && owner !== sessionId))
                return Response.json({ error: 'Image artifact storage is unavailable.' }, { status: 409 });
              result = yield* promote(body.id, caller);
            } else if (url.pathname === routes.listImages.path) {
              const limit = url.searchParams.get('limit');
              const cursor = url.searchParams.get('cursor');
              if ((limit !== null && !/^\d+$/u.test(limit)) || (cursor !== null && !/^\d+$/u.test(cursor)))
                return Response.json({ error: 'Invalid image page.' }, { status: 400 });
              result = yield* listImageArtifacts(
                home,
                sessionId,
                limit === null ? 6 : Number(limit),
                cursor === null ? 0 : Number(cursor),
                caller,
                context.environment?.PO_SESSION_TEMP_DIR,
              );
            } else if (url.pathname === routes.readImage.path) {
              const id = url.searchParams.get('id');
              const call = url.searchParams.get('toolCallId');
              if ((id === null) === (call === null) || (call !== null && (!call || call.length > 16384)))
                return Response.json({ error: 'Provide exactly one image identity.' }, { status: 400 });
              const offset = url.searchParams.get('offset');
              const count = url.searchParams.get('count');
              const sourceSha256 = url.searchParams.get('sourceSha256');
              const chunked = offset !== null || count !== null || sourceSha256 !== null;
              if (chunked && (offset === null || count === null || !/^\d+$/u.test(offset) || !/^\d+$/u.test(count)))
                return Response.json({ error: 'Invalid image chunk.' }, { status: 400 });
              result = yield* readImageArtifact(
                home,
                sessionId,
                id ?? (yield* imageArtifactIdForCall(call!)),
                caller,
                context.environment?.PO_SESSION_TEMP_DIR,
                chunked
                  ? {
                      offset: Number(offset),
                      count: Number(count),
                      ...(sourceSha256 !== null ? { sourceSha256 } : {}),
                    }
                  : undefined,
              );
            } else return Response.json({ error: 'Not found.' }, { status: 404 });
            return Response.json(result, {
              headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
            });
          });
          try {
            return await runEffect(program, caller);
          } catch (error) {
            request.signal.throwIfAborted();
            if (url.pathname === routes.promoteImage.path)
              return Response.json(
                { error: error instanceof Error ? error.message : 'Image could not be copied.' },
                { status: 409 },
              );
            if (error instanceof ImageArtifactError)
              return Response.json(
                { error: error.message },
                { status: error.message.startsWith('Invalid') ? 400 : 404 },
              );
            if (
              error instanceof Error &&
              'code' in error &&
              ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(String(error.code))
            )
              return Response.json({ error: 'Image not found.' }, { status: 404 });
            throw error;
          }
        },
      };
    },
  };
}

// Release the body before waiting for the session promotion permit.
const readIdentityBody = Effect.fnUntraced(function* (stream: NonNullable<Request['body']>) {
  const reader = yield* Effect.acquireRelease(
    checked(() => stream.getReader()),
    (reader) =>
      imageIo(() => reader.cancel()).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => reader.releaseLock()))),
  );
  let text = '';
  let size = 0;
  const decoder = new TextDecoder();
  while (true) {
    const chunk = yield* imageIo(() => reader.read());
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 1024) return undefined;
    text += decoder.decode(chunk.value, { stream: true });
  }
  text += decoder.decode();
  return text;
}, Effect.scoped);
