import { RecordFromPattern, type Static, Type } from 'typebox';

/** A source-relative definition, never an arbitrary host path. */
export const PoWorkflowDefinitionRefSchema = Type.Object(
  {
    source: Type.String({ minLength: 1 }),
    key: Type.String({
      minLength: 1,
      pattern: '^(?!/)(?!.*\\\\)(?!.*:)(?!.*[\\u0000-\\u001f\\u007f])(?!.*(?:^|/)\\.{1,2}(?:/|$))[^/]+(?:/[^/]+)*$',
    }),
  },
  { additionalProperties: false },
);
export type PoWorkflowDefinitionRef = Static<typeof PoWorkflowDefinitionRefSchema>;

/** Registration receipt. runId fences a runKey that can be reused later. */
export const PoWorkflowRunRefSchema = Type.Object(
  {
    runId: Type.String({ minLength: 1 }),
    ownerSessionId: Type.String({ minLength: 1 }),
    runKey: Type.String({ minLength: 1 }),
    registryWorkspace: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type PoWorkflowRunRef = Static<typeof PoWorkflowRunRefSchema>;

const IdentityText = Type.String({ minLength: 1, maxLength: 512, pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$' });
const identitySlugPattern: string = '^(?!(?:constructor|prototype|__proto__)$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$';
const IdentitySlug = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: identitySlugPattern,
});
/** Opaque provider reference. Only the scoped provider can establish whether it identifies an eligible profile. */
const StableProfileRef = Type.String({ minLength: 1, maxLength: 512, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const IdentityDigest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const IdentityRoles = Type.Array(IdentitySlug, { uniqueItems: true });

export const PoWorkflowRoleGroupSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('job'), Type.Literal('child'), Type.Literal('repair')]),
    job: IdentityText,
    roles: Type.Array(IdentitySlug, { minItems: 1, uniqueItems: true }),
  },
  { additionalProperties: false },
);
export type PoWorkflowRoleGroup = Static<typeof PoWorkflowRoleGroupSchema>;

/** Derived from the effective graph. revision identifies the parsed definition, never a mutable path alone. */
export const PoWorkflowIdentityRequirementsSchema = Type.Object(
  {
    definition: PoWorkflowDefinitionRefSchema,
    revision: IdentityText,
    roles: IdentityRoles,
    groups: Type.Array(PoWorkflowRoleGroupSchema, { uniqueItems: true }),
  },
  { additionalProperties: false },
);
export type PoWorkflowIdentityRequirements = Static<typeof PoWorkflowIdentityRequirementsSchema>;

export const PoWorkflowAssignmentsSchema = Object.assign(RecordFromPattern(identitySlugPattern, StableProfileRef), {
  additionalProperties: false,
});
export type PoWorkflowAssignments = Static<typeof PoWorkflowAssignmentsSchema>;

/** Safe picker projection. voiceConfigured is metadata, not provider readiness, entitlement or quota. */
export const PoWorkflowIdentityCandidateSchema = Type.Object(
  {
    ref: StableProfileRef,
    label: IdentityText,
    roles: IdentityRoles,
    voiceConfigured: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type PoWorkflowIdentityCandidate = Static<typeof PoWorkflowIdentityCandidateSchema>;

/** Admitted workspace authorization scope. The historical export name is retained for compatibility; product is not required. */
export const PoWorkflowProductScopeSchema = Type.Object(
  {
    workspaceId: IdentityText,
    product: Type.Optional(IdentitySlug),
    revision: IdentityText,
  },
  { additionalProperties: false },
);
export type PoWorkflowProductScope = Static<typeof PoWorkflowProductScopeSchema>;

export const PoWorkflowIdentityDiscoverySchema = Type.Object(
  {
    scope: PoWorkflowProductScopeSchema,
    candidates: Type.Array(PoWorkflowIdentityCandidateSchema),
  },
  { additionalProperties: false },
);
export type PoWorkflowIdentityDiscovery = Static<typeof PoWorkflowIdentityDiscoverySchema>;

/** Value-free evidence matching the initialized provider. credentialRef is not assumed equal to the stable ref. */
export const PoWorkflowExpectedProviderSchema = Type.Object(
  {
    provider: IdentityText,
    organizationId: IdentityText,
    mailboxId: IdentityText,
    credentialRef: IdentityText,
  },
  { additionalProperties: false },
);
export type PoWorkflowExpectedProvider = Static<typeof PoWorkflowExpectedProviderSchema>;

export const PoWorkflowAllocatedProfileSchema = Type.Object(
  {
    ref: StableProfileRef,
    profile: IdentityText,
    contentDigest: IdentityDigest,
    policyDigest: IdentityDigest,
    provider: PoWorkflowExpectedProviderSchema,
  },
  { additionalProperties: false },
);
export type PoWorkflowAllocatedProfile = Static<typeof PoWorkflowAllocatedProfileSchema>;

/** Persisted before effects. Profiles contain exact admitted evidence, never secrets or an implicit team selection. */
export const PoWorkflowAllocationSchema = Type.Object(
  {
    version: Type.Literal(1),
    requirements: PoWorkflowIdentityRequirementsSchema,
    scope: PoWorkflowProductScopeSchema,
    assignments: PoWorkflowAssignmentsSchema,
    profiles: Type.Array(PoWorkflowAllocatedProfileSchema),
  },
  { additionalProperties: false },
);
export type PoWorkflowAllocation = Static<typeof PoWorkflowAllocationSchema>;

/** Step bootstrap only. An allocation-owned role-less session explicitly has no profile. */
export const PoWorkflowExpectedIdentitySchema = Type.Union([
  Type.Object({ kind: Type.Literal('none') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('profile'),
      scope: PoWorkflowProductScopeSchema,
      definitionRevision: IdentityText,
      roles: Type.Array(IdentitySlug, { minItems: 1, uniqueItems: true }),
      ...PoWorkflowAllocatedProfileSchema.properties,
    },
    { additionalProperties: false },
  ),
]);
export type PoWorkflowExpectedIdentity = Static<typeof PoWorkflowExpectedIdentitySchema>;
