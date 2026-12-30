import {
  createApiClient,
  sessionApiAddress,
  t,
  type ApiTransport,
  type SpaceTransportBinding,
} from '@agimon-ai/po-core/web';
import { fileAssetPath, rangedFileBlob } from '@agimon-ai/po-web-components';

import { MAX_CONTENT_BYTES, MAX_RANGED_VIDEO_BYTES } from '../../../constants/space';
import { SpaceApiError, SpaceDenied, type SpaceApiErrorCode } from '../../../dataTypes/spaceApiErrors';
import { API_BASE_PATH, routes } from '../../../types/apiRoutes';
import type {
  SpaceFolder,
  SpaceListing,
  SpacePickerSession,
  SpacePreview,
  SpaceRestoreResult,
  SpaceSummary,
  SpaceTemplates,
  SpaceTemplatePin,
  SpaceTemplateRequest,
  SpaceTrashEntry,
  SpaceWriteResult,
} from '../../../types/space';
import { safeListing, spaceFailure } from './spaceDenied';
import { readBoundedSpaceTextResponse, type SpaceTextDocument } from './spaceSha256';

export const MAX_WEB_EDITABLE_TEXT_BYTES = 1024 * 1024;

function boundClient(transport: SpaceTransportBinding | undefined) {
  if (!transport) {
    throw new Error(t('space.error.hostUnavailable', 'The origin computer is unavailable or unpaired.'));
  }
  return createApiClient(routes, {
    scopes: ['host'] as const,
    basePath: API_BASE_PATH,
    transport: transport.request as ApiTransport,
    sessionAddress: sessionApiAddress,
  });
}

function localSessionId(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return sessionId.includes('/') ? sessionId.split('/').slice(1).join('/') : sessionId;
}

