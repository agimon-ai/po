import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { TransientTab } from '@agimon-ai/po-core/web';
import {
  Button,
  CloseIcon,
  CopyButton,
  DownloadIcon,
  EmptyState,
  fontOf,
  LockIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, type ScrollViewInstance, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { FileEditsPreviewView } from '../../../../../../types/fileEditsApi';
import { FilePreview, isMediaPath } from '../../_components/FilePreview.native';
import { fileTabId } from '../../_lib/fileIdentity';
import { fetchFilePreview, prepareFileSave } from '../../_lib/filesApi.native';

// Older app builds lack this export; the strip then leaves the path selectable without a copy control.
const HostCopyButton: typeof CopyButton | undefined = CopyButton;

/** What the subtitle calls a file, from its extension; the same words as the artifacts preview. */
function fileKind(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase() ?? '';
  if (extension === 'md' || extension === 'markdown') return 'Markdown';
  if (extension === 'html' || extension === 'htm') return 'HTML';
  if (isMediaPath(path)) return 'Media';
  return extension === '' || extension === path.toLowerCase() ? 'Text' : extension.toUpperCase();
}

/** CodeBlock's reading page: this many lines or characters, whichever ends first. */
const PAGE_LINES = 12;
const PAGE_CHARACTERS = 640;

/**
 * The reading pages a code view needs to draw line `line`, and how many lines those pages show, so the
 * preview can open far enough and scroll to the line's share of the drawn height.
 */
export function revealPage(content: string, line: number): { page: number; line: number; visibleLines: number } {
  const lines = content.split('\n');
  const target = Math.min(Math.max(line, 1), lines.length);
  const end = lines.slice(0, target).join('\n').length;
  const page = Math.max(1, Math.ceil(target / PAGE_LINES), Math.ceil(end / PAGE_CHARACTERS));
  const visibleLines = Math.min(
    content.slice(0, PAGE_CHARACTERS * page).split('\n').length,
    PAGE_LINES * page,
    lines.length,
  );
  return { page, line: target, visibleLines };
}

/**
 * An unchanged file, read-only, laid out as the artifacts preview: what it is and its one action in
 * the top bar, the content padded below, and where it lives pinned at the bottom. Unchanged files are
 * admitted only by the package's guarded preview route.
 */
export function FilePreviewPanel({
  filePath,
  reveal,
  ...props
}: WebPluginSlotProps & { filePath: string; reveal?: TransientTab['reveal'] }) {
  const t = useT();
  const scroller = useRef<ScrollViewInstance>(null);
  const revealed = useRef<string>(undefined);
  const [loaded, setLoaded] = useState<{
    sessionId: string;
    path: string;
    preview?: FileEditsPreviewView;
    error?: string;
    /** A 403: the route refused the path, a limit to name rather than a failure to retry. */
    denied?: boolean;
    attempt: number;
  }>();
  // Bumped by Try again; the effect reads the file once more.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (props.sessionId === null) return;
    const sessionId = props.sessionId;
    let cancelled = false;
    void fetchFilePreview(sessionId, filePath)
      .then((result) => {
        if (!cancelled)
          setLoaded(
            result.ok
              ? { sessionId, path: filePath, preview: result.preview, attempt }
              : { sessionId, path: filePath, error: result.error, denied: result.status === 403, attempt },
          );
      })
      .catch((failure: unknown) => {
        if (!cancelled)
          setLoaded({
            sessionId,
            path: filePath,
            error: failure instanceof Error ? failure.message : String(failure),
            attempt,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [props.sessionId, filePath, attempt]);
  const current = loaded?.path === filePath && loaded.sessionId === props.sessionId ? loaded : undefined;
  const working = current?.preview?.working;
  const revealLine = reveal?.line;
  // Only the paged code view reveals a line; Markdown, HTML and media open at their top.
  const target = useMemo(
    () =>
      revealLine === undefined ||
      working === undefined ||
      working.unavailable ||
      isMediaPath(filePath) ||
      /\.(?:md|markdown|html?)$/iu.test(filePath)
        ? undefined
        : revealPage(working.content, revealLine),
    [revealLine, working, filePath],
  );
  const controller = useRef<AbortController | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string>();
  const [saveFailed, setSaveFailed] = useState<string>();
  useEffect(() => () => controller.current?.abort(), [props.sessionId, filePath]);
  const save = async () => {
    if (props.sessionId === null || !props.nativeSaveFile || controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setSaving(true);
    setNote(undefined);
    try {
      await props.nativeSaveFile(await prepareFileSave(props.sessionId, filePath, active.signal));
      if (!active.signal.aborted) {
        setSaveFailed(undefined);
        setNote(t('fileEdit.ui.downloadSaved', 'Saved.'));
      }
    } catch (error) {
      if (!active.signal.aborted) setSaveFailed(error instanceof Error ? error.message : String(error));
    } finally {
      if (controller.current === active) controller.current = undefined;
      setSaving(false);
    }
  };
  const cancel = () => {
    controller.current?.abort();
    controller.current = undefined;
    setSaving(false);
    setSaveFailed(undefined);
    setNote(t('fileEdit.ui.downloadCancelled', 'Download cancelled.'));
  };
  // The top bar's control outlives this render; it reaches the latest handlers through a ref synced after commit.
  const handlers = useRef({ save, cancel });
  useEffect(() => {
    handlers.current = { save, cancel };
  });
  const { setTabHeader } = props;
  const canSave = props.nativeSaveFile !== undefined;
  const offline = props.sessionId === null;
  // The host's media view names and saves media in the top bar itself.
  const media = isMediaPath(filePath) && props.renderMediaPreview !== undefined;
  const subtitle = `${fileKind(filePath)} · Unchanged`;
  useEffect(() => {
    if (!setTabHeader || media) return;
    setTabHeader({
      subtitle,
      action: canSave ? (
        <Button
          variant="ghost"
          size="icon"
          disabled={offline}
          accessibilityLabel={
            saving
              ? t('fileEdit.ui.cancelDownloadAction', 'Cancel download')
              : t('fileEdit.ui.downloadAction', 'Download')
          }
          onPress={() => (saving ? handlers.current.cancel() : void handlers.current.save())}
        >
          {saving ? <CloseIcon color="hi" /> : <DownloadIcon color="hi" />}
        </Button>
      ) : undefined,
    });
  }, [setTabHeader, media, subtitle, canSave, saving, offline, t]);
  const relPath = current?.preview?.relPath ?? filePath;
  const retrying = current !== undefined && current.attempt !== attempt;
  const body = offline ? (
    <EmptyState title={t('fileEdit.ui.theSessionIsUnavailable', 'The session is unavailable.')} />
  ) : current?.error && current.denied ? (
    <EmptyState
      icon={<LockIcon size={20} />}
      title={t('fileEdit.ui.previewDenied', "This file can't be opened here")}
      description={current.error}
    />
  ) : current?.error ? (
    <EmptyState
      tone="error"
      title={t('fileEdit.ui.previewFailed', "Couldn't load this file")}
      description={current.error}
      action={{
        label: t('fileEdit.ui.tryAgain', 'Try again'),
        onAction: () => setAttempt((value) => value + 1),
        loading: retrying,
      }}
    />
  ) : current?.preview ? (
    <FilePreview
      {...props}
      path={current.preview.relPath}
      working={current.preview.working}
      initialPage={target?.page}
    />
  ) : (
    <Text style={styles.meta}>{t('fileEdit.ui.readingThisFilePreview', 'Reading this file...')}</Text>
  );
  return (
    <View style={styles.screen}>
      {media ? (
        <View style={styles.stage}>{body}</View>
      ) : (
        <ScrollView
          ref={scroller}
          style={styles.stage}
          contentContainerStyle={styles.content}
          onContentSizeChange={(_, height) => {
            // Once per file and line: scroll to the line's share of the drawn code, then leave the reader alone.
            if (target === undefined || revealed.current === `${filePath}:${String(reveal?.line)}`) return;
            revealed.current = `${filePath}:${String(reveal?.line)}`;
            scroller.current?.scrollTo({ y: (height * (target.line - 1)) / target.visibleLines, animated: false });
          }}
        >
          {setTabHeader ? null : (
            <View style={styles.header}>
              <Text style={[styles.meta, styles.headerLabel]}>{subtitle}</Text>
              {canSave && saving ? (
                <Button variant="ghost" size="sm" onPress={cancel}>
                  {t('fileEdit.ui.cancelAction', 'Cancel')}
                </Button>
              ) : null}
              {canSave ? (
                <Button variant="outline" size="sm" disabled={saving || offline} onPress={() => void save()}>
                  {t('fileEdit.ui.downloadAction', 'Download')}
                </Button>
              ) : null}
            </View>
          )}
          {saveFailed ? (
            <EmptyState
              size="compact"
              surface="plain"
              tone="error"
              title={t('fileEdit.ui.saveFailed', "Couldn't save this file")}
              description={saveFailed}
              action={{
                label: t('fileEdit.ui.tryAgain', 'Try again'),
                onAction: () => void save(),
                loading: saving,
              }}
            />
          ) : note ? (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {note}
            </Text>
          ) : null}
          {body}
        </ScrollView>
      )}
      <View style={styles.strip}>
        <Text selectable numberOfLines={1} ellipsizeMode="middle" style={[styles.path, styles.stripPath]}>
          {relPath}
        </Text>
        {HostCopyButton ? <HostCopyButton text={relPath} label={t('fileEdit.ui.path', 'path')} /> : null}
      </View>
    </View>
  );
}

export function filePreviewTab(filePath: string, reveal?: TransientTab['reveal']): TransientTab {
  return {
    id: `${fileTabId(filePath)}-preview`,
    label: filePath.split('/').at(-1) ?? filePath,
    panel: (props: WebPluginSlotProps) => <FilePreviewPanel {...props} filePath={filePath} reveal={reveal} />,
    ...(reveal === undefined ? {} : { reveal }),
  };
}

const styles = StyleSheet.create((theme: PoNativeTheme, rt) => ({
  screen: { flex: 1 },
  stage: { flex: 1 },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingBottom: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  headerLabel: { flex: 1 },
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
  path: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
