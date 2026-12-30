import type { SlotDeclaration, TransientTab } from '@agimon-ai/po-core/web';

import { MAX_RENDER_IMAGE_BYTES, RENDER_IMAGE_CHUNK_BYTES } from '../../../../../constants/renderImages';
import { RenderImageSessionError } from '../../../../../dataTypes/RenderImageSessionError';
import type { RenderImage, RenderImageMetadata, RenderImagesPage } from '../../../../../types/renderImages';

/** A multi-host client holds `<hostId>/<sessionId>`; the owning host answers with its own local session id. */
function sameSession(sessionId: string, answered: string): boolean {
  return sessionId.slice(sessionId.indexOf('/') + 1) === answered;
}

type ImageResponse<T> = { ok: true; data: T } | { ok: false; status: number; error: string };
type Translate = (key: string, fallback: string) => string;

/** Host storage messages describe states the person can't act on, so they stay on the server. */
function imageFailure(status: number, fallback: string, t: Translate): Error {
  if (status === 413)
    return new Error(t('styleSystem.ui.thisStoryImageIsTooLargeToShow', 'This story image is too large to show.'));
  if (status === 503)
    return new Error(
      t('styleSystem.ui.storyImageStorageIsNotAvailable', "Story image storage isn't available right now."),
    );
  return new Error(fallback);
}

/** A rejected transport call gets the operation's own copy; the raw reason stays on `cause` for debugging. */
async function request<T>(call: () => Promise<T>, signal: AbortSignal, fallback: string, t: Translate): Promise<T> {
  try {
    return await call();
  } catch (reason) {
    throw new Error(
      signal.aborted
        ? t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.')
        : fallback,
      { cause: reason },
    );
  }
}
interface SavedRendersApi {
  renders(input: {
    query: { limit: string; cursor: string };
    signal: AbortSignal;
  }): Promise<ImageResponse<RenderImagesPage>>;
  render(input: {
    query: { id: string; offset?: string; count?: string; sourceSha256?: string };
    signal: AbortSignal;
  }): Promise<ImageResponse<RenderImage>>;
}

/** Both transports read only saved PNGs. They never request a story build. */
export async function readRenderImage(
  client: SavedRendersApi,
  sessionId: string,
  id: string,
  signal: AbortSignal,
  bounded = false,
  t: Translate = (_key, fallback) => fallback,
): Promise<RenderImage | null> {
  if (bounded) return readRenderImageChunks(client, sessionId, id, signal, t);
  const fallback = t('styleSystem.ui.thisStoryImageCouldNotBeLoaded', 'This story image could not be loaded.');
  const result = await request(() => client.render({ query: { id }, signal }), signal, fallback, t);
  if (signal.aborted)
    throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
  if (!result.ok) {
    if (result.status === 404) return null;
    throw imageFailure(result.status, fallback, t);
  }
  if (!sameSession(sessionId, result.data.sessionId) || result.data.id !== id)
    throw new RenderImageSessionError({
      message: t(
        'styleSystem.ui.storyImageBelongsToAnotherSessionOr',
        'Story image belongs to another session or capture.',
      ),
    });
  if (result.data.mimeType !== 'image/png')
    throw new Error(t('styleSystem.ui.theSavedStoryImageIsNotA', 'The saved story image is not a PNG.'));
  return result.data;
}

