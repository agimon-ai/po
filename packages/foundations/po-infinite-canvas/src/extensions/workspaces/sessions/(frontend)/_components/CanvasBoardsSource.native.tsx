import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, EmptyState, fontOf, InfoStrip, PlusIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../../generated/client.native';
import {
  CANVAS_ARTIFACT_PREFIX,
  CANVAS_FILE_SUFFIX,
  CANVAS_TEMPORARY_PREFIX,
  CANVAS_UNTITLED_TITLE,
} from '../../../../../constants/infiniteCanvas';
import { CanvasNativeApiError } from '../../../../../dataTypes/canvasNativeApiErrors';
import type { ArtifactSourceActionProps, ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { boardName, workspaceBoards } from '../_lib/canvasBoardList';
import { canvasNativeChanges } from '../_lib/canvasChangedStore.native';

const TOUCH_TARGET_MIN = 44;
const MAX_NEW_BOARD_NAMES = 50;

export type NativeRepositoryBoards =
  | { status: 'loading' }
  | { status: 'ready'; paths: readonly string[] }
  | { status: 'failed'; message: string; httpStatus?: number };

export interface NativeCanvasBoardsApi {
  workspaceBoards(signal?: AbortSignal): Promise<string[]>;
  newBoard(signal?: AbortSignal): Promise<string>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function sessionCanvasBoardsNativeApi(sessionId: string): NativeCanvasBoardsApi {
  const client = api.session(sessionId);
  return {
    async workspaceBoards(signal) {
      const result = await client.boards(signal ? { signal } : {});
      if (!result.ok)
        throw new CanvasNativeApiError({
          message: result.error || `Could not list boards (${result.status}).`,
          status: result.status,
        });
      return result.data.boards;
    },
    async newBoard(signal) {
      const document = { version: 1, title: CANVAS_UNTITLED_TITLE, nodes: [], edges: [] };
      for (let attempt = 1; attempt <= MAX_NEW_BOARD_NAMES; attempt += 1) {
        const suffix = attempt === 1 ? '' : `-${attempt}`;
        const path = `${CANVAS_ARTIFACT_PREFIX}boards/untitled-board${suffix}${CANVAS_FILE_SUFFIX}`;
        const result = await client.create({ body: { path, document }, ...(signal ? { signal } : {}) });
        if (result.ok) return result.data.path;
        if (result.status !== 409) {
          throw new CanvasNativeApiError({
            message: result.error || `Could not create board (${result.status}).`,
            status: result.status,
          });
        }
      }
      throw new CanvasNativeApiError({ message: 'No unused canvas name is available.', status: 409 });
    },
  };
}

export interface CanvasBoardsViewNativeProps extends ArtifactSourcePanelProps {
  repository: NativeRepositoryBoards;
  onRetry: () => void;
  api?: NativeCanvasBoardsApi;
}

export function CanvasBoardsViewNative({
  items,
  query,
  openInAuthor,
  Group,
  Row,
  repository,
  onRetry,
  sessionId,
  api: boardsApi,
}: CanvasBoardsViewNativeProps) {
  const t = useT();
  const sessionItems = items.filter((item) => !item.path.startsWith(CANVAS_TEMPORARY_PREFIX));
  const temporaryItems = items.filter((item) => item.path.startsWith(CANVAS_TEMPORARY_PREFIX));
  const repoBoards = repository.status === 'ready' ? workspaceBoards(repository.paths, query) : [];
  const listsRepository = openInAuthor !== undefined;
  const repositoryEmpty = repository.status === 'ready' && repoBoards.length === 0;

  if (items.length === 0 && (!listsRepository || repositoryEmpty)) {
    return query.trim() ? (
      <EmptyState title={t('infiniteCanvas.ui.noBoardsMatchYourSearch', 'No boards match your search.')} />
    ) : (
      <View style={styles.emptyWrap}>
        <EmptyState
          title={t('infiniteCanvas.ui.noBoardsYet', 'No boards yet')}
          description={t(
            'infiniteCanvas.ui.aBoardMapsPagesAndStoryboardsOnOneCanvas',
            'A board maps pages and storyboards on one canvas.',
          )}
        />
        <NewCanvasActionNative sessionId={sessionId} openInAuthor={openInAuthor} api={boardsApi} primary />
      </View>
    );
  }

  return (
    <View style={styles.stack}>
      {sessionItems.length > 0 ? (
        <Group title={t('infiniteCanvas.ui.thisSession', 'This session')} meta={String(sessionItems.length)}>
          <View style={styles.list}>
            {sessionItems.map((item) => (
              <Row key={item.path} item={item} label={boardName(item.path)} icon={null} />
            ))}
          </View>
        </Group>
      ) : null}

      {temporaryItems.length > 0 ? (
        <Group
          title={t('infiniteCanvas.ui.temporaryScratch', 'Temporary scratch')}
          meta={String(temporaryItems.length)}
        >
          <View style={styles.list}>
            {temporaryItems.map((item) => (
              <Row
                key={item.path}
                item={item}
                label={boardName(item.path)}
                icon={null}
                badge={<Badge tone="yellow">{t('infiniteCanvas.ui.readOnlyBadge', 'Read-only')}</Badge>}
              />
            ))}
          </View>
        </Group>
      ) : null}

      {listsRepository && !repositoryEmpty ? (
        <Group
          title={t('infiniteCanvas.ui.repository', 'Repository')}
          meta={repository.status === 'ready' ? String(repoBoards.length) : undefined}
        >
          {repository.status === 'loading' ? (
            <Text style={styles.dim}>{t('infiniteCanvas.ui.lookingForBoards', 'Looking for boards...')}</Text>
          ) : null}
          {repository.status === 'failed' ? (
            <InfoStrip
              message={t('infiniteCanvas.ui.couldnTListTheRepositorySBoards', "Couldn't list the repository's boards")}
              actionLabel={t('infiniteCanvas.ui.retry', 'Retry')}
              onAction={onRetry}
            />
          ) : null}
          {repository.status === 'ready' ? (
            <View style={styles.list}>
              {repoBoards.map((board) => (
                <Pressable
                  key={board.path}
                  accessibilityRole="button"
                  accessibilityLabel={board.name}
                  onPress={() => openInAuthor(board.path)}
                  style={styles.repoRow}
                >
                  <Text numberOfLines={1} style={styles.repoTitle}>
                    {board.name}
                  </Text>
                  <Text numberOfLines={1} style={styles.repoPath}>
                    {board.folder || board.path}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </Group>
      ) : null}
    </View>
  );
}

export function CanvasBoardsPanelNative(props: ArtifactSourcePanelProps & { api?: NativeCanvasBoardsApi }) {
  const { sessionId, openInAuthor } = props;
  const listsRepository = openInAuthor !== undefined;
  const boardsApi = useMemo(() => props.api ?? sessionCanvasBoardsNativeApi(sessionId), [props.api, sessionId]);
  const [repository, setRepository] = useState<NativeRepositoryBoards>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const change = useSyncExternalStore(
    (listener) => {
      const subscription = canvasNativeChanges.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => canvasNativeChanges.select(canvasNativeChanges.store.state, sessionId),
  );

  useEffect(() => {
    if (!listsRepository) return;
    const controller = new AbortController();
    boardsApi.workspaceBoards(controller.signal).then(
      (paths) => setRepository({ status: 'ready', paths }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setRepository({
          status: 'failed',
          message: errorText(error),
          httpStatus: error instanceof CanvasNativeApiError ? error.status : undefined,
        });
      },
    );
    return () => controller.abort();
  }, [boardsApi, attempt, listsRepository]);

  useEffect(() => {
    if (!change || change.path.startsWith(CANVAS_ARTIFACT_PREFIX) || change.path.startsWith(CANVAS_TEMPORARY_PREFIX))
      return;
    setRepository((current) =>
      current.status === 'ready' && !current.paths.includes(change.path)
        ? { status: 'ready', paths: [...current.paths, change.path] }
        : current,
    );
  }, [change]);

  const retry = () => {
    setRepository({ status: 'loading' });
    setAttempt((count) => count + 1);
  };

  return <CanvasBoardsViewNative {...props} api={boardsApi} repository={repository} onRetry={retry} />;
}

export function NewCanvasActionNative({
  sessionId,
  openInAuthor,
  api: customApi,
  primary,
}: ArtifactSourceActionProps & { api?: NativeCanvasBoardsApi; primary?: boolean }) {
  const t = useT();
  const boardsApi = useMemo(() => customApi ?? sessionCanvasBoardsNativeApi(sessionId), [customApi, sessionId]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  const start = () => {
    if (pending) return;
    setPending(true);
    setError(undefined);
    boardsApi.newBoard().then(
      (createdPath) => {
        setPending(false);
        openInAuthor?.(createdPath);
      },
      (failure: unknown) => {
        setPending(false);
        setError(errorText(failure));
      },
    );
  };

  return (
    <View style={styles.actionWrap}>
      <Button
        variant={primary ? 'primary' : 'outline'}
        onPress={start}
        disabled={pending}
        accessibilityLabel={t('infiniteCanvas.ui.newCanvas', 'New canvas')}
        style={styles.newBtn}
      >
        {pending
          ? t('infiniteCanvas.ui.startingShort', 'Starting...')
          : t('infiniteCanvas.ui.newCanvasShort', '+ New canvas')}
      </Button>
      {error ? (
        <Text accessibilityRole="alert" style={styles.errorText}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export { PlusIcon };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  stack: { gap: theme.spacing(4) },
  list: { gap: theme.spacing(1) },
  emptyWrap: { gap: theme.spacing(3), alignItems: 'center' },
  dim: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  repoRow: {
    minHeight: TOUCH_TARGET_MIN,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
    gap: 2,
  },
  repoTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '500',
    color: theme.colors.hi,
  },
  repoPath: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  actionWrap: { alignItems: 'flex-end', gap: theme.spacing(1) },
  newBtn: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
  errorText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.red },
}));
