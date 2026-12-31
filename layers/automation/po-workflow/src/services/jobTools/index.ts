import type { PoCodemodeNamespace, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import type { PoWorkflowContextService } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import { WorkflowToolsPathSchema, type Workflow } from '../../schemas/workflowEngine';
import { WorkflowAcceptedArtifactsSchema, WorkflowRunJsonSchema } from '../../schemas/workflowTools';
import { isAbsolute, join } from '../workflowHost/path';
import { runWorkflowScript } from '../workflowScript';
import type { WorkflowScriptJson } from '../workflowScript/type';
import type { WorkflowJobTools, WorkflowJobToolsContext, WorkflowJobToolsOptions, WorkflowJobToolsRun } from './type';

/** Only the captured, trusted step config selects a folder. Environment is never path provenance. */
export function selectJobTools(workflowContext: PoWorkflowContextService): string | undefined {
  const workflow = workflowContext.config.workflow as Workflow;
  const phase = workflowContext.jobEnvironment.WORKFLOW_PHASE;
  if (phase === 'repair-triage') return workflow.repair?.tools ?? workflow.tools;
  if (phase === 'job') {
    const job =
      workflowContext.children?.role === 'child'
        ? workflow['child-jobs']?.[workflowContext.job]
        : workflow.jobs[workflowContext.job];
    return job?.tools ?? workflow.tools;
  }
  return workflow.tools;
}

/** JSON-only, detached values prevent an exec from retaining a factory's mutable state. */
function detach(value: unknown): unknown {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol' ||
      typeof item === 'bigint' ||
      (typeof item === 'number' && !Number.isFinite(item))
    )
      throw new WorkflowConfigurationError({ message: 'jobTools methods accept and return JSON values only.' });
    return item;
  });
  if (json === undefined)
    throw new WorkflowConfigurationError({ message: 'jobTools methods must return a JSON value.' });
  return JSON.parse(json);
}