export async function fetchSpaces(signal: AbortSignal, transport?: SpaceTransportBinding): Promise<SpaceSummary[]> {
  const result = await boundClient(transport).host.spaces({ signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.spacesLoad', 'Spaces could not be loaded.'));
  return result.data.spaces;
}

export async function fetchSpaceTemplates(
  space: string,
  signal: AbortSignal,
  transport: SpaceTransportBinding,
): Promise<SpaceTemplates> {
  const result = await boundClient(transport).host.templates({ query: { space }, signal });
  if (!result.ok)
    throw spaceFailure(result, t('space.template.loadError', 'Could not load templates from this computer.'));
  return result.data;
}

export async function requestSpaceTemplate(
  input: SpaceTemplateRequest,
  signal: AbortSignal,
  transport: SpaceTransportBinding,
): Promise<{ path: string; pin?: SpaceTemplatePin }> {
  const response = await transport.request(boundClient(transport).host.fromTemplate.url(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { code?: string } | undefined;
    throw Object.assign(new Error('Space template request failed.'), { status: response.status, code: body?.code });
  }
  return (await response.json()) as { path: string; pin?: SpaceTemplatePin };
}

export async function createCustomSpace(
  label: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceSummary> {
  const result = await boundClient(transport).host.createSpace({ body: { label }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.spaceCreate', 'Space could not be created.'));
  return result.data.space;
}

export async function renameCustomSpace(
  id: string,
  label: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceSummary> {
  const result = await boundClient(transport).host.renameSpace({ params: { id }, body: { label }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.spaceRename', 'Space could not be renamed.'));
  return result.data.space;
}

export async function deleteCustomSpace(
  id: string,
  expectedInventoryDigest: string | undefined,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceTrashEntry> {
  const result = await boundClient(transport).host.deleteSpace({
    params: { id },
    query: expectedInventoryDigest ? { expectedInventoryDigest } : undefined,
    signal,
  });
  if (!result.ok) throw spaceFailure(result, t('space.error.spaceDelete', 'Space could not be deleted.'));
  return result.data.trashEntry;
}

export async function fetchSpaceFiles(
  space: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceListing> {
  const result = await boundClient(transport).host.list({ query: { space }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.filesLoad', 'Files could not be loaded.'));
  return safeListing(result.data, t('space.state.listFailed', "Couldn't load files."));
}

export async function fetchSpacePreview(
  space: string,
  path: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
  sessionId?: string | null,
): Promise<SpacePreview> {
  const client = boundClient(transport);
  const local = localSessionId(sessionId);
  const result = local
    ? await client.host.sessionPreview({ params: { sessionId: local }, query: { space, path }, signal })
    : await client.host.preview({ query: { space, path }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.fileRead', 'This file could not be read.'));
  return result.data;
}

export async function createSpaceFolder(
  space: string,
  path: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceFolder> {
  const result = await boundClient(transport).host.createFolder({ body: { space, path }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.folderCreate', 'Folder could not be created.'));
  return result.data.folder;
}

export async function writeSpaceFile(
  space: string,
  path: string,
  content: Uint8Array | Blob | string,
  options: { expectedSha256?: string; createOnly?: boolean } | undefined,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceWriteResult> {
  const client = boundClient(transport);
  const url = client.host.writeContent.url({ query: { space, path } });
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  if (options?.expectedSha256) headers['X-Expected-SHA256'] = options.expectedSha256;
  if (options?.createOnly) headers['X-Create-Only'] = 'true';
  const response = await transport!.request(url, { method: 'PUT', headers, body: content as BodyInit, signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string; code?: string } | undefined;
    const message = body?.error || t('space.error.fileWrite', 'File could not be saved.');
    if (response.status === 403 && (body?.code === 'read-only' || body?.code === 'read_only')) {
      throw new SpaceApiError({ message, status: 403, code: 'read_only' });
    }
    if (response.status === 401 || response.status === 403) {
      throw new SpaceDenied({ message, status: response.status });
    }
    const code: SpaceApiErrorCode =
      body?.code === 'exists' || (response.status === 409 && options?.createOnly)
        ? 'exists'
        : response.status === 409
          ? 'conflict'
          : response.status === 404
            ? 'not_found'
            : response.status === 413
              ? 'too_large'
              : 'unknown';
    throw new SpaceApiError({ message, status: response.status, code });
  }
  return (await response.json()) as SpaceWriteResult;
}

export async function renameSpaceEntry(
  space: string,
  fromPath: string,
  toPath: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<{ path: string; kind: 'file' | 'folder' }> {
  const result = await boundClient(transport).host.renameEntry({ body: { space, fromPath, toPath }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.entryRename', 'Item could not be renamed.'));
  return result.data;
}

export async function moveSpaceEntry(
  fromSpace: string,
  fromPath: string,
  toSpace: string,
  toPath: string | undefined,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<{ path: string; reference: string; partial?: string }> {
  const result = await boundClient(transport).host.moveEntry({
    body: { fromSpace, fromPath, toSpace, ...(toPath ? { toPath } : {}) },
    signal,
  });
  if (!result.ok) throw spaceFailure(result, t('space.error.entryMove', 'Item could not be moved.'));
  return result.data;
}

export async function deleteSpaceEntry(
  space: string,
  path: string,
  expectedInventoryDigest: string | undefined,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceTrashEntry> {
  const result = await boundClient(transport).host.deleteEntry({
    query: { space, path, ...(expectedInventoryDigest ? { expectedInventoryDigest } : {}) },
    signal,
  });
  if (!result.ok) throw spaceFailure(result, t('space.error.entryDelete', 'Item could not be deleted.'));
  return result.data.trashEntry;
}

export async function fetchSpaceTrash(
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceTrashEntry[]> {
  const result = await boundClient(transport).host.listTrash({ signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.trashLoad', 'Recently deleted could not be loaded.'));
  return result.data.entries;
}

export async function restoreSpaceTrash(
  entryId: string,
  options: { renameOnConflict?: boolean } | undefined,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpaceRestoreResult> {
  const result = await boundClient(transport).host.restoreTrash({
    params: { entryId },
    body: { renameOnConflict: options?.renameOnConflict === true },
    signal,
  });
  if (!result.ok) throw spaceFailure(result, t('space.error.trashRestore', 'Item could not be restored.'));
  return result.data;
}

export async function purgeSpaceTrash(
  entryId: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<void> {
  const result = await boundClient(transport).host.purgeTrash({ params: { entryId }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.trashPurge', 'Item could not be permanently removed.'));
}

export async function querySpacePickerSessions(
  spaceId: string,
  path: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
): Promise<SpacePickerSession[]> {
  const result = await boundClient(transport).host.pickerSessions({ body: { spaceId, path }, signal });
  if (!result.ok) throw spaceFailure(result, t('space.error.pickerLoad', 'Eligible sessions could not be checked.'));
  return result.data.sessions;
}

/** The file's bytes; videos past the single-read cap arrive in bounded ranges of one version. */
export async function spaceBlob(
  space: string,
  path: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
  sessionId?: string | null,
): Promise<Blob> {
  const client = boundClient(transport);
  const local = localSessionId(sessionId);
  const query = { space, path };
  const result = local
    ? await client.host.sessionContent({ params: { sessionId: local }, query, signal })
    : await client.host.content({ query, signal });
  if (result.ok) return result.response.blob();
  if (result.status !== 413) throw spaceFailure(result, t('space.error.fileLoad', 'This file could not be loaded.'));
  return rangedFileBlob(
    async (headers, partSignal) => {
      const part = local
        ? await client.host.sessionContent({ params: { sessionId: local }, query, headers, signal: partSignal })
        : await client.host.content({ query, headers, signal: partSignal });
      if (!part.ok) throw spaceFailure(part, t('space.error.fileLoad', 'This file could not be loaded.'));
      return part.response;
    },
    MAX_CONTENT_BYTES,
    MAX_RANGED_VIDEO_BYTES,
    signal,
  );
}

export async function readSpaceText(
  space: string,
  path: string,
  signal: AbortSignal,
  transport?: SpaceTransportBinding,
  maxBytes = MAX_WEB_EDITABLE_TEXT_BYTES,
): Promise<SpaceTextDocument> {
  const client = boundClient(transport);
  const result = await client.host.content({ query: { space, path }, signal });
  if (!result.ok) {
    throw spaceFailure(result, t('space.error.fileRead', 'This file could not be read.'));
  }
  return readBoundedSpaceTextResponse(result.response, maxBytes, {
    tooLarge: t(
      'space.error.fileTooLargeToEdit',
      'This file is too large to edit in Space. Open it read-only or in Files.',
    ),
    invalidUtf8: t('space.error.fileNotUtf8', 'This file is not valid UTF-8 text and cannot be edited here.'),
  });
}

export async function loadSpaceImage(
  space: string,
  documentPath: string,
  imagePath: string,
  transport?: SpaceTransportBinding,
  sessionId?: string | null,
) {
  const path = fileAssetPath(documentPath, imagePath);
  const blob = await spaceBlob(space, path, new AbortController().signal, transport, sessionId);
  if (!blob.type.startsWith('image/')) throw new Error(t('space.error.fileImage', 'This file is not an image.'));
  const url = URL.createObjectURL(blob);
  return { url, dispose: () => URL.revokeObjectURL(url), path };
}
