/**
 * Proactive intelligence contributor for `@agimon-ai/po-git`.
 *
 * Emits bounded, read-only status signals, clean-running suppressions, and a
 * declarative `worktrees.inspect` reference over explicitly associated worktrees
 * only. Never emits raw diffs, absolute filesystem paths, arbitrary repo scans,
 * commands, mutations, or cross-session records.
 */

import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_CONTRACT,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceInspection,
  type IntelligenceInspectionLimits,
  type IntelligenceReference,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { WorktreeInspectionEntry, WorktreeInspectionResult } from '../worktreeInspection';

export const GIT_INTELLIGENCE_CONTRIBUTOR_ID = 'po-git';
export const GIT_INTELLIGENCE_NAMESPACE = 'worktrees';
export const GIT_INTELLIGENCE_INSPECTION_OPERATION = 'inspect';
export const GIT_MAX_SIGNALS = 8;
export const GIT_MAX_PAYLOAD_BYTES = 8192;
export const GIT_SIGNAL_TTL_MS = 5 * 60 * 1000;
export const GIT_SUPPRESSION_TTL_MS = 10 * 60 * 1000;

export const GIT_INTELLIGENCE_FAMILIES = ['signal', 'suppression', 'inspection'] as const;

export const WORKTREE_INSPECT_ARGUMENT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
  },
};

export const WORKTREE_INSPECT_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['available', 'worktrees'],
  properties: {
    available: { type: 'boolean' },
    reason: { type: 'string', enum: ['unavailable'] },
    truncated: { type: 'boolean' },
    worktrees: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'branch', 'baseRef', 'status', 'relationship', 'hasChanges', 'dirtyCount', 'dirtyFiles'],
        properties: {
          id: { type: 'string' },
          branch: { type: 'string' },
          baseRef: { type: 'string' },
          status: { type: 'string', enum: ['spawning', 'running', 'closing', 'orphaned'] },
          setupStage: { type: 'string', enum: ['none', 'started', 'failed', 'unconfirmed'] },
          relationship: { type: 'string', enum: ['parent', 'child'] },
          hasChanges: { type: 'boolean' },
          dirtyCount: { type: 'integer', minimum: 0 },
          dirtyFiles: { type: 'array', items: { type: 'string' } },
          dirtyFilesTruncated: { type: 'boolean' },
        },
      },
    },
  },
};

export const WORKTREE_INSPECT_LIMITS: IntelligenceInspectionLimits = {
  maxCalls: 2,
  maxBytes: GIT_MAX_PAYLOAD_BYTES,
  timeoutMs: 5000,
};

export interface GitIntelligenceContributorOptions {
  readonly sessionId: string;
  readonly inspect: (signal: AbortSignal) => Promise<WorktreeInspectionResult>;
  readonly isActive?: () => boolean;
  readonly maxItems?: number;
}

const textEncoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Intelligence collection aborted.');
  }
}

