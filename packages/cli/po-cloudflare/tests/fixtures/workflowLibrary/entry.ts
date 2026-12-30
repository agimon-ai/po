import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { spacePersonKey } from '@agimon-ai/po-space';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import { Effect, Path } from 'effect';

import { scaffoldWorkflow } from '../../../../../../layers/automation/po-workflow/src/services/scaffoldWorkflow';
import type { WorkflowRuntimeContext } from '../../../../../../layers/automation/po-workflow/src/services/workflowRuntime/type';
import { DO_WORKSPACE, DoFileSystem } from '../../../src/composition/doFileSystem';
import { createDurableObjectFiles } from '../../../src/composition/platform';
import { sessionWorkflowLibrary, workflowDefinitionTable } from '../../../src/composition/workflowLibrary';

interface Env {
  PROBE: DurableObjectNamespace;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
const ADA = { issuer: 'https://po.example', subject: 'ada', org: 'acme' };

// A Durable Object that opens the owner's workflow table on its own SQLite, exactly as PoOwnerObject does.
export class WorkflowLibraryProbe {
  readonly #store;
  readonly #storage;

  constructor(state: DurableObjectState) {
    this.#storage = state.storage;
    this.#store = workflowDefinitionTable(
      state.storage.sql as unknown as Parameters<typeof workflowDefinitionTable>[0],
    );
  }

  /** Scaffolds through the session's routed file system, as `workflowAdmin.scaffold` does, into each stored set. */
  async #scaffold(): Promise<Response> {
    const library = await sessionWorkflowLibrary(this.#store, ADA, 'acme', async () => true);
    const files = createDurableObjectFiles({
      storage: this.#storage,
      objectId: 'probe',
      bundle: {},
      routes: library.routes,
    } as unknown as Parameters<typeof createDurableObjectFiles>[0]);
    const runtime = {
      cwd: DO_WORKSPACE,
      path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
      fs: new DoFileSystem(files, DO_WORKSPACE),
      ioContext: BACKGROUND_CONTEXT,
      library: library.sources,
    } as unknown as WorkflowRuntimeContext;
    const paths = {
      org: await scaffoldWorkflow(runtime, 'review.workflow.yml', { source: 'org' }),
      personal: await scaffoldWorkflow(runtime, 'mine.workflow.yml', { source: 'personal', preset: 'child-review' }),
    };
    const again = await scaffoldWorkflow(runtime, 'review.workflow.yml', { source: 'org' }).then(
      () => 'created',
      failure,
    );
    const nested = await scaffoldWorkflow(runtime, 'a/b.workflow.yml', { source: 'org' }).then(
      () => 'created',
      failure,
    );
    const unknown = await scaffoldWorkflow(runtime, 'x.workflow.yml', { source: 'team' }).then(
      () => 'created',
      failure,
    );
    const personal = await spacePersonKey(ADA);
    const personalNames = (await this.#store.workflowDefinitions('personal', personal)).map((entry) => entry.name);
    // A delete through the session file system, as an agent's file tool does, removes the stored row.
    await runtime.fs.writeFile(paths.org.replace('review', 'gone'), 'name: Gone\n', BACKGROUND_CONTEXT);
    const removed = await runtime.fs.remove(paths.org.replace('review', 'gone'), undefined, BACKGROUND_CONTEXT);
    return Response.json({
      paths,
      again,
      nested,
      unknown,
      removed: removed.ok,
      personal: personalNames,
      org: (await this.#store.workflowDefinitions('org', 'acme')).map((entry) => entry.name),
      orgText: (await this.#store.workflowDefinition('org', 'acme', 'review.workflow.yml'))?.text.length ?? 0,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const store = this.#store;
    try {
      switch (new URL(request.url).pathname) {
        case '/write': {
          await store.putWorkflowDefinition('org', 'acme', 'ship.workflow.yaml', 'name: Ship\n', false);
          await store.putWorkflowDefinition('org', 'acme', 'ship.workflow.yaml', 'name: Ship it\n', false);
          const taken = await store.putWorkflowDefinition('org', 'acme', 'ship.workflow.yaml', 'x', true);
          await store.putWorkflowDefinition('org', 'acme', 'draft.yaml.tmp', 'name: Draft\n', false);
          await store.putWorkflowDefinition('personal', 'ada', 'mine.workflow.yaml', 'name: Mine\n', false);
          const renamed = await store.renameWorkflowDefinition(
            'org',
            'acme',
            'draft.yaml.tmp',
            'draft.workflow.yaml',
            true,
          );
          const missing = await store
            .renameWorkflowDefinition('org', 'acme', 'gone.yaml', 'ship.workflow.yaml', false)
            .then(() => 'renamed', failure);
          return Response.json({ taken, renamed, missing });
        }
        case '/scaffold':
          return await this.#scaffold();
        case '/read': {
          const shipped = await store.workflowDefinition('org', 'acme', 'ship.workflow.yaml');
          return Response.json({
            org: (await store.workflowDefinitions('org', 'acme')).map((entry) => entry.name),
            personal: (await store.workflowDefinitions('personal', 'ada')).map((entry) => entry.name),
            other: (await store.workflowDefinitions('org', 'beta')).map((entry) => entry.name),
            text: shipped?.text,
          });
        }
        default:
          return Response.json({ error: 'unknown route' }, { status: 404 });
      }
    } catch (error) {
      return Response.json({ error: failure(error) }, { status: 500 });
    }
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.PROBE.get(env.PROBE.idFromName('probe')).fetch(request.url) as unknown as Promise<Response>;
  },
};
export default worker;
