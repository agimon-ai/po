import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';

import type { SpaceArtifactLink, SpaceArtifactLinkResolveOptions } from '../spaceInspection';
import {
  isSafeToken,
  linkDedupKey,
  MAX_EXPLICIT_ARTIFACT_LINK_ID_LENGTH,
  parseExplicitSpaceArtifactLink,
} from '../workspaceEngine';
import {
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  PO_SPACE_ARTIFACT_LINKS_SERVICE,
  SPACE_ARTIFACT_LINKS_CONTRACT,
  SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT,
  type ExplicitSpaceArtifactLinkResolverOptions,
  type SpaceArtifactLinkDirectory,
  type SpaceArtifactLinkProducer,
  type SpaceArtifactLinkQuery,
  type SpaceArtifactLinkRegistry,
  type SpaceArtifactLinkRegistryOptions,
} from './type';

export {
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  PO_SPACE_ARTIFACT_LINKS_SERVICE,
  SPACE_ARTIFACT_LINKS_CONTRACT,
  SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT,
  type ExplicitSpaceArtifactLinkResolverOptions,
  type SpaceArtifactLinkDirectory,
  type SpaceArtifactLinkProducer,
  type SpaceArtifactLinkQuery,
  type SpaceArtifactLinkRegistry,
  type SpaceArtifactLinkRegistryOptions,
};

export {
  MAX_EXPLICIT_ARTIFACT_LINK_ID_LENGTH,
  MAX_EXPLICIT_ARTIFACT_SPACE_ID_LENGTH,
  MAX_EXPLICIT_ARTIFACT_PATH_LENGTH,
  parseExplicitSpaceArtifactLink,
} from '../workspaceEngine';
export interface SpaceArtifactLinkRegistryInstance {
  readonly registry: SpaceArtifactLinkRegistry;
  readonly directory: SpaceArtifactLinkDirectory;
}

/**
 * Session-scoped explicit artifact link registry backing `po/spaceArtifactLinks`
 * and the write-only `po/spaceArtifactLinksRegistry` registration surface.
 *
 * Enforces that each producer may only emit explicit links matching its declared
 * `kind`, rejects malformed/forged entries, deduplicates, honors query filters and
 * `maxItems`, and fails closed when inactive, aborted, or missing authority.
 */
