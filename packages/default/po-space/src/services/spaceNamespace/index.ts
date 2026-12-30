import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';

import type {
  SpaceArtifactLinkKind,
  SpaceArtifactProjectionResult,
  SpaceInspectionProjection,
} from '../spaceInspection';

export const PO_SPACE_NAMESPACE_NAME = 'space';
export const PO_SPACE_NAMESPACE_MEMBER = 'artifacts';
export const PO_SPACE_NAMESPACE_SOURCE = '@agimon-ai/po-space';

export interface SpaceArtifactsArgs {
  readonly linkKind?: SpaceArtifactLinkKind;
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

export interface SpaceNamespaceOptions {
  readonly projection: SpaceInspectionProjection;
  readonly getAuthority?: () => IntelligenceAuthorityContext | undefined;
  readonly isActive?: () => boolean;
}

function normalizeArgs(raw: unknown): SpaceArtifactsArgs | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const linkKind = input.linkKind;
  if (linkKind !== undefined && linkKind !== 'task' && linkKind !== 'objective') return undefined;
  const linkId = input.linkId;
  if (linkId !== undefined && (typeof linkId !== 'string' || !linkId.trim())) return undefined;
  const spaceId = input.spaceId;
  if (spaceId !== undefined && (typeof spaceId !== 'string' || !spaceId.trim())) return undefined;
  const maxItems = input.maxItems;
  if (maxItems !== undefined && (typeof maxItems !== 'number' || !Number.isFinite(maxItems))) return undefined;
  return {
    ...(linkKind !== undefined ? { linkKind } : {}),
    ...(linkId !== undefined ? { linkId: linkId.trim() } : {}),
    ...(spaceId !== undefined ? { spaceId: spaceId.trim() } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
  };
}

function unavailable(reason: string): SpaceArtifactProjectionResult {
  return Object.freeze({ status: 'unavailable', items: Object.freeze([]), reason });
}

/**
 * Builds the detached, read-only `space` code-mode namespace exposing only `space.artifacts`.
 * Never reads file contents, performs global scans, mutates spaces, or widens authority.
 */
export function createSpaceNamespace(options: SpaceNamespaceOptions): PoCodemodeNamespace {
  return {
    name: PO_SPACE_NAMESPACE_NAME,
    summary: 'Read-only metadata projection for explicitly linked Space artifacts (no writes or global scans).',
    declarations: [
      'declare const space: {',
      '  /** Read-only revision and review-readiness metadata for explicitly linked Space artifacts. */',
      '  artifacts(args?: { linkKind?: "task" | "objective"; linkId?: string; spaceId?: string; maxItems?: number }): Promise<{',
      '    status: "ok" | "empty" | "unavailable";',
      '    items: ReadonlyArray<{',
      '      spaceId: string;',
      '      path: string;',
      '      partitionKind: "root" | "personal-in-space";',
      '      parentSpaceId?: string;',
      '      linkKind: "task" | "objective";',
      '      linkId: string;',
      '      status: "ready" | "missing" | "unavailable";',
      '      reviewReadiness: "review-ready" | "missing" | "unavailable";',
      '      revision?: string;',
      '      size?: number;',
      '      modifiedAt?: number;',
      '      sha256?: string;',
      '      etag?: string;',
      '      reason?: string;',
      '    }>;',
      '    truncated?: boolean;',
      '    reason?: string;',
      '  }>;',
      '};',
    ].join('\n'),
    portable: true,
    usesServices: ['po/space'],
    access: {
      caller: 'fork-readonly',
      childScope: 'session-only',
      effect: 'read',
      members: {
        [PO_SPACE_NAMESPACE_MEMBER]: {
          caller: 'fork-readonly',
          childScope: 'session-only',
          effect: 'read',
        },
      },
    },
    bind(run) {
      return {
        async artifacts(rawArgs?: unknown): Promise<SpaceArtifactProjectionResult> {
          if (run.signal?.aborted) return unavailable('Inspection cancelled.');
          if (options.isActive && !options.isActive()) {
            return unavailable('Space inspection is no longer active.');
          }
          const args = normalizeArgs(rawArgs);
          if (!args) {
            return unavailable('Invalid space.artifacts arguments.');
          }
          let authority: IntelligenceAuthorityContext | undefined;
          if (options.getAuthority) {
            try {
              authority = options.getAuthority();
            } catch {
              return unavailable('Verified authority context is unavailable.');
            }
          }
          return options.projection.read({
            ...args,
            ...(authority ? { authority } : {}),
            ...(run.signal ? { signal: run.signal } : {}),
          });
        },
      };
    },
  };
}
