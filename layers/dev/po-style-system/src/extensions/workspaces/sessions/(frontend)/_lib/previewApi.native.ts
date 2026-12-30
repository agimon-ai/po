import { t } from '@agimon-ai/po-core/native';

import { styleSystemPreview as api } from '../../../../../../generated/client.native';
import type {
  BuildStoryPreviewRequest,
  BuildStoryPreviewView,
  ExportStoryPreviewImageView,
  StoryPreviewMetadataRequest,
  StoryPreviewMetadataView,
} from '../../../../../types/previewApi';
import type { StyleSystemCatalogRequest, StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';

export type PreviewFailure = { ok: false; error: string; detail: string };

/** Operation copy for the person; the server's text, often a compile error, stays reachable as detail. */
export function errorMessage(result: { status: number; error: string }, fallback: string): PreviewFailure {
  return {
    ok: false,
    error:
      result.status === 0
        ? t('styleSystem.ui.thePreviewServiceIsUnreachable', 'The preview service is unreachable.')
        : fallback,
    detail:
      result.error === ''
        ? t('styleSystem.ui.serviceStatus', 'The preview service answered {status}.', { status: result.status })
        : result.error,
  };
}

export async function styleSystemCatalog(
  sessionId: string,
  request: StyleSystemCatalogRequest = {},
): Promise<{ ok: true; catalog: StyleSystemCatalogView } | PreviewFailure> {
  const result = await api.session(sessionId).catalog({ body: request });
  return result.ok
    ? { ok: true, catalog: result.data }
    : errorMessage(result, t('styleSystem.ui.couldNotScanForStories', "Couldn't scan for stories."));
}

export async function storyMetadata(
  sessionId: string,
  request: StoryPreviewMetadataRequest,
): Promise<{ ok: true; metadata: StoryPreviewMetadataView } | PreviewFailure> {
  const result = await api.session(sessionId).metadata({ body: request });
  return result.ok
    ? { ok: true, metadata: result.data }
    : errorMessage(result, t('styleSystem.ui.couldNotReadThisStory', "Couldn't read this story."));
}

export async function buildPreview(
  sessionId: string,
  request: BuildStoryPreviewRequest,
): Promise<{ ok: true; preview: BuildStoryPreviewView } | PreviewFailure> {
  const result = await api.session(sessionId).build({ body: request });
  return result.ok
    ? { ok: true, preview: result.data }
    : errorMessage(result, t('styleSystem.ui.thePreviewDidNotBuild', 'The preview did not build.'));
}

export async function exportPreviewImage(
  sessionId: string,
  request: BuildStoryPreviewRequest,
): Promise<{ ok: true; image: ExportStoryPreviewImageView } | PreviewFailure> {
  const result = await api.session(sessionId).image({ body: request });
  return result.ok
    ? { ok: true, image: result.data }
    : errorMessage(result, t('styleSystem.ui.couldNotExportTheImage', "Couldn't export the image."));
}

export async function disposePreview(sessionId: string, handle: string): Promise<void> {
  await api.session(sessionId).dispose({ body: { handle } });
}