export function createSpaceArtifactLinkRegistry(
  options: SpaceArtifactLinkRegistryOptions = {},
  parseLink = parseExplicitSpaceArtifactLink,
): SpaceArtifactLinkRegistryInstance {
  const producers = new Map<string, SpaceArtifactLinkProducer>();

  const registry: SpaceArtifactLinkRegistry = Object.freeze({
    register(producer: SpaceArtifactLinkProducer): { dispose(): void } {
      if (options.isActive && !options.isActive()) {
        return { dispose: () => undefined };
      }
      if (!isSafeToken(producer?.id, MAX_EXPLICIT_ARTIFACT_LINK_ID_LENGTH)) {
        throw new Error('Space artifact link producer id must be a non-empty token.');
      }
      if (producer.kind !== 'task' && producer.kind !== 'objective') {
        throw new Error('Space artifact link producer kind must be "task" or "objective".');
      }
      if (typeof producer.list !== 'function') {
        throw new Error('Space artifact link producer must implement list(query).');
      }

      const key = `${producer.kind}:${producer.id}`;
      const existing = producers.get(key);
      if (existing && existing !== producer) {
        throw new Error(`Space artifact link producer "${key}" is already registered in this session.`);
      }
      producers.set(key, producer);

      return {
        dispose() {
          if (producers.get(key) === producer) {
            producers.delete(key);
          }
        },
      };
    },
  });

  const directory: SpaceArtifactLinkDirectory = Object.freeze({
    async list(query: SpaceArtifactLinkQuery): Promise<readonly SpaceArtifactLink[]> {
      if (options.isActive && !options.isActive()) return [];
      if (!query || query.signal.aborted || !query.authority) return [];

      const maxItems =
        query.maxItems !== undefined && Number.isFinite(query.maxItems)
          ? Math.max(0, Math.floor(query.maxItems))
          : undefined;
      if (maxItems === 0) return [];

      const frozenQuery: SpaceArtifactLinkQuery = Object.freeze({
        authority: query.authority,
        signal: query.signal,
        ...(query.linkKind !== undefined ? { linkKind: query.linkKind } : {}),
        ...(query.linkId !== undefined ? { linkId: query.linkId } : {}),
        ...(query.spaceId !== undefined ? { spaceId: query.spaceId } : {}),
        ...(maxItems !== undefined ? { maxItems } : {}),
      });

      const activeProducers = Array.from(producers.values()).filter(
        (producer) => !frozenQuery.linkKind || producer.kind === frozenQuery.linkKind,
      );
      if (activeProducers.length === 0) return [];

      const seen = new Set<string>();
      const collected: SpaceArtifactLink[] = [];

      for (const producer of activeProducers) {
        if (frozenQuery.signal.aborted || (options.isActive && !options.isActive())) return [];
        const rawLinks = await producer.list(frozenQuery);
        if (frozenQuery.signal.aborted || (options.isActive && !options.isActive())) return [];
        if (!Array.isArray(rawLinks)) {
          throw new Error('Explicit artifact link source returned an invalid response.');
        }

        for (const entry of rawLinks) {
          const link = parseLink(entry);
          if (!link) continue;
          // Enforce producer kind boundary: a task producer can never emit objective links and vice versa.
          if (link.kind !== producer.kind) continue;
          if (frozenQuery.linkKind && link.kind !== frozenQuery.linkKind) continue;
          if (frozenQuery.linkId && link.id !== frozenQuery.linkId) continue;
          if (frozenQuery.spaceId && link.spaceId !== frozenQuery.spaceId) continue;

          const dedupKey = linkDedupKey(link);
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          collected.push(link);

          if (maxItems !== undefined && collected.length >= maxItems) {
            return Object.freeze(collected);
          }
        }
      }

      return Object.freeze(collected);
    },
  });

  return { registry, directory };
}

/**
 * Resolves explicit task/objective artifact links from a trusted session-scoped
 * `po/spaceArtifactLinks` directory. Fails closed when authority is absent,
 * the session is inactive, cancelled, or no directory is mounted.
 */
export function createExplicitSpaceArtifactLinkResolver(
  options: ExplicitSpaceArtifactLinkResolverOptions,
  parseLink = parseExplicitSpaceArtifactLink,
): (
  authority?: IntelligenceAuthorityContext,
  resolveOptions?: SpaceArtifactLinkResolveOptions,
) => Promise<readonly SpaceArtifactLink[]> {
  return async (authority, resolveOptions) => {
    const signal = resolveOptions?.signal ?? new AbortController().signal;
    if (signal.aborted) return [];
    if (options.isActive && !options.isActive()) return [];
    if (!authority) return [];

    const directory = options.directory();
    if (!directory) return [];

    const query: SpaceArtifactLinkQuery = Object.freeze({
      authority,
      signal,
      ...(resolveOptions?.linkKind !== undefined ? { linkKind: resolveOptions.linkKind } : {}),
      ...(resolveOptions?.linkId !== undefined ? { linkId: resolveOptions.linkId } : {}),
      ...(resolveOptions?.spaceId !== undefined ? { spaceId: resolveOptions.spaceId } : {}),
      ...(resolveOptions?.maxItems !== undefined ? { maxItems: resolveOptions.maxItems } : {}),
    });

    const rawLinks = await directory.list(query);
    if (signal.aborted || (options.isActive && !options.isActive())) return [];
    if (!Array.isArray(rawLinks)) {
      throw new Error('Explicit artifact link source returned an invalid response.');
    }

    const parsed: SpaceArtifactLink[] = [];
    for (const entry of rawLinks) {
      const link = parseLink(entry);
      if (link) parsed.push(link);
    }
    return Object.freeze(parsed);
  };
}
