import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { Schema } from 'effect';
import { Hono } from 'hono';

import { routes } from '../../types/apiRoutes';
import type { SessionReviewRuntime } from '../sessionReview/type';

const API_BASE_PATH = 'lint';

/** The session's cockpit API. The runtime is read per request because it binds after the route mounts. */
export function createCodeReviewApp(runtime: () => SessionReviewRuntime | undefined): Hono {
  const app = new Hono();
  app.post(routes.request.path, async (context) => {
    const current = runtime();
    if (!current) return context.json({ error: 'po-lint is still starting in this session.' }, 503);
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ error: 'The request body must be JSON.' }, 400);
    }
    try {
      return context.json(await current.request(body));
    } catch (error) {
      if (Schema.isSchemaError(error)) return context.json({ error: 'Invalid code review request.' }, 400);
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });
  return app;
}

export function createCodeReviewApi(runtime: () => SessionReviewRuntime | undefined): PoApi {
  return {
    basePath: API_BASE_PATH,
    start(): PoApiHandler {
      const app = createCodeReviewApp(runtime);
      return { fetch: (request) => app.fetch(request), close: () => undefined };
    },
  };
}
