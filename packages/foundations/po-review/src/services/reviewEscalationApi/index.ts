import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';

import type { ReviewActionResult, ReviewEscalationService } from '../reviewEscalation/type';

export const REVIEW_API_BASE_PATH = 'review';

type Action = 'guidance' | 'accept' | 'undo-accept' | 'request';
const ACTIONS: readonly Action[] = ['guidance', 'accept', 'undo-accept', 'request'];

const answer = (result: ReviewActionResult) =>
  Response.json(result.status === 200 ? { view: result.view } : { error: result.error, view: result.view }, {
    status: result.status,
  });

/**
 * The session's Review API: guidance, accept, undo-accept and request. Every answer carries the fresh view,
 * including 404 and 409, so the tab refreshes a stale item in place. The service is read per request
 * because it binds after the route mounts.
 */
export function createReviewEscalationHandler(service: () => ReviewEscalationService | undefined): PoApiHandler {
  return {
    async fetch(request) {
      const action = new URL(request.url).pathname.split('/').filter(Boolean).at(-1) as Action | undefined;
      if (!action || !ACTIONS.includes(action)) return Response.json({ error: 'Not found.' }, { status: 404 });
      if (request.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
      const current = service();
      if (!current) return Response.json({ error: 'Review is still starting in this session.' }, { status: 503 });
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'The request body must be JSON.' }, { status: 400 });
      }
      switch (action) {
        case 'guidance':
          return answer(await current.guidance(body));
        case 'accept':
          return answer(await current.accept(body));
        case 'undo-accept':
          return answer(await current.undoAccept(body));
        case 'request':
          return answer(await current.request(body));
      }
    },
    close: () => undefined,
  };
}

export function createReviewEscalationApi(service: () => ReviewEscalationService | undefined): PoApi {
  return { basePath: REVIEW_API_BASE_PATH, start: () => createReviewEscalationHandler(service) };
}
