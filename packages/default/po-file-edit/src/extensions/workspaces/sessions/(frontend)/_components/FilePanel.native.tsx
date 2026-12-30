import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  KebabIcon,
  Label,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Textarea,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReviewComment } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fileTabId } from '../_lib/fileIdentity';
import { deleteFile, fetchFileDetail, prepareFileSave, saveFileContent } from '../_lib/filesApi.native';
import {
  addComment,
  clearComments,
  files,
  markLoading,
  removeComment,
  storeDetail,
  storeError,
} from '../_lib/filesStore.native';
import { FileDiff } from './FileDiff.native';
import { FilePreview } from './FilePreview.native';

type Selection = Pick<ReviewComment, 'snippet' | 'side' | 'startLine' | 'endLine'>;

function ReviewSheet({
  selection,
  close,
  submit,
}: {
  selection: Selection;
  close: () => void;
  submit: (body: string, snippet: string) => void;
}) {
  const t = useT();
  const [body, setBody] = useState('');
  const [snippet, setSnippet] = useState(selection.snippet);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('fileEdit.ui.reviewComment', 'review comment')}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <Label>{t('fileEdit.ui.quotation', 'quotation')}</Label>
          <Textarea
            accessibilityLabel={t('fileEdit.ui.quotation', 'quotation')}
            value={snippet}
            onChangeText={setSnippet}
            rows={3}
          />
          <Label>{t('fileEdit.ui.comment', 'comment')}</Label>
          <Textarea
            accessibilityLabel={t('fileEdit.ui.comment', 'comment')}
            value={body}
            onChangeText={setBody}
            rows={3}
          />
          <View style={styles.actions}>
            <Button variant="ghost" onPress={close}>
              {t('fileEdit.ui.cancel', 'cancel')}
            </Button>
            <Button variant="primary" disabled={!body.trim()} onPress={() => submit(body.trim(), snippet)}>
              {t('fileEdit.ui.addComment', 'add comment')}
            </Button>
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Cache the selected file snapshot, not the session record or a freshly filtered comments array. */
function fileSnapshot(sessionId: string | null, filePath: string) {
  type FileState = {
    detail: ReturnType<typeof files.select>['detail'][string] | undefined;
    loading: boolean;
    error: string | undefined;
    revision: number;
    comments: readonly ReviewComment[];
  };
  let previous: FileState | undefined;
  return () => {
    const session = files.select(files.store.state, sessionId);
    const next: FileState = {
      detail: session.detail[filePath],
      loading: session.loading.includes(filePath),
      error: session.errors[filePath],
      revision: session.items.find((item) => item.path === filePath)?.count ?? 0,
      comments: session.comments.filter((comment) => comment.path === filePath),
    };
    if (
      previous &&
      previous.detail === next.detail &&
      previous.loading === next.loading &&
      previous.error === next.error &&
      previous.revision === next.revision &&
      previous.comments.length === next.comments.length &&
      previous.comments.every((comment, index) => comment === next.comments[index])
    )
      return previous;
    previous = next;
    return next;
  };
}

