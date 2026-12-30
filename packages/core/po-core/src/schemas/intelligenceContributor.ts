import { Check, Errors } from 'typebox/value';

import {
  INTELLIGENCE_CONTRIBUTION_KINDS,
  IntelligenceContributionSchema,
  IntelligenceDeltaBatchSchema,
  IntelligenceInspectionLimitsSchema,
  IntelligenceReferenceSchema,
  PO_INTELLIGENCE_AUTHORITY_SERVICE,
  PO_INTELLIGENCE_ENGINE_SERVICE,
  PO_INTELLIGENCE_SERVICE,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceContributionKind,
  type IntelligenceDegradedContributor,
  type IntelligenceDeltaBatch,
  type IntelligenceDirection,
  type IntelligenceGuidance,
  type IntelligenceInspectionHandle,
  type IntelligenceInspectionLimits,
  type IntelligenceLane,
  type IntelligenceOpportunity,
  type IntelligencePacketState,
  type IntelligenceReference,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type PO_INTELLIGENCE_SCHEMA_VERSION,
  type ProvenancedIntelligenceItem,
  type PublicContributorDescriptor,
} from './intelligence';
import {
  checkPlainObjectKeys,
  findDeclarativeMetadataError,
  isNonEmptyString,
  isPlainRecord,
} from './intelligenceMetadata';
import { findTimestampOrderingError } from './intelligenceTimestamps';
import { defineServiceContract } from './serverScope';

export interface IntelligenceCollectContext {
  readonly authority: IntelligenceAuthorityContext;
  readonly cursor?: string;
  readonly now: string;
  readonly signal: AbortSignal;
}

export interface IntelligenceInspectionDeclaration {
  readonly namespace: string;
  readonly operation: string;
  readonly argumentSchema: Record<string, unknown>;
  readonly resultSchema: Record<string, unknown>;
  readonly limits: IntelligenceInspectionLimits;
  readonly appliesTo: readonly IntelligenceReference[];
}

export interface IntelligenceContributorDefinition<
  TFamilies extends readonly IntelligenceContributionKind[] = readonly IntelligenceContributionKind[],
> {
  readonly id: string;
  readonly label: string;
  readonly version: string;
  readonly description: string;
  readonly families: TFamilies;
  readonly requiredFor?: readonly string[];
  readonly supportsDelta?: boolean;
  readonly maxSignalCount?: number;
  readonly inspections?: readonly IntelligenceInspectionDeclaration[];
  collect(context: IntelligenceCollectContext): Promise<IntelligenceDeltaBatch> | IntelligenceDeltaBatch;
}

export interface IntelligenceRegistration {
  readonly id: string;
  readonly generation: string;
  /** Removes this registration. Repeated disposal is a no-op and never deletes a replacement. */
  dispose(): void;
}

