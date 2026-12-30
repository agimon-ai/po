import { useT } from '@agimon-ai/po-core/web';
import { Button, EmptyState, FileIcon, PlayCircleIcon, Spinner } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import {
  compositionDisplayName,
  groupSessionVideoItems,
  isVideoArtifactPath,
  renderDisplayName,
} from '../_lib/videoProjects';
import { createVideoProject, searchRepositoryVideos } from '../_lib/videoProjectsApi';
import { videoProjectSlug } from '../_lib/videoSlug';
import { NewVideoDialog, type NewVideoDialogState } from './NewVideoDialog';

/** Compositions anywhere in the session's artifact folder, and the MP4s rendered beside them. */
export const isVideoArtifact = isVideoArtifactPath;

export interface RepositoryVideoItem {
  path: string;
  name: string;
}

export interface VideosArtifactPanelProps extends ArtifactSourcePanelProps {
  repositoryItems?: readonly RepositoryVideoItem[];
  repositoryStatus?: 'idle' | 'loading' | 'ready' | 'unavailable';
  repositoryBounded?: boolean;
  onOpenRepositoryItem?: (path: string) => void;
  onOpenNewVideo?: () => void;
  newDialog?: {
    open: boolean;
    title: string;
    state: NewVideoDialogState;
    onTitleChange?: (title: string) => void;
    onCreate?: (title: string) => void;
    onRefreshVideos?: () => void;
    onClose?: () => void;
  };
}

/**
 * Grouped Artifacts > Videos panel using host-faithful single-line Rows for Session artifacts
 * plus a separate Repository discovery group with honest bounded-search copy.
 */
export function VideosArtifactPanel(props: VideosArtifactPanelProps) {
  const t = useT();
  const { items, Row, query, repositoryItems = [], repositoryStatus = 'idle', repositoryBounded = false } = props;
  const groups = groupSessionVideoItems(items);
  const hasSession = groups.length > 0;
  const hasRepo = repositoryItems.length > 0;
  const hasQuery = query.trim().length > 0;

  return (
    <div className="flex flex-col gap-3">
      {!hasSession && !hasRepo && repositoryStatus !== 'loading' ? (
        hasQuery ? (
          <div role="status" className="px-3 py-4 text-center text-sm text-po-dim">
            {t('videoEditor.noMatchesInResults', 'No matches in available results.')}
          </div>
        ) : (
          <EmptyState
            title={t('videoEditor.noVideosYet', 'No videos yet')}
            description={t(
              'videoEditor.noVideosHint',
              'Create a HyperFrames project in Session artifacts or open one from your repository.',
            )}
          >
            {props.onOpenNewVideo ? (
              <Button type="button" variant="primary" size="sm" onClick={props.onOpenNewVideo}>
                {t('videoEditor.newVideo', 'New video')}
              </Button>
            ) : null}
          </EmptyState>
        )
      ) : null}

      {hasSession ? (
        <section aria-label={t('videoEditor.sessionArtifacts', 'Session artifacts')} className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-3 text-xs font-medium text-po-dim">
            <span>{t('videoEditor.sessionArtifacts', 'Session artifacts')}</span>
            {props.onOpenNewVideo ? (
              <Button type="button" variant="outline" size="sm" onClick={props.onOpenNewVideo}>
                {t('videoEditor.new', 'New')}
              </Button>
            ) : null}
          </div>
          {groups.map((group) => (
            <div key={group.folder || '__root__'} className="flex flex-col">
              <div className="flex items-center justify-between px-3 py-1 text-xs text-po-dim">
                <span className="truncate font-medium">{group.title}</span>
                {group.needsRepair ? (
                  <span className="text-po-yellow">
                    {t('videoEditor.needsFolderRepair', 'Move into its own folder')}
                  </span>
                ) : null}
              </div>
              {group.compositions.map((item) => (
                <Row key={item.path} item={item} label={compositionDisplayName(item.name)} icon={PlayCircleIcon} />
              ))}
              {group.renders.map((item) => (
                <Row key={item.path} item={item} label={renderDisplayName(item.name)} icon={FileIcon} />
              ))}
            </div>
          ))}
        </section>
      ) : null}

      {repositoryStatus !== 'idle' || hasRepo ? (
        <section aria-label={t('videoEditor.repository', 'Repository')} className="flex flex-col gap-1">
          <div className="flex items-center justify-between px-3 text-xs font-medium text-po-dim">
            <span>{t('videoEditor.repository', 'Repository')}</span>
            {repositoryStatus === 'loading' ? <Spinner /> : null}
          </div>
          {repositoryStatus === 'unavailable' ? (
            <p role="status" className="px-3 py-1 text-xs text-po-dim">
              {t('videoEditor.repositoryUnavailable', 'Repository video search is unavailable right now.')}
            </p>
          ) : hasRepo ? (
            <div className="flex flex-col gap-0.5 px-1">
              {repositoryItems.map((repo) => (
                <button
                  key={repo.path}
                  type="button"
                  onClick={() => props.onOpenRepositoryItem?.(repo.path)}
                  className="flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-po-hi hover:bg-po-hover"
                >
                  <PlayCircleIcon className="size-4 shrink-0 text-po-dim" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-base">{compositionDisplayName(repo.name)}</span>
                    <span className="truncate font-mono text-xs text-po-dim">{repo.path}</span>
                  </span>
                </button>
              ))}
              {repositoryBounded ? (
                <p role="status" className="px-2 pt-1 text-xs text-po-dim">
                  {t('videoEditor.repositoryBoundedHint', 'Repository results may be incomplete on large checkouts.')}
                </p>
              ) : null}
            </div>
          ) : repositoryStatus === 'loading' ? (
            <p role="status" className="px-3 py-1 text-xs text-po-dim">
              {t('videoEditor.searchingRepository', 'Searching repository for .hyperframes.html...')}
            </p>
          ) : null}
        </section>
      ) : null}

      {props.newDialog ? <NewVideoDialog {...props.newDialog} /> : null}
    </div>
  );
}

