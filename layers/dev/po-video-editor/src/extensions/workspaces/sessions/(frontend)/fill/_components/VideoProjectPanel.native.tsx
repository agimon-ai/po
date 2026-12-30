import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CopyButton,
  FileIcon,
  InfoStrip,
  PlayCircleIcon,
  Spinner,
  fontOf,
} from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { VideoAssetItem, VideoRenderJob, VideoRenderListItem } from '../../../../../../types/videoEditor';
import { formatElapsed, formatMegabytes, MAX_PLAYABLE_BYTES, renderLocation } from '../_lib/videoFailure';
import { isLargeRenderInVideosSource } from '../_lib/videoFilter';
import {
  cancelRenderNative,
  importProjectAssetNative,
  listProjectAssetsNative,
  listSessionArtifactMediaNative,
  readRenderStatusNative,
  searchWorkspaceMediaNative,
  startRenderNative,
} from '../_lib/videoNativeApi.native';
import {
  type NativeMediaCandidate,
  type NativeVideoAssetImportFlowState,
  VideoAssetsSheetNative,
} from './VideoAssets.native';

export interface VideoProjectPanelViewNativeProps {
  compositionPath: string;
  job: VideoRenderJob | null;
  sourceSha256?: string;
  assets: readonly VideoAssetItem[];
  assetsTruncated?: boolean;
  renders: readonly VideoRenderListItem[];
  rendersTruncated?: boolean;
  loading?: boolean;
  renderStarting?: boolean;
  hostUnreachable?: boolean;
  hostErrorOperation?: 'load' | 'render' | 'cancel' | 'import';
  elapsedSeconds?: number;
  importFlow?: NativeVideoAssetImportFlowState;
  onRefresh?: () => void;
  onStartRender?: () => void;
  onCancelRender?: () => void;
  onCheckRender?: () => void;
  onOpenRender?: (path: string) => void;
  onOpenAddArtifact?: () => void;
  onImportQueryChange?: (query: string) => void;
  onSelectImportCandidate?: (candidate: NativeMediaCandidate) => void;
  onConfirmImport?: (source: string, targetName: string) => void;
  onBackToImportPicker?: () => void;
  onCloseImportFlow?: () => void;
  onAskPoToPlace?: (asset: Pick<VideoAssetItem, 'href' | 'name'>) => void;
}

/**
 * Native phone project and render client for a HyperFrames composition.
 * Live preview runs on the host desktop; phones manage project assets, trigger/cancel MP4 renders, and open MP4 outputs.
 */
