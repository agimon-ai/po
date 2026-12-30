import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  parsePoWorkflowAllocation,
  validatePoWorkflowAssignments,
  type PoWorkflowAllocation,
  type PoWorkflowAssignments,
  type PoWorkflowDefinitionRef,
  type PoWorkflowIdentityRequirements,
  type PoWorkflowRoleGroup,
} from '@agimon-ai/po-core/workflow';
import { Equal } from 'effect';

import { WorkflowAuthorizationError } from '../../dataTypes/workflowErrors';
import type { Workflow } from '../../schemas/workflowEngine';
import type { JobIdentityAdmission, JobIdentityResolver } from '../workflowEngine/type';
import { commandTemplateOf } from '../WorkflowParserService';

const ALLOCATION_UPGRADE_REQUIRED = 'The identity provider requires an explicit-allocation upgrade.';
/** Same revision algorithm as persisted workflow configuration, based on the parsed effective definition. */
export function workflowDefinitionRevision(workflow: Workflow): string {
  return sha256(JSON.stringify(workflow));
}

export function workflowIdentityRequirements(
  workflow: Workflow,
  definition: PoWorkflowDefinitionRef,
  jobs?: readonly string[],
): PoWorkflowIdentityRequirements {
  const selected =
    jobs === undefined ? workflow.jobs : Object.fromEntries(jobs.map((job) => [job, workflow.jobs[job]!]));
  return {
    definition: { ...definition },
    revision: workflowDefinitionRevision(workflow),
    ...workflowRoleRequirements({ ...workflow, jobs: selected }),
  };
}

/** Shared role requirements of the effective graph, including reachable children and repair triage. */
export function workflowRoleRequirements(workflow: Workflow): Pick<PoWorkflowIdentityRequirements, 'roles' | 'groups'> {
  const groups: PoWorkflowRoleGroup[] = [];
  for (const [job, definition] of Object.entries(workflow.jobs)) {
    if (definition.identity) groups.push({ kind: 'job', job, roles: [...definition.identity.roles] });
  }
  const pending = [
    ...Object.values(workflow.jobs).flatMap((job) => job.children ?? []),
    ...(workflow.repair?.children ?? []),
  ];
  const seen = new Set<string>();
  for (let index = 0; index < pending.length; index += 1) {
    const job = pending[index]!;
    if (seen.has(job)) continue;
    const definition = workflow['child-jobs']?.[job];
    if (!definition) throw new WorkflowAuthorizationError({ message: `Allowed child job "${job}" is not defined.` });
    seen.add(job);
    if (definition.identity) groups.push({ kind: 'child', job, roles: [...definition.identity.roles] });
    pending.push(...(definition.children ?? []));
  }
  if (workflow.repair?.identity)
    groups.push({ kind: 'repair', job: 'repair-triage', roles: [...workflow.repair.identity.roles] });
  return { roles: [...new Set(groups.flatMap((group) => group.roles))].sort(), groups };
}

export interface WorkflowAllocationAdmissionOptions {
  requirements: PoWorkflowIdentityRequirements;
  assignments?: unknown;
  /** Host-admitted workspace, never the caller-selected registry workspace. */
  workspaceId?: string;
  resolver?: JobIdentityResolver;
  /** Frozen prepared or persisted evidence. Never reconstructed from legacy identities. */
  expected?: PoWorkflowAllocation;
}

/** Provider failures can carry credentials or refs, so callers get a generic message and the cause stays attached. */
async function callProvider<T>(operation: 'create' | 'revalidate', call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    const detail =
      cause instanceof Error && cause.name === 'TimeoutError'
        ? ' The check timed out.'
        : cause instanceof Error && cause.name === 'AbortError'
          ? ' The check was cancelled.'
          : '';
    throw new WorkflowAuthorizationError({
      message: `The identity provider could not ${operation} the workflow allocation.${detail}`,
      cause,
    });
  }
}

/** Shared pre-effects admission. Provider evidence cannot replace the requested graph or references. */
export async function admitWorkflowAllocation(
  options: WorkflowAllocationAdmissionOptions,
): Promise<PoWorkflowAllocation | undefined> {
  const requirements = structuredClone(options.requirements);
  const resolver = options.resolver;
  if (options.expected !== undefined) {
    // The definition may be edited after launch so a failed run can be fixed and recovered. The pinned
    // assignments, scope and provider evidence still hold; an edit only needs its roles to be assigned already.
    const expected = parsePoWorkflowAllocation(options.expected);
    if (!Equal.equals(expected.assignments, options.assignments))
      throw new WorkflowAuthorizationError({ message: 'Workflow allocation assignments changed.' });
    if (expected.scope.workspaceId !== options.workspaceId)
      throw new WorkflowAuthorizationError({ message: 'Workflow allocation workspace scope changed.' });
    const issues = validatePoWorkflowAssignments(
      requirements,
      Object.fromEntries(Object.entries(expected.assignments).filter(([role]) => requirements.roles.includes(role))),
    );
    if (issues.length)
      throw new WorkflowAuthorizationError({
        message: `The edited workflow needs roles this run was not launched with. ${issues.map((issue) => issue.message).join(' ')} Launch a fresh run to assign them.`,
      });
    if (!resolver?.revalidateAllocation) throw new WorkflowAuthorizationError({ message: ALLOCATION_UPGRADE_REQUIRED });
    const refreshed = parsePoWorkflowAllocation(
      await callProvider('revalidate', () => resolver.revalidateAllocation!(structuredClone(expected))),
    );
    if (!Equal.equals(refreshed, expected))
      throw new WorkflowAuthorizationError({ message: 'Pinned workflow allocation evidence changed.' });
    return refreshed;
  }
  const issues = validatePoWorkflowAssignments(requirements, options.assignments);
  if (issues.length) throw new WorkflowAuthorizationError({ message: issues.map((issue) => issue.message).join(' ') });
  if (!requirements.roles.length) return undefined;
  const assignments = structuredClone(options.assignments) as PoWorkflowAssignments;
  if (!options.workspaceId)
    throw new WorkflowAuthorizationError({ message: 'Explicit allocation requires an admitted workspace.' });
  const matchesRequest = (value: PoWorkflowAllocation): void => {
    if (!Equal.equals(value.requirements, requirements))
      throw new WorkflowAuthorizationError({ message: 'Workflow allocation requirements changed.' });
    if (!Equal.equals(value.assignments, assignments))
      throw new WorkflowAuthorizationError({ message: 'Workflow allocation assignments changed.' });
    if (value.scope.workspaceId !== options.workspaceId)
      throw new WorkflowAuthorizationError({ message: 'Workflow allocation workspace scope changed.' });
  };
  if (!resolver?.allocate) throw new WorkflowAuthorizationError({ message: ALLOCATION_UPGRADE_REQUIRED });
  const admitted = parsePoWorkflowAllocation(
    await callProvider('create', () =>
      resolver.allocate!({ requirements: structuredClone(requirements), assignments: structuredClone(assignments) }),
    ),
  );
  matchesRequest(admitted);
  return admitted;
}

