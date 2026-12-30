import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import type {
  PoSpaceCaller,
  PoSpacePartitionTarget,
  PoSpaceService,
  PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';

import { validateRelativePath } from '../space';

export type SpaceArtifactLinkKind = 'task' | 'objective';

export interface SpaceArtifactLink {
  readonly kind: SpaceArtifactLinkKind;
  readonly id: string;
  readonly spaceId: string;
  readonly path: string;
  readonly partition?: PoSpacePartitionTarget;
}

export type SpaceArtifactReviewReadiness = 'review-ready' | 'missing' | 'unavailable';

export interface SpaceArtifactProjectionItem {
  readonly spaceId: string;
  readonly path: string;
  readonly partitionKind: 'root' | 'personal-in-space';
  readonly parentSpaceId?: string;
  readonly linkKind: SpaceArtifactLinkKind;
  readonly linkId: string;
  readonly status: 'ready' | 'missing' | 'unavailable';
  readonly reviewReadiness: SpaceArtifactReviewReadiness;
  readonly revision?: string;
  readonly size?: number;
  readonly modifiedAt?: number;
  readonly sha256?: string;
  readonly etag?: string;
  readonly reason?: string;
}

export interface SpaceArtifactProjectionResult {
  readonly status: 'ok' | 'empty' | 'unavailable';
  readonly items: readonly SpaceArtifactProjectionItem[];
  readonly truncated?: boolean;
  readonly reason?: string;
}

export interface SpaceInspectionReadOptions {
  readonly authority?: IntelligenceAuthorityContext;
  readonly signal?: AbortSignal;
  readonly linkKind?: SpaceArtifactLinkKind;
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

export interface SpaceArtifactLinkResolveOptions {
  readonly signal?: AbortSignal;
  readonly linkKind?: SpaceArtifactLinkKind;
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

export interface SpaceInspectionProjectionOptions {
  readonly space: () => PoSpaceService | undefined;
  readonly caller: PoSpaceCaller;
  readonly resolveLinks: (
    authority?: IntelligenceAuthorityContext,
    options?: SpaceArtifactLinkResolveOptions,
  ) => readonly SpaceArtifactLink[] | Promise<readonly SpaceArtifactLink[]>;
  readonly resolveSessionTarget?: (authority?: IntelligenceAuthorityContext) => PoSpaceSessionTarget | undefined;
  readonly isActive?: () => boolean;
  readonly maxItems?: number;
}

export interface SpaceInspectionProjection {
  read(options?: SpaceInspectionReadOptions): Promise<SpaceArtifactProjectionResult>;
}

export const SPACE_INSPECTION_DEFAULT_MAX_ITEMS = 20;
export const SPACE_INSPECTION_HARD_MAX_ITEMS = 50;

function isSafeSpaceId(spaceId: string): boolean {
  return (
    spaceId.length > 0 &&
    !spaceId.includes('/') &&
    !spaceId.includes('\\') &&
    !spaceId.includes('\0') &&
    spaceId !== '.' &&
    spaceId !== '..'
  );
}

function safeRelativePath(raw: string): string | undefined {
  try {
    return validateRelativePath(raw);
  } catch {
    return undefined;
  }
}

function clampMaxItems(requested: number | undefined, configured: number): number {
  const base = Number.isFinite(requested) ? Math.floor(requested!) : configured;
  if (base <= 0) return 0;
  return Math.min(base, configured, SPACE_INSPECTION_HARD_MAX_ITEMS);
}

function matchesFilter(link: SpaceArtifactLink, options?: SpaceInspectionReadOptions): boolean {
  if (options?.linkKind && link.kind !== options.linkKind) return false;
  if (options?.linkId && link.id !== options.linkId) return false;
  if (options?.spaceId && link.spaceId !== options.spaceId) return false;
  return true;
}

function revisionFor(file: {
  readonly sha256?: string;
  readonly etag?: string;
  readonly modifiedAt: number;
  readonly size: number;
}): string {
  if (file.sha256) return `sha256:${file.sha256}`;
  if (file.etag) return `etag:${file.etag}`;
  return `mtime:${file.modifiedAt}:${file.size}`;
}

function linkKey(link: SpaceArtifactLink, normalizedPath: string): string {
  const partitionKey =
    link.partition?.kind === 'personal-in-space' ? `personal-in-space:${link.partition.parentSpaceId}` : 'root';
  return `${partitionKey}|${link.spaceId}|${normalizedPath}|${link.kind}|${link.id}`;
}

function freezeItem(item: SpaceArtifactProjectionItem): SpaceArtifactProjectionItem {
  return Object.freeze({ ...item });
}

function freezeResult(result: SpaceArtifactProjectionResult): SpaceArtifactProjectionResult {
  return Object.freeze({
    ...result,
    items: Object.freeze(result.items.map(freezeItem)),
  });
}

function unavailableResult(reason: string): SpaceArtifactProjectionResult {
  return freezeResult({ status: 'unavailable', items: [], reason });
}

function partitionAuthorityAllows(
  authority: IntelligenceAuthorityContext | undefined,
  target: PoSpacePartitionTarget,
): boolean {
  if (target.kind !== 'personal-in-space') return true;
  if (!authority) return false;
  // Never surface a nested personal-in-space partition into an organizational lane or a different parent space.
  if (authority.lane !== 'private') return false;
  if (authority.parentSpaceId && authority.parentSpaceId !== target.parentSpaceId) return false;
  if (authority.spaceId && authority.spaceId !== target.parentSpaceId) return false;
  return true;
}

/**
 * Creates a caller-bound, read-only projection over explicitly linked Space artifacts.
 * Performs zero global scans and fails closed on unauthorized, denied, or nested personal-in-space partitions.
 */
export function createSpaceInspectionProjection(options: SpaceInspectionProjectionOptions): SpaceInspectionProjection {
  const configuredMax = Math.min(
    Math.max(1, Math.floor(options.maxItems ?? SPACE_INSPECTION_DEFAULT_MAX_ITEMS)),
    SPACE_INSPECTION_HARD_MAX_ITEMS,
  );

  return {
    async read(readOptions?: SpaceInspectionReadOptions): Promise<SpaceArtifactProjectionResult> {
      const signal = readOptions?.signal ?? new AbortController().signal;
      if (signal.aborted) return unavailableResult('Inspection cancelled.');
      if (options.isActive && !options.isActive()) {
        return unavailableResult('Space inspection is no longer active.');
      }
      const service = options.space();
      if (!service) {
        return unavailableResult('Space service is unavailable.');
      }

      let rawLinks: readonly SpaceArtifactLink[];
      try {
        rawLinks = await options.resolveLinks(readOptions?.authority, {
          signal,
          ...(readOptions?.linkKind !== undefined ? { linkKind: readOptions.linkKind } : {}),
          ...(readOptions?.linkId !== undefined ? { linkId: readOptions.linkId } : {}),
          ...(readOptions?.spaceId !== undefined ? { spaceId: readOptions.spaceId } : {}),
          ...(readOptions?.maxItems !== undefined ? { maxItems: readOptions.maxItems } : {}),
        });
      } catch {
        return unavailableResult('Explicit artifact link source is unavailable.');
      }
      if (signal.aborted) return unavailableResult('Inspection cancelled.');
      if (options.isActive && !options.isActive()) {
        return unavailableResult('Space inspection is no longer active.');
      }
      const limit = clampMaxItems(readOptions?.maxItems, configuredMax);
      if (limit === 0) {
        return freezeResult({ status: 'empty', items: [], truncated: rawLinks.length > 0 });
      }

      const seen = new Set<string>();
      const selected: Array<{ link: SpaceArtifactLink; normalizedPath: string }> = [];
      let truncated = false;

      for (const link of rawLinks) {
        if (!matchesFilter(link, readOptions)) continue;
        if (!link.id || !link.id.trim() || !isSafeSpaceId(link.spaceId)) continue;
        const normalizedPath = safeRelativePath(link.path);
        if (!normalizedPath) continue;
        if (link.partition?.kind === 'personal-in-space' && !isSafeSpaceId(link.partition.parentSpaceId)) {
          continue;
        }
        const key = linkKey(link, normalizedPath);
        if (seen.has(key)) continue;
        seen.add(key);
        if (selected.length >= limit) {
          truncated = true;
          break;
        }
        selected.push({ link, normalizedPath });
      }

      if (selected.length === 0) {
        return freezeResult({ status: 'empty', items: [] });
      }

      const sessionTarget = options.resolveSessionTarget?.(readOptions?.authority);
      // Cache per-space listings strictly for spaces referenced by explicit links in this single call.
      const rootListings = new Map<
        string,
        Promise<Map<string, { size: number; modifiedAt: number; sha256?: string; etag?: string }> | undefined>
      >();

      const getRootListing = (spaceId: string) => {
        const existing = rootListings.get(spaceId);
        if (existing) return existing;
        const pending = (async () => {
          try {
            const location = await service.resolve(options.caller, spaceId, signal);
            if (!location?.root || signal.aborted) return undefined;
            const listing = await service.list(options.caller, spaceId, signal);
            if (signal.aborted) return undefined;
            const byPath = new Map<string, { size: number; modifiedAt: number; sha256?: string; etag?: string }>();
            for (const entry of listing.items) {
              byPath.set(entry.path, {
                size: entry.size,
                modifiedAt: entry.modifiedAt,
                ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
                ...(entry.etag ? { etag: entry.etag } : {}),
              });
            }
            return byPath;
          } catch {
            return undefined;
          }
        })();
        rootListings.set(spaceId, pending);
        return pending;
      };

      const items: SpaceArtifactProjectionItem[] = [];

      for (const { link, normalizedPath } of selected) {
        if (signal.aborted) return unavailableResult('Inspection cancelled.');
        if (options.isActive && !options.isActive()) {
          return unavailableResult('Space inspection is no longer active.');
        }

        if (link.partition?.kind === 'personal-in-space') {
          const target = link.partition;
          if (!partitionAuthorityAllows(readOptions?.authority, target)) {
            items.push({
              spaceId: link.spaceId,
              path: normalizedPath,
              partitionKind: 'personal-in-space',
              parentSpaceId: target.parentSpaceId,
              linkKind: link.kind,
              linkId: link.id,
              status: 'unavailable',
              reviewReadiness: 'unavailable',
              reason: 'Personal partition is not authorized for this authority context.',
            });
            continue;
          }
          // Honor nested Personal Space isolation: never fall back to root or @space:personal.
          const authorized = await checkPersonalPartition(
            service,
            options.caller,
            target,
            normalizedPath,
            sessionTarget,
            signal,
          );
          if (signal.aborted) return unavailableResult('Inspection cancelled.');
          if (!authorized.ok) {
            items.push({
              spaceId: link.spaceId,
              path: normalizedPath,
              partitionKind: 'personal-in-space',
              parentSpaceId: target.parentSpaceId,
              linkKind: link.kind,
              linkId: link.id,
              status: 'unavailable',
              reviewReadiness: 'unavailable',
              reason: authorized.reason,
            });
            continue;
          }
          items.push({
            spaceId: link.spaceId,
            path: normalizedPath,
            partitionKind: 'personal-in-space',
            parentSpaceId: target.parentSpaceId,
            linkKind: link.kind,
            linkId: link.id,
            status: 'unavailable',
            reviewReadiness: 'unavailable',
            reason: 'Personal partition metadata listing is not exposed by this adapter.',
          });
          continue;
        }

        if (sessionTarget) {
          try {
            const eligibility = await service.checkSessionEligibility(
              options.caller,
              link.spaceId,
              normalizedPath,
              sessionTarget,
              signal,
            );
            if (!eligibility.eligible) {
              items.push({
                spaceId: link.spaceId,
                path: normalizedPath,
                partitionKind: 'root',
                linkKind: link.kind,
                linkId: link.id,
                status: 'unavailable',
                reviewReadiness: 'unavailable',
                reason: 'Artifact is not eligible for this session.',
              });
              continue;
            }
          } catch {
            items.push({
              spaceId: link.spaceId,
              path: normalizedPath,
              partitionKind: 'root',
              linkKind: link.kind,
              linkId: link.id,
              status: 'unavailable',
              reviewReadiness: 'unavailable',
              reason: 'Artifact eligibility check failed.',
            });
            continue;
          }
        }

        const listing = await getRootListing(link.spaceId);
        if (signal.aborted) return unavailableResult('Inspection cancelled.');
        if (!listing) {
          items.push({
            spaceId: link.spaceId,
            path: normalizedPath,
            partitionKind: 'root',
            linkKind: link.kind,
            linkId: link.id,
            status: 'unavailable',
            reviewReadiness: 'unavailable',
            reason: 'Space is unavailable for this caller.',
          });
          continue;
        }

        const entry = listing.get(normalizedPath);
        if (!entry) {
          items.push({
            spaceId: link.spaceId,
            path: normalizedPath,
            partitionKind: 'root',
            linkKind: link.kind,
            linkId: link.id,
            status: 'missing',
            reviewReadiness: 'missing',
            reason: 'Linked artifact was not found in the authorized space.',
          });
          continue;
        }

        items.push({
          spaceId: link.spaceId,
          path: normalizedPath,
          partitionKind: 'root',
          linkKind: link.kind,
          linkId: link.id,
          status: 'ready',
          reviewReadiness: 'review-ready',
          revision: revisionFor(entry),
          size: entry.size,
          modifiedAt: entry.modifiedAt,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          ...(entry.etag ? { etag: entry.etag } : {}),
        });
      }

      return freezeResult({
        status: 'ok',
        items,
        ...(truncated ? { truncated: true } : {}),
      });
    },
  };
}

async function checkPersonalPartition(
  service: PoSpaceService,
  caller: PoSpaceCaller,
  target: PoSpacePartitionTarget,
  normalizedPath: string,
  sessionTarget: PoSpaceSessionTarget | undefined,
  signal: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  try {
    if (sessionTarget && service.resolvePartitionForSession) {
      const resolved = await service.resolvePartitionForSession(caller, target, normalizedPath, sessionTarget, signal);
      if (!resolved) {
        return { ok: false, reason: 'Personal partition is unavailable or not eligible for this session.' };
      }
      return { ok: true };
    }
    if (service.resolvePartition) {
      const resolved = await service.resolvePartition(caller, target, signal);
      if (!resolved) {
        return { ok: false, reason: 'Personal partition is disabled or unavailable for this caller.' };
      }
      if (sessionTarget && service.checkPartitionSessionEligibility) {
        const eligibility = await service.checkPartitionSessionEligibility(
          caller,
          target,
          normalizedPath,
          sessionTarget,
          signal,
        );
        if (!eligibility.eligible) {
          return { ok: false, reason: 'Personal partition is not eligible for this session.' };
        }
      }
      return { ok: true };
    }
    return { ok: false, reason: 'Personal partitions are not supported by this host service.' };
  } catch {
    return { ok: false, reason: 'Personal partition access check failed.' };
  }
}
