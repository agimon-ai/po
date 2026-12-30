import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  FileIcon,
  InfoStrip,
  PlayCircleIcon,
  Spinner,
  fontOf,
} from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import { createVideoProjectNative, searchRepositoryVideosNative } from '../_lib/videoNativeApi.native';
import {
  compositionDisplayName,
  groupSessionVideoItems,
  isVideoArtifactPath,
  renderDisplayName,
} from '../_lib/videoProjects';
import { videoProjectSlug } from '../_lib/videoSlug';
import { NewVideoSheetNative, type NewVideoSheetState } from './NewVideoSheet.native';

export const isVideoArtifactNative = isVideoArtifactPath;

export interface NativeRepositoryVideoItem {
  path: string;
  name: string;
}

export interface VideosArtifactViewNativeProps extends ArtifactSourcePanelProps {
  repositoryItems?: readonly NativeRepositoryVideoItem[];
  repositoryStatus?: 'idle' | 'loading' | 'ready' | 'unavailable';
  repositoryBounded?: boolean;
  onOpenRepositoryItem?: (path: string) => void;
  onOpenNewVideo?: () => void;
  newSheet?: {
    open: boolean;
    title: string;
    state: NewVideoSheetState;
    onTitleChange?: (title: string) => void;
    onCreate?: (title: string) => void;
    onRefreshVideos?: () => void;
    onClose?: () => void;
  };
}

/**
 * Presentational native Artifacts > Videos view.
 * Uses host-faithful age-only Rows for Session artifacts and bordered 44 pt cards for Repository projects.
 */
