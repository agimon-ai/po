import type { AuditResourceInput, AuditResourceProvider, AuditResourceRef } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ArtifactWorkflowVisibility } from '../../types/artifacts';
import { artifactRoot, artifactSegments, hostArtifactRoot, validateArtifactRead } from '../artifactFiles/artifactPaths';
import type { ArtifactLink } from '../artifactLinks/type';

export interface ArtifactAuditProviderOptions {
  readonly sessionId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory?: string;
  readonly hostScope?: string;
  readonly workflowVisible?: ArtifactWorkflowVisibility;
  readonly linked?: () => Promise<readonly ArtifactLink[]>;
}

const ARTIFACT_FILE_KIND = 'artifact.file';
const HOST_ARTIFACT_KIND = 'host.artifact';
const DEFAULT_HOST_SCOPE = 'host';
const ARTIFACT_PREFIXES = ['@artifact:', 'artifact:'] as const;
const HOST_ARTIFACT_PREFIXES = ['@artifact:host/', 'artifact:host/'] as const;

function safeSegments(relative: string | undefined): string[] | undefined {
  try {
    return artifactSegments(relative);
  } catch {
    return undefined;
  }
}

function stripPrefix(value: string, prefixes: readonly string[]): string | undefined {
  for (const prefix of prefixes) {
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return undefined;
}

function relativeInsideRoot(path: Path.Path, root: string, candidate: string): string | undefined {
  if (!candidate || candidate.includes('\0') || !path.isAbsolute(candidate)) return undefined;
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  const normalized = relative.split(path.sep).join('/');
  return safeSegments(normalized)?.join('/');
}

function safeArtifactRoot(
  path: Path.Path,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory?: string,
): string | undefined {
  try {
    return artifactRoot(path, sessionId, environment, homeDirectory);
  } catch {
    return undefined;
  }
}

function safeHostRoot(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory?: string,
): string | undefined {
  try {
    return hostArtifactRoot(path, environment, homeDirectory);
  } catch {
    return undefined;
  }
}

function isWorkflowReadable(relative: string, workflowVisible?: ArtifactWorkflowVisibility): boolean {
  try {
    validateArtifactRead(relative, workflowVisible);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates canonical audit resource providers for session artifacts (`artifact.file`)
 * and personal/host artifacts (`host.artifact`). Both fail closed on invalid,
 * out-of-root, or unauthorized paths.
 */
export function createArtifactAuditProviders(
  path: Path.Path,
  options: ArtifactAuditProviderOptions,
): {
  readonly artifactFile: AuditResourceProvider;
  readonly hostArtifact: AuditResourceProvider;
} {
  const hostScope = options.hostScope ?? DEFAULT_HOST_SCOPE;

  const artifactFile: AuditResourceProvider = {
    kind: ARTIFACT_FILE_KIND,
    async canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined> {
      if (input.kind === ARTIFACT_FILE_KIND) {
        const scope = input.scope ?? options.sessionId;
        if (!scope || !/^[a-zA-Z0-9_-]+$/u.test(scope)) return undefined;
        if (scope !== options.sessionId) {
          const authorized = (await options.linked?.().catch(() => undefined))?.some((link) => link.id === scope);
          if (!authorized) return undefined;
        }
        const segments = safeSegments(input.id ?? input.path);
        if (!segments) return undefined;
        return { kind: ARTIFACT_FILE_KIND, scope, id: segments.join('/') };
      }

      if (input.kind === 'file' && typeof input.path === 'string' && options.sessionId) {
        if (stripPrefix(input.path, HOST_ARTIFACT_PREFIXES) !== undefined) return undefined;
        const prefixed = stripPrefix(input.path, ARTIFACT_PREFIXES);
        if (prefixed !== undefined) {
          const segments = safeSegments(prefixed);
          if (!segments) return undefined;
          return { kind: ARTIFACT_FILE_KIND, scope: options.sessionId, id: segments.join('/') };
        }
        const root = safeArtifactRoot(path, options.sessionId, options.environment, options.homeDirectory);
        if (!root) return undefined;
        const relative = relativeInsideRoot(path, root, input.path);
        if (!relative) return undefined;
        return { kind: ARTIFACT_FILE_KIND, scope: options.sessionId, id: relative };
      }

      return undefined;
    },

    async canRead(ref: AuditResourceRef): Promise<boolean> {
      if (ref.kind !== ARTIFACT_FILE_KIND || !ref.scope || !ref.id) return false;
      if (ref.scope !== options.sessionId) {
        const authorized = (await options.linked?.().catch(() => undefined))?.some((link) => link.id === ref.scope);
        if (!authorized) return false;
      }
      return isWorkflowReadable(ref.id, options.workflowVisible);
    },
  };

  const hostArtifact: AuditResourceProvider = {
    kind: HOST_ARTIFACT_KIND,
    async canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined> {
      if (input.kind === HOST_ARTIFACT_KIND) {
        const scope = input.scope ?? hostScope;
        if (scope !== hostScope) return undefined;
        const segments = safeSegments(input.id ?? input.path);
        if (!segments) return undefined;
        return { kind: HOST_ARTIFACT_KIND, scope: hostScope, id: segments.join('/') };
      }

      if (input.kind === 'file' && typeof input.path === 'string') {
        const prefixed = stripPrefix(input.path, HOST_ARTIFACT_PREFIXES);
        if (prefixed !== undefined) {
          const segments = safeSegments(prefixed);
          if (!segments) return undefined;
          return { kind: HOST_ARTIFACT_KIND, scope: hostScope, id: segments.join('/') };
        }
        const root = safeHostRoot(path, options.environment, options.homeDirectory);
        if (!root) return undefined;
        const relative = relativeInsideRoot(path, root, input.path);
        if (!relative) return undefined;
        return { kind: HOST_ARTIFACT_KIND, scope: hostScope, id: relative };
      }

      return undefined;
    },

    async canRead(ref: AuditResourceRef): Promise<boolean> {
      if (ref.kind !== HOST_ARTIFACT_KIND || ref.scope !== hostScope || !ref.id) return false;
      return safeSegments(ref.id) !== undefined;
    },
  };

  return { artifactFile, hostArtifact };
}
