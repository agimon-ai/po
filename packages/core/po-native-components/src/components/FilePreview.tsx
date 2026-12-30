import { useT } from '@agimon-ai/po-core/native';
import { fileAssetPath, filePreviewMode, sizeLabel, type FileTextPreview } from '@agimon-ai/po-web-components/text';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { Markdown, type MarkdownImageLoader } from './Markdown';

const TOUCH_TARGET_MIN = 44;

export interface MediaSaveFallback {
  size?: number;
  kindLabel?: string;
  oversized?: boolean;
  canSave: boolean;
  saving: boolean;
  disabled?: boolean;
  onSave: () => void;
  onCancel: () => void;
}

export interface FilePreviewProps {
  preview: FileTextPreview;
  /** Keeps host-rendered previews of one file apart from another folder's file with the same path. */
  scopeKey: string;
  /** The host's sandboxed HTML view, when it has one. */
  renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  /** The host's media view for bounded bytes the owner fetched. */
  renderMediaPreview?: (request: {
    key: string;
    data: string;
    mimeType: string;
    title?: string;
    path?: string;
  }) => ReactNode;
  media?: { data: string; mimeType: string };
  mediaError?: string;
  /** When inline media cannot render (such as > 5 MiB), offers an immediate bounded save action. */
  mediaSave?: MediaSaveFallback;
  /** Loads relative or scoped inline images inside Markdown previews. */
  loadImage?: MarkdownImageLoader;
  /** Opens a file the markdown links to, already resolved inside the same folder. */
  onOpen: (path: string) => void;
}

/** One file's bounded preview on the phone; the host receives only content the owner fetched through its route. */
export function FilePreview({
  preview,
  scopeKey,
  renderFilePreview,
  renderMediaPreview,
  media,
  mediaError,
  mediaSave,
  loadImage,
  onOpen,
}: FilePreviewProps) {
  const t = useT();
  const mode = filePreviewMode(preview.path);
  if (mode === 'media') {
    if (mediaSave?.oversized) {
      const details = [
        mediaSave.kindLabel,
        mediaSave.size === undefined ? undefined : sizeLabel(mediaSave.size),
        preview.mimeType,
      ]
        .filter((part): part is string => Boolean(part))
        .join(' · ');
      return (
        <View style={styles.fallback}>
          <Text style={styles.fallbackTitle}>
            {t('nativeComponents.filePreview.tooLargeTitle', 'Too large to preview inline')}
          </Text>
          {details ? <Text style={styles.meta}>{details}</Text> : null}
          <Text style={styles.meta}>
            {t(
              'nativeComponents.filePreview.tooLargeDetail',
              'Files over 5 MiB are saved in chunks instead of loading into memory.',
            )}
          </Text>
          {mediaSave.canSave ? (
            <View style={styles.actions}>
              <Button
                variant="primary"
                disabled={mediaSave.disabled}
                onPress={mediaSave.saving ? mediaSave.onCancel : mediaSave.onSave}
                style={styles.minTouch}
              >
                {mediaSave.saving
                  ? t('nativeComponents.fileViewer.cancelDownload', 'Cancel download')
                  : t('nativeComponents.filePreview.saveFile', 'Save file')}
              </Button>
            </View>
          ) : null}
        </View>
      );
    }
    if (mediaError)
      return (
        <View style={styles.fallback}>
          <Text accessibilityRole="alert" style={styles.error}>
            {mediaError}
          </Text>
          {mediaSave?.canSave ? (
            <View style={styles.actions}>
              <Button
                variant="primary"
                disabled={mediaSave.disabled}
                onPress={mediaSave.saving ? mediaSave.onCancel : mediaSave.onSave}
                style={styles.minTouch}
              >
                {mediaSave.saving
                  ? t('nativeComponents.fileViewer.cancelDownload', 'Cancel download')
                  : t('nativeComponents.filePreview.saveFile', 'Save file')}
              </Button>
            </View>
          ) : null}
        </View>
      );
    if (!renderMediaPreview)
      return (
        <Text style={styles.meta}>
          {t('nativeComponents.filePreview.noMedia', 'This host cannot display this media preview.')}
        </Text>
      );
    if (!media)
      return <Text style={styles.meta}>{t('nativeComponents.filePreview.loadingMedia', 'Loading media...')}</Text>;
    return (
      <>
        {renderMediaPreview({
          key: `file-media-${scopeKey}-${preview.path}`,
          title: preview.path,
          path: preview.path,
          data: media.data,
          mimeType: media.mimeType,
        })}
      </>
    );
  }
  if (preview.unavailable)
    return (
      <Text style={styles.meta}>
        {preview.reason ?? t('nativeComponents.filePreview.unavailable', 'This file cannot be previewed.')}
      </Text>
    );
  if (mode === 'html') {
    return renderFilePreview ? (
      <View style={styles.html}>
        {renderFilePreview({
          key: `file-html-${scopeKey}-${preview.path}`,
          html: preview.content,
          title: preview.path,
        })}
      </View>
    ) : (
      <Text style={styles.meta}>
        {t('nativeComponents.filePreview.noHtml', 'This host cannot display HTML previews.')}
      </Text>
    );
  }
  if (mode === 'markdown') {
    return (
      <Markdown
        text={preview.content}
        loadImage={loadImage}
        onFileLink={(path) => {
          try {
            const resolved = fileAssetPath(preview.path, path);
            return () => onOpen(resolved);
          } catch {
            // An out-of-folder or non-file link is not a file action.
            return undefined;
          }
        }}
      />
    );
  }
  if (mode === 'code') return <CodeBlock text={preview.content} language={preview.path.split('.').at(-1)} />;
  return (
    <Text selectable style={styles.text}>
      {preview.content}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  html: { flex: 1, minHeight: theme.spacing(90) },
  fallback: { gap: theme.spacing(2), alignItems: 'flex-start' },
  fallbackTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
  },
  actions: { flexDirection: 'row', gap: theme.spacing(2), paddingTop: theme.spacing(1) },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
  text: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
}));