type NewVideoErrorCode = 'project_exists' | 'invalid_title' | 'scaffold_disabled' | 'project_incomplete' | 'other';

function mapCreateErrorCode(code: unknown, status: number): NewVideoErrorCode {
  if (
    code === 'project_exists' ||
    code === 'invalid_title' ||
    code === 'scaffold_disabled' ||
    code === 'project_incomplete'
  ) {
    return code;
  }
  if (status === 409) return 'project_exists';
  if (status === 422) return 'invalid_title';
  if (status === 403) return 'scaffold_disabled';
  return 'other';
}

/** Wired container for Artifacts > Videos: discovers Repository projects and drives NewVideoDialog. */
export function VideosArtifactSourceContainer(props: ArtifactSourcePanelProps) {
  const { sessionId, query, openInAuthor } = props;
  const [repositoryItems, setRepositoryItems] = useState<RepositoryVideoItem[]>([]);
  const [repositoryStatus, setRepositoryStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('loading');
  const [repositoryBounded, setRepositoryBounded] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [dialogState, setDialogState] = useState<NewVideoDialogState>({ status: 'idle' });
  const createAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    setRepositoryStatus('loading');
    void searchRepositoryVideos(sessionId, lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      if (!result.ok) {
        setRepositoryItems([]);
        setRepositoryBounded(false);
        setRepositoryStatus('unavailable');
        return;
      }
      setRepositoryItems(result.items);
      setRepositoryBounded(result.bounded);
      setRepositoryStatus('ready');
    });
    return () => lifetime.abort();
  }, [sessionId, refreshToken]);

  useEffect(() => () => createAbort.current?.abort(), []);

  const filteredRepo = (() => {
    const needle = query.trim().toLowerCase();
    if (needle === '') return repositoryItems;
    return repositoryItems.filter(
      (item) => item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle),
    );
  })();

  const handleCreate = useCallback(
    async (rawTitle: string) => {
      const trimmed = rawTitle.trim();
      const slug = videoProjectSlug(trimmed);
      if (trimmed === '' || slug === '') return;
      createAbort.current?.abort();
      const lifetime = new AbortController();
      createAbort.current = lifetime;
      setDialogState({ status: 'creating' });
      try {
        const result = await createVideoProject(sessionId, trimmed, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (!result.ok) {
          if (result.status === 0 || result.status === 502) {
            setDialogState({ status: 'lost_response', slug });
            return;
          }
          const body = result.data as { code?: unknown } | undefined;
          setDialogState({
            status: 'error',
            code: mapCreateErrorCode(body?.code, result.status),
            message: result.error || 'Could not create video project.',
          });
          return;
        }
        if (openInAuthor) {
          setDialogOpen(false);
          setTitle('');
          setDialogState({ status: 'idle' });
          openInAuthor(result.data.path);
          return;
        }
        setDialogState({ status: 'created_no_opener', path: result.data.path, folder: result.data.folder });
      } catch {
        if (!lifetime.signal.aborted) setDialogState({ status: 'lost_response', slug });
      }
    },
    [sessionId, openInAuthor],
  );

  return (
    <VideosArtifactPanel
      {...props}
      repositoryItems={filteredRepo}
      repositoryStatus={repositoryStatus}
      repositoryBounded={repositoryBounded}
      onOpenRepositoryItem={openInAuthor}
      onOpenNewVideo={() => {
        setTitle('');
        setDialogState({ status: 'idle' });
        setDialogOpen(true);
      }}
      newDialog={{
        open: dialogOpen,
        title,
        state: dialogState,
        onTitleChange: (next) => {
          setTitle(next);
          if (dialogState.status === 'error' || dialogState.status === 'lost_response') {
            setDialogState({ status: 'idle' });
          }
        },
        onCreate: (nextTitle) => void handleCreate(nextTitle),
        onRefreshVideos: () => {
          setRefreshToken((count) => count + 1);
          setDialogOpen(false);
          setDialogState({ status: 'idle' });
        },
        onClose: () => {
          createAbort.current?.abort();
          setDialogOpen(false);
          setDialogState({ status: 'idle' });
        },
      }}
    />
  );
}