export interface IntelligenceCollectRequest {
  readonly authority: IntelligenceAuthorityContext;
  readonly reason: string;
  readonly requestedAt: string;
  readonly deadlineMs?: number;
  readonly maxContributors?: number;
  readonly requiredContributors?: readonly string[];
  /** Contributors disabled by host policy; excluded before selection and never invoked. */
  readonly excludedContributors?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface SteeringPacket {
  readonly version: typeof PO_INTELLIGENCE_SCHEMA_VERSION;
  readonly packetId: string;
  readonly sessionGeneration: string;
  readonly authorityFingerprint: string;
  readonly partitionKey: string;
  readonly lane: IntelligenceLane;
  readonly state: IntelligencePacketState;
  readonly collectedAt: string;
  readonly validUntil: string;
  readonly directions: readonly ProvenancedIntelligenceItem<IntelligenceDirection>[];
  readonly signals: readonly ProvenancedIntelligenceItem<IntelligenceSignal>[];
  readonly guidance: readonly ProvenancedIntelligenceItem<IntelligenceGuidance>[];
  readonly opportunities: readonly ProvenancedIntelligenceItem<IntelligenceOpportunity>[];
  readonly suppressions: readonly ProvenancedIntelligenceItem<IntelligenceSuppression>[];
  readonly inspections: readonly IntelligenceInspectionHandle[];
  readonly degradedContributors: readonly IntelligenceDegradedContributor[];
}

export interface IntelligenceInvalidReference {
  readonly ref: string;
  readonly reason: 'missing' | 'stale' | 'revoked' | 'authority-changed' | 'expired';
}

export interface IntelligenceRevalidationResult {
  readonly valid: boolean;
  readonly validRefs: readonly string[];
  readonly invalidRefs: readonly IntelligenceInvalidReference[];
  readonly checkedAt: string;
}

export interface IntelligenceInspectionResult {
  readonly ok: boolean;
  readonly handleId: string;
  readonly data?: unknown;
  readonly truncated?: boolean;
  readonly error?: string;
  readonly checkedAt: string;
}

/** Public session-scoped surface for registering and describing intelligence contributors. */
export interface PoIntelligenceService {
  readonly generation: string;
  register(contributor: IntelligenceContributorDefinition): IntelligenceRegistration;
  describe(): readonly PublicContributorDescriptor[];
}

/** Host-bound session-scoped capability for collecting, revalidating, and inspecting intelligence. */
export interface PoIntelligenceEngineService {
  collectPacket(request: IntelligenceCollectRequest): Promise<SteeringPacket>;
  revalidate(
    refs: readonly string[],
    authority: IntelligenceAuthorityContext,
    signal?: AbortSignal,
  ): Promise<IntelligenceRevalidationResult>;
  inspectEvidence(
    handle: IntelligenceInspectionHandle,
    authority: IntelligenceAuthorityContext,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<IntelligenceInspectionResult>;
  /**
   * Immediately clears cached packets, bound revalidators, inspection handles,
   * delta cursors, and snapshots. When contributorIds is omitted, clears all
   * session caches; otherwise clears only caches for the listed contributors.
   */
  invalidateCaches?(contributorIds?: readonly string[]): void;
}

/** Public registration contract plugins inject to contribute intelligence. */
export const PO_INTELLIGENCE_CONTRACT = defineServiceContract<PoIntelligenceService>()(PO_INTELLIGENCE_SERVICE, {
  scope: 'session',
  description: 'Register and describe plugin-contributed proactive intelligence.',
});

/** Host-bound engine contract kept separate from the public registration surface. */
export const PO_INTELLIGENCE_ENGINE_CONTRACT = defineServiceContract<PoIntelligenceEngineService>()(
  PO_INTELLIGENCE_ENGINE_SERVICE,
  {
    scope: 'session',
    description: 'Collect bounded steering packets, revalidate evidence references, and inspect admitted evidence.',
  },
);

/** Host-bound session-scoped capability returning the verified authority context for this session. */
export interface PoIntelligenceAuthorityService {
  /** Resolves the current immutable, host-verified authority context for this session. Fails closed when unavailable or revoked. */
  resolve(): IntelligenceAuthorityContext;
}

/** Optional neutral contract the host binds per session so callers never supply credentials or spoof authority. */
export const PO_INTELLIGENCE_AUTHORITY_CONTRACT = defineServiceContract<PoIntelligenceAuthorityService>()(
  PO_INTELLIGENCE_AUTHORITY_SERVICE,
  {
    scope: 'session',
    description:
      'Resolve host-verified session-bound intelligence authority context without caller-provided credentials.',
  },
);

const CONTRIBUTION_KIND_SET: ReadonlySet<string> = new Set(INTELLIGENCE_CONTRIBUTION_KINDS);
const CONTRIBUTOR_DEFINITION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'version',
  'description',
  'families',
  'requiredFor',
  'supportsDelta',
  'maxSignalCount',
  'inspections',
  'collect',
]);
const INSPECTION_DECLARATION_KEYS: ReadonlySet<string> = new Set([
  'namespace',
  'operation',
  'argumentSchema',
  'resultSchema',
  'limits',
  'appliesTo',
]);

function validateInspectionPayloadSchemas(item: IntelligenceContribution, rootPath: string): string | undefined {
  if (item.kind !== 'inspection') return undefined;
  return (
    findDeclarativeMetadataError(item.argumentSchema, `${rootPath}.argumentSchema`) ??
    findDeclarativeMetadataError(item.resultSchema, `${rootPath}.resultSchema`)
  );
}

function formatSchemaErrors(value: unknown, errors: Iterable<{ instancePath: string; message: string }>): string[] {
  const list: string[] = [];
  for (const error of errors) {
    list.push(`${error.instancePath || '/'}: ${error.message}`);
  }
  if (list.length === 0 && value === undefined) list.push('/: value is undefined');
  return list;
}

/** Validates a single versioned intelligence contribution envelope and payload. */
export function validateIntelligenceContribution(
  value: unknown,
):
  | { readonly ok: true; readonly value: IntelligenceContribution }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const metadataError = findDeclarativeMetadataError(value, '/', { rejectUndefinedValues: false });
  if (metadataError) return { ok: false, errors: [metadataError] };
  if (!Check(IntelligenceContributionSchema, value)) {
    return { ok: false, errors: formatSchemaErrors(value, Errors(IntelligenceContributionSchema, value)) };
  }
  const timestampError = findTimestampOrderingError(value, '/');
  if (timestampError) return { ok: false, errors: [timestampError] };
  const inspectionError = validateInspectionPayloadSchemas(value, '/');
  if (inspectionError) return { ok: false, errors: [inspectionError] };
  return { ok: true, value };
}