export function VideoProjectPanelViewNative(props: VideoProjectPanelViewNativeProps) {
  const t = useT();
  const { job, sourceSha256, assets, renders, compositionPath } = props;
  const stale =
    job?.status === 'complete' &&
    job.sourceSha256 !== undefined &&
    sourceSha256 !== undefined &&
    job.sourceSha256 !== sourceSha256;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Text style={styles.title}>{t('videoEditor.phoneTitle', 'Video project')}</Text>
        <Text style={styles.monoDim} numberOfLines={1}>
          {compositionPath}
        </Text>
        <Text style={styles.dimText}>
          {t(
            'videoEditor.phoneLivePreviewNote',
            'Live preview plays on the computer running this session. Render an MP4 to watch it here.',
          )}
        </Text>
      </View>

      {props.hostUnreachable ? (
        <InfoStrip
          message={
            props.hostErrorOperation === 'render'
              ? t('videoEditor.hostUnreachableRender', 'Host unreachable (502). Check connection and retry render.')
              : props.hostErrorOperation === 'cancel'
                ? t(
                    'videoEditor.hostUnreachableCancel',
                    'Host unreachable (502). Check render status when back online.',
                  )
                : props.hostErrorOperation === 'import'
                  ? t(
                      'videoEditor.hostUnreachableImport',
                      'Host unreachable (502). Retry copying the asset when back online.',
                    )
                  : t('videoEditor.hostUnreachableLoad', 'Host unreachable (502). Retry to refresh project status.')
          }
          actionLabel={
            props.hostErrorOperation === 'render'
              ? t('videoEditor.tryAgain', 'Try again')
              : props.hostErrorOperation === 'cancel'
                ? t('videoEditor.checkAgain', 'Check again')
                : t('videoEditor.retry', 'Retry')
          }
          onAction={
            props.hostErrorOperation === 'render'
              ? props.onStartRender
              : props.hostErrorOperation === 'cancel'
                ? props.onCheckRender
                : props.onRefresh
          }
        />
      ) : null}

      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <Text style={styles.cardTitle}>{t('videoEditor.renderSection', 'MP4 Render')}</Text>
          {props.loading ? <Spinner size="small" /> : null}
        </View>

        {job === null ? (
          <View style={styles.stack}>
            <Text style={styles.dimText}>
              {t('videoEditor.noRenderYet', 'No render yet this session. Saves to this project folder.')}
            </Text>
            <Button variant="primary" size="md" disabled={props.renderStarting} onPress={props.onStartRender}>
              {props.renderStarting
                ? t('videoEditor.startingRender', 'Starting render...')
                : t('videoEditor.renderMp4', 'Render MP4')}
            </Button>
          </View>
        ) : job.status === 'rendering' ? (
          <View style={styles.stack}>
            <View style={styles.row}>
              <Spinner size="small" />
              <Text style={styles.bodyText}>
                {t('videoEditor.renderingElapsed', 'Rendering MP4... {elapsed}', {
                  elapsed: formatElapsed(props.elapsedSeconds ?? 0),
                })}
              </Text>
            </View>
            <View style={styles.actions}>
              <Button variant="outline" size="md" onPress={props.onCancelRender}>
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button variant="outline" size="md" onPress={props.onCheckRender}>
                {t('videoEditor.checkAgain', 'Check again')}
              </Button>
            </View>
          </View>
        ) : job.status === 'cancelling' ? (
          <View style={styles.stack}>
            <View style={styles.row}>
              <Spinner size="small" />
              <Text style={styles.bodyText}>{t('videoEditor.cancellingRender', 'Cancelling render...')}</Text>
            </View>
            <Button variant="outline" size="md" onPress={props.onCheckRender}>
              {t('videoEditor.checkAgain', 'Check again')}
            </Button>
          </View>
        ) : job.status === 'cancelled' ? (
          <View style={styles.stack}>
            <Text style={styles.bodyText}>
              {t('videoEditor.renderCancelled', 'Render cancelled. No MP4 was saved.')}
            </Text>
            <Button variant="primary" size="md" onPress={props.onStartRender}>
              {t('videoEditor.renderMp4', 'Render MP4')}
            </Button>
          </View>
        ) : job.status === 'cancel_requested' ? (
          <View style={styles.stack}>
            <Text style={styles.bodyText}>
              {t('videoEditor.renderCancelUnconfirmed', 'Cancellation requested. Check project renders for an output.')}
            </Text>
            <View style={styles.actions}>
              <Button variant="outline" size="md" onPress={props.onCheckRender}>
                {t('videoEditor.checkAgain', 'Check again')}
              </Button>
              <Button variant="primary" size="md" onPress={props.onStartRender}>
                {t('videoEditor.renderMp4', 'Render MP4')}
              </Button>
            </View>
          </View>
        ) : job.status === 'failed' ? (
          <View style={styles.stack}>
            <Text style={styles.errorText}>{job.error?.error || t('videoEditor.renderFailed', 'Render failed')}</Text>
            <Button variant="primary" size="md" onPress={props.onStartRender}>
              {t('videoEditor.tryAgain', 'Try again')}
            </Button>
          </View>
        ) : job.status === 'complete' && job.result !== undefined ? (
          <View style={styles.stack}>
            <Text style={styles.bodyText}>
              {stale
                ? t('videoEditor.renderStalePhone', 'Rendered before your latest changes.')
                : t('videoEditor.renderCompletePhone', 'Rendered in {seconds}s ({size} MB).', {
                    seconds: Math.round(job.result.seconds),
                    size: formatMegabytes(job.result.bytes),
                  })}
            </Text>
            <Text style={styles.monoDim}>
              {`${renderLocation(job.result.path).shown} (${
                renderLocation(job.result.path).artifact
                  ? t('videoEditor.sessionArtifacts', 'Session artifacts')
                  : t('videoEditor.repository', 'Repository')
              })`}
            </Text>
            {job.result.bytes > MAX_PLAYABLE_BYTES ? (
              isLargeRenderInVideosSource(job.result.path) ? (
                <Text style={styles.dimText}>
                  {t(
                    'videoEditor.tooLargeVideosRow',
                    'Over 128 MiB inline preview limit. Use Artifacts > Videos row actions to open or download it.',
                  )}
                </Text>
              ) : (
                <View style={styles.stack}>
                  <Text style={styles.dimText}>
                    {t(
                      'videoEditor.tooLargeCopyPath',
                      'Over 128 MiB inline preview limit. Copy the path below to open it from the project folder.',
                    )}
                  </Text>
                  <View style={styles.pathCard}>
                    <Text style={styles.mono}>{job.result.path}</Text>
                    <CopyButton text={job.result.path} label={t('videoEditor.copyPath', 'Copy path')} />
                  </View>
                </View>
              )
            ) : (
              <View style={styles.actions}>
                {props.onOpenRender ? (
                  <Button variant="primary" size="md" onPress={() => props.onOpenRender?.(job.result!.path)}>
                    {t('videoEditor.openMp4', 'Open MP4')}
                  </Button>
                ) : null}
                <Button variant="outline" size="md" onPress={props.onStartRender}>
                  {t('videoEditor.renderAgain', 'Render again')}
                </Button>
              </View>
            )}
          </View>
        ) : null}
      </View>

      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <Text style={styles.cardTitle}>
            {t('videoEditor.assetsCount', 'Assets ({count})', { count: assets.length })}
          </Text>
          <Button variant="outline" size="sm" onPress={props.onOpenAddArtifact}>
            {t('videoEditor.addArtifact', 'Add artifact')}
          </Button>
        </View>
        {assets.length === 0 ? (
          <Text style={styles.dimText}>{t('videoEditor.noAssetsYetNative', 'No assets copied into assets/ yet.')}</Text>
        ) : (
          <View style={styles.list}>
            {assets.map((asset) => (
              <View key={asset.path} style={styles.itemRow}>
                <FileIcon size={16} />
                <View style={styles.itemText}>
                  <Text style={styles.bodyText} numberOfLines={1}>
                    {asset.name}
                  </Text>
                  <Text style={styles.monoDim} numberOfLines={1}>
                    {asset.href}
                  </Text>
                </View>
                <CopyButton text={asset.href} label={t('videoEditor.copyPath', 'Copy path')} />
              </View>
            ))}
            {props.assetsTruncated ? (
              <Text style={styles.dimText}>
                {t('videoEditor.assetsTruncated', 'Showing the 200 most recent files in assets/.')}
              </Text>
            ) : null}
          </View>
        )}
      </View>

      {renders.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('videoEditor.recentRenders', 'Recent renders')}</Text>
          <View style={styles.list}>
            {renders.map((item) => (
              <Pressable
                key={item.path}
                accessibilityRole="button"
                accessibilityLabel={item.name}
                style={styles.itemRow}
                onPress={() => props.onOpenRender?.(item.path)}
              >
                <PlayCircleIcon size={16} />
                <View style={styles.itemText}>
                  <Text style={styles.bodyText} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.monoDim} numberOfLines={1}>
                    {t('videoEditor.sizeMb', '{mb} MB', { mb: formatMegabytes(item.size) })}
                  </Text>
                </View>
              </Pressable>
            ))}
            {props.rendersTruncated ? (
              <Text style={styles.dimText}>{t('videoEditor.rendersTruncated', 'Showing newest 200 renders.')}</Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {props.importFlow ? (
        <VideoAssetsSheetNative
          compositionPath={compositionPath}
          flow={props.importFlow}
          onQueryChange={props.onImportQueryChange}
          onSelectCandidate={props.onSelectImportCandidate}
          onConfirmImport={props.onConfirmImport}
          onBackToPicker={props.onBackToImportPicker}
          onClose={props.onCloseImportFlow}
          onAskPoToPlace={props.onAskPoToPlace}
        />
      ) : null}
    </ScrollView>
  );
}

