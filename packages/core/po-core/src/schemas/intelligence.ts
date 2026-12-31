import { RecordFromPattern, StringKey, type Static, Type } from 'typebox';

const NonEmptyString = () => Type.String({ minLength: 1, pattern: '\\S' });
const ISO_TIMESTAMP_PATTERN =
  '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:[0-5]\\d(?:\\.\\d+)?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$';
const IsoTimestampString = () => Type.String({ format: 'date-time', pattern: ISO_TIMESTAMP_PATTERN });

/** Current wire/envelope schema version for plugin-contributed intelligence items. */
export const PO_INTELLIGENCE_SCHEMA_VERSION = 1 as const;

/** Public session-scoped registration surface for intelligence contributors. */
export const PO_INTELLIGENCE_SERVICE = 'po/intelligence';

/** Host-bound session-scoped engine capability for collection, revalidation, and inspection. */
export const PO_INTELLIGENCE_ENGINE_SERVICE = 'po/intelligence-engine';

/** Host-bound session-scoped capability resolving verified authority context without caller credentials. */
export const PO_INTELLIGENCE_AUTHORITY_SERVICE = 'po/intelligence-authority';

export const INTELLIGENCE_CONTRIBUTION_KINDS = [
  'direction',
  'signal',
  'guidance',
  'opportunity',
  'suppression',
  'inspection',
] as const;

export const IntelligenceContributionKindSchema = Type.Union([
  Type.Literal('direction'),
  Type.Literal('signal'),
  Type.Literal('guidance'),
  Type.Literal('opportunity'),
  Type.Literal('suppression'),
  Type.Literal('inspection'),
]);
export type IntelligenceContributionKind = Static<typeof IntelligenceContributionKindSchema>;

export const IntelligenceConstituencySchema = Type.Union([
  Type.Literal('personal'),
  Type.Literal('org-seat'),
  Type.Literal('hybrid-personal-supporting-org'),
]);
export type IntelligenceConstituency = Static<typeof IntelligenceConstituencySchema>;

export const IntelligenceLaneSchema = Type.Union([Type.Literal('private'), Type.Literal('organizational')]);
export type IntelligenceLane = Static<typeof IntelligenceLaneSchema>;

export const IntelligenceAudienceScopeSchema = Type.Union([
  Type.Literal('personal'),
  Type.Literal('personal-in-space'),
  Type.Literal('workspace'),
  Type.Literal('org-seat'),
]);
export type IntelligenceAudienceScope = Static<typeof IntelligenceAudienceScopeSchema>;

/** Audience bound attached to every contribution. Providers may narrow, never widen. */
export const IntelligenceAudienceSchema = Type.Object(
  {
    scope: IntelligenceAudienceScopeSchema,
    partitionKey: Type.Optional(NonEmptyString()),
    workspaceId: Type.Optional(NonEmptyString()),
    seatId: Type.Optional(NonEmptyString()),
  },
  { additionalProperties: false },
);
export type IntelligenceAudience = Static<typeof IntelligenceAudienceSchema>;

export const IntelligenceIntentSchema = Type.Union([
  Type.Literal('prepare'),
  Type.Literal('act'),
  Type.Literal('coordinate'),
]);
export type IntelligenceIntent = Static<typeof IntelligenceIntentSchema>;

export const IntelligencePrioritySchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('normal'),
  Type.Literal('high'),
  Type.Literal('critical'),
]);
export type IntelligencePriority = Static<typeof IntelligencePrioritySchema>;

export const IntelligenceCostHintSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
]);
export type IntelligenceCostHint = Static<typeof IntelligenceCostHintSchema>;

export const IntelligenceSuppressionReasonSchema = Type.Union([
  Type.Literal('already-completed'),
  Type.Literal('already-in-progress'),
  Type.Literal('waiting-on-dependency'),
  Type.Literal('not-yet-due'),
  Type.Literal('recently-addressed'),
  Type.Literal('dismissed'),
  Type.Literal('snoozed'),
  Type.Literal('not-actionable'),
]);
export type IntelligenceSuppressionReason = Static<typeof IntelligenceSuppressionReasonSchema>;

export const IntelligenceDegradedReasonSchema = Type.Union([
  Type.Literal('timeout'),
  Type.Literal('unavailable'),
  Type.Literal('invalid'),
  Type.Literal('revoked'),
  Type.Literal('stale'),
  Type.Literal('over-budget'),
]);
export type IntelligenceDegradedReason = Static<typeof IntelligenceDegradedReasonSchema>;

export const IntelligencePacketStateSchema = Type.Union([
  Type.Literal('healthy-silence'),
  Type.Literal('intentional-silence'),
  Type.Literal('deferred-required-degraded'),
  Type.Literal('actionable'),
]);
export type IntelligencePacketState = Static<typeof IntelligencePacketStateSchema>;

export const IntelligenceTimeWindowSchema = Type.Object(
  {
    startAt: IsoTimestampString(),
    endAt: IsoTimestampString(),
    label: Type.Optional(NonEmptyString()),
  },
  { additionalProperties: false },
);
export type IntelligenceTimeWindow = Static<typeof IntelligenceTimeWindowSchema>;

