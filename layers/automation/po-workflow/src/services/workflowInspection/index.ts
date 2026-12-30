import type { FileSystem } from '@agimon-ai/po-core/platform';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import type { Workflow } from '../../schemas/workflowEngine';
import { createWorkflowHost } from '../workflowHost';
import { resolve } from '../workflowHost/path';
import { WorkflowParserService } from '../WorkflowParserService';
import { createWorkflowRuntime } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowInspectionOptions {
  /** A partial template, parsed without concrete validation. */
  readonly template?: boolean;
  /** Narrow the job order to this job and its dependencies. */
  readonly job?: string;
}

/** A parsed workflow definition, the same shape the namespace member and repository scripts read. */
export interface WorkflowInspection {
  readonly schemaVersion: 1;
  readonly path: string;
  readonly template: boolean;
  readonly definition: Record<string, unknown>;
  readonly jobOrder: string[];
}

/** Parses a workflow or template file without executing anything. */
export async function inspectWorkflowDefinition(
  runtime: WorkflowRuntimeContext,
  workflowPath: string,
  options: WorkflowInspectionOptions = {},
  parser = new WorkflowParserService(runtime),
): Promise<WorkflowInspection> {
  const path = resolve(runtime.cwd, workflowPath);
  if (options.template && options.job !== undefined)
    throw new WorkflowConfigurationError({ message: 'Template inspection does not support a job.' });
  let definition: Workflow | Record<string, unknown>;
  let jobOrder: string[] = [];
  if (options.template === true) definition = await parser.parseWorkflowTemplateFile(path);
  else {
    definition = await parser.parseWorkflowFile(path);
    jobOrder = parser.resolveJobOrder((definition as Workflow).jobs, options.job ?? null);
  }
  if (!definition || typeof definition !== 'object' || Array.isArray(definition))
    throw new WorkflowConfigurationError({ message: `Workflow definition is not an object: ${path}` });
  return {
    schemaVersion: 1,
    path,
    template: options.template === true,
    definition: definition as Record<string, unknown>,
    jobOrder,
  };
}

/**
 * Inspects a workflow file for repository scripts, through the same parser the workflow tools
 * use. The runtime it builds reads files only: it has no shell and no store. The caller admits the
 * working directory, environment, home and temporary directories, and the filesystem bound to `cwd`;
 * nothing here reads the process.
 */
export async function inspectWorkflowFile(
  workflowPath: string,
  options: WorkflowInspectionOptions & {
    readonly cwd: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly fs: FileSystem;
    readonly homeDirectory: string;
    readonly temporaryDirectory: string;
  },
): Promise<WorkflowInspection> {
  const { cwd, environment = {}, fs, homeDirectory, temporaryDirectory, ...inspection } = options;
  const runtime = createWorkflowRuntime({
    baseEnvironment: environment,
    cwd,
    homeDirectory,
    temporaryDirectory,
    fs,
    // Parsing never launches a step, so the host carries no CLI and runs no commands.
    workflowHost: Object.freeze({
      ...createWorkflowHost({ environment, cwd, homeDirectory, temporaryDirectory }),
      noShell: true,
    }),
  });
  return inspectWorkflowDefinition(runtime, workflowPath, inspection);
}
