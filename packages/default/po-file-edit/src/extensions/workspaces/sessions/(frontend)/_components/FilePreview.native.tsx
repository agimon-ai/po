import { t, useT } from '@agimon-ai/po-core/native';
import { encodeBase64 } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { CodeBlock, Markdown, type MarkdownImageLoader } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../../generated/client.native';
import type { FileEditsWorkingView } from '../../../../../types/fileEditsApi';
import { files } from '../_lib/filesStore.native';

const MEDIA = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|mp3|wav|m4a|ogg|mp4|mov|webm|pdf)$/iu;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const URL_OR_ANCHOR = /^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/iu;

export function isMediaPath(path: string): boolean {
  return MEDIA.test(path);
}

/** One media file's bytes through the package's guarded file route, as base64 with its content type. */
async function fetchMedia(
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Promise<{ data: string; type: string }> {
  const result = await api.session(sessionId).file({ query: { path }, signal });
  if (!result.ok)
    throw new Error(
      result.error ||
        t('fileEdit.ui.mediaCouldNotBeLoadedValue1', 'Media could not be loaded ({value1}).', {
          value1: result.status,
        }),
    );
  const size = Number(result.response.headers.get('content-length'));
  if (size > MAX_MEDIA_BYTES)
    throw new Error(t('fileEdit.ui.thisMediaIsTooLargeToPreview', 'This media is too large to preview.'));
  const bytes = new Uint8Array(await result.response.arrayBuffer());
  if (bytes.length > MAX_MEDIA_BYTES)
    throw new Error(t('fileEdit.ui.thisMediaIsTooLargeToPreview', 'This media is too large to preview.'));
  const type = result.response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!/^(?:image\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf)$/u.test(type))
    throw new Error(t('fileEdit.ui.thisMediaTypeCannotBePreviewed', 'This media type cannot be previewed.'));
  return { data: encodeBase64(bytes), type };
}

