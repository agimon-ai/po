import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT } from '@agimon-ai/po-core/workflow';
import { Context, Effect, Layer } from 'effect';

import hostRoot from '../../(backend)/root.server';
import { WorkflowConfigurationError } from '../../../dataTypes/workflowErrors';
import { readBoundWorkflowHost } from '../../../services/workflowHost';
import { WorkflowSourcesService } from '../../../services/workflowLayers';
import { WorkflowServicesLayer, WORKFLOW_LAUNCHER_SESSIONS } from '../../../services/workflowServices';
import { WorkflowDefinitions, makeWorkspaceEngine } from '../../../services/workspaceEngine';

/**
 * The workspace's workflow sources and run views. Built at workspace scope:
 * the global root is shared by every workspace, so it cannot own the repo source.
 */
const makeSources = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const shared = yield* hostRoot.tag;
  const directory = host.context.cwd ?? host.context.workspaceRoot;
  if (directory === undefined)
    return yield* Effect.die(
      new WorkflowConfigurationError({ message: 'Workflow sources require the admitted workspace directory.' }),
    );
  const durableHost = readBoundWorkflowHost(scope)?.durable;
  const context = yield* Layer.build(
    WorkflowServicesLayer({
      invocation: yield* PoInvocation,
      durableHost,
      policyTable: durableHost ? undefined : shared.policyTable,
      sessions: () => scope.resolve(WORKFLOW_LAUNCHER_SESSIONS),
    }),
  );
  const workflowServices = Context.get(context, WorkflowSourcesService);
  workflowServices.register({ source: 'repo', directory });
  return workflowServices;
});
export default defineRoot(Effect.void, {
  services: [
    defineService(WorkflowDefinitions, makeWorkspaceEngine),
    defineService(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT, makeSources),
  ],
  exclusive: true,
  id: '@agimon-ai/po-workflow/workspace',
});