export interface VideoProjectPanelNativeProps extends WebPluginSlotProps {
  source?: { path: string };
}

/** Wired native Author canvas-type panel for `.hyperframes.html` files on phones. */
export function VideoProjectPanelNative(props: VideoProjectPanelNativeProps) {
  const t = useT();
  const { sessionId } = props;
  const path = props.source?.path ?? '';
  const [job, setJob] = useState<VideoRenderJob | null>(null);
  const [sourceSha256, setSourceSha256] = useState<string>();
  const [assets, setAssets] = useState<VideoAssetItem[]>([]);
  const [assetsTruncated, setAssetsTruncated] = useState(false);
  const [renders, setRenders] = useState<VideoRenderListItem[]>([]);
  const [rendersTruncated, setRendersTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [renderStarting, setRenderStarting] = useState(false);
  const [hostUnreachable, setHostUnreachable] = useState(false);
  const [hostErrorOperation, setHostErrorOperation] = useState<'load' | 'render' | 'cancel' | 'import'>('load');
  const [importFlow, setImportFlow] = useState<NativeVideoAssetImportFlowState>({ step: 'closed' });
  const [refreshToken, setRefreshToken] = useState(0);
  const [now, setNow] = useState(Date.now);
  const importAbort = useRef<AbortController | null>(null);
  const pickerAbort = useRef<AbortController | null>(null);

  const running = job?.status === 'rendering' || job?.status === 'cancelling';

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      if (sessionId === null || path === '') return;
      setLoading(true);
      const [assetsResult, renderResult] = await Promise.all([
        listProjectAssetsNative(sessionId, path, signal),
        readRenderStatusNative(sessionId, path, signal),
      ]);
      if (signal?.aborted) return;
      setLoading(false);
      if (
        (!assetsResult.ok && (assetsResult.status === 0 || assetsResult.status === 502)) ||
        (!renderResult.ok && (renderResult.status === 0 || renderResult.status === 502))
      ) {
        setHostUnreachable(true);
        setHostErrorOperation('load');
      } else {
        setHostUnreachable(false);
      }
      if (assetsResult.ok) {
        setAssets(assetsResult.data.assets);
        setAssetsTruncated(assetsResult.data.assetsTruncated);
        setRenders(assetsResult.data.renders);
        setRendersTruncated(assetsResult.data.rendersTruncated);
        setSourceSha256(assetsResult.data.sourceSha256);
      }
      if (renderResult.ok) setJob(renderResult.data);
    },
    [sessionId, path],
  );

  useEffect(() => {
    const lifetime = new AbortController();
    void loadAll(lifetime.signal);
    return () => lifetime.abort();
  }, [loadAll, refreshToken]);

  useEffect(() => {
    if (!running) return;
    const poll = setInterval(() => void loadAll(), 2000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [running, loadAll]);

  useEffect(
    () => () => {
      importAbort.current?.abort();
      pickerAbort.current?.abort();
    },
    [],
  );

  const handleStartRender = async () => {
    if (sessionId === null || path === '') return;
    setRenderStarting(true);
    setHostUnreachable(false);
    const body = { path, jobId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    try {
      let result = await startRenderNative(sessionId, body);
      if (!result.ok && (result.status === 0 || result.status === 502)) {
        result = await startRenderNative(sessionId, body);
      }
      if (!result.ok) {
        if (result.status === 0 || result.status === 502) {
          setHostUnreachable(true);
          setHostErrorOperation('render');
        }
        return;
      }
      setJob(result.data);
    } finally {
      setRenderStarting(false);
    }
  };

  const handleCancelRender = async () => {
    if (sessionId === null || path === '' || job === null) return;
    setJob({ ...job, status: 'cancelling' });
    const result = await cancelRenderNative(sessionId, { path, jobId: job.jobId });
    if (!result.ok) {
      if (result.status === 0 || result.status === 502) {
        setHostUnreachable(true);
        setHostErrorOperation('cancel');
      }
      return;
    }
    if (result.data !== null) setJob(result.data);
  };

  const openPicker = () => {
    if (sessionId === null || path === '') return;
    importAbort.current?.abort();
    pickerAbort.current?.abort();
    const lifetime = new AbortController();
    importAbort.current = lifetime;
    setImportFlow({ step: 'picker', query: '', artifactItems: [], workspaceItems: [], workspaceLoading: true });
    void listSessionArtifactMediaNative(sessionId, lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      setImportFlow((cur) =>
        cur.step !== 'picker'
          ? cur
          : result.ok
            ? { ...cur, artifactItems: result.items, artifactError: undefined }
            : { ...cur, artifactError: result.error },
      );
    });
    void searchWorkspaceMediaNative(sessionId, '', lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      setImportFlow((cur) =>
        cur.step !== 'picker'
          ? cur
          : result.ok
            ? { ...cur, workspaceItems: result.items, workspaceError: undefined, workspaceLoading: false }
            : { ...cur, workspaceError: result.error, workspaceLoading: false },
      );
    });
  };

  const handleImportQueryChange = (query: string) => {
    if (sessionId === null) return;
    pickerAbort.current?.abort();
    const lifetime = new AbortController();
    pickerAbort.current = lifetime;
    setImportFlow((cur) => (cur.step === 'picker' ? { ...cur, query, workspaceLoading: true } : cur));
    void searchWorkspaceMediaNative(sessionId, query, lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      setImportFlow((cur) =>
        cur.step !== 'picker'
          ? cur
          : result.ok
            ? { ...cur, workspaceItems: result.items, workspaceError: undefined, workspaceLoading: false }
            : { ...cur, workspaceError: result.error, workspaceLoading: false },
      );
    });
  };

  const handleConfirmImport = async (source: string, targetName: string) => {
    if (sessionId === null || path === '') return;
    importAbort.current?.abort();
    const lifetime = new AbortController();
    importAbort.current = lifetime;
    setImportFlow({ step: 'copying', source, targetName });
    try {
      const result = await importProjectAssetNative(sessionId, { path, source, targetName }, lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (!result.ok) {
        if (result.status === 0 || result.status === 502) {
          setImportFlow({ step: 'lost_response', source, targetName });
          return;
        }
        const body = result.data as { code?: unknown; suggestedName?: unknown } | undefined;
        if (result.status === 409 || body?.code === 'asset_conflict') {
          setImportFlow({
            step: 'conflict',
            source,
            targetName,
            suggestedName: typeof body?.suggestedName === 'string' ? body.suggestedName : undefined,
          });
          return;
        }
        setImportFlow({ step: 'error', message: result.error || 'Could not import asset.', source });
        return;
      }
      setRefreshToken((c) => c + 1);
      setImportFlow({ step: 'receipt', result: result.data });
    } catch {
      if (!lifetime.signal.aborted) setImportFlow({ step: 'lost_response', source, targetName });
    }
  };

  const appendDraft = props.appendComposerDraft as ((text: string) => void) | undefined;

  return (
    <VideoProjectPanelViewNative
      compositionPath={path}
      job={job}
      sourceSha256={sourceSha256}
      assets={assets}
      assetsTruncated={assetsTruncated}
      renders={renders}
      rendersTruncated={rendersTruncated}
      loading={loading}
      renderStarting={renderStarting}
      hostUnreachable={hostUnreachable}
      hostErrorOperation={hostErrorOperation}
      elapsedSeconds={job ? Math.max(0, (now - Date.parse(job.startedAt)) / 1000) : 0}
      importFlow={importFlow}
      onRefresh={() => setRefreshToken((c) => c + 1)}
      onStartRender={() => void handleStartRender()}
      onCancelRender={() => void handleCancelRender()}
      onCheckRender={() => void loadAll()}
      onOpenRender={(mp4Path) => {
        const tab = props.fileTabFor?.(mp4Path);
        if (tab) props.openTransientTab(tab);
      }}
      onOpenAddArtifact={openPicker}
      onImportQueryChange={handleImportQueryChange}
      onSelectImportCandidate={(c) =>
        setImportFlow({ step: 'confirm', source: c.source, targetName: c.name, size: c.size })
      }
      onConfirmImport={(src, target) => void handleConfirmImport(src, target)}
      onBackToImportPicker={openPicker}
      onCloseImportFlow={() => {
        importAbort.current?.abort();
        pickerAbort.current?.abort();
        setImportFlow({ step: 'closed' });
      }}
      onAskPoToPlace={
        appendDraft
          ? (asset) => {
              appendDraft(
                t('videoEditor.askPoToPlaceDraft', 'Please place `{href}` in `{path}`.', {
                  href: asset.href,
                  path,
                }),
              );
              if (props.openConversation) props.openConversation();
              else props.openTab(null);
            }
          : undefined
      }
    />
  );
}

const TOUCH_TARGET_MIN = 44;

const styles = StyleSheet.create((theme) => ({
  scroll: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(4) },
  header: { gap: theme.spacing(1) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    padding: theme.spacing(3.5),
    gap: theme.spacing(2.5),
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  cardTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  stack: { gap: theme.spacing(2.5) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  list: { gap: theme.spacing(1.5) },
  itemRow: {
    minHeight: TOUCH_TARGET_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(1),
  },
  itemText: { flex: 1, gap: 2 },
  pathCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(2.5),
  },
  bodyText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.hi },
  dimText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  errorText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
  mono: { flex: 1, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.hi },
  monoDim: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
}));