/** Validates a contributor delta batch before cursor advancement or ingestion. */
export function validateIntelligenceDeltaBatch(
  value: unknown,
):
  | { readonly ok: true; readonly value: IntelligenceDeltaBatch }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const metadataError = findDeclarativeMetadataError(value, '/', { rejectUndefinedValues: false });
  if (metadataError) return { ok: false, errors: [metadataError] };
  if (!Check(IntelligenceDeltaBatchSchema, value)) {
    return { ok: false, errors: formatSchemaErrors(value, Errors(IntelligenceDeltaBatchSchema, value)) };
  }
  for (let i = 0; i < value.items.length; i++) {
    const itemPath = `/items[${i}]`;
    const timestampError = findTimestampOrderingError(value.items[i], itemPath);
    if (timestampError) return { ok: false, errors: [timestampError] };
    const inspectionError = validateInspectionPayloadSchemas(value.items[i], itemPath);
    if (inspectionError) return { ok: false, errors: [inspectionError] };
  }
  return { ok: true, value };
}

function validateInspectionDeclaration(inspection: unknown, index: number): void {
  const label = `Intelligence contributor "inspections[${index}]"`;
  const keyError = checkPlainObjectKeys(inspection, INSPECTION_DECLARATION_KEYS, label);
  if (keyError) throw new Error(keyError);
  const record = inspection as Record<string, unknown>;
  if (!isNonEmptyString(record.namespace) || !isNonEmptyString(record.operation)) {
    throw new Error(`${label} must declare non-empty "namespace" and "operation".`);
  }
  if (!isPlainRecord(record.argumentSchema) || !isPlainRecord(record.resultSchema)) {
    throw new Error(`${label} must provide object "argumentSchema" and "resultSchema".`);
  }
  const argError = findDeclarativeMetadataError(record.argumentSchema, `${label}.argumentSchema`);
  if (argError) throw new Error(argError);
  const resError = findDeclarativeMetadataError(record.resultSchema, `${label}.resultSchema`);
  if (resError) throw new Error(resError);
  if (
    checkPlainObjectKeys(record.limits, undefined, `${label}.limits`) ||
    !Check(IntelligenceInspectionLimitsSchema, record.limits)
  ) {
    throw new Error(`${label}.limits is invalid.`);
  }
  if (!Array.isArray(record.appliesTo)) {
    throw new Error(`${label}.appliesTo must contain valid references.`);
  }
  for (let j = 0; j < record.appliesTo.length; j++) {
    const ref = record.appliesTo[j];
    if (checkPlainObjectKeys(ref, undefined, `${label}.appliesTo[${j}]`) || !Check(IntelligenceReferenceSchema, ref)) {
      throw new Error(`${label}.appliesTo must contain valid references.`);
    }
  }
}

/**
 * Zero-dependency helper to define and eagerly validate a plugin intelligence contributor.
 * Preserves narrow literal types for first-party and third-party authors.
 */
export function defineIntelligenceContributor<const TFamilies extends readonly IntelligenceContributionKind[]>(
  definition: IntelligenceContributorDefinition<TFamilies>,
): IntelligenceContributorDefinition<TFamilies> {
  const keyError = checkPlainObjectKeys(definition, CONTRIBUTOR_DEFINITION_KEYS, 'Intelligence contributor definition');
  if (keyError) throw new Error(keyError);
  for (const field of ['id', 'label', 'version', 'description'] as const) {
    if (!isNonEmptyString(definition[field])) {
      throw new Error(`Intelligence contributor "${field}" must be a non-empty string.`);
    }
  }
  if (!Array.isArray(definition.families) || definition.families.length === 0) {
    throw new Error('Intelligence contributor "families" must be a non-empty array.');
  }
  const seenFamilies = new Set<string>();
  for (const family of definition.families) {
    if (typeof family !== 'string' || !CONTRIBUTION_KIND_SET.has(family)) {
      throw new Error(`Intelligence contributor "families" contains unknown kind "${String(family)}".`);
    }
    if (seenFamilies.has(family)) {
      throw new Error(`Intelligence contributor "families" contains duplicate kind "${family}".`);
    }
    seenFamilies.add(family);
  }
  if (
    definition.requiredFor !== undefined &&
    (!Array.isArray(definition.requiredFor) || definition.requiredFor.some((entry) => !isNonEmptyString(entry)))
  ) {
    throw new Error('Intelligence contributor "requiredFor" must contain only non-empty strings.');
  }
  if (definition.supportsDelta !== undefined && typeof definition.supportsDelta !== 'boolean') {
    throw new Error('Intelligence contributor "supportsDelta" must be a boolean.');
  }
  if (
    definition.maxSignalCount !== undefined &&
    (typeof definition.maxSignalCount !== 'number' ||
      !Number.isInteger(definition.maxSignalCount) ||
      definition.maxSignalCount < 1)
  ) {
    throw new Error('Intelligence contributor "maxSignalCount" must be a positive integer.');
  }
  if (definition.inspections !== undefined) {
    if (!Array.isArray(definition.inspections)) {
      throw new Error('Intelligence contributor "inspections" must be an array.');
    }
    for (let i = 0; i < definition.inspections.length; i++) {
      validateInspectionDeclaration(definition.inspections[i], i);
    }
  }
  if (typeof definition.collect !== 'function') {
    throw new Error('Intelligence contributor "collect" must be a function.');
  }
  return definition;
}