export const IntelligenceReferenceSchema = Type.Object(
  {
    namespace: NonEmptyString(),
    resourceType: NonEmptyString(),
    resourceId: NonEmptyString(),
    revision: NonEmptyString(),
    windowId: Type.Optional(NonEmptyString()),
  },
  { additionalProperties: false },
);
export type IntelligenceReference = Static<typeof IntelligenceReferenceSchema>;

export const TypedCorrelationKeySchema = Type.Object(
  {
    namespace: NonEmptyString(),
    kind: NonEmptyString(),
    value: NonEmptyString(),
  },
  { additionalProperties: false },
);
export type TypedCorrelationKey = Static<typeof TypedCorrelationKeySchema>;

/** Immutable host-verified authority context passed to collection and revalidation. */
export const IntelligenceAuthorityContextSchema = Type.Object(
  {
    principalIssuer: NonEmptyString(),
    principalSubject: NonEmptyString(),
    identityKind: Type.Union([Type.Literal('local-owner'), Type.Literal('hosted')]),
    constituency: IntelligenceConstituencySchema,
    lane: IntelligenceLaneSchema,
    partitionKey: NonEmptyString(),
    spaceId: Type.Optional(NonEmptyString()),
    parentSpaceId: Type.Optional(NonEmptyString()),
    workspaceId: Type.Optional(NonEmptyString()),
    sessionId: NonEmptyString(),
    sessionGeneration: NonEmptyString(),
    trustedAssistant: Type.Boolean(),
    seatId: Type.Optional(NonEmptyString()),
    grants: Type.Array(NonEmptyString()),
    permittedDestinations: Type.Array(NonEmptyString()),
    authorityFingerprint: NonEmptyString(),
  },
  { additionalProperties: false },
);
export type IntelligenceAuthorityContext = Static<typeof IntelligenceAuthorityContextSchema>;

/**
 * Broker-attached provenance stamped by the intelligence engine after collection.
 * Contributors cannot supply or override these fields.
 */
export const VerifiedIntelligenceProvenanceSchema = Type.Object(
  {
    contributorId: NonEmptyString(),
    registrationGeneration: NonEmptyString(),
    sessionGeneration: NonEmptyString(),
    authorityFingerprint: NonEmptyString(),
    partitionKey: NonEmptyString(),
    permittedDestinations: Type.Array(NonEmptyString()),
    collectedAt: IsoTimestampString(),
    validUntil: IsoTimestampString(),
  },
  { additionalProperties: false },
);
export type VerifiedIntelligenceProvenance = Static<typeof VerifiedIntelligenceProvenanceSchema>;

const IntelligenceEnvelopeProperties = {
  version: Type.Literal(PO_INTELLIGENCE_SCHEMA_VERSION),
  id: NonEmptyString(),
  revision: NonEmptyString(),
  observedAt: IsoTimestampString(),
  expiresAt: IsoTimestampString(),
  audience: IntelligenceAudienceSchema,
  references: Type.Array(IntelligenceReferenceSchema),
  correlationKeys: Type.Optional(Type.Array(TypedCorrelationKeySchema)),
};

export const IntelligenceMeasurementSchema = Type.Object(
  {
    value: Type.Number(),
    unit: Type.Optional(NonEmptyString()),
    target: Type.Optional(Type.Number()),
    completed: Type.Optional(Type.Number()),
    required: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);
export type IntelligenceMeasurement = Static<typeof IntelligenceMeasurementSchema>;

export const IntelligenceInspectionLimitsSchema = Type.Object(
  {
    maxCalls: Type.Optional(Type.Integer({ minimum: 1 })),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);
export type IntelligenceInspectionLimits = Static<typeof IntelligenceInspectionLimitsSchema>;

/** 1. Standing direction describing an authorized objective or responsibility. */
export const IntelligenceDirectionSchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('direction'),
    constituency: IntelligenceConstituencySchema,
    objectiveRef: IntelligenceReferenceSchema,
    desiredOutcome: NonEmptyString(),
    priority: IntelligencePrioritySchema,
    window: Type.Optional(IntelligenceTimeWindowSchema),
  },
  { additionalProperties: false },
);
export type IntelligenceDirection = Static<typeof IntelligenceDirectionSchema>;

/** 2. Typed observation of domain state or change. */
export const IntelligenceSignalSchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('signal'),
    signalType: NonEmptyString(),
    state: NonEmptyString(),
    summary: NonEmptyString(),
    measurement: Type.Optional(IntelligenceMeasurementSchema),
    window: Type.Optional(IntelligenceTimeWindowSchema),
  },
  { additionalProperties: false },
);
export type IntelligenceSignal = Static<typeof IntelligenceSignalSchema>;

/** 3. Strictly advisory domain guidance; treated as untrusted data by evaluators. */
export const IntelligenceGuidanceSchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('guidance'),
    appliesTo: Type.Array(IntelligenceReferenceSchema),
    guidanceType: NonEmptyString(),
    text: NonEmptyString(),
  },
  { additionalProperties: false },
);
export type IntelligenceGuidance = Static<typeof IntelligenceGuidanceSchema>;

