import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { DefinitionReader } from './definitions';
import { findWorkflowPaths, listWorkflows, makeSummaryReader } from './discovery';
import { makeToolSchemaReader } from './toolSchemas';
import type { Engine } from './type';
export const WorkflowDefinitions = defineServiceContract<Engine>()('po/workflow-definitions', {
  scope: 'workspace',
  description: 'Parse, validate and discover workflow definitions using caller-provided reads.',
});
export function createDefinitionEngine(): Engine {
  const readSummary = makeSummaryReader();
  return {
    reader: (call) => new DefinitionReader(call),
    findWorkflowPaths,
    listWorkflows: (call, directory, options) => listWorkflows(call, directory, options, readSummary),
    toolSchema: makeToolSchemaReader(),
  };
}
export const makeWorkspaceEngine = Effect.sync(createDefinitionEngine);