/** Importing executes trusted local code. This is not a sandbox or an agent-authored script loader. */
export async function loadJobTools(options: WorkflowJobToolsOptions): Promise<WorkflowJobTools> {
  if (
    !isAbsolute(options.directory) ||
    S.decodeUnknownResult(WorkflowToolsPathSchema)(options.directory)._tag === 'Failure'
  )
    throw new WorkflowConfigurationError({
      message: 'Workflow tools must have an absolute parser-resolved filesystem path.',
    });
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const dispose = () => lifetime.abort(new Error('Workflow jobTools session is disposed.'));
  try {
    signal.throwIfAborted();
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const skillPath = join(options.directory, 'SKILL.md');
    const body = getOrThrow(await options.fs.readTextFile(skillPath, context));
    if (!body.trim()) throw new WorkflowConfigurationError({ message: `Workflow tools skill is empty: ${skillPath}` });
    const module = await options.workflowHost.importJobTools(join(options.directory, 'index.mjs'));
    signal.throwIfAborted();
    if (!module || typeof module !== 'object' || !('default' in module) || typeof module.default !== 'function')
      throw new WorkflowConfigurationError({
        message: 'Workflow tools index.mjs must default-export a namespace factory.',
      });
    const factoryContext: WorkflowJobToolsContext = Object.freeze({
      sessionId: options.sessionId,
      cwd: options.cwd,
      workflow: options.workflow,
      fs: options.fs,
      shell: options.shell,
      ...(options.workflow.children?.role === 'consumer' && options.workflow.children.acceptedArtifacts
        ? {
            acceptedArtifacts: async (input: { job: string }) => {
              signal.throwIfAborted();
              const result = await options.workflow.children!.acceptedArtifacts!(
                S.decodeUnknownSync(WorkflowAcceptedArtifactsSchema)(input),
              );
              signal.throwIfAborted();
              return detach(result) as Awaited<ReturnType<NonNullable<WorkflowJobToolsContext['acceptedArtifacts']>>>;
            },
          }
        : {}),
      signal,
      context,
    });
    const source: PoCodemodeNamespace = await module.default(factoryContext);
    signal.throwIfAborted();
    if (
      !source ||
      source.name !== 'jobTools' ||
      typeof source.summary !== 'string' ||
      !source.summary.trim() ||
      source.summary.length > 600 ||
      /[\r\n]/u.test(source.summary) ||
      typeof source.declarations !== 'string' ||
      !source.declarations.trim() ||
      typeof source.bind !== 'function'
    )
      throw new WorkflowConfigurationError({
        message: 'Workflow tools factory must return jobTools with a one-line summary, declarations and bind(run).',
      });
    const namespace: PoCodemodeNamespace = {
      ...source,
      // Workflow-supplied tools run processes; treat them as writes unless the factory declares otherwise.
      access: { effect: 'write', ...source.access },
      bind(run) {
        if (run.sessionId !== options.sessionId)
          throw new WorkflowConfigurationError({ message: 'jobTools belongs to another session.' });
        signal.throwIfAborted();
        run.signal.throwIfAborted();
        const disposed = new AbortController();
        run.onDispose(() => disposed.abort(new Error('jobTools exec is disposed.')));
        const runSignal = AbortSignal.any([signal, run.signal, disposed.signal]);
        const jobRun: WorkflowJobToolsRun = {
          ...run,
          signal: runSignal,
          context: withAbortSignal(runSignal, BACKGROUND_CONTEXT),
          async runJson(input) {
            runSignal.throwIfAborted();
            const request = S.decodeUnknownSync(WorkflowRunJsonSchema)(input);
            const spawn = options.workflowHost.spawn?.bind(options.workflowHost);
            const signal = options.workflowHost.signal?.bind(options.workflowHost);
            const platform = options.workflowHost.platform;
            if (!spawn || !signal || !platform)
              throw new WorkflowConfigurationError({ message: 'Workflow JSON process bridge is unavailable.' });
            return await runWorkflowScript(
              { workflowHost: { spawn, signal, platform } },
              {
                command: request.command,
                args: request.args,
                input: detach(request.input ?? null) as WorkflowScriptJson,
                cwd: options.cwd,
                environment: options.environment ?? options.workflow.jobEnvironment,
                signal: runSignal,
                timeoutMs: 15_000,
              },
            );
          },
        };
        const members = source.bind(jobRun);
        if (!members || typeof members !== 'object' || Array.isArray(members))
          throw new WorkflowConfigurationError({ message: 'jobTools bind(run) must return flat named async methods.' });
        const bound: Record<string, unknown> = Object.create(null);
        for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(members))) {
          if (!/^[A-Za-z_$][\w$]*$/u.test(name) || !('value' in descriptor) || typeof descriptor.value !== 'function')
            throw new WorkflowConfigurationError({ message: 'jobTools supports flat named async methods only.' });
          const method = descriptor.value;
          bound[name] = async (...args: unknown[]) => {
            runSignal.throwIfAborted();
            const result = await method.apply(members, detach(args) as unknown[]);
            runSignal.throwIfAborted();
            return detach(result);
          };
        }
        for (const path of Object.keys(source.approval ?? {})) {
          if (typeof bound[path] !== 'function')
            throw new WorkflowConfigurationError({ message: `jobTools approval path is not a method: ${path}` });
        }
        return bound;
      },
    };
    return {
      namespace,
      skill: {
        name: 'workflow-job-tools',
        kind: 'skill',
        pinned: true,
        description: source.summary,
        path: skillPath,
        read: () => body,
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw new WorkflowConfigurationError({
      message: `Cannot load workflow jobTools from ${options.directory}: ${String(error)}`,
      cause: error,
    });
  }
}

/** Namespace and pinned skill are one registration, including rollback on partial failure. */
export async function mountJobTools(
  options: WorkflowJobToolsOptions,
  codemode: PoCodemodeService,
  host: Pick<PoHeadlessHostService, 'registerResource'>,
): Promise<() => void> {
  const tools = await loadJobTools(options);
  let registration: ReturnType<PoCodemodeService['register']> | undefined;
  try {
    registration = codemode.register('@agimon-ai/po-workflow', tools.namespace);
    const resource = host.registerResource(tools.skill);
    return () => {
      tools.dispose();
      try {
        resource.dispose();
      } finally {
        registration?.dispose();
      }
    };
  } catch (error) {
    tools.dispose();
    registration?.dispose();
    throw error;
  }
}