export function VideosArtifactViewNative(props: VideosArtifactViewNativeProps) {
  const t = useT();
  const { items, Row, query, repositoryItems = [], repositoryStatus = 'idle', repositoryBounded = false } = props;
  const groups = groupSessionVideoItems(items);
  const hasSession = groups.length > 0;
  const hasRepo = repositoryItems.length > 0;
  const hasQuery = query.trim().length > 0;

  return (
    <View style={styles.root}>
      {!hasSession && !hasRepo && repositoryStatus !== 'loading' ? (
        hasQuery ? (
          <View style={styles.centered}>
            <Text style={styles.dimText}>
              {t('videoEditor.noMatchesInResults', 'No matches in available results.')}
            </Text>
          </View>
        ) : (
          <EmptyState
            title={t('videoEditor.noVideosYet', 'No videos yet')}
            description={t(
              'videoEditor.noVideosHint',
              'Create a HyperFrames project in Session artifacts or open one from your repository.',
            )}
            action={
              props.onOpenNewVideo
                ? { label: t('videoEditor.newVideo', 'New video'), onAction: props.onOpenNewVideo }
                : undefined
            }
          />
        )
      ) : null}

      {hasSession ? (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{t('videoEditor.sessionArtifacts', 'Session artifacts')}</Text>
            {props.onOpenNewVideo ? (
              <Button variant="outline" size="sm" onPress={props.onOpenNewVideo}>
                {t('videoEditor.new', 'New')}
              </Button>
            ) : null}
          </View>
          {groups.map((group) => (
            <View key={group.folder || '__root__'} style={styles.group}>
              <View style={styles.groupHeader}>
                <Text style={styles.groupTitle} numberOfLines={1}>
                  {group.title}
                </Text>
                {group.needsRepair ? (
                  <Text style={styles.repairHint}>
                    {t('videoEditor.needsFolderRepair', 'Move into its own folder')}
                  </Text>
                ) : null}
              </View>
              {group.compositions.map((item) => (
                <Row key={item.path} item={item} label={compositionDisplayName(item.name)} icon={PlayCircleIcon} />
              ))}
              {group.renders.map((item) => (
                <Row key={item.path} item={item} label={renderDisplayName(item.name)} icon={FileIcon} />
              ))}
            </View>
          ))}
        </View>
      ) : null}

      {repositoryStatus !== 'idle' || hasRepo ? (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{t('videoEditor.repository', 'Repository')}</Text>
            {repositoryStatus === 'loading' ? <Spinner size="small" /> : null}
          </View>
          {repositoryStatus === 'unavailable' ? (
            <InfoStrip
              message={t('videoEditor.repositoryUnavailable', 'Repository video search is unavailable right now.')}
            />
          ) : hasRepo ? (
            <View style={styles.repoList}>
              {repositoryItems.map((repo) => (
                <Pressable
                  key={repo.path}
                  accessibilityRole="button"
                  accessibilityLabel={compositionDisplayName(repo.name)}
                  style={styles.repoCard}
                  onPress={() => props.onOpenRepositoryItem?.(repo.path)}
                >
                  <PlayCircleIcon size={18} />
                  <View style={styles.repoText}>
                    <Text style={styles.repoTitle} numberOfLines={1}>
                      {compositionDisplayName(repo.name)}
                    </Text>
                    <Text style={styles.repoPath} numberOfLines={1}>
                      {repo.path}
                    </Text>
                  </View>
                </Pressable>
              ))}
              {repositoryBounded ? (
                <Text style={styles.dimHint}>
                  {t('videoEditor.repositoryBoundedHint', 'Repository results may be incomplete on large checkouts.')}
                </Text>
              ) : null}
            </View>
          ) : repositoryStatus === 'loading' ? (
            <Text style={styles.dimHint}>
              {t('videoEditor.searchingRepository', 'Searching repository for .hyperframes.html...')}
            </Text>
          ) : null}
        </View>
      ) : null}

      {props.newSheet ? <NewVideoSheetNative {...props.newSheet} /> : null}
    </View>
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

/** Wired native container for Artifacts > Videos. */
export function VideosArtifactSourceNativeContainer(props: ArtifactSourcePanelProps) {
  const { sessionId, query, openInAuthor } = props;
  const [repositoryItems, setRepositoryItems] = useState<NativeRepositoryVideoItem[]>([]);
  const [repositoryStatus, setRepositoryStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('loading');
  const [repositoryBounded, setRepositoryBounded] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [sheetState, setSheetState] = useState<NewVideoSheetState>({ status: 'idle' });
  const createAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    setRepositoryStatus('loading');
    void searchRepositoryVideosNative(sessionId, lifetime.signal).then((result) => {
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
      setSheetState({ status: 'creating' });
      try {
        const result = await createVideoProjectNative(sessionId, trimmed, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (!result.ok) {
          if (result.status === 0 || result.status === 502) {
            setSheetState({ status: 'lost_response', slug });
            return;
          }
          const body = result.data as { code?: unknown } | undefined;
          setSheetState({
            status: 'error',
            code: mapCreateErrorCode(body?.code, result.status),
            message: result.error || 'Could not create video project.',
          });
          return;
        }
        if (openInAuthor) {
          setSheetOpen(false);
          setTitle('');
          setSheetState({ status: 'idle' });
          openInAuthor(result.data.path);
          return;
        }
        setSheetState({ status: 'created_no_opener', path: result.data.path, folder: result.data.folder });
      } catch {
        if (!lifetime.signal.aborted) setSheetState({ status: 'lost_response', slug });
      }
    },
    [sessionId, openInAuthor],
  );

  return (
    <VideosArtifactViewNative
      {...props}
      repositoryItems={filteredRepo}
      repositoryStatus={repositoryStatus}
      repositoryBounded={repositoryBounded}
      onOpenRepositoryItem={openInAuthor}
      onOpenNewVideo={() => {
        setTitle('');
        setSheetState({ status: 'idle' });
        setSheetOpen(true);
      }}
      newSheet={{
        open: sheetOpen,
        title,
        state: sheetState,
        onTitleChange: (next) => {
          setTitle(next);
          if (sheetState.status === 'error' || sheetState.status === 'lost_response') {
            setSheetState({ status: 'idle' });
          }
        },
        onCreate: (nextTitle) => void handleCreate(nextTitle),
        onRefreshVideos: () => {
          setRefreshToken((count) => count + 1);
          setSheetOpen(false);
          setSheetState({ status: 'idle' });
        },
        onClose: () => {
          createAbort.current?.abort();
          setSheetOpen(false);
          setSheetState({ status: 'idle' });
        },
      }}
    />
  );
}

const TOUCH_TARGET_MIN = 44;

const styles = StyleSheet.create((theme) => ({
  root: { gap: theme.spacing(3), paddingVertical: theme.spacing(2) },
  centered: { paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(4), alignItems: 'center' },
  section: { gap: theme.spacing(2) },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
  },
  sectionTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: '600',
    color: theme.colors.dim,
  },
  group: { gap: theme.spacing(1) },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(1),
  },
  groupTitle: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: '600',
    color: theme.colors.dim,
  },
  repairHint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.yellow,
  },
  repoList: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(3) },
  repoCard: {
    minHeight: TOUCH_TARGET_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2.5),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  repoText: { flex: 1, gap: 2 },
  repoTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
  },
  repoPath: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
  },
  dimText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  dimHint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
    paddingHorizontal: theme.spacing(3),
  },
}));
