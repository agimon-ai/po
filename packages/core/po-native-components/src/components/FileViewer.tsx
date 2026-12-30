import { useT } from '@agimon-ai/po-core/native';
import {
  type BoundedFileSource,
  fileKind,
  filePreviewMode,
  modifiedLabel,
  sizeLabel,
  type FileTextPreview,
} from '@agimon-ai/po-web-components/text';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CloseIcon, DownloadIcon } from '../icons/icons';
import { fileKindLabel } from '../lib/fileKindLabel';
import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import { CopyButton } from './CopyButton';
import { EmptyState } from './EmptyState';
import { FilePreview, type FilePreviewProps } from './FilePreview';
import type { MarkdownImageLoader } from './Markdown';

/** Sealed inline media preview cap: larger files offer immediate chunked Save file handoff. */
const MAX_INLINE_MEDIA_BYTES = 5 * 1024 * 1024;
const TOUCH_TARGET_MIN = 44;

export interface BoundedFileSaveOptions {
  /** Resets status and aborts any in-flight save whenever the target file changes. */
  key: string;
  disabled?: boolean;
  prepareSave?: (signal: AbortSignal) => Promise<BoundedFileSource>;
  nativeSaveFile?: (source: BoundedFileSource) => Promise<void>;
}

export interface BoundedFileSaveState {
  canSave: boolean;
  saving: boolean;
  note?: string;
  failed?: string;
  save: () => Promise<void>;
  cancel: () => void;
}

