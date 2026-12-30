import { useT } from '@agimon-ai/po-core/web';
import { AlertIcon, Button, EmptyState, PlusIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import { CANVAS_ARTIFACT_PREFIX, CANVAS_TEMPORARY_PREFIX } from '../../../../../constants/infiniteCanvas';
import { CanvasApiError } from '../../../../../dataTypes/CanvasApiError';
import type { ArtifactSourceActionProps, ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { sessionCanvasBoardsApi, type CanvasBoardsApi } from '../_lib/canvasBoardApi';
import { boardName, workspaceBoards } from '../_lib/canvasBoardList';
import { canvasBoardsEmpty } from '../_lib/canvasBoardsEmptyStore';
import { canvasChanges } from '../_lib/canvasChangedStore';
import { emitCanvasWarning } from '../_lib/canvasLog';

/** The repository search, as the section shows it. */
export type RepositoryBoards =
  | { status: 'loading' }
  | { status: 'ready'; paths: readonly string[] }
  | { status: 'failed'; message: string; httpStatus?: number };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-po-green';

export interface CanvasBoardsViewProps extends ArtifactSourcePanelProps {
  repository: RepositoryBoards;
  onRetry: () => void;
  api?: CanvasBoardsApi;
}

/**
 * Boards in this session's artifact and temporary folders (Artifacts draws those rows), then
 * boards in the repository, which open straight in Author. The repository part
 * needs Author, so it hides without it.
 */
export function CanvasBoardsView({
  items,
  query,
  openInAuthor,
  Group,
  Row,
  repository,
  onRetry,
  sessionId,
  api,
}: CanvasBoardsViewProps) {
  const t = useT();
  const boards = repository.status === 'ready' ? workspaceBoards(repository.paths, query) : [];
  const listsRepository = openInAuthor !== undefined;
  const repositoryEmpty = repository.status === 'ready' && boards.length === 0;
  if (items.length === 0 && (!listsRepository || repositoryEmpty))
    return query.trim() ? (
      <EmptyState
        size="compact"
        className="pt-2"
        title={t('infiniteCanvas.ui.noBoardsMatchYourSearch', 'No boards match your search.')}
      />
    ) : (
      <EmptyState
        size="compact"
        className="pt-2"
        title={t('infiniteCanvas.ui.noBoardsYet', 'No boards yet')}
        description={t(
          'infiniteCanvas.ui.aBoardMapsPagesAndStoryboardsOnOneCanvas',
          'A board maps pages and storyboards on one canvas.',
        )}
      >
        <NewCanvasAction sessionId={sessionId} openInAuthor={openInAuthor} api={api} primary />
      </EmptyState>
    );
  return (
    <div className="flex flex-col gap-5">
      {items.length > 0 ? (
        <Group title={t('infiniteCanvas.ui.thisSession', 'This session')} meta={String(items.length)}>
          <div className="flex flex-col">
            {items.map((item) => (
              <Row key={item.path} item={item} label={boardName(item.path)} icon={null} />
            ))}
          </div>
        </Group>
      ) : null}
      {openInAuthor !== undefined && !repositoryEmpty ? (
        <Group
          title={t('infiniteCanvas.ui.repository', 'Repository')}
          meta={repository.status === 'ready' ? String(boards.length) : undefined}
        >
          {repository.status === 'loading' ? (
            <p className="text-sm text-po-dim">{t('infiniteCanvas.ui.lookingForBoards', 'Looking for boards...')}</p>
          ) : null}
          {repository.status === 'failed' ? (
            <EmptyState
              size="compact"
              tone="error"
              title={t('infiniteCanvas.ui.couldnTListTheRepositorySBoards', "Couldn't list the repository's boards")}
              description={
                repository.httpStatus === undefined || repository.httpStatus >= 500
                  ? t(
                      'infiniteCanvas.ui.theWorkspaceSearchIsUnavailableRightNowTryAgainInAMoment',
                      'The workspace search is unavailable right now. Try again in a moment.',
                    )
                  : t(
                      'infiniteCanvas.ui.theWorkspaceSearchRefusedThisSessionSRequest',
                      "The workspace search refused this session's request.",
                    )
              }
              secondaryAction={{ label: t('infiniteCanvas.ui.tryAgain', 'Try again'), onAction: onRetry }}
            />
          ) : null}
          <div className="flex flex-col">
            {boards.map((board) => (
              <button
                key={board.path}
                type="button"
                aria-label={
                  board.folder
                    ? t('infiniteCanvas.ui.value1InValue2', '{value1}, in {value2}', {
                        value1: board.name,
                        value2: board.folder,
                      })
                    : board.name
                }
                onClick={() => openInAuthor(board.path)}
                className={`flex h-11 min-w-0 items-center gap-3 rounded-md px-3 text-left hover:bg-po-rail ${FOCUS_RING}`}
              >
                <span className="min-w-0 truncate text-base text-po-hi">{board.name}</span>
                <span className="min-w-0 flex-1 truncate text-right text-sm text-po-dim">{board.folder}</span>
              </button>
            ))}
          </div>
        </Group>
      ) : null}
    </div>
  );
}

/** The live section body: searches the repository once, then adds boards other saves announce. */
export function CanvasBoardsPanel(props: ArtifactSourcePanelProps & { api?: CanvasBoardsApi }) {
  const { sessionId, openInAuthor, items, query } = props;
  const api = useMemo(() => props.api ?? sessionCanvasBoardsApi(sessionId), [props.api, sessionId]);
  const [repository, setRepository] = useState<RepositoryBoards>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const listsRepository = openInAuthor !== undefined;
  const change = useStore(canvasChanges.store, (state) => canvasChanges.select(state, sessionId));

  useEffect(() => {
    if (!listsRepository) return;
    const controller = new AbortController();
    api.workspaceBoards(controller.signal).then(
      (paths) => setRepository({ status: 'ready', paths }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        emitCanvasWarning('[infinite-canvas] listing repository boards failed', error);
        setRepository({
          status: 'failed',
          message: errorText(error),
          httpStatus: error instanceof CanvasApiError ? error.status : undefined,
        });
      },
    );
    return () => controller.abort();
  }, [api, attempt, listsRepository]);

  // A save outside the artifact and temporary folders may be a workspace board the search has not seen.
  useEffect(() => {
    if (!change || change.path.startsWith(CANVAS_ARTIFACT_PREFIX) || change.path.startsWith(CANVAS_TEMPORARY_PREFIX))
      return;
    setRepository((current) =>
      current.status === 'ready' && !current.paths.includes(change.path)
        ? { status: 'ready', paths: [...current.paths, change.path] }
        : current,
    );
  }, [change]);

  const empty =
    items.length === 0 &&
    !query.trim() &&
    (!listsRepository || (repository.status === 'ready' && workspaceBoards(repository.paths, '').length === 0));
  useEffect(() => {
    canvasBoardsEmpty.update(sessionId, () => empty);
  }, [empty, sessionId]);

  const retry = () => {
    setRepository({ status: 'loading' });
    setAttempt((count) => count + 1);
  };
  return <CanvasBoardsView {...props} api={api} repository={repository} onRetry={retry} />;
}

export interface NewCanvasButtonProps {
  pending: boolean;
  error?: string;
  /** Steps back to a ghost button while an empty state offers the primary New. */
  quiet?: boolean;
  onClick: () => void;
}

/** The section's one primary action. A failure stays beside it until the next try. */
export function NewCanvasButton({ pending, error, quiet, onClick }: NewCanvasButtonProps) {
  const t = useT();
  return (
    <span className="flex shrink-0 items-center gap-1">
      {error ? (
        <span role="alert" title={error} className="flex size-6 items-center justify-center text-po-red">
          <AlertIcon aria-hidden className="size-4" />
          <span className="sr-only">
            {t('infiniteCanvas.ui.couldnTStartABoardValue1', "Couldn't start a board: {value1}", { value1: error })}
          </span>
        </span>
      ) : null}
      <Button
        variant={quiet ? 'ghost' : 'primary'}
        size="sm"
        loading={pending}
        loadingLabel={t('infiniteCanvas.ui.startingABoard', 'Starting a board')}
        onClick={onClick}
      >
        {pending ? null : <PlusIcon aria-hidden className="size-4" />}
        {/* The rail is narrow: "New" shows, the full name stays for screen readers. */}
        {t('infiniteCanvas.ui.new', 'New')}
        <span className="sr-only"> {t('infiniteCanvas.ui.canvas', 'canvas')}</span>
      </Button>
    </span>
  );
}

/** Starts an empty board in `canvas.directory` and opens it in Author. */
export function NewCanvasAction({
  sessionId,
  openInAuthor,
  api,
  primary,
}: ArtifactSourceActionProps & { api?: CanvasBoardsApi; primary?: boolean }) {
  const empty = useStore(canvasBoardsEmpty.store, (state) => canvasBoardsEmpty.select(state, sessionId));
  const boardsApi = useMemo(() => api ?? sessionCanvasBoardsApi(sessionId), [api, sessionId]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const start = () => {
    setPending(true);
    setError(undefined);
    boardsApi.newBoard().then(
      (path) => {
        setPending(false);
        openInAuthor?.(path);
      },
      (failure: unknown) => {
        setPending(false);
        setError(errorText(failure));
      },
    );
  };
  return <NewCanvasButton pending={pending} error={error} quiet={empty && !primary} onClick={start} />;
}