/** A Markdown image path, read against the document's own folder as GitHub reads it. */
function documentRelative(documentPath: string, source: string): string {
  if (source.startsWith('/')) return source;
  const parts = documentPath.split('/').slice(0, -1);
  for (const segment of source.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment !== '.' && segment !== '') parts.push(segment);
  }
  return parts.join('/');
}
function SessionMedia({
  sessionId,
  path,
  renderMediaPreview,
}: Pick<WebPluginSlotProps, 'sessionId' | 'renderMediaPreview'> & { path: string }) {
  const t = useT();
  const [loaded, setLoaded] = useState<{
    sessionId: string;
    path: string;
    data?: string;
    type?: string;
    error?: string;
  }>();
  useEffect(() => {
    if (sessionId === null) return;
    const controller = new AbortController();
    void (async () => {
      const { data, type } = await fetchMedia(sessionId, path, controller.signal);
      if (!controller.signal.aborted) setLoaded({ sessionId, path, type, data });
    })().catch((failure: unknown) => {
      if (!controller.signal.aborted)
        setLoaded({ sessionId, path, error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => controller.abort();
  }, [sessionId, path]);
  const current = loaded?.sessionId === sessionId && loaded.path === path ? loaded : undefined;
  if (!current?.data)
    return (
      <Text accessibilityRole={current?.error ? 'alert' : 'text'} style={current?.error ? styles.error : styles.meta}>
        {current?.error ?? t('fileEdit.ui.loadingMedia', 'Loading media...')}
      </Text>
    );
  return renderMediaPreview ? (
    <>
      {renderMediaPreview({
        key: `file-media-${sessionId}-${path}`,
        data: current.data,
        mimeType: current.type!,
        title: path,
        path,
      })}
    </>
  ) : (
    <Text style={styles.error}>
      {t('fileEdit.ui.thisHostCannotDisplayThisMediaPreview', 'This host cannot display this media preview.')}
    </Text>
  );
}

/** One document's requested images, invalidated only by their own file revisions. */
function markdownImages(sessionId: string | null, documentPath: string) {
  const loaded = new Map<string, { stamp: string; asset?: ReturnType<MarkdownImageLoader> }>();
  const stamp = (imagePath: string) => {
    const session = files.select(files.store.state, sessionId);
    const item = session.items.find((entry) => entry.path === imagePath || entry.relPath === imagePath);
    return JSON.stringify([item?.count, item?.at, session.detail[imagePath]?.working.hash]);
  };
  const load: MarkdownImageLoader = async (source) => {
    if (sessionId === null || URL_OR_ANCHOR.test(source))
      throw new Error(t('fileEdit.ui.thisImageCannotBeLoaded', 'This image cannot be loaded.'));
    const imagePath = documentRelative(documentPath, source);
    let image = loaded.get(imagePath);
    if (!image) {
      image = { stamp: stamp(imagePath) };
      loaded.set(imagePath, image);
    }
    // A relevant update restarts image effects; unchanged assets retain their existing bytes.
    const cached = image;
    cached.asset ??= fetchMedia(sessionId, imagePath, new AbortController().signal)
      .then((media) => {
        if (!media.type.startsWith('image/'))
          throw new Error(t('fileEdit.ui.thisFileIsNotAnImage', 'This file is not an image.'));
        return { url: `data:${media.type};base64,${media.data}`, dispose: () => {} };
      })
      .catch((error: unknown) => {
        cached.asset = undefined;
        throw error;
      });
    return cached.asset;
  };
  let snapshot = load;
  const subscribe = (listener: () => void) => {
    const subscription = files.store.subscribe(() => {
      let changed = false;
      for (const [imagePath, image] of loaded) {
        const next = stamp(imagePath);
        if (next === image.stamp) continue;
        loaded.set(imagePath, { stamp: next });
        changed = true;
      }
      if (changed) {
        snapshot = (source) => load(source);
        listener();
      }
    });
    return () => subscription.unsubscribe();
  };
  return { subscribe, snapshot: () => snapshot };
}

function MarkdownPreview({
  path,
  working,
  sessionId,
  fileTabFor,
  openTransientTab,
}: WebPluginSlotProps & { path: string; working: FileEditsWorkingView }) {
  const images = useMemo(() => markdownImages(sessionId, path), [sessionId, path]);
  const loadImage = useSyncExternalStore(images.subscribe, images.snapshot);
  return (
    <Markdown
      text={working.content}
      onFileLink={(file) => {
        const tab = fileTabFor(file);
        return tab ? () => openTransientTab(tab) : undefined;
      }}
      loadImage={loadImage}
    />
  );
}

/** Rendering is separate from reading: only the guarded package API supplies file content or bytes. */
export function FilePreview({
  path,
  working,
  initialPage,
  ...props
}: WebPluginSlotProps & {
  path: string;
  working: FileEditsWorkingView;
  /** Reading pages a code view opens with, so a revealed line is already drawn. */
  initialPage?: number;
}) {
  const t = useT();
  if (MEDIA.test(path))
    return <SessionMedia sessionId={props.sessionId} path={path} renderMediaPreview={props.renderMediaPreview} />;
  if (working.unavailable)
    return (
      <Text style={styles.meta}>
        {working.reason ?? t('fileEdit.ui.thisFileCannotBeShown', 'this file cannot be shown')}
      </Text>
    );
  if (/\.html?$/iu.test(path))
    return props.renderFilePreview ? (
      <View style={styles.html}>
        {props.renderFilePreview({ key: `file-html-${props.sessionId}-${path}`, html: working.content, title: path })}
      </View>
    ) : (
      <Text style={styles.error}>
        {t('fileEdit.ui.thisHostCannotDisplayHTMLPreviews', 'This host cannot display HTML previews.')}
      </Text>
    );
  if (/\.(?:md|markdown)$/iu.test(path))
    return <MarkdownPreview key={working.hash} {...props} path={path} working={working} />;
  return <CodeBlock text={working.content} language={path.split('.').at(-1)} initialPage={initialPage} />;
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  html: { minHeight: theme.spacing(90) },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontSize: theme.fontSize.sm, color: theme.colors.red },
}));
