import { Check } from 'typebox/value';

import {
  PoWorkflowAllocationSchema,
  PoWorkflowAssignmentsSchema,
  PoWorkflowIdentityRequirementsSchema,
  type PoWorkflowAllocation,
} from './workflowIdentitySchemas';

export interface PoWorkflowAllocationIssue {
  readonly code:
    | 'invalid_requirements'
    | 'invalid_assignments'
    | 'missing_assignment'
    | 'unknown_role'
    | 'conflicting_roles';
  readonly message: string;
  readonly role?: string;
  readonly job?: string;
}

/** Shared structural checks only. Eligibility, product scope and authorization require fresh provider admission. */
export function validatePoWorkflowAssignments(
  requirements: unknown,
  assignments: unknown,
): PoWorkflowAllocationIssue[] {
  const invalidRequirements: PoWorkflowAllocationIssue[] = [
    { code: 'invalid_requirements', message: 'Workflow allocation requirements are invalid.' },
  ];
  if (!Check(PoWorkflowIdentityRequirementsSchema, requirements)) return invalidRequirements;
  const roles = new Set(requirements.groups.flatMap((group) => group.roles));
  const groups = new Set(requirements.groups.map((group) => JSON.stringify([group.kind, group.job])));
  if (
    groups.size !== requirements.groups.length ||
    roles.size !== requirements.roles.length ||
    requirements.roles.some((role) => !roles.has(role))
  )
    return invalidRequirements;
  if (assignments === undefined)
    return requirements.roles.map((role) => ({
      code: 'missing_assignment',
      role,
      message: `Assign a stable profile reference to role ${role}.`,
    }));
  if (!Check(PoWorkflowAssignmentsSchema, assignments))
    return [
      {
        code: 'invalid_assignments',
        message: 'Workflow assignments must map role slugs to nonempty stable profile references.',
      },
    ];
  const issues: PoWorkflowAllocationIssue[] = [];
  for (const role of requirements.roles) {
    if (!Object.hasOwn(assignments, role))
      issues.push({ code: 'missing_assignment', role, message: `Assign a stable profile reference to role ${role}.` });
  }
  for (const role of Object.keys(assignments)) {
    if (!roles.has(role))
      issues.push({ code: 'unknown_role', role, message: `Role ${role} is not required by this workflow.` });
  }
  for (const group of requirements.groups) {
    const refs = new Set(
      group.roles.filter((role) => Object.hasOwn(assignments, role)).map((role) => assignments[role]),
    );
    if (refs.size > 1)
      issues.push({
        code: 'conflicting_roles',
        job: group.job,
        message: `Roles for job ${group.job} must use the same profile reference.`,
      });
  }
  return issues;
}

/** Validates shape and cross-field consistency, then detaches persisted evidence from caller-owned objects. */
export function parsePoWorkflowAllocation(value: unknown): PoWorkflowAllocation {
  if (!Check(PoWorkflowAllocationSchema, value))
    throw new Error('Invalid or missing explicit workflow allocation snapshot.');
  const issues = validatePoWorkflowAssignments(value.requirements, value.assignments);
  if (issues.length) throw new Error(`Invalid workflow allocation: ${issues.map((issue) => issue.message).join(' ')}`);
  const assigned = new Set(Object.values(value.assignments));
  const profiles = new Set(value.profiles.map((profile) => profile.ref));
  if (
    profiles.size !== value.profiles.length ||
    profiles.size !== assigned.size ||
    [...assigned].some((ref) => !profiles.has(ref))
  )
    throw new Error('Invalid workflow allocation: profile bindings must cover exactly the assigned references.');
  return structuredClone(value);
}
