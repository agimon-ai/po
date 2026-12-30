import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { createObjectiveReceiptIndex, objectiveProfileDigest } from '../objectives/receiptIndex';
import type { AppliedSelection, ObjectiveArtifactLink, ObjectiveReceiptIndex } from '../objectives/type';

export { OBJECTIVE_JOURNAL_TYPE } from '../objectives/receiptIndex';

export const PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE = 'po/spaceArtifactLinksRegistry';

export const MAX_OBJECTIVE_ARTIFACT_ID_LENGTH = 128;
export const MAX_OBJECTIVE_ARTIFACT_SPACE_ID_LENGTH = 128;
export const MAX_OBJECTIVE_ARTIFACT_PATH_LENGTH = 512;

export interface SpaceArtifactLinkQuery {
  readonly authority: IntelligenceAuthorityContext;
  readonly signal: AbortSignal;
  readonly linkKind?: 'task' | 'objective';
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

export interface ExplicitObjectiveSpaceArtifactLink {
  readonly kind: 'objective';
  readonly id: string;
  readonly spaceId: string;
  readonly path: string;
  readonly partition?: { readonly kind: 'personal-in-space'; readonly parentSpaceId: string };
}

export interface SpaceArtifactLinkProducer {
  readonly id: string;
  readonly kind: 'task' | 'objective';
  list(
    query: SpaceArtifactLinkQuery,
  ): Promise<readonly ExplicitObjectiveSpaceArtifactLink[]> | readonly ExplicitObjectiveSpaceArtifactLink[];
}

export interface SpaceArtifactLinkRegistry {
  register(producer: SpaceArtifactLinkProducer): { dispose(): void };
}

/**
 * Local structural contract over `po/spaceArtifactLinksRegistry` so
 * `@agimon-ai/po-intelligence` can register explicit store-owned objective artifact
 * links without adding a cross-package dependency on `@agimon-ai/po-space`.
 */
export const SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT = defineServiceContract<SpaceArtifactLinkRegistry>()(
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  {
    scope: 'session',
    description: 'Register trusted store-owned task or objective explicit artifact link producers for this session.',
  },
);

export interface ObjectiveSpaceArtifactLinkProducerOptions {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly getSession: () => PoHeadlessSession | undefined;
  readonly getApplied: () => AppliedSelection | undefined;
  readonly getVerifiedAuthority: () => IntelligenceAuthorityContext | undefined;
  readonly isActive?: () => boolean;
  /** Shared per-session receipt index; created internally when omitted. */
  readonly receiptIndex?: ObjectiveReceiptIndex;
}

const ALLOWED_LINK_KEYS = new Set(['spaceId', 'path', 'partition']);
const ALLOWED_ROOT_PARTITION_KEYS = new Set(['kind']);
const ALLOWED_PERSONAL_PARTITION_KEYS = new Set(['kind', 'parentSpaceId']);
const WHITESPACE = /\s/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isSafeToken(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !WHITESPACE.test(value) &&
    !hasControlChar(value)
  );
}

function isSafeSpaceId(value: unknown): value is string {
  return (
    isSafeToken(value, MAX_OBJECTIVE_ARTIFACT_SPACE_ID_LENGTH) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value !== '.' &&
    value !== '..'
  );
}

function normalizeRelativeArtifactPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_OBJECTIVE_ARTIFACT_PATH_LENGTH) return undefined;
  if (hasControlChar(raw) || raw.includes('\\')) return undefined;
  if (raw.startsWith('/')) return undefined;
  const segments = raw.split('/');
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return undefined;
    normalized.push(segment);
  }
  return normalized.length > 0 ? normalized.join('/') : undefined;
}

/**
 * Strictly validates a single store-owned objective artifact link record.
 * Rejects extra/forged keys (grants, summary, audience, id, kind), control chars,
 * whitespace in spaceId, unsafe paths, and malformed partitions.
 */
export function parseObjectiveArtifactLink(raw: unknown): ObjectiveArtifactLink | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!hasOnlyKeys(raw, ALLOWED_LINK_KEYS)) return undefined;
  if (!isSafeSpaceId(raw.spaceId)) return undefined;
  const path = normalizeRelativeArtifactPath(raw.path);
  if (!path) return undefined;

  const rawPartition = raw.partition;
  if (rawPartition === undefined) {
    return Object.freeze({ spaceId: raw.spaceId, path });
  }
  if (!isPlainObject(rawPartition)) return undefined;
  if (rawPartition.kind === 'root') {
    return hasOnlyKeys(rawPartition, ALLOWED_ROOT_PARTITION_KEYS)
      ? Object.freeze({ spaceId: raw.spaceId, path })
      : undefined;
  }
  if (rawPartition.kind === 'personal-in-space') {
    if (!hasOnlyKeys(rawPartition, ALLOWED_PERSONAL_PARTITION_KEYS)) return undefined;
    if (!isSafeSpaceId(rawPartition.parentSpaceId)) return undefined;
    return Object.freeze({
      spaceId: raw.spaceId,
      path,
      partition: Object.freeze({
        kind: 'personal-in-space' as const,
        parentSpaceId: rawPartition.parentSpaceId,
      }),
    });
  }
  return undefined;
}

