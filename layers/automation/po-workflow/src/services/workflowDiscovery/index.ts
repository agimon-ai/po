import { definitionEngine, discoveryCall } from '../workflowDefinitions';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { ListWorkflowsOptions } from '../workspaceEngine/discovery';
export type {
  WorkflowListResult,
  WorkflowSummary,
  WorkflowTagSummary,
  WorkflowListPagination,
} from '../workspaceEngine/discovery';
export function findWorkflowPaths(
  runtime: WorkflowRuntimeContext,
  directory: string,
  relativeDirectory = '',
  depth = 0,
) {
  return definitionEngine(runtime).findWorkflowPaths(discoveryCall(runtime), directory, relativeDirectory, depth);
}
export function listWorkflows(
  runtime: WorkflowRuntimeContext,
  directory: string,
  options: Omit<ListWorkflowsOptions, 'format'>,
) {
  return definitionEngine(runtime).listWorkflows(discoveryCall(runtime), directory, options);
}
