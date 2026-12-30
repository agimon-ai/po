import type { ApiTransport } from '@agimon-ai/po-core/web';

import { AUTHOR_ARTIFACT_PREFIX } from '../../../../../constants/author';
import { AuthorConflictError } from '../../../../../dataTypes/AuthorConflictError';

/** Session artifacts are read-only in every Author view; editors and Save follow this one check. */
export function isReadOnlyAuthorPath(path: string): boolean {
  return path.startsWith(AUTHOR_ARTIFACT_PREFIX);
}

/** Web and native commit text, encoded images and serialized documents through this one conditional save. */
export async function saveAuthorFileBytes(
  transport: ApiTransport,
  url: string,
  path: string,
  body: NonNullable<Parameters<ApiTransport>[1]>['body'],
  expectedSha256: string,
  signal?: AbortSignal,
): Promise<string> {
  if (isReadOnlyAuthorPath(path)) throw new Error('Artifacts are read-only.');
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('This Author view has no valid source digest.');
  const response = await transport(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-SHA256': expectedSha256 },
    body,
    // React Native and DOM declarations differ on onabort, but fetch accepts the original signal.
    signal: signal as NonNullable<Parameters<ApiTransport>[1]>['signal'],
  });
  if (response.status === 409) throw new AuthorConflictError({ path });
  if (!response.ok) throw new Error(`Author save failed (${String(response.status)})`);
  const digest = response.headers.get('X-File-SHA256');
  if (digest === null || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Author save returned an invalid digest.');
  return digest;
}
