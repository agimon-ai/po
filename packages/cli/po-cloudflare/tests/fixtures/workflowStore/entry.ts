import { createPoDb } from '@agimon-ai/po-db';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';

import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';
import { openWorkflowStore } from '../workflowDatabase';

interface Env {
  PROBE: DurableObjectNamespace;
}

const SCOPE = { authorityId: 'session-a', workspaceId: 'default' };

// A Durable Object that opens the workflow store on its own SQLite, exactly as `po/db` does on Workers.
export class WorkflowStoreProbe {
  readonly #db;
  readonly #store;

  constructor(state: DurableObjectState) {
    this.#db = createPoDb({ database: new DurableObjectDatabase(state.storage) });
    this.#store = openWorkflowStore({ db: this.#db });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const store = await this.#store;
    try {
      switch (url.pathname) {
        case '/race': {
          const results = await Promise.all(
            Array.from({ length: 4 }, (_, index) =>
              store.admitRun({
                ...SCOPE,
                runKey: `blog-${index}`,
                launcherSessionId: 'launcher',
                attemptId: crypto.randomUUID(),
                requestHash: `hash-${index}`,
                ownerSessionId: 'owner',
                configuration: { name: 'blog' },
                maxActive: 1,
              }),
            ),
          );
          return Response.json(results.map((result) => result.status));
        }
        case '/activation': {
          const other = await openWorkflowStore({ db: this.#db });
          const first = await store.currentActivation(SCOPE.authorityId, 'host');
          const second = await other.currentActivation(SCOPE.authorityId, 'host');
          return Response.json({ first: first.fence, second: second.fence });
        }
        case '/fence': {
          const [run] = await store.listRuns(SCOPE);
          if (!run) return Response.json({ error: 'no run' }, { status: 404 });
          const stale = await store.activateOwner(SCOPE.authorityId, 'host');
          const fence = await store.activateOwner(SCOPE.authorityId, 'host');
          const refused = await store
            .updateRun({ runId: run.runId, expectedRevision: run.revision, fence: stale, state: { cursor: 1 } })
            .then(
              () => 'written',
              (error: { code?: string }) => error.code ?? 'unknown',
            );
          const updated = await store.updateRun({
            runId: run.runId,
            expectedRevision: run.revision,
            fence,
            state: { cursor: 2 },
            event: { kind: 'progress', payload: { cursor: 2 } },
          });
          return Response.json({ refused, revision: updated.revision });
        }
        case '/runs': {
          const runs = await store.listRuns(SCOPE);
          const events = runs[0] ? await store.eventsAfter(runs[0].runId, 0) : [];
          return Response.json({ runs: runs.map((run) => run.state), events: events.map((event) => event.kind) });
        }
        case '/latest': {
          // Two generations of one key: the first owned by 'mentioned', the second by someone else.
          const fence = await store.activateOwner(SCOPE.authorityId, 'host');
          const admit = (ownerSessionId: string) =>
            store.admitRun({
              ...SCOPE,
              runKey: 'latest',
              launcherSessionId: 'launcher',
              attemptId: crypto.randomUUID(),
              requestHash: 'latest',
              ownerSessionId,
              configuration: {},
              state: { record: { owner: ownerSessionId } },
            });
          const first = await admit('mentioned');
          if (first.status !== 'admitted') return Response.json({ error: first.status }, { status: 409 });
          await store.updateRun({ runId: first.run.runId, expectedRevision: 1, fence, lifecycle: 'completed' });
          const second = await admit('other');
          if (second.status !== 'admitted') return Response.json({ error: second.status }, { status: 409 });
          const latest = { ...SCOPE, latestPerKey: true };
          const ids = async (mentioning: string) =>
            (await store.listRuns({ ...latest, mentioning })).map((run) => run.runId);
          return Response.json({
            winner: second.run.runId,
            other: await ids('other'),
            mentioned: await ids('mentioned'),
          });
        }
        default:
          return Response.json({ error: 'unknown route' }, { status: 404 });
      }
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.PROBE.get(env.PROBE.idFromName('probe')).fetch(request.url) as unknown as Promise<Response>;
  },
};
export default worker;