/** File writes retain the existing containment and stale-hash guards; deletion always asks first. */
export function FilePanel({ filePath, relPath, ...props }: WebPluginSlotProps & { filePath: string; relPath: string }) {
  const t = useT();
  const { sessionId, sendSessionFrame, closeTransientTab } = props;
  const subscribe = useCallback((listener: () => void) => {
    const subscription = files.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const snapshot = useMemo(() => fileSnapshot(sessionId, filePath), [sessionId, filePath]);
  const { detail, loading, error, revision, comments } = useSyncExternalStore(subscribe, snapshot);
  const working = detail?.working;
  const [view, setView] = useState('preview');
  const [source, setSource] = useState<string>();
  const [expanded, setExpanded] = useState<number>();
  const [selection, setSelection] = useState<Selection>();
  const [draft, setDraft] = useState<Selection>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  // One action that failed, with the step that repeats it; kept apart from the calm "saved" note.
  const [failure, setFailure] = useState<{ title: string; message: string; retry: () => void }>();
  const [reviewError, setReviewError] = useState<string>();
  // Bumped by Try again after a failed read, so the effect reads the history once more.
  const [attempt, setAttempt] = useState(0);
  const outside =
    relPath === '..' ||
    relPath.startsWith('../') ||
    relPath.startsWith('/') ||
    relPath.startsWith('..\\') ||
    /^[a-z]:[\\/]/iu.test(relPath);
  const writable = sessionId !== null && !outside && working !== undefined && !working.unavailable;
  useEffect(() => {
    if (sessionId === null) return;
    let cancelled = false;
    markLoading(sessionId, filePath);
    void fetchFileDetail(sessionId, filePath)
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          storeDetail(sessionId, result.detail);
          setSource(undefined);
          setNote(undefined);
          setFailure(undefined);
        } else storeError(sessionId, filePath, result.error);
      })
      .catch((failure: unknown) => {
        if (!cancelled) storeError(sessionId, filePath, failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, filePath, revision, attempt]);
  const failed = (title: string, retry: () => void) => (error: unknown) => {
    setNote(undefined);
    setFailure({ title, message: error instanceof Error ? error.message : String(error), retry });
  };

  const downloadController = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => downloadController.current?.abort(), [sessionId, relPath]);
  const download = async () => {
    if (sessionId === null || outside || busy || !props.nativeSaveFile) return;
    const controller = new AbortController();
    downloadController.current = controller;
    setBusy(true);
    setFailure(undefined);
    try {
      await props.nativeSaveFile(await prepareFileSave(sessionId, relPath, controller.signal));
      if (!controller.signal.aborted) setNote('saved');
    } catch (error) {
      if (!controller.signal.aborted)
        failed(t('fileEdit.ui.downloadFailed', "Couldn't download this file"), () => void download())(error);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!writable || sessionId === null || !working || source === undefined || busy) return;
    setBusy(true);
    setFailure(undefined);
    const saveFailed = failed(t('fileEdit.ui.saveFailed', "Couldn't save this file"), () => void save());
    try {
      const result = await saveFileContent(sessionId, filePath, working.hash, source);
      if (!result.ok) {
        saveFailed(result.error);
        return;
      }
      setNote('saved');
      const refreshed = await fetchFileDetail(sessionId, filePath);
      if (refreshed.ok) {
        storeDetail(sessionId, refreshed.detail);
        setSource(undefined);
      } else storeError(sessionId, filePath, refreshed.error);
    } catch (failure) {
      saveFailed(failure);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!writable || sessionId === null || busy) return;
    setBusy(true);
    setFailure(undefined);
    const deleteFailed = failed(t('fileEdit.ui.deleteFailed', "Couldn't delete this file"), () => void remove());
    try {
      const result = await deleteFile(sessionId, filePath);
      if (!result.ok) {
        deleteFailed(result.error);
        setConfirmingDelete(false);
      } else {
        setConfirmingDelete(false);
        closeTransientTab(fileTabId(filePath));
      }
    } catch (failure) {
      deleteFailed(failure);
      setConfirmingDelete(false);
    } finally {
      setBusy(false);
    }
  };
  const sendReview = () => {
    if (sessionId === null || comments.length === 0) return;
    const message =
      `I left ${comments.length} review ${comments.length === 1 ? 'comment' : 'comments'} on files you changed. Please address them.\n\n` +
      comments
        .map((comment) => {
          const anchor =
            comment.startLine === undefined
              ? comment.relPath
              : comment.side === 'old'
                ? `${comment.relPath} (removed line ${comment.startLine})`
                : `${comment.relPath}:${comment.startLine}`;
          return `### ${anchor}\n\n${comment.snippet
            .split('\n')
            .slice(0, 20)
            .join('\n')
            .slice(0, 2000)
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n')}\n\n${comment.body.trim()}`;
        })
        .join('\n\n');
    try {
      sendSessionFrame(sessionId, { type: 'follow_up', message });
      clearComments(sessionId, filePath);
      setReviewError(undefined);
    } catch (failure) {
      setReviewError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <ScrollView testID="files-file-panel" contentContainerStyle={styles.panel}>
      <View style={styles.header}>
        <Text selectable style={styles.path}>
          {relPath}
        </Text>
        <DropdownMenu>
          <DropdownMenuTrigger
            variant="ghost"
            size="icon"
            accessibilityLabel={t('fileEdit.ui.fileActions', 'file actions')}
          >
            <KebabIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              disabled={sessionId === null || outside || busy || !props.nativeSaveFile}
              onSelect={() => void download()}
            >
              {t('fileEdit.ui.download', 'download')}
            </DropdownMenuItem>
            {busy ? (
              <DropdownMenuItem onSelect={() => downloadController.current?.abort()}>
                {t('fileEdit.ui.cancelDownload', 'cancel download')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem disabled={!writable} onSelect={() => setView('edit')}>
              {t('fileEdit.ui.edit', 'edit')}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" disabled={!writable} onSelect={() => setConfirmingDelete(true)}>
              {t('fileEdit.ui.delete', 'delete')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => closeTransientTab(fileTabId(filePath))}>
              {t('fileEdit.ui.close', 'close')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </View>
      {failure ? (
        <EmptyState
          size="compact"
          surface="plain"
          tone="error"
          title={failure.title}
          description={failure.message}
          action={{ label: t('fileEdit.ui.tryAgain', 'Try again'), onAction: failure.retry, loading: busy }}
        />
      ) : view !== 'edit' && note === 'saved' ? (
        <Text style={styles.success}>{t('fileEdit.ui.saved', 'saved')}</Text>
      ) : null}
      <SegmentedControl
        accessibilityLabel={t('fileEdit.ui.fileView', 'file view')}
        options={[
          {
            value: 'preview',
            get label() {
              return t('fileEdit.ui.preview', 'preview');
            },
          },
          {
            value: 'diff',
            get label() {
              return t('fileEdit.ui.diff', 'diff');
            },
          },
        ]}
        value={view}
        onValueChange={setView}
      />
      {view === 'edit' ? <Text style={styles.meta}>{t('fileEdit.ui.editing', 'editing')}</Text> : null}
      {loading && !detail ? (
        <Text style={styles.meta}>{t('fileEdit.ui.readingThisFileSHistory', "reading this file's history…")}</Text>
      ) : null}
      {error ? (
        <EmptyState
          tone="error"
          title={t('fileEdit.ui.historyFailed', "Couldn't load this file")}
          description={error}
          action={{
            label: t('fileEdit.ui.tryAgain', 'Try again'),
            onAction: () => setAttempt((value) => value + 1),
            loading: loading,
          }}
        />
      ) : null}
      {detail ? (
        view === 'diff' ? (
          <>
            <Text style={styles.meta}>
              +{detail.cumulative.additions} -{detail.cumulative.removals}
            </Text>
            {detail.cumulative.note ? <Text style={styles.meta}>{detail.cumulative.note}</Text> : null}
            {detail.cumulative.hunks ? (
              <FileDiff key={`${sessionId}:${filePath}`} hunks={detail.cumulative.hunks} comment={setDraft} />
            ) : null}
            <Text style={styles.title}>
              {t('fileEdit.ui.value1ChangesThisSession', '{value1} changes this session', {
                value1: detail.versions.length,
              })}
            </Text>
            {detail.versions.map((version) => (
              <View key={version.index}>
                <Button
                  variant="ghost"
                  accessibilityState={{ expanded: expanded === version.index }}
                  onPress={() => setExpanded(expanded === version.index ? undefined : version.index)}
                >
                  #{version.index} {t(`fileEdit.ui.tool.${version.tool}`, version.tool)} +{version.additions} -
                  {version.removals}
                  {version.origin === 'scan' ? ` · ${t('fileEdit.ui.noBaseline', 'no baseline')}` : ''}
                </Button>
                {expanded === version.index ? (
                  version.hunks ? (
                    <FileDiff key={`${sessionId}:${filePath}`} hunks={version.hunks} comment={setDraft} />
                  ) : (
                    <Text style={styles.meta}>{version.note ?? t('fileEdit.ui.nothingToShow', 'nothing to show')}</Text>
                  )
                ) : null}
              </View>
            ))}
          </>
        ) : view === 'edit' ? (
          <>
            {writable ? (
              <>
                <Textarea
                  accessibilityLabel={t('fileEdit.ui.fileSource', 'file source')}
                  value={source ?? working?.content ?? ''}
                  onChangeText={setSource}
                  rows={12}
                  onSelectionChange={(event) => {
                    const content = source ?? working?.content ?? '';
                    const { start, end } = event.nativeEvent.selection;
                    setSelection(
                      end > start
                        ? {
                            snippet: content.slice(start, end),
                            startLine: content.slice(0, start).split('\n').length,
                            endLine: content.slice(0, end).split('\n').length,
                          }
                        : undefined,
                    );
                  }}
                />
                <View style={styles.actions}>
                  <Button variant="primary" disabled={source === undefined || busy} onPress={() => void save()}>
                    {t('fileEdit.ui.saveToDisk', 'save to disk')}
                  </Button>
                  <Button variant="ghost" disabled={source === undefined} onPress={() => setSource(undefined)}>
                    {t('fileEdit.ui.discardEdits', 'discard edits')}
                  </Button>
                </View>
                <Button variant="ghost" disabled={!selection} onPress={() => setDraft(selection)}>
                  {t('fileEdit.ui.commentOnSelection', 'comment on selection')}
                </Button>
              </>
            ) : (
              <Text style={styles.meta}>
                {working?.reason ?? t('fileEdit.ui.thisFileCannotBeEdited', 'this file cannot be edited')}
              </Text>
            )}
            {note === 'saved' ? <Text style={styles.success}>{t('fileEdit.ui.saved', 'saved')}</Text> : null}
          </>
        ) : working ? (
          <FilePreview {...props} path={relPath} working={{ ...working, content: source ?? working.content }} />
        ) : null
      ) : null}
      {detail && sessionId !== null ? (
        <Button variant="ghost" onPress={() => setDraft({ snippet: '' })}>
          {t('fileEdit.ui.addReviewComment', 'add review comment')}
        </Button>
      ) : null}
      {comments.length ? (
        <View style={styles.diff}>
          <Button variant="outline" disabled={sessionId === null} onPress={sendReview}>
            {t('fileEdit.ui.sendReviewValue1', 'send review ({value1})', { value1: comments.length })}
          </Button>
          {reviewError ? (
            <EmptyState
              size="compact"
              surface="plain"
              tone="error"
              title={t('fileEdit.ui.reviewNotSent', "Couldn't send the review")}
              description={reviewError}
              action={{ label: t('fileEdit.ui.tryAgain', 'Try again'), onAction: sendReview }}
            />
          ) : null}
          {comments.map((comment) => (
            <View key={comment.id}>
              <Text style={styles.meta}>
                {comment.relPath}
                {comment.startLine === undefined ? '' : `:${comment.startLine}`} · {comment.body}
              </Text>
              <Button
                variant="ghost"
                onPress={() => {
                  if (sessionId !== null) removeComment(sessionId, comment.id);
                }}
              >
                {t('fileEdit.ui.removeComment', 'remove comment')}
              </Button>
            </View>
          ))}
        </View>
      ) : null}
      {draft ? (
        <ReviewSheet
          selection={draft}
          close={() => setDraft(undefined)}
          submit={(body, snippet) => {
            if (sessionId !== null)
              addComment(sessionId, {
                id: `${filePath}:${draft.side ?? 'new'}:${draft.startLine ?? 0}:${comments.length}:${body.length}`,
                path: filePath,
                relPath,
                ...draft,
                snippet,
                body,
              });
            setDraft(undefined);
          }}
        />
      ) : null}
      {confirmingDelete ? (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) setConfirmingDelete(false);
          }}
        >
          <SheetContent>
            <SheetHeader>
              <SheetTitle>{t('fileEdit.ui.deleteFile', 'delete file')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <Text style={styles.meta}>
                {t(
                  'fileEdit.ui.thisRemovesValue1FromDiskItCannotBeUndoneHere',
                  'This removes {value1} from disk. It cannot be undone here.',
                  { value1: relPath },
                )}
              </Text>
              <View style={styles.actions}>
                <Button variant="ghost" onPress={() => setConfirmingDelete(false)}>
                  {t('fileEdit.ui.cancel', 'cancel')}
                </Button>
                <Button variant="danger" disabled={!writable || busy} onPress={() => void remove()}>
                  {t('fileEdit.ui.delete', 'delete')}
                </Button>
              </View>
            </SheetBody>
          </SheetContent>
        </Sheet>
      ) : null}
    </ScrollView>
  );
}

export function fileTab(filePath: string, relPath: string): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: fileTabId(filePath),
    label: relPath.split('/').at(-1) ?? relPath,
    panel: (props) => <FilePanel {...props} filePath={filePath} relPath={relPath} />,
  };
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { padding: theme.spacing(4), gap: theme.spacing(3) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  diff: { gap: theme.spacing(2) },
  title: { fontSize: theme.fontSize.base, fontWeight: '600', color: theme.colors.hi },
  path: { flex: 1, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.base, color: theme.colors.hi },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
  success: { fontSize: theme.fontSize.sm, color: theme.colors.green },
}));
