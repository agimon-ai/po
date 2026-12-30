import { createApiClient, sessionApiAddress, type ApiResponseOf, type ApiRoutes } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { api } from '../../../../../../../generated/client';
import type { RepositoryVideoItem } from '../_components/VideosArtifactSource';
import { basenameOf } from './videoAssetsApi';
import { isRepositoryCompositionPath } from './videoProjects';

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

export function createVideoProject(sessionId: string, title: string, signal?: AbortSignal) {
  return api.session(sessionId).createProject({ body: { title }, signal });
}

export async function searchRepositoryVideos(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; items: RepositoryVideoItem[]; bounded: boolean } | { ok: false; error: string }> {
  try {
    const result = await filesHostApi.session(sessionId).search({ query: { q: '.hyperframes.html' }, signal });
    if (!result.ok) return { ok: false, error: result.error || `Could not search repository (${result.status}).` };
    const seen = new Set<string>();
    const items: RepositoryVideoItem[] = [];
    for (const file of result.data.files) {
      if (!isRepositoryCompositionPath(file) || seen.has(file)) continue;
      seen.add(file);
      items.push({ path: file, name: basenameOf(file) });
    }
    return { ok: true, items, bounded: result.data.files.length >= 200 };
  } catch (reason) {
    return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
  }
}
