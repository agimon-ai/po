import type { Path } from 'effect';

import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import type { ArtifactWorkflowVisibility } from '../../types/artifacts';
import {
  type ArtifactFilesCapability,
  artifactRoot,
  ensureArtifactRoot,
  invalidateArtifactListCache,
  listArtifactSessions,
} from '../artifactFiles';
import { createArtifactReader } from '../artifactFiles/reader';
import type { ArtifactLinks } from '../artifactLinks/type';
import type { ArtifactStorage } from './type';

// The activity and the channel can start in either order. Retain only demand, never snapshots.
function createListDemand(): NonNullable<ArtifactStorage['listDemand']> {
  const activities = new Map<string, (active: boolean) => void>();
  const viewers = new Map<string, number>();
  return {
    follow(id, changed) {
      activities.get(id)?.(false);
      activities.set(id, changed);
      if (viewers.has(id)) changed(true);
      return () => {
        if (activities.get(id) !== changed) return;
        activities.delete(id);
        if (viewers.has(id)) changed(false);
      };
    },
    acquire(id) {
      const count = viewers.get(id) ?? 0;
      viewers.set(id, count + 1);
      const activity = activities.get(id);
      if (!count) activity?.(true);
      let held = true;
      return {
        live: !!activity,
        release() {
          if (!held) return;
          held = false;
          const remaining = (viewers.get(id) ?? 1) - 1;
          if (remaining) viewers.set(id, remaining);
          else {
            viewers.delete(id);
            activities.get(id)?.(false);
          }
        },
      };
    },
  };
}

/** Roots come only from admitted host configuration, never a file request. */
export function createArtifactStorage(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>>,
  fs?: ArtifactFilesCapability,
  linked?: ArtifactLinks,
  homeDirectory?: string,
): ArtifactStorage {
  const policies = new Map<symbol, ArtifactWorkflowVisibility>();
  const listeners = new Map<string, Set<() => void>>();
  let policyRevision = 0;
  return {
    reader: createArtifactReader(path, fs),
    listDemand: createListDemand(),
    ...(fs ? { fs } : {}),
    ...(linked ? { linked } : {}),
    async rootForSession(sessionId, admittedEnvironment = environment) {
      const root = artifactRoot(path, sessionId, admittedEnvironment, homeDirectory);
      try {
        await ensureArtifactRoot(path, root, fs);
        return root;
      } catch (error) {
        if (error instanceof ArtifactAccessError && error.status === 404) return undefined;
        throw error;
      }
    },
    sessions: (admittedEnvironment = environment) => listArtifactSessions(path, admittedEnvironment, fs, homeDirectory),
    registerWorkflowVisibility(policy) {
      const owner = Symbol('workflow visibility');
      policies.set(owner, policy);
      policyRevision += 1;
      return () => {
        if (policies.delete(owner)) policyRevision += 1;
      };
    },
    workflowVisible: (relativePath, kind) =>
      policies.size > 0 && [...policies.values()].every((policy) => policy(relativePath, kind)),
    workflowPolicyRevision: () => policyRevision,
    notifyChanged(sessionId) {
      invalidateArtifactListCache(path, artifactRoot(path, sessionId, environment, homeDirectory));
      for (const listener of listeners.get(sessionId) ?? []) listener();
    },
    onChanged(sessionId, listener) {
      const set = listeners.get(sessionId) ?? new Set();
      listeners.set(sessionId, set.add(listener));
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
      };
    },
  };
}