function deriveAudience(authority: IntelligenceAuthorityContext): IntelligenceAudience | undefined {
  if (authority.constituency === 'org-seat') {
    if (!authority.seatId) return undefined;
    return {
      scope: 'org-seat',
      partitionKey: authority.partitionKey,
      seatId: authority.seatId,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }
  if (authority.spaceId) {
    return {
      scope: 'personal-in-space',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }
  if (authority.workspaceId && authority.lane === 'organizational') {
    return {
      scope: 'workspace',
      partitionKey: authority.partitionKey,
      workspaceId: authority.workspaceId,
    };
  }
  return {
    scope: 'personal',
    partitionKey: authority.partitionKey,
  };
}

function worktreeRevision(entry: WorktreeInspectionEntry): string {
  const sample = entry.dirtyFiles.slice(0, 5).join(',');
  return `${entry.status}:${entry.setupStage ?? 'none'}:${entry.dirtyCount}:${sample}`;
}

function worktreeReference(entry: WorktreeInspectionEntry, revision: string): IntelligenceReference {
  return {
    namespace: GIT_INTELLIGENCE_CONTRIBUTOR_ID,
    resourceType: 'worktree',
    resourceId: entry.id,
    revision,
  };
}

function worktreeCorrelationKeys(entry: WorktreeInspectionEntry): readonly TypedCorrelationKey[] {
  return [
    { namespace: GIT_INTELLIGENCE_CONTRIBUTOR_ID, kind: 'worktree-id', value: entry.id },
    { namespace: GIT_INTELLIGENCE_CONTRIBUTOR_ID, kind: 'branch', value: entry.branch },
  ];
}

function parseNowIso(raw: string): { nowIso: string; nowMs: number } {
  const parsed = Date.parse(raw);
  const nowMs = Number.isFinite(parsed) ? parsed : Date.now();
  return { nowIso: new Date(nowMs).toISOString(), nowMs };
}

function buildEmptyBatch(
  previousIds: Set<string>,
  cursor: string | undefined,
  nextCursor: string,
): IntelligenceDeltaBatch {
  const removedIds = cursor && previousIds.size > 0 ? [...previousIds].sort() : undefined;
  previousIds.clear();
  return {
    items: [],
    ...(cursor ? { isDelta: true, removedIds: removedIds ?? [] } : {}),
    nextCursor,
  };
}

function buildSignalForWorktree(
  entry: WorktreeInspectionEntry,
  audience: IntelligenceAudience,
  nowIso: string,
  expiresAt: string,
): IntelligenceSignal | undefined {
  const revision = worktreeRevision(entry);
  const ref = worktreeReference(entry, revision);
  const correlationKeys = [...worktreeCorrelationKeys(entry)];

  if (entry.hasChanges) {
    const fileLabel = entry.dirtyCount === 1 ? '1 changed file' : `${entry.dirtyCount} changed files`;
    return {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'signal',
      id: `worktree:${entry.id}:changes-ready`,
      revision,
      observedAt: nowIso,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      signalType: 'worktree.changes-ready',
      state: 'changes-ready',
      summary: `Associated worktree ${entry.id} (${entry.branch}) has ${fileLabel} ready for review.`,
      measurement: {
        value: entry.dirtyCount,
        unit: 'files',
      },
    };
  }

  if (entry.status === 'orphaned') {
    return {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'signal',
      id: `worktree:${entry.id}:orphaned`,
      revision,
      observedAt: nowIso,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      signalType: 'worktree.orphaned',
      state: 'orphaned',
      summary: `Associated worktree ${entry.id} (${entry.branch}) is orphaned and may need inspection.`,
    };
  }

  if (entry.setupStage === 'failed' || entry.setupStage === 'unconfirmed') {
    return {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'signal',
      id: `worktree:${entry.id}:setup-attention`,
      revision,
      observedAt: nowIso,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      signalType: 'worktree.setup-attention',
      state: entry.setupStage,
      summary: `Associated worktree ${entry.id} (${entry.branch}) setup is ${entry.setupStage}.`,
    };
  }

  return undefined;
}

function buildSuppressionForWorktree(
  entry: WorktreeInspectionEntry,
  audience: IntelligenceAudience,
  nowIso: string,
  expiresAt: string,
): IntelligenceSuppression | undefined {
  if (entry.hasChanges) return undefined;
  if (entry.status !== 'running' && entry.status !== 'spawning') return undefined;
  if (entry.setupStage === 'failed' || entry.setupStage === 'unconfirmed') return undefined;

  const revision = worktreeRevision(entry);
  const ref = worktreeReference(entry, revision);
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'suppression',
    id: `worktree:${entry.id}:clean-active`,
    revision,
    observedAt: nowIso,
    expiresAt,
    audience,
    references: [ref],
    correlationKeys: [...worktreeCorrelationKeys(entry)],
    targetRefs: [ref],
    reason: entry.status === 'spawning' ? 'already-in-progress' : 'not-actionable',
    until: expiresAt,
  };
}

function enforceBudget(items: readonly IntelligenceContribution[], maxSignals: number): IntelligenceContribution[] {
  const accepted: IntelligenceContribution[] = [];
  let signalCount = 0;
  let bytes = 2; // "[]"

  for (const item of items) {
    if (item.kind === 'signal' && signalCount >= maxSignals) continue;
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + (accepted.length > 0 ? 1 : 0);
    if (bytes + itemBytes > GIT_MAX_PAYLOAD_BYTES) continue;
    accepted.push(item);
    bytes += itemBytes;
    if (item.kind === 'signal') signalCount += 1;
  }

  return accepted;
}

/**
 * Create the `@agimon-ai/po-git` Wave 2 intelligence contributor.
 */
export function createGitIntelligenceContributor(
  options: GitIntelligenceContributorOptions,
): IntelligenceContributorDefinition<typeof GIT_INTELLIGENCE_FAMILIES> {
  const maxSignals = Math.max(1, Math.min(options.maxItems ?? GIT_MAX_SIGNALS, GIT_MAX_SIGNALS));
  const emittedIds = new Set<string>();
  let lastSessionFingerprint: string | undefined;

  return defineIntelligenceContributor({
    id: GIT_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Worktrees',
    version: '1',
    description:
      'Restricted read-only status of explicitly associated worktrees (changes ready for review, orphaned checkouts, setup attention). Excludes raw diffs, arbitrary repo scans, commands, mutations, and messages.',
    families: GIT_INTELLIGENCE_FAMILIES,
    supportsDelta: true,
    maxSignalCount: maxSignals,
    inspections: [
      {
        namespace: GIT_INTELLIGENCE_NAMESPACE,
        operation: GIT_INTELLIGENCE_INSPECTION_OPERATION,
        argumentSchema: WORKTREE_INSPECT_ARGUMENT_SCHEMA,
        resultSchema: WORKTREE_INSPECT_RESULT_SCHEMA,
        limits: WORKTREE_INSPECT_LIMITS,
        appliesTo: [],
      },
    ],
    async collect(context): Promise<IntelligenceDeltaBatch> {
      throwIfAborted(context.signal);
      const sessionFingerprint = `${context.authority.sessionId}:${context.authority.authorityFingerprint}`;
      if (lastSessionFingerprint !== undefined && lastSessionFingerprint !== sessionFingerprint) {
        emittedIds.clear();
      }
      lastSessionFingerprint = sessionFingerprint;

      const { nowIso, nowMs } = parseNowIso(context.now);
      const nextCursor = `git:${nowMs}`;

      if (options.isActive && !options.isActive()) {
        return buildEmptyBatch(emittedIds, context.cursor, nextCursor);
      }
      if (context.authority.sessionId !== options.sessionId) {
        return buildEmptyBatch(emittedIds, context.cursor, nextCursor);
      }
      const audience = deriveAudience(context.authority);
      if (!audience) {
        return buildEmptyBatch(emittedIds, context.cursor, nextCursor);
      }

      const inspection = await options.inspect(context.signal);
      throwIfAborted(context.signal);

      if (options.isActive && !options.isActive()) {
        return buildEmptyBatch(emittedIds, context.cursor, nextCursor);
      }
      if (!inspection.available || inspection.worktrees.length === 0) {
        return buildEmptyBatch(emittedIds, context.cursor, nextCursor);
      }

      const signalExpiresAt = new Date(nowMs + GIT_SIGNAL_TTL_MS).toISOString();
      const suppressionExpiresAt = new Date(nowMs + GIT_SUPPRESSION_TTL_MS).toISOString();
      const candidates: IntelligenceContribution[] = [];
      const worktreeRefs: IntelligenceReference[] = [];

      for (const entry of inspection.worktrees) {
        worktreeRefs.push(worktreeReference(entry, worktreeRevision(entry)));
        const signalItem = buildSignalForWorktree(entry, audience, nowIso, signalExpiresAt);
        if (signalItem) {
          candidates.push(signalItem);
          continue;
        }
        const suppressionItem = buildSuppressionForWorktree(entry, audience, nowIso, suppressionExpiresAt);
        if (suppressionItem) {
          candidates.push(suppressionItem);
        }
      }

      const inspectionItem: IntelligenceInspection = {
        version: PO_INTELLIGENCE_SCHEMA_VERSION,
        kind: 'inspection',
        id: `worktrees:inspect:${options.sessionId}`,
        revision: worktreeRefs.map((ref) => `${ref.resourceId}@${ref.revision}`).join('|'),
        observedAt: nowIso,
        expiresAt: signalExpiresAt,
        audience,
        references: worktreeRefs,
        namespace: GIT_INTELLIGENCE_NAMESPACE,
        operation: GIT_INTELLIGENCE_INSPECTION_OPERATION,
        argumentSchema: WORKTREE_INSPECT_ARGUMENT_SCHEMA,
        resultSchema: WORKTREE_INSPECT_RESULT_SCHEMA,
        limits: WORKTREE_INSPECT_LIMITS,
        appliesTo: worktreeRefs,
      };
      candidates.push(inspectionItem);

      const items = enforceBudget(candidates, maxSignals);
      const currentIds = new Set(items.map((item) => item.id));
      const removedIds = context.cursor ? [...emittedIds].filter((id) => !currentIds.has(id)).sort() : undefined;

      emittedIds.clear();
      for (const id of currentIds) emittedIds.add(id);

      return {
        items,
        ...(context.cursor ? { isDelta: true, removedIds: removedIds ?? [] } : {}),
        nextCursor,
      };
    },
  });
}

/**
 * Registers the po-git intelligence contributor when the session provides PO_INTELLIGENCE_CONTRACT.
 * Gracefully does nothing when the foundation is absent, and disposes cleanly on scope close/reload.
 */
export function mountGitIntelligence(
  parts: { readonly scope: Pick<PoServerScopeService, 'follow'>; readonly signal: AbortSignal },
  options: GitIntelligenceContributorOptions,
): () => void {
  if (parts.signal.aborted) return () => {};
  const contributor = createGitIntelligenceContributor(options);
  return parts.scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
    if (parts.signal.aborted) return () => {};
    const registration = intelligence.register(contributor);
    return () => {
      registration.dispose();
    };
  });
}
