import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Base64 } from 'effect/encoding';

import { IMAGE_ARTIFACT_CHUNK_BYTES } from '../../../../../../../constants/imagegen';
import type { SessionImageArtifacts } from '../../../../../../../schemas/contracts';
import { routes } from '../../../../../../../types/apiRoutes';

export function createStoredImageApi(
  sessionId: string,
  lifetime: AbortSignal,
  storage: () => SessionImageArtifacts | undefined,
): PoApi {
  return {
    basePath: 'images',
    start(context) {
      if (context.scope !== 'session' || !sessionId || context.sessionId !== sessionId)
        throw new Error('Images require the owning session.');
      const controller = new AbortController();
      return {
        close() {
          controller.abort();
        },
        async fetch(request) {
          const signal = AbortSignal.any([controller.signal, lifetime, request.signal]);
          signal.throwIfAborted();
          if (request.method !== 'GET') return new Response(null, { status: 405 });
          const { pathname, searchParams: q } = new URL(request.url);
          const list = pathname === routes.listImages.path;
          const missing = () => Response.json({ error: 'Image unavailable.' }, { status: 404 });
          if (!list && pathname !== routes.readImage.path) return missing();
          const invalid = () => Response.json({ error: 'Invalid image request.' }, { status: 400 });
          const keys: readonly string[] = list ? routes.listImages.query : routes.readImage.query;
          for (const key of q.keys()) if (!keys.includes(key) || q.getAll(key).length !== 1) return invalid();
          const json = (body: unknown) => Response.json(body, { headers: { 'cache-control': 'no-store' } });
          const store = storage();
          if (!store) return missing();
          try {
            const entries = await store.list();
            signal.throwIfAborted();
            const metadata = (item: (typeof entries)[number]) => ({
              id: item.name.slice(6, -4),
              byteLength: item.size,
              createdAt: item.createdAt,
            });
            if (list) {
              const limit = Number(q.get('limit') ?? 6),
                cursor = Number(q.get('cursor') ?? 0);
              if (
                !Number.isSafeInteger(limit) ||
                limit < 1 ||
                limit > 100 ||
                !Number.isSafeInteger(cursor) ||
                cursor < 0
              )
                return invalid();
              entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
              const end = cursor + limit;
              return json({
                sessionId,
                items: entries.slice(cursor, end).map(metadata),
                nextCursor: end < entries.length ? String(end) : null,
              });
            }
            const id = q.get('id'),
              call = q.get('toolCallId');
            if ((id === null) === (call === null) || id === '' || call === '') return invalid();
            const entry = entries.find((item) => (id !== null ? metadata(item).id === id : item.toolCallId === call));
            if (!entry) return missing();
            const hash = q.get('sourceSha256');
            const chunk = q.has('offset') || q.has('count') || hash !== null;
            const offset = Number(q.get('offset')),
              count = Number(q.get('count'));
            if (
              chunk &&
              (!q.has('offset') ||
                !Number.isSafeInteger(offset) ||
                offset < 0 ||
                offset >= entry.size ||
                offset % 3 ||
                (offset > 0 && !hash) ||
                !Number.isSafeInteger(count) ||
                count < 3 ||
                count > IMAGE_ARTIFACT_CHUNK_BYTES ||
                count % 3)
            )
              return invalid();
            if (!chunk && entry.size > 4 * 1024 * 1024) return new Response(null, { status: 413 });
            const bytes = await store.download(entry.name);
            signal.throwIfAborted();
            if (bytes.length !== entry.size) return missing();
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            const sourceSha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
            if (hash !== null && hash !== sourceSha256) return invalid();
            signal.throwIfAborted();
            return json({
              ...metadata(entry),
              sessionId,
              originalPath: entry.name,
              mimeType: entry.mimeType,
              sourceSha256,
              ...(chunk ? { offset } : {}),
              data: Base64.encode(chunk ? bytes.subarray(offset, offset + count) : bytes),
            });
          } catch {
            signal.throwIfAborted();
            return missing();
          }
        },
      };
    },
  };
}
