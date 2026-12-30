import { createApiClient, sessionApiAddress, type ApiResponseOf, type ApiRoutes } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { api } from '../../../../../../../generated/client';
import { VIDEO_ARTIFACT_PREFIX, type VideoImportAssetInput } from '../../../../../../types/videoEditor';
import type { MediaCandidate } from '../_components/VideoAssets';
import { isAllowedMediaPath } from './videoFilter';

const artifactHostApi = createApiClient(
  {
    list: {
      method: 'GET',
      path: '/',
      query: ['scope'],
      response: undefined as unknown as ApiResponseOf<{
        items: { path: string; name?: string; size?: number; modifiedAt: number }[];
      }>,
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: (input, init) => browserTransport.fetch(input, init),
    sessionAddress: sessionApiAddress,
  },
);

const filesHostApi = createApiClient(
  {
    search: {
      method: 'GET',
      path: '/',
      query: ['q'],
      response: undefined as unknown as ApiResponseOf<{ files: string[] }>,
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'files',
    transport: (input, init) => browserTransport.fetch(input, init),
    sessionAddress: sessionApiAddress,
  },
);

export function basenameOf(scopedPath: string): string {
  const clean = scopedPath.startsWith(VIDEO_ARTIFACT_PREFIX)
    ? scopedPath.slice(VIDEO_ARTIFACT_PREFIX.length)
    : scopedPath;
  const slash = clean.lastIndexOf('/');
  return slash < 0 ? clean : clean.slice(slash + 1);
}

export function listProjectAssets(sessionId: string, path: string, signal?: AbortSignal) {
  return api.session(sessionId).assets({ query: { path }, signal });
}

export function importProjectAsset(sessionId: string, body: VideoImportAssetInput, signal?: AbortSignal) {
  return api.session(sessionId).importAsset({ body, signal });
}

export async function listSessionArtifactMedia(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: MediaCandidate[] } | { ok: false; error: string }> {
  try {
    const result = await artifactHostApi.session(sessionId).list({ query: { scope: 'artifacts' }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not load session artifacts (${result.status}).` };
    const sorted = [...result.data.items].sort((left, right) => right.modifiedAt - left.modifiedAt);
    const items: MediaCandidate[] = sorted
      .filter((item) => isAllowedMediaPath(item.path))
      .map((item) => ({
        source: `${VIDEO_ARTIFACT_PREFIX}${item.path}`,
        path: item.path,
        name: item.name ?? basenameOf(item.path),
        scope: 'artifact' as const,
        size: item.size,
      }));
    return { ok: true, items };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}

export async function searchWorkspaceMedia(
  sessionId: string,
  query: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: MediaCandidate[] } | { ok: false; error: string }> {
  try {
    const result = await filesHostApi.session(sessionId).search({ query: { q: query.trim() }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not search workspace files (${result.status}).` };
    const items: MediaCandidate[] = result.data.files
      .filter((file) => !file.endsWith('/') && isAllowedMediaPath(file))
      .map((file) => ({
        source: file,
        path: file,
        name: basenameOf(file),
        scope: 'workspace' as const,
      }));
    return { ok: true, items };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}

export type ParsedArtifactDrop =
  | { kind: 'accept'; source: string; targetName: string }
  | { kind: 'foreign' }
  | { kind: 'ignore' };

/** Parses a Po drag payload (`PO_REFERENCE_DRAG_TYPE` JSON) for panel-level media drop. */
export function parseArtifactDrop(raw: string, sessionId: string): ParsedArtifactDrop {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'ignore' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'ignore' };
  const { sessionId: owner, reference } = parsed as Record<string, unknown>;
  if (typeof owner === 'string' && owner !== sessionId) return { kind: 'foreign' };
  if (typeof reference !== 'string' || reference.trim() === '') return { kind: 'ignore' };
  if (reference.startsWith('temporary:') || reference.startsWith('space:')) return { kind: 'ignore' };
  if (!isAllowedMediaPath(reference)) return { kind: 'ignore' };
  return { kind: 'accept', source: reference, targetName: basenameOf(reference) };
}
