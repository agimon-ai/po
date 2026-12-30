import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it } from 'vitest';

import { serveSessionApis } from '../../../../src/server/packageApiServer';

// Phase 0 baseline: the HTTP failure shapes package APIs return today.
const SECRET = 'SECRET_SENTINEL /Users/private/path';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function serve(
  fetch: (request: Request) => Response | Promise<Response>,
  canDispatch?: () => boolean,
  dispatchSession?: Parameters<typeof serveSessionApis>[0]['dispatchSession'],
) {
  const notices: string[] = [];
  const server = await serveSessionApis({
    platform: createNodePlatform(),
    environment: {},
    directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
    sessionId: 's1',
    cwd: '/repo',
    apis: [{ basePath: 'probe', start: () => ({ fetch, close: () => undefined }) }],
    onNotice: (notice) => notices.push(notice),
    ...(dispatchSession ? { dispatchSession } : {}),
    ...(canDispatch ? { canDispatch } : {}),
  });
  cleanups.push(() => server.close());
  return { server, notices };
}

const probe = (init?: RequestInit) => new Request('http://po.local/api/plugins/probe/x', init);

it('masks an unknown handler failure as a fixed 500 and keeps the cause in the private notice', async () => {
  const { server, notices } = await serve(() => {
    throw new Error(SECRET);
  });
  const response = await server.request(probe());
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "The 'probe' API failed." });
  // The host notice is private and currently carries the cause text.
  expect(notices.join('\n')).toContain('SECRET_SENTINEL');
});

it('masks a non-Error rejection the same way', async () => {
  const { server } = await serve(() => Promise.reject({ secret: SECRET }));
  const response = await server.request(probe());
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('SECRET_SENTINEL');
});

it('passes a route-owned status and body through unchanged', async () => {
  const { server } = await serve(() => Response.json({ error: 'Denied.' }, { status: 403 }));
  const response = await server.request(probe());
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'Denied.' });
});

it('answers 499 when the caller aborted and the handler rejects with that abort', async () => {
  const controller = new AbortController();
  controller.abort(new Error('caller left'));
  const { server, notices } = await serve((request) => Promise.reject(request.signal.reason));
  const response = await server.request(probe({ signal: controller.signal }));
  expect(response.status).toBe(499);
  expect(notices).toEqual([]);
});

it('answers a retryable 503 reloading while the session selection is not ready', async () => {
  const { server } = await serve(
    () => Response.json({}),
    () => false,
  );
  const response = await server.request(probe());
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('1');
  expect(await response.json()).toEqual({ error: 'Session selection is not ready.', code: 'reloading' });
});

it('answers 404 for an API the session does not serve', async () => {
  const { server } = await serve(() => Response.json({}));
  const response = await server.request(new Request('http://po.local/api/plugins/missing/x'));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "No API 'missing' in this session." });
});

it('defers a POST through re-selection before lookup without replaying or dispatching cancelled work', async () => {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => (resume = resolve));
  const status = { ready: false, committedRevision: 1 };
  const bodies: string[] = [];
  const { server, notices } = await serve(
    async (request) => {
      bodies.push(await request.text());
      return Response.json({ ok: true });
    },
    undefined,
    {
      canDispatch: () => status.ready,
      host: {
        status,
        admitDispatch: ({ signal }) =>
          Promise.race([
            gate,
            new Promise<void>((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
          ]),
      },
    },
  );
  const caller = new AbortController();
  const deferred = server.request(probe({ method: 'POST', body: 'once' }));
  const cancelled = server.request(probe({ method: 'POST', body: 'never', signal: caller.signal }));
  caller.abort();
  expect((await cancelled).status).toBe(499);
  expect(bodies).toEqual([]);
  status.ready = true;
  resume();
  expect((await deferred).status).toBe(200);
  expect(bodies).toEqual(['once']);
  expect(notices).toEqual([]);
});