/** Single-flight bounded save lifecycle shared by the file viewer and the selection sheet. */
export function useBoundedFileSave({
  key,
  disabled,
  prepareSave,
  nativeSaveFile,
}: BoundedFileSaveOptions): BoundedFileSaveState {
  const t = useT();
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const [download, setDownload] = useState<{ key: string; saving?: boolean; note?: string; failed?: string }>();
  const own = download?.key === key ? download : undefined;

  useEffect(
    () => () => {
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    },
    [key],
  );

  const canSave = nativeSaveFile !== undefined && prepareSave !== undefined;
  const saving = own?.saving === true;

  const save = async () => {
    if (disabled || !nativeSaveFile || !prepareSave || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    // A retry keeps the failure on screen with its button busy, as the approved Retrying target shows.
    setDownload({ key, saving: true, failed: own?.failed });
    try {
      const file = await prepareSave(controller.signal);
      if (controller.signal.aborted || controllerRef.current !== controller) return;
      await nativeSaveFile(file);
      if (!controller.signal.aborted && controllerRef.current === controller)
        setDownload({ key, note: t('nativeComponents.fileViewer.saved', 'Saved.') });
    } catch (error) {
      if (!controller.signal.aborted && controllerRef.current === controller)
        setDownload({ key, failed: error instanceof Error ? error.message : String(error) });
    } finally {
      if (controllerRef.current === controller) controllerRef.current = undefined;
    }
  };

  const cancel = () => {
    controllerRef.current?.abort();
    controllerRef.current = undefined;
    setDownload({ key, note: t('nativeComponents.fileViewer.cancelled', 'Download cancelled.') });
  };

  return {
    canSave,
    saving,
    note: own?.note,
    failed: own?.failed,
    save,
    cancel,
  };
}

interface Loaded {
  key: string;
  preview?: FileTextPreview;
  error?: string;
  media?: { data: string; mimeType: string };
  mediaError?: string;
}

export interface FileViewerProps {
  path: string;
  /** The listed file, for its size and modified time; changes to it reload the preview. */
  item?: { size: number; modifiedAt: number };
  /** Keeps this folder's previews and downloads apart from another folder's file with the same path. */
  scopeKey: string;
  loadPreview: (signal: AbortSignal) => Promise<FileTextPreview>;
  /** Whole small media, base64 encoded by the owner. */
  loadMedia?: (signal: AbortSignal) => Promise<{ data: string; mimeType: string }>;
  /** A bounded source the host saves; without it there is no download. */
  prepareSave?: (signal: AbortSignal) => Promise<BoundedFileSource>;
  nativeSaveFile?: (source: BoundedFileSource) => Promise<void>;
  renderFilePreview?: FilePreviewProps['renderFilePreview'];
  renderMediaPreview?: FilePreviewProps['renderMediaPreview'];
  /** Loads relative or scoped inline images inside Markdown previews. */
  loadImage?: MarkdownImageLoader;
  /** The native top bar of the tab screen; absent in older hosts, where the viewer draws its own header. */
  setTabHeader?: (header: { subtitle?: string; action?: ReactNode }) => void;
  onOpenPath: (path: string) => void;
  /** Above the preview, such as the owner's move action. */
  actions?: ReactNode;
  note?: string;
  /** Shown instead of the preview when the owner cannot read files, such as an unavailable session. */
  unavailable?: string;
  /** Shown instead of the preview, such as an EmptyState for a folder, a missing file or a failed read. */
  status?: ReactNode;
}

/** One file on the phone: header or top-bar download, the bounded preview, and the path strip. */
export function FileViewer(props: FileViewerProps) {
  const t = useT();
  const { path, item, scopeKey, loadPreview, loadMedia, prepareSave, setTabHeader, unavailable, status } = props;
  const hasStatus = status !== undefined && status !== null;
  const version = `${item?.modifiedAt ?? ''}:${item?.size ?? ''}`;
  const downloadKey = `${scopeKey}:${path}`;
  const key = `${downloadKey}:${version}`;
  const [loaded, setLoaded] = useState<Loaded>();
  // Bumped by Try again after a failed read, so the effect reads the file once more.
  const [attempt, setAttempt] = useState(0);
  // The owner's loaders change identity each render; the effect reads the latest through a ref.
  const loaders = useRef({ loadPreview, loadMedia });
  useEffect(() => {
    loaders.current = { loadPreview, loadMedia };
  });
  const showsMedia = props.renderMediaPreview !== undefined;
  const oversizedMedia = filePreviewMode(path) === 'media' && item !== undefined && item.size > MAX_INLINE_MEDIA_BYTES;
  useEffect(() => {
    if (unavailable || hasStatus) return;
    const controller = new AbortController();
    void loaders.current
      .loadPreview(controller.signal)
      .then(async (preview) => {
        if (controller.signal.aborted) return;
        setLoaded({ key, preview });
        const media = loaders.current.loadMedia;
        if (filePreviewMode(path) !== 'media' || !showsMedia || !media || oversizedMedia) return;
        try {
          const bytes = await media(controller.signal);
          if (!controller.signal.aborted) setLoaded({ key, preview, media: bytes });
        } catch (error) {
          if (!controller.signal.aborted)
            setLoaded({ key, preview, mediaError: error instanceof Error ? error.message : String(error) });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setLoaded({ key, error: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [path, key, showsMedia, oversizedMedia, unavailable, hasStatus, attempt]);
  const current = loaded?.key === key ? loaded : undefined;
  const {
    canSave,
    saving,
    note: downloadNote,
    failed: downloadFailed,
    save,
    cancel,
  } = useBoundedFileSave({
    key: downloadKey,
    disabled: Boolean(unavailable),
    prepareSave,
    nativeSaveFile: props.nativeSaveFile,
  });
  const ownDownload =
    downloadNote !== undefined || downloadFailed !== undefined || saving
      ? { key: downloadKey, saving, note: downloadNote, failed: downloadFailed }
      : undefined;
  // The top bar's control outlives this render; it reaches the latest handlers through a ref synced after commit.
  const handlers = useRef({ save, cancel });
  useEffect(() => {
    handlers.current = { save, cancel };
  });
  // Once the host's media view is showing, it names and saves the media in the top bar; the viewer speaks otherwise.
  const media = filePreviewMode(path) === 'media' && showsMedia && current?.media !== undefined;
  const subtitle = `${fileKindLabel(fileKind(path), t)}${item ? ` · ${sizeLabel(item.size)}` : ''}`;
  const offline = unavailable !== undefined;
  useEffect(() => {
    if (!setTabHeader || media) return;
    setTabHeader({
      subtitle,
      action: canSave ? (
        <Button
          variant="ghost"
          size="icon"
          disabled={offline}
          style={styles.minTouch}
          accessibilityLabel={
            saving
              ? t('nativeComponents.fileViewer.cancelDownload', 'Cancel download')
              : t('nativeComponents.fileViewer.download', 'Download')
          }
          onPress={() => (saving ? handlers.current.cancel() : void handlers.current.save())}
        >
          {saving ? <CloseIcon color="hi" /> : <DownloadIcon color="hi" />}
        </Button>
      ) : undefined,
    });
  }, [setTabHeader, media, subtitle, canSave, saving, offline]);
  const note = ownDownload?.failed ? (
    <EmptyState
      size="compact"
      surface="plain"
      tone="error"
      title={t('nativeComponents.fileViewer.saveFailed', "Couldn't save this file")}
      description={ownDownload.failed}
      action={{
        label: t('nativeComponents.fileViewer.retry', 'Try again'),
        onAction: () => void save(),
        loading: saving,
      }}
    />
  ) : ownDownload?.note ? (
    <Text accessibilityLiveRegion="polite" style={styles.meta}>
      {ownDownload.note}
    </Text>
  ) : null;
  const body = hasStatus ? (
    status
  ) : unavailable ? (
    <EmptyState title={unavailable} />
  ) : current?.error ? (
    <EmptyState
      tone="error"
      title={t('nativeComponents.fileViewer.loadFailed', "Couldn't load this file")}
      description={current.error}
      action={{ label: t('nativeComponents.fileViewer.retry', 'Try again'), onAction: () => setAttempt((n) => n + 1) }}
    />
  ) : current?.preview ? (
    <FilePreview
      preview={current.preview}
      scopeKey={scopeKey}
      renderFilePreview={props.renderFilePreview}
      renderMediaPreview={props.renderMediaPreview}
      media={current.media}
      mediaError={current.mediaError}
      mediaSave={
        filePreviewMode(path) === 'media'
          ? {
              size: item?.size,
              kindLabel: fileKindLabel(fileKind(path), t),
              oversized: oversizedMedia,
              canSave,
              saving,
              disabled: offline,
              onSave: () => void save(),
              onCancel: cancel,
            }
          : undefined
      }
      loadImage={props.loadImage}
      onOpen={props.onOpenPath}
    />
  ) : (
    <Text style={styles.meta}>{t('nativeComponents.fileViewer.reading', 'Reading this file...')}</Text>
  );
  return (
    <View style={styles.screen}>
      {props.actions}
      {props.note ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {props.note}
        </Text>
      ) : null}
      {media ? (
        <View style={styles.stage}>{body}</View>
      ) : (
        <ScrollView style={styles.stage} contentContainerStyle={styles.content}>
          {setTabHeader ? null : (
            <FileViewerHeader
              path={path}
              size={item?.size}
              saving={saving}
              canSave={canSave}
              disabled={offline}
              onDownload={() => void save()}
              onCancel={cancel}
            />
          )}
          {note}
          {body}
        </ScrollView>
      )}
      <FilePathStrip path={path} modifiedAt={item?.modifiedAt} />
    </View>
  );
}

/** Where the file lives and when it last changed, pinned under the preview. */
export function FilePathStrip({ path, modifiedAt }: { path: string; modifiedAt?: number }) {
  // Read once per mount: a preview left open past midnight keeps its first label, which is still true then.
  const [now] = useState(Date.now);
  const t = useT();
  return (
    <View style={styles.strip}>
      <Text selectable numberOfLines={1} ellipsizeMode="middle" style={[styles.path, styles.stripPath]}>
        {path}
      </Text>
      <CopyButton text={path} label={t('nativeComponents.fileViewer.pathLabel', 'path')} />
      {modifiedAt === undefined ? null : <Text style={styles.meta}>{modifiedLabel(modifiedAt, now)}</Text>}
    </View>
  );
}

/** The viewer's quiet header: where the file lives, what it is, and the one action on it. */
export function FileViewerHeader({
  path,
  size,
  saving,
  canSave,
  disabled,
  onDownload,
  onCancel,
}: {
  path: string;
  size?: number;
  saving: boolean;
  canSave: boolean;
  disabled: boolean;
  onDownload: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.header}>
      <View style={styles.label}>
        <Text selectable numberOfLines={1} ellipsizeMode="middle" style={styles.path}>
          {path}
        </Text>
        <Text style={styles.meta}>
          {fileKindLabel(fileKind(path), t)}
          {size === undefined ? '' : ` · ${sizeLabel(size)}`}
          {canSave ? '' : ` · ${t('nativeComponents.fileViewer.cannotSave', 'This host cannot save downloads.')}`}
        </Text>
      </View>
      {canSave && saving ? (
        <Button variant="ghost" size="sm" onPress={onCancel} style={styles.minTouch}>
          {t('nativeComponents.fileViewer.cancel', 'Cancel')}
        </Button>
      ) : null}
      {canSave ? (
        <Button variant="outline" size="sm" disabled={saving || disabled} onPress={onDownload} style={styles.minTouch}>
          {t('nativeComponents.fileViewer.download', 'Download')}
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme, rt) => ({
  screen: { flex: 1 },
  stage: { flex: 1 },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(2),
    paddingBottom: theme.spacing(2) + rt.insets.bottom,
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  stripPath: { flexShrink: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingBottom: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  label: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  path: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
}));
