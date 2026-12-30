import { readStoredSessionOrigin, type PoStoredSessionOrigin } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { ARTIFACT_DIRECTORY, LINK_AFTER_REMOVAL_MS, MAX_LINKED_SESSIONS } from '../../constants/artifacts';
import { artifactRoot } from '../artifactFiles';
import type { ArtifactLink, ArtifactLinks, ArtifactLinksOptions } from './type';

/**
 * The sessions a parent started: live, stopped, or removed within the last day. Lineage comes only from the host's
 * session directory and a removed child's own durable identity, never from a request.
 */
export function createArtifactLinks(path: Path.Path, options: ArtifactLinksOptions): ArtifactLinks {
  const now = options.now ?? Date.now;
  // A stored session's parent and folders do not change, so each record is opened once.
  // ponytail: one small entry per stored child ever asked for, never evicted. Cap it if a host keeps thousands.
  const origins = new Map<string, Promise<PoStoredSessionOrigin | undefined>>();
  const origin = (sessionId: string): Promise<PoStoredSessionOrigin | undefined> => {
    let read = origins.get(sessionId);
    if (read === undefined) {
      // An unreadable record links nothing now and is read again next time.
      read = readStoredSessionOrigin(options.sessionStorage, sessionId, path).catch(() => {
        origins.delete(sessionId);
        return undefined;
      });
      origins.set(sessionId, read);
    }
    return read;
  };
  const stored = async (
    entry: { sessionId: string; name: string; removedAt?: string },
    parentSessionId?: string,
  ): Promise<ArtifactLink[]> => {
    const read = await origin(entry.sessionId);
    if (read === undefined || (parentSessionId !== undefined && read.parentSessionId !== parentSessionId)) return [];
    const { directories } = read;
    try {
      const root =
        directories?.artifactDirectory ??
        (directories
          ? path.join(directories.agentDirectory, ARTIFACT_DIRECTORY, entry.sessionId)
          : artifactRoot(path, entry.sessionId, options.environment, options.homeDirectory));
      return [
        {
          id: entry.sessionId,
          name: entry.name || entry.sessionId,
          root,
          ...(entry.removedAt === undefined ? {} : { removedAt: entry.removedAt }),
        },
      ];
    } catch {
      return [];
    }
  };
  return async (parentSessionId, workspaceId) => {
    const scopes = options.sessions.scopes?.() ?? [];
    const liveIds = new Set(scopes.map((scope) => scope.sessionId));
    const live = scopes
      .filter((scope) => scope.parentSessionId === parentSessionId)
      .flatMap((scope): ArtifactLink[] => {
        try {
          return [
            {
              id: scope.sessionId,
              name: scope.name || scope.sessionId,
              root: artifactRoot(path, scope.sessionId, scope.environment ?? {}, options.homeDirectory),
            },
          ];
        } catch {
          return [];
        }
      });
    const dormant = (options.sessions.dormant?.() ?? []).filter(
      (entry) => entry.parentSessionId === parentSessionId && !liveIds.has(entry.sessionId),
    );
    const removed =
      workspaceId === undefined
        ? []
        : ((await options.sessions.removed?.(workspaceId).catch(() => undefined)) ?? []).filter(
            // An unparsable time is NaN, which never passes.
            (entry) => !liveIds.has(entry.sessionId) && Date.parse(entry.removedAt) + LINK_AFTER_REMOVAL_MS > now(),
          );
    const linked = await Promise.all([
      ...dormant.map((entry) => stored(entry)),
      // The removal table records no parent, so a removed child proves it from its own identity.
      ...removed.map((entry) => stored(entry, parentSessionId)),
    ]);
    // ponytail: the first 50 children, live first. Page the list if a parent needs more.
    return [...live, ...linked.flat()].slice(0, MAX_LINKED_SESSIONS);
  };
}