/** Whether any job, child job or repair triage declares roles. */
export function declaresRoles(workflow: Workflow): boolean {
  return [...Object.values(workflow.jobs), ...Object.values(workflow['child-jobs'] ?? {}), workflow.repair].some(
    (job) => job?.identity !== undefined,
  );
}

export interface JobIdentityAdmissionOptions {
  allocation?: PoWorkflowAllocation;
  workspaceId?: string;
  resolver?: JobIdentityResolver;
}

/** Revalidates the exact run allocation at every attempt, never consulting legacy teams. */
export function createJobIdentityAdmission(options: JobIdentityAdmissionOptions): JobIdentityAdmission {
  return async ({ roles }) => {
    const allocation = options.allocation;
    if (allocation === undefined) {
      if (roles)
        throw new WorkflowAuthorizationError({
          message: 'Role-bound execution requires an explicit workflow allocation.',
        });
      return undefined;
    }
    const current = (await admitWorkflowAllocation({
      requirements: allocation.requirements,
      assignments: allocation.assignments,
      workspaceId: options.workspaceId,
      resolver: options.resolver,
      expected: allocation,
    }))!;
    if (roles === undefined) return { profile: null, identity: { kind: 'none' }, allocation: current };
    // Roles are read from the current definition, so an edited job only needs every role assigned to one profile.
    const refs = new Set(roles.map((role) => current.assignments[role]));
    const ref = [...refs][0];
    if (refs.size !== 1 || ref === undefined)
      throw new WorkflowAuthorizationError({ message: 'Job roles require one explicit profile reference.' });
    const profile = current.profiles.find((value) => value.ref === ref);
    if (!profile) throw new WorkflowAuthorizationError({ message: 'Explicit profile binding is unavailable.' });
    return {
      profile: profile.profile,
      allocation: current,
      identity: {
        kind: 'profile',
        scope: current.scope,
        definitionRevision: current.requirements.revision,
        roles: [...roles],
        ...profile,
      },
    };
  };
}

/** Reject unsupported agent execution and Help before any allocation-bound effects. */
export function assertWorkflowAllocationExecution(
  workflow: Workflow,
  options: {
    command?: string;
    runner?: string;
    custom?: boolean;
    commandExecution?: boolean;
  } = {},
): void {
  const inspect = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }
    const record = value as Record<string, unknown>;
    // Both spellings stay fail-closed: an old file still parses far enough to reach this gate.
    const gateKeys = ['modes', 'minorModes'] as const; // retired-name
    for (const key of gateKeys) {
      const listed = record[key];
      const modes = Array.isArray(listed)
        ? listed
        : typeof listed === 'string'
          ? listed.split(',').map((mode) => mode.trim())
          : [];
      if (modes.includes('help'))
        throw new WorkflowAuthorizationError({
          message: 'Workflow allocations cannot activate Help or admin capabilities.',
        });
    }
    if (record.customRun !== undefined && options.custom === false)
      throw new WorkflowAuthorizationError({ message: 'Allocated customRun requires a managed in-process executor.' });
    if (record.interactiveRun !== undefined) {
      if (!Array.isArray(record.interactiveRun))
        throw new WorkflowAuthorizationError({
          message: 'Allocated agent execution requires an in-process command template.',
        });
      const offered = record.interactiveRun as { command: string }[];
      const selected =
        options.command ??
        (offered.some((entry) => entry.command === options.runner) ? options.runner : offered[0]?.command);
      const declared = selected === undefined ? undefined : workflow.commands?.[selected];
      if (declared === undefined || !commandTemplateOf(declared).inProcess || options.commandExecution === false)
        throw new WorkflowAuthorizationError({
          message: 'Allocated agent execution requires a managed in-process command.',
        });
    }
    for (const child of Object.values(record)) inspect(child);
  };
  const { jobs, 'child-jobs': children, repair, ...defaults } = workflow;
  inspect(defaults);
  inspect(Object.values(jobs));
  inspect(repair);
  const pending = [...Object.values(jobs).flatMap((job) => job.children ?? []), ...(repair?.children ?? [])];
  const seen = new Set<string>();
  for (let index = 0; index < pending.length; index += 1) {
    const name = pending[index]!;
    if (seen.has(name)) continue;
    const child = children?.[name];
    if (!child) throw new WorkflowAuthorizationError({ message: 'Allowed child job is unavailable.' });
    seen.add(name);
    inspect(child);
    pending.push(...(child.children ?? []));
  }
}
