import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { Hono, type Context } from 'hono';

import { BodyError } from '../../../../../../../dataTypes/BodyError';
import { CANVAS_MAX_BYTES } from '../../../../../../../schemas/canvasDocument';
import type {
  CanvasServiceOperations,
  PoInfiniteCanvasService,
} from '../../../../../../../services/canvasService/type';
import { routes } from '../../../../../../../types/apiRoutes';

/** A request body holds one board plus its envelope; anything larger is refused before parsing. */
const MAX_BODY_BYTES = 2 * CANVAS_MAX_BYTES;
const STATUSES = new Set([400, 403, 404, 409, 413]);

async function body(context: Context): Promise<Record<string, unknown>> {
  const text = await context.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
    throw new BodyError({ message: 'The request is too large.', status: 413 });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BodyError({ message: 'The request body must be JSON.', status: 400 });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new BodyError({ message: 'The request body must be a JSON object.', status: 400 });
  return value as Record<string, unknown>;
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value) throw new BodyError({ message: `${name} is required.`, status: 400 });
  return value;
};

/** The session HTTP API over `po/infinite-canvas`; refusals answer `{ error }` with the service's status. */
export function createCanvasApi(
  service: PoInfiniteCanvasService,
  operations?: Pick<CanvasServiceOperations, 'createFor' | 'newBoardFor' | 'writeFor'>,
): Hono {
  const app = new Hono();
  app.onError((error, context) => {
    const status = 'status' in error && STATUSES.has(Number(error.status)) ? Number(error.status) : 500;
    const message = status === 500 ? 'The canvas request failed.' : error.message;
    return context.json({ error: message }, status as 400 | 403 | 404 | 409 | 412 | 413 | 429 | 500 | 503);
  });
  app.get(routes.boards.path, async (context) =>
    context.json({ boards: await service.workspaceBoards(context.req.raw.signal) }),
  );
  app.get(routes.document.path, async (context) =>
    context.json(await service.read(text(context.req.query('path'), 'path'), context.req.raw.signal)),
  );
  app.post(routes.create.path, async (context) => {
    const input = await body(context);
    const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
    const saved = operations
      ? await operations.createFor(text(input.path, 'path'), input.document, context.req.raw.signal, { caller })
      : await service.create(text(input.path, 'path'), input.document, context.req.raw.signal);
    return context.json(saved);
  });
  app.post(routes.newBoard.path, async (context) => {
    const input = await body(context);
    if (input.title !== undefined && typeof input.title !== 'string')
      throw new BodyError({ message: 'title must be text.', status: 400 });
    const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
    const saved = operations
      ? await operations.newBoardFor(input.title, context.req.raw.signal, { caller })
      : await service.newBoard(input.title, context.req.raw.signal);
    return context.json(saved);
  });
  app.put(routes.write.path, async (context) => {
    const input = await body(context);
    const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
    const saved = operations
      ? await operations.writeFor(
          text(input.path, 'path'),
          input.document,
          text(input.expectedSha256, 'expectedSha256'),
          context.req.raw.signal,
          { caller },
        )
      : await service.write(
          text(input.path, 'path'),
          input.document,
          text(input.expectedSha256, 'expectedSha256'),
          context.req.raw.signal,
        );
    return context.json(saved);
  });
  app.post(routes.previews.path, async (context) => {
    const input = await body(context);
    if (!Array.isArray(input.nodeIds) || !input.nodeIds.every((id) => typeof id === 'string'))
      throw new BodyError({ message: 'nodeIds must be a list of node ids.', status: 400 });
    return context.json({
      previews: await service.previews(text(input.path, 'path'), input.nodeIds as string[], context.req.raw.signal),
    });
  });
  return app;
}
