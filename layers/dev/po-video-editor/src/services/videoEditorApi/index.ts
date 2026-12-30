import { type PoApi, poApiCallerFrom } from '@agimon-ai/po-core/packageApi';

import { VideoEditorError } from '../../dataTypes/VideoEditorError';
import type { PoVideoEditorService } from '../videoEditorService/contract';

const NO_STORE = { 'cache-control': 'no-store' };
const MAX_BODY_BYTES = 4_096;
const RENDER_KEYS = new Set(['path', 'jobId']);
const IMPORT_ASSET_KEYS = new Set(['path', 'source', 'targetName']);
const CREATE_PROJECT_KEYS = new Set(['title']);

async function parseJsonObject(request: Request, allowedKeys: ReadonlySet<string>): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
    throw new VideoEditorError({ status: 400, message: `The request body is larger than ${MAX_BODY_BYTES} bytes.` });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new VideoEditorError({ status: 400, message: 'The request body must be JSON.', cause: error });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new VideoEditorError({ status: 400, message: 'The request body must be a JSON object.' });
  const unknown = Object.keys(body).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0)
    throw new VideoEditorError({ status: 400, message: `Unknown fields: ${unknown.join(', ')}.` });
  return body as Record<string, unknown>;
}

/** `{ path, jobId }` from a small JSON object body; anything else is a 400. */
async function renderBody(request: Request): Promise<{ path: string; jobId: string }> {
  const { path, jobId } = await parseJsonObject(request, RENDER_KEYS);
  if (typeof path !== 'string' || typeof jobId !== 'string')
    throw new VideoEditorError({ status: 400, message: 'path and jobId must be strings.' });
  return { path, jobId };
}

/** `{ path, source, targetName? }` from a small JSON object body; anything else is a 400. */
async function importAssetBody(request: Request): Promise<{ path: string; source: string; targetName?: string }> {
  const { path, source, targetName } = await parseJsonObject(request, IMPORT_ASSET_KEYS);
  if (typeof path !== 'string' || typeof source !== 'string')
    throw new VideoEditorError({ status: 400, message: 'path and source must be strings.' });
  if (targetName !== undefined && typeof targetName !== 'string')
    throw new VideoEditorError({ status: 400, message: 'targetName must be a string when provided.' });
  return targetName === undefined ? { path, source } : { path, source, targetName };
}

/** `{ title }` from a small JSON object body; anything else is a 400. */
async function createProjectBody(request: Request): Promise<{ title: string }> {
  const { title } = await parseJsonObject(request, CREATE_PROJECT_KEYS);
  if (typeof title !== 'string') throw new VideoEditorError({ status: 400, message: 'title must be a string.' });
  return { title };
}

/** Host authentication selects the session; the service owns path, Studio and timing checks. */
export function createVideoEditorApi(
  service: Pick<
    PoVideoEditorService,
    | 'status'
    | 'context'
    | 'frame'
    | 'startRender'
    | 'renderStatus'
    | 'cancelRender'
    | 'createProject'
    | 'listAssets'
    | 'importAsset'
  >,
): PoApi {
  return {
    basePath: 'video-editor',
    start(context) {
      const lifetime = new AbortController();
      return {
        async fetch(request) {
          const signal = AbortSignal.any([lifetime.signal, request.signal]);
          signal.throwIfAborted();
          try {
            if (context.scope !== 'session' || context.sessionId !== service.status(signal).sessionId)
              return Response.json({ error: 'Video editor session unavailable.' }, { status: 404, headers: NO_STORE });
            const url = new URL(request.url);
            const path = url.searchParams.get('path') ?? '';
            const live = (url.pathname === '/context' || url.pathname === '/frame') && request.method === 'GET';
            // Studio listens on the host's loopback, so only a browser on the host can play it.
            if (live && poApiCallerFrom(request.headers)?.locality !== 'local')
              throw new VideoEditorError({
                status: 409,
                message: 'Live preview plays on the computer running this session.',
                code: 'remote_browser',
              });
            if (url.pathname === '/context' && request.method === 'GET')
              return Response.json(await service.context({ path }, signal), { headers: NO_STORE });
            if (url.pathname === '/frame' && request.method === 'GET') {
              const time = url.searchParams.get('t');
              const parsedTime = time === null || time.trim() === '' ? Number.NaN : Number(time);
              const frame = await service.frame({ path, timeSeconds: parsedTime }, signal);
              return new Response(frame.data, { headers: { ...NO_STORE, 'content-type': frame.contentType } });
            }
            if (url.pathname === '/render' && request.method === 'GET')
              return Response.json(await service.renderStatus({ path }, signal), { headers: NO_STORE });
            if (url.pathname === '/render' && request.method === 'POST')
              return Response.json(await service.startRender(await renderBody(request), signal), {
                headers: NO_STORE,
              });
            if (url.pathname === '/render/cancel' && request.method === 'POST')
              return Response.json(await service.cancelRender(await renderBody(request), signal), {
                headers: NO_STORE,
              });
            if (url.pathname === '/projects' && request.method === 'POST')
              return Response.json(await service.createProject(await createProjectBody(request), signal), {
                headers: NO_STORE,
              });
            if (url.pathname === '/assets' && request.method === 'GET')
              return Response.json(await service.listAssets({ path }, signal), { headers: NO_STORE });
            if (url.pathname === '/assets/import' && request.method === 'POST')
              return Response.json(await service.importAsset(await importAssetBody(request), signal), {
                headers: NO_STORE,
              });
            return new Response(null, { status: 404, headers: NO_STORE });
          } catch (error) {
            if (signal.aborted) throw error instanceof Error ? error : new Error(String(error));
            if (error instanceof VideoEditorError)
              return Response.json(
                {
                  error: error.message,
                  ...(error.code ? { code: error.code } : {}),
                  ...(error.suggestedName ? { suggestedName: error.suggestedName } : {}),
                },
                { status: error.status, headers: NO_STORE },
              );
            // Documented fallback: an unexpected failure never leaks host details to the browser.
            return Response.json({ error: 'The video editor could not answer.' }, { status: 503, headers: NO_STORE });
          }
        },
        close: () => lifetime.abort(),
      };
    },
  };
}
