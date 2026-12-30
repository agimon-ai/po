import {
  apiResponse,
  type ApiRoutes,
  createApiClient,
  nativeApiTransport,
  sessionApiAddress,
} from '@agimon-ai/po-core/native';

import { api } from '../../../../../../../generated/client.native';
import { VIDEO_ARTIFACT_PREFIX, type VideoImportAssetInput } from '../../../../../../types/videoEditor';
import type { NativeMediaCandidate } from '../_components/VideoAssets.native';
import type { NativeRepositoryVideoItem } from '../_components/VideosArtifactSource.native';
import { isAllowedMediaPath } from './videoFilter';
import { isRepositoryCompositionPath } from './videoProjects';

const artifactNativeApi = createApiClient(
  {
    list: {
      method: 'GET',
      path: '/',
      query: ['scope'],
      response: apiResponse<{
        items: { path: string; name?: string; size?: number; modifiedAt: number }[];
      }>(),
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: nativeApiTransport,
    sessionAddress: sessionApiAddress,
  },
);

const filesNativeApi = createApiClient(
  {
    search: {
      method: 'GET',
      path: '/',
      query: ['q'],
      response: apiResponse<{ files: string[] }>(),
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'files',
    transport: nativeApiTransport,
    sessionAddress: sessionApiAddress,
  },
);

export function basenameOfNative(scopedPath: string): string {
  const clean = scopedPath.startsWith(VIDEO_ARTIFACT_PREFIX)
    ? scopedPath.slice(VIDEO_ARTIFACT_PREFIX.length)
    : scopedPath;
  const slash = clean.lastIndexOf('/');
  return slash < 0 ? clean : clean.slice(slash + 1);
}

export function listProjectAssetsNative(sessionId: string, path: string, signal?: AbortSignal) {
  return api.session(sessionId).assets({ query: { path }, signal });
}

export function importProjectAssetNative(sessionId: string, body: VideoImportAssetInput, signal?: AbortSignal) {
  return api.session(sessionId).importAsset({ body, signal });
}

export function createVideoProjectNative(sessionId: string, title: string, signal?: AbortSignal) {
  return api.session(sessionId).createProject({ body: { title }, signal });
}

export function readRenderStatusNative(sessionId: string, path: string, signal?: AbortSignal) {
  return api.session(sessionId).renderStatus({ query: { path }, signal });
}

export function startRenderNative(sessionId: string, body: { path: string; jobId: string }, signal?: AbortSignal) {
  return api.session(sessionId).startRender({ body, signal });
}

export function cancelRenderNative(sessionId: string, body: { path: string; jobId: string }, signal?: AbortSignal) {
  return api.session(sessionId).cancelRender({ body, signal });
}

export async function listSessionArtifactMediaNative(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: NativeMediaCandidate[] } | { ok: false; error: string }> {
  try {
    const result = await artifactNativeApi.session(sessionId).list({ query: { scope: 'artifacts' }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not load session artifacts (${result.status}).` };
    const sorted = [...result.data.items].sort((left, right) => right.modifiedAt - left.modifiedAt);
    const items: NativeMediaCandidate[] = sorted
      .filter((item) => isAllowedMediaPath(item.path))
      .map((item) => ({
        source: `${VIDEO_ARTIFACT_PREFIX}${item.path}`,
        path: item.path,
        name: item.name ?? basenameOfNative(item.path),
        scope: 'artifact' as const,
        size: item.size,
      }));
    return { ok: true, items };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}

export async function searchWorkspaceMediaNative(
  sessionId: string,
  query: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: NativeMediaCandidate[] } | { ok: false; error: string }> {
  try {
    const result = await filesNativeApi.session(sessionId).search({ query: { q: query.trim() }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not search workspace files (${result.status}).` };
    const items: NativeMediaCandidate[] = result.data.files
      .filter((file) => !file.endsWith('/') && isAllowedMediaPath(file))
      .map((file) => ({
        source: file,
        path: file,
        name: basenameOfNative(file),
        scope: 'workspace' as const,
      }));
    return { ok: true, items };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}

export async function searchRepositoryVideosNative(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: NativeRepositoryVideoItem[]; bounded: boolean } | { ok: false; error: string }> {
  try {
    const result = await filesNativeApi.session(sessionId).search({ query: { q: '.hyperframes.html' }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not search repository (${result.status}).` };
    const seen = new Set<string>();
    const items: NativeRepositoryVideoItem[] = [];
    for (const file of result.data.files) {
      if (!isRepositoryCompositionPath(file) || seen.has(file)) continue;
      seen.add(file);
      items.push({ path: file, name: basenameOfNative(file) });
    }
    return { ok: true, items, bounded: result.data.files.length >= 200 };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}