function matchesVerifiedAuthority(
  verified: IntelligenceAuthorityContext | undefined,
  caller: IntelligenceAuthorityContext,
  expectedSessionId: string,
): boolean {
  if (!verified) return false;
  if (verified.sessionId !== expectedSessionId) return false;
  if (verified.sessionId !== caller.sessionId) return false;
  if (verified.sessionGeneration !== caller.sessionGeneration) return false;
  if (verified.partitionKey !== caller.partitionKey) return false;
  if (verified.lane !== caller.lane) return false;
  if (verified.workspaceId !== undefined && verified.workspaceId !== caller.workspaceId) return false;
  if (verified.spaceId !== undefined && verified.spaceId !== caller.spaceId) return false;
  if (verified.parentSpaceId !== undefined && verified.parentSpaceId !== caller.parentSpaceId) return false;
  if (verified.lane === 'organizational') {
    if (!verified.seatId || verified.seatId !== caller.seatId) return false;
  }
  return true;
}

/**
 * Creates a trusted producer that emits only store-owned explicit
 * `receipt.artifactLinks` from the active profile's objective journal entries
 * after verifying session/partition/lane/seat authority.
 * Reads from the shared per-session `ObjectiveReceiptIndex` to avoid repeated journal scans.
 * Never parses `evidenceRef`, `requiredEvidence`, `doneCondition`, or free text.
 */
export function createObjectiveSpaceArtifactLinkProducer(
  options: ObjectiveSpaceArtifactLinkProducerOptions,
): SpaceArtifactLinkProducer {
  const receiptIndex = options.receiptIndex ?? createObjectiveReceiptIndex();

  return Object.freeze({
    // Keep producer id 'po-network-objectives' for cross-package compatibility.
    id: 'po-network-objectives',
    kind: 'objective' as const,
    async list(query: SpaceArtifactLinkQuery): Promise<readonly ExplicitObjectiveSpaceArtifactLink[]> {
      if (options.isActive && !options.isActive()) return [];
      if (!query || query.signal.aborted || !query.authority) return [];
      if (query.linkKind && query.linkKind !== 'objective') return [];

      let verified: IntelligenceAuthorityContext | undefined;
      try {
        verified = options.getVerifiedAuthority();
      } catch {
        return [];
      }
      if (!matchesVerifiedAuthority(verified, query.authority, options.sessionId)) return [];

      const session = options.getSession();
      const conversationId = session?.conversationId;
      const applied = options.getApplied();
      if (!session || !conversationId || !session.entriesNewestFirst) return [];
      if (!applied || applied.signal.aborted || !applied.profileName) return [];

      const maxItems =
        query.maxItems !== undefined && Number.isFinite(query.maxItems)
          ? Math.max(0, Math.floor(query.maxItems))
          : undefined;
      if (maxItems === 0) return [];

      const expectedProfile = objectiveProfileDigest(options.workspaceId, options.sessionId, applied.profileName);
      const activeObjectiveIds = new Set((applied.settings?.objectives ?? []).map((def) => def.id));
      if (activeObjectiveIds.size === 0) return [];

      const isStillCurrent = (): boolean => {
        if (query.signal.aborted) return false;
        if (options.isActive && !options.isActive()) return false;
        const liveApplied = options.getApplied();
        if (!liveApplied || liveApplied.signal.aborted || liveApplied.signal !== applied.signal) return false;
        if (liveApplied.profileName !== applied.profileName) return false;
        return options.getSession()?.conversationId === conversationId;
      };

      const receipts = await receiptIndex.read(session, conversationId, expectedProfile);
      if (!isStillCurrent()) return [];

      const seen = new Set<string>();
      const links: ExplicitObjectiveSpaceArtifactLink[] = [];

      for (const receipt of receipts) {
        if (!isStillCurrent()) return [];
        const objectiveId = receipt.objectiveId;
        if (!isSafeToken(objectiveId, MAX_OBJECTIVE_ARTIFACT_ID_LENGTH)) continue;
        if (!activeObjectiveIds.has(objectiveId)) continue;
        if (query.linkId && objectiveId !== query.linkId) continue;

        const stored = receipt.artifactLinks;
        if (!Array.isArray(stored) || stored.length === 0) continue;

        for (const raw of stored) {
          const parsed = parseObjectiveArtifactLink(raw);
          if (!parsed) continue;
          if (query.spaceId && parsed.spaceId !== query.spaceId) continue;

          const partitionKey =
            parsed.partition?.kind === 'personal-in-space'
              ? `personal-in-space:${parsed.partition.parentSpaceId}`
              : 'root';
          const dedupKey = `${objectiveId}\0${parsed.spaceId}\0${parsed.path}\0${partitionKey}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);

          links.push(
            Object.freeze({
              kind: 'objective' as const,
              id: objectiveId,
              spaceId: parsed.spaceId,
              path: parsed.path,
              ...(parsed.partition?.kind === 'personal-in-space' ? { partition: parsed.partition } : {}),
            }),
          );
          if (maxItems !== undefined && links.length >= maxItems) {
            return Object.freeze(links);
          }
        }
      }

      if (!isStillCurrent()) return [];
      return Object.freeze(links);
    },
  });
}

export function mountObjectiveSpaceArtifactLinks(
  scope: { follow<T>(contract: unknown, fn: (service: T) => (() => void) | void): () => void },
  options: ObjectiveSpaceArtifactLinkProducerOptions,
): () => void {
  const producer = createObjectiveSpaceArtifactLinkProducer(options);
  return scope.follow<SpaceArtifactLinkRegistry>(SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT, (registry) => {
    const registration = registry.register(producer);
    return () => registration.dispose();
  });
}