/** 4. Candidate proactive action, preparation, or coordination opportunity. */
export const IntelligenceOpportunitySchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('opportunity'),
    intent: IntelligenceIntentSchema,
    summary: NonEmptyString(),
    evidenceRefs: Type.Array(NonEmptyString()),
    expectedBenefit: NonEmptyString(),
    deadline: Type.Optional(IsoTimestampString()),
    costHint: Type.Optional(IntelligenceCostHintSchema),
  },
  { additionalProperties: false },
);
export type IntelligenceOpportunity = Static<typeof IntelligenceOpportunitySchema>;

/**
 * 5. Domain-scoped suppression hint.
 * Only owning authority can assert authoritative exclusion; contributors cannot
 * globally silence unrelated domains or mandatory approvals/reminders.
 */
export const IntelligenceSuppressionSchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('suppression'),
    targetRefs: Type.Array(IntelligenceReferenceSchema, { minItems: 1 }),
    reason: IntelligenceSuppressionReasonSchema,
    until: IsoTimestampString(),
    invalidatedBy: Type.Optional(Type.Array(IntelligenceReferenceSchema)),
  },
  { additionalProperties: false },
);
export type IntelligenceSuppression = Static<typeof IntelligenceSuppressionSchema>;

/**
 * 6. Declarative metadata referencing an existing reviewed read-only operation.
 * Never carries an executable callback handed to the model.
 */
export const IntelligenceInspectionSchema = Type.Object(
  {
    ...IntelligenceEnvelopeProperties,
    kind: Type.Literal('inspection'),
    namespace: NonEmptyString(),
    operation: NonEmptyString(),
    argumentSchema: RecordFromPattern(StringKey, Type.Unknown()),
    resultSchema: RecordFromPattern(StringKey, Type.Unknown()),
    limits: IntelligenceInspectionLimitsSchema,
    appliesTo: Type.Array(IntelligenceReferenceSchema),
  },
  { additionalProperties: false },
);
export type IntelligenceInspection = Static<typeof IntelligenceInspectionSchema>;

export const IntelligenceContributionSchema = Type.Union([
  IntelligenceDirectionSchema,
  IntelligenceSignalSchema,
  IntelligenceGuidanceSchema,
  IntelligenceOpportunitySchema,
  IntelligenceSuppressionSchema,
  IntelligenceInspectionSchema,
]);
export type IntelligenceContribution = Static<typeof IntelligenceContributionSchema>;

export type ProvenancedIntelligenceItem<T extends IntelligenceContribution = IntelligenceContribution> = T & {
  readonly provenance: VerifiedIntelligenceProvenance;
};

export const IntelligenceDeltaBatchSchema = Type.Object(
  {
    items: Type.Array(IntelligenceContributionSchema),
    removedIds: Type.Optional(Type.Array(NonEmptyString())),
    nextCursor: Type.Optional(NonEmptyString()),
    isDelta: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type IntelligenceDeltaBatch = Static<typeof IntelligenceDeltaBatchSchema>;

export const IntelligenceDegradedContributorSchema = Type.Object(
  {
    source: NonEmptyString(),
    reason: IntelligenceDegradedReasonSchema,
    requiredFor: Type.Optional(Type.Array(NonEmptyString())),
    message: Type.Optional(NonEmptyString()),
  },
  { additionalProperties: false },
);
export type IntelligenceDegradedContributor = Static<typeof IntelligenceDegradedContributorSchema>;

export const DeclaredInspectionSummarySchema = Type.Object(
  {
    namespace: NonEmptyString(),
    operation: NonEmptyString(),
  },
  { additionalProperties: false },
);
export type DeclaredInspectionSummary = Static<typeof DeclaredInspectionSummarySchema>;

export const PublicContributorDescriptorSchema = Type.Object(
  {
    id: NonEmptyString(),
    label: NonEmptyString(),
    version: NonEmptyString(),
    description: NonEmptyString(),
    families: Type.Array(IntelligenceContributionKindSchema, { minItems: 1 }),
    requiredFor: Type.Optional(Type.Array(NonEmptyString())),
    supportsDelta: Type.Optional(Type.Boolean()),
    maxSignalCount: Type.Optional(Type.Integer({ minimum: 1 })),
    declaredInspections: Type.Optional(Type.Array(DeclaredInspectionSummarySchema)),
  },
  { additionalProperties: false },
);
export type PublicContributorDescriptor = Static<typeof PublicContributorDescriptorSchema>;

export const IntelligenceInspectionHandleSchema = Type.Object(
  {
    handleId: NonEmptyString(),
    contributorId: NonEmptyString(),
    namespace: NonEmptyString(),
    operation: NonEmptyString(),
    authorityFingerprint: NonEmptyString(),
    partitionKey: NonEmptyString(),
    expiresAt: IsoTimestampString(),
    limits: IntelligenceInspectionLimitsSchema,
  },
  { additionalProperties: false },
);
export type IntelligenceInspectionHandle = Static<typeof IntelligenceInspectionHandleSchema>;
