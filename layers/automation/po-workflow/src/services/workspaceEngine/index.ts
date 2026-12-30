import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { DefinitionReader } from './definitions';
import { findWorkflowPaths, listWorkflows } from './discovery';
import { makeToolSchemaReader } from './toolSchemas';
import type { Engine } from './type';
export const WorkflowDefinitions = defineServiceContract<Engine>()('po/workflow-definitions', {
  scope: 'workspace',
  description: 'Parse, validate and discover workflow definitions using caller-provided reads.',
});
export function createDefinitionEngine(): Engine {
  return {
    reader: (call) => new DefinitionReader(call),
    findWorkflowPaths,
    listWorkflows,
    toolSchema: makeToolSchemaReader(),
  };
}
export const makeWorkspaceEngine = Effect.sync(createDefinitionEngine);
