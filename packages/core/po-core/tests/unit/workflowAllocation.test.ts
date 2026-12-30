import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  PoWorkflowAssignmentsSchema,
  PoWorkflowExpectedIdentitySchema,
  PoWorkflowIdentityCandidateSchema,
  PoWorkflowIdentityDiscoverySchema,
  parsePoWorkflowAllocation,
  validatePoWorkflowAssignments,
  type PoWorkflowAllocation,
  type PoWorkflowIdentityRequirements,
} from '../../src/exports/workflow';

const WRITER_REF = 'stable-writer';
const OTHER_REF = 'stable-reviewer';
const requirements: PoWorkflowIdentityRequirements = {
  definition: { source: 'repo', key: 'content.yml' },
  revision: 'definition-revision',
  roles: ['writer', 'narrator'],
  groups: [
    { kind: 'job', job: 'research', roles: ['writer'] },
    { kind: 'child', job: 'production', roles: ['writer', 'narrator'] },
    { kind: 'repair', job: 'triage', roles: ['writer'] },
  ],
};
const assignments = { writer: WRITER_REF, narrator: WRITER_REF };
const profile = {
  ref: WRITER_REF,
  profile: 'machine-local-writer',
  contentDigest: 'a'.repeat(64),
  policyDigest: 'b'.repeat(64),
  provider: {
    provider: 'mail-provider',
    organizationId: 'org-1',
    mailboxId: 'mailbox-1',
    credentialRef: 'different-credential-ref',
  },
};
const allocation: PoWorkflowAllocation = {
  version: 1,
  requirements,
  scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'workspace-revision' },
  assignments,
  profiles: [profile],
};