/** Chunk alignment permits Base64 concatenation without browser or Node globals on native. */
async function readRenderImageChunks(
  client: SavedRendersApi,
  sessionId: string,
  id: string,
  signal: AbortSignal,
  t: Translate = (_key, fallback) => fallback,
): Promise<RenderImage | null> {
  let first: RenderImage | undefined;
  let offset = 0;
  const parts: string[] = [];
  const fallback = t('styleSystem.ui.thisStoryImageCouldNotBeLoaded', 'This story image could not be loaded.');
  do {
    if (signal.aborted)
      throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
    const result = await request(
      () =>
        client.render({
          query: {
            id,
            offset: String(offset),
            count: String(RENDER_IMAGE_CHUNK_BYTES),
            ...(first?.sourceSha256 ? { sourceSha256: first.sourceSha256 } : {}),
          },
          signal,
        }),
      signal,
      fallback,
      t,
    );
    if (signal.aborted)
      throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
    if (!result.ok) {
      if (result.status === 404 && !first) return null;
      throw imageFailure(result.status, fallback, t);
    }
    const image = result.data;
    if (!sameSession(sessionId, image.sessionId) || image.id !== id)
      throw new RenderImageSessionError({
        message: t(
          'styleSystem.ui.storyImageBelongsToAnotherSessionOr',
          'Story image belongs to another session or capture.',
        ),
      });
    if (
      image.mimeType !== 'image/png' ||
      typeof image.sourceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(image.sourceSha256) ||
      !Number.isSafeInteger(image.byteLength) ||
      image.byteLength < 24 ||
      image.byteLength > MAX_RENDER_IMAGE_BYTES ||
      image.offset !== offset ||
      (first && (image.sourceSha256 !== first.sourceSha256 || image.byteLength !== first.byteLength))
    )
      throw new Error(
        t('styleSystem.ui.theSavedStoryImageChangedOrIts', 'The saved story image changed or its chunk is invalid.'),
      );
    const length = Math.min(RENDER_IMAGE_CHUNK_BYTES, image.byteLength - offset);
    if (
      typeof image.data !== 'string' ||
      image.data.length !== 4 * Math.ceil(length / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(image.data) ||
      image.data.endsWith('=') !== (length % 3 !== 0) ||
      image.data.endsWith('==') !== (length % 3 === 1)
    )
      throw new Error(
        t('styleSystem.ui.theSavedStoryImageChunkIsIncomplete', 'The saved story image chunk is incomplete.'),
      );
    first ??= image;
    parts.push(image.data);
    offset += length;
  } while (offset < first.byteLength);
  return { ...first, data: parts.join('') };
}

export async function readRenderImagesPage(
  client: SavedRendersApi,
  sessionId: string,
  cursor: string,
  signal: AbortSignal,
  bounded = false,
  t: Translate = (_key, fallback) => fallback,
) {
  const fallback = t('styleSystem.ui.storyImagesCouldNotBeLoaded', 'Story images could not be loaded.');
  const result = await request(() => client.renders({ query: { limit: '6', cursor }, signal }), signal, fallback, t);
  if (signal.aborted)
    throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
  if (!result.ok) throw imageFailure(result.status, fallback, t);
  if (!sameSession(sessionId, result.data.sessionId))
    throw new Error(
      t('styleSystem.ui.storyImageHistoryBelongsToAnotherSession', 'Story image history belongs to another session.'),
    );
  if (result.data.items.length > 6)
    throw new Error(t('styleSystem.ui.storyImagePageExceedsItsLimit', 'Story image page exceeds its limit.'));
  const reads = await Promise.all(
    result.data.items.map(async (item) => {
      try {
        return { image: await readRenderImage(client, sessionId, item.id, signal, bounded, t), error: undefined };
      } catch (reason) {
        if (signal.aborted)
          throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
        if (reason instanceof RenderImageSessionError) throw reason;
        return {
          image: item,
          error:
            reason instanceof Error
              ? reason.message
              : t('styleSystem.ui.aStoryImageCouldNotBeLoaded', 'A story image could not be loaded.'),
        };
      }
    }),
  );
  const images: (RenderImageMetadata & { data?: string })[] = reads.flatMap(({ image }) => (image ? [image] : []));
  return { images, nextCursor: result.data.nextCursor, error: reads.find(({ error }) => error !== undefined)?.error };
}

export interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
}

/** Optional Author contribution, matching the artifact panel's open-source slot. */
export const authorSourceActionSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

export async function promoteRenderImage(
  client: {
    promoteRender(input: {
      body: { id: string };
      signal: AbortSignal;
    }): Promise<ImageResponse<{ sessionId: string; path: string }>>;
  },
  sessionId: string,
  id: string,
  signal: AbortSignal,
  t: Translate = (_key, fallback) => fallback,
) {
  const fallback = t(
    'styleSystem.ui.thisStoryImageCouldNotBeOpenedInAuthor',
    "This story image couldn't be opened in Author.",
  );
  const result = await request(() => client.promoteRender({ body: { id }, signal }), signal, fallback, t);
  if (signal.aborted)
    throw new Error(t('styleSystem.ui.storyImageRequestWasCancelled', 'Story image request was cancelled.'));
  if (!result.ok) throw imageFailure(result.status, fallback, t);
  const { path } = result.data;
  if (
    !sameSession(sessionId, result.data.sessionId) ||
    !/^artifact:style-system-renders\/[a-z0-9-]+\.png$/u.test(path) ||
    !path.endsWith(`-${id.slice(0, 8)}.png`)
  )
    throw new Error(
      t(
        'styleSystem.ui.copiedStoryImageBelongsToAnotherSession',
        'Copied story image belongs to another session or capture.',
      ),
    );
  return { sessionId, path };
}