describe('explicit workflow allocation contracts', () => {
  it('accepts exact explicit assignments without a saved team or launcher profile', () => {
    expect(validatePoWorkflowAssignments(requirements, assignments)).toEqual([]);
    expect(parsePoWorkflowAllocation(allocation)).toEqual(allocation);
    expect(allocation).not.toHaveProperty('team');
  });

  it('admits a workspace-only allocation and pinned identity without a product binding', () => {
    const scope = { workspaceId: 'platform', revision: 'mailbox-fence-revision' };
    const parsed = parsePoWorkflowAllocation({ ...allocation, scope });
    expect(parsed.scope).toEqual(scope);
    expect(Check(PoWorkflowIdentityDiscoverySchema, { scope, candidates: [] })).toBe(true);
    expect(
      Check(PoWorkflowExpectedIdentitySchema, {
        kind: 'profile',
        scope,
        definitionRevision: requirements.revision,
        roles: requirements.roles,
        ...profile,
      }),
    ).toBe(true);
    for (const invalidScope of [{ revision: scope.revision }, { workspaceId: scope.workspaceId }]) {
      expect(() => parsePoWorkflowAllocation({ ...allocation, scope: invalidScope })).toThrow(/allocation/i);
    }
  });

  it('requires every role, including child and repair requirements', () => {
    expect(validatePoWorkflowAssignments(requirements, { writer: WRITER_REF })).toMatchObject([
      { code: 'missing_assignment', role: 'narrator' },
    ]);
    expect(validatePoWorkflowAssignments(requirements, undefined)).toHaveLength(2);
    const withRepair = {
      ...requirements,
      roles: [...requirements.roles, 'reviewer'],
      groups: [...requirements.groups, { kind: 'repair', job: 'review', roles: ['reviewer'] }],
    };
    expect(validatePoWorkflowAssignments(withRepair, assignments)).toMatchObject([
      { code: 'missing_assignment', role: 'reviewer' },
    ]);
  });

  it('rejects extra role assignments and different members in one role group', () => {
    expect(validatePoWorkflowAssignments(requirements, { ...assignments, reviewer: OTHER_REF })).toMatchObject([
      { code: 'unknown_role', role: 'reviewer' },
    ]);
    expect(validatePoWorkflowAssignments(requirements, { writer: WRITER_REF, narrator: OTHER_REF })).toMatchObject([
      { code: 'conflicting_roles', job: 'production' },
    ]);
  });

  it.each([
    null,
    [],
    'writer',
    { writer: '' },
    { writer: 'has spaces' },
    { writer: 1 },
    JSON.parse('{"constructor":"ref"}'),
    JSON.parse('{"__proto__":"ref"}'),
  ])('rejects malformed assignment maps %j', (value) => {
    expect(Check(PoWorkflowAssignmentsSchema, value)).toBe(false);
    expect(validatePoWorkflowAssignments(requirements, value)).toMatchObject([{ code: 'invalid_assignments' }]);
  });

  it('does not accept inherited properties as explicit role assignments', () => {
    expect(validatePoWorkflowAssignments(requirements, Object.create(assignments))).toMatchObject([
      { code: 'missing_assignment', role: 'writer' },
      { code: 'missing_assignment', role: 'narrator' },
    ]);
  });

  it.each([
    { ...requirements, roles: ['writer'] },
    { ...requirements, roles: [...requirements.roles, 'unused'] },
    { ...requirements, groups: [...requirements.groups, requirements.groups[0]] },
    { ...requirements, groups: [{ kind: 'job', job: 'research', roles: [] }] },
  ])('refuses inconsistent or duplicate role requirements', (value) => {
    expect(validatePoWorkflowAssignments(value, assignments)).toMatchObject([{ code: 'invalid_requirements' }]);
  });

  it('keeps role-less workflows compatible without selecting an implicit identity', () => {
    const roleless = { ...requirements, roles: [], groups: [] };
    expect(validatePoWorkflowAssignments(roleless, undefined)).toEqual([]);
    expect(validatePoWorkflowAssignments(roleless, {})).toEqual([]);
    expect(validatePoWorkflowAssignments(roleless, { writer: WRITER_REF })).toMatchObject([{ code: 'unknown_role' }]);
    expect(
      parsePoWorkflowAllocation({ ...allocation, requirements: roleless, assignments: {}, profiles: [] }),
    ).toMatchObject({ profiles: [] });
    expect(Check(PoWorkflowExpectedIdentitySchema, { kind: 'none' })).toBe(true);
    expect(Check(PoWorkflowExpectedIdentitySchema, { kind: 'none', profile: 'default' })).toBe(false);
  });

  it('limits discovery to safe labels, references, roles and voice configuration', () => {
    const candidate = { ref: WRITER_REF, label: 'A writer', roles: ['writer', 'narrator'], voiceConfigured: false };
    expect(Check(PoWorkflowIdentityCandidateSchema, candidate)).toBe(true);
    for (const extra of [
      { env: { KEY: 'private' } },
      { secrets: {} },
      { persona: 'private' },
      { provider: profile.provider },
    ]) {
      expect(Check(PoWorkflowIdentityCandidateSchema, { ...candidate, ...extra })).toBe(false);
    }
  });

  it('pins provider evidence separately from a stable reference and detaches saved allocations', () => {
    const parsed = parsePoWorkflowAllocation(allocation);
    expect(parsed.profiles[0]!.provider.credentialRef).not.toBe(parsed.profiles[0]!.ref);
    parsed.assignments.writer = OTHER_REF;
    parsed.profiles[0]!.provider.credentialRef = 'changed';
    expect(allocation.assignments.writer).toBe(WRITER_REF);
    expect(profile.provider.credentialRef).toBe('different-credential-ref');
    expect(
      Check(PoWorkflowExpectedIdentitySchema, {
        kind: 'profile',
        scope: allocation.scope,
        definitionRevision: requirements.revision,
        roles: requirements.roles,
        ...profile,
      }),
    ).toBe(true);
  });

  it.each([
    undefined,
    { ...allocation, version: 2 },
    { ...allocation, team: 'marketing' },
    { ...allocation, assignments: { writer: WRITER_REF } },
    { ...allocation, profiles: [] },
    { ...allocation, profiles: [{ ...profile, ref: OTHER_REF }] },
    { ...allocation, profiles: [profile, { ...profile, ref: OTHER_REF }] },
    { ...allocation, profiles: [profile, { ...profile, policyDigest: 'c'.repeat(64) }] },
    { ...allocation, profiles: [{ ...profile, provider: { provider: 'mail-provider', credentialRef: WRITER_REF } }] },
  ])('rejects missing, skewed or inconsistent persisted allocations', (value) => {
    expect(() => parsePoWorkflowAllocation(value)).toThrow(/allocation/i);
  });
});
