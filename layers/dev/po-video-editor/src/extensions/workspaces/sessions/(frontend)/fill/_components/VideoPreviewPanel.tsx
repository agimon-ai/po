import { PO_REFERENCE_DRAG_TYPE, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { type DragEvent, useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../../../../../../generated/client';
import { VIDEO_ARTIFACT_PREFIX, type VideoAssetItem, type VideoRenderJob } from '../../../../../../types/videoEditor';
import { authorSourceActionSlot } from '../_lib/authorSourceAction';
import { isLoopbackStudioPreviewUrl } from '../_lib/shotAt';
import {
  basenameOf,
  importProjectAsset,
  listProjectAssets,
  listSessionArtifactMedia,
  parseArtifactDrop,
  searchWorkspaceMedia,
} from '../_lib/videoAssetsApi';
import { compositionFolder, renderJobFailure, type VideoFailure, videoFailure } from '../_lib/videoFailure';
import type { MediaCandidate, VideoAssetImportFlowState } from './VideoAssets';
import {
  type AnnotationTool,
  type StageMark,
  type VideoAnnotation,
  type VideoPlayerState,
  VideoPreviewPanelView,
  type VideoPreviewPanelState,
} from './VideoPreviewPanelView';
import type { VideoRenderStripState } from './VideoRenderStrip';

/** The subset of Author's focused-source description this panel reads. */
export interface VideoPreviewSource {
  path: string;
  hasUnsavedChanges?: boolean;
  revision?: number;
}

/** Author's timed annotation candidate, restated because a browser plugin may not import po-author. */
export interface TimedAnnotationCandidate extends StageMark {
  timeSeconds: number;
  frame?: number;
  intrinsicWidth: number;
  intrinsicHeight: number;
  viewport: { width: number; height: number };
  evidence: Blob;
  thumbnailUrl: string;
}

/** The Author panel props this panel reads; Author versions without them simply leave them unset. */
export interface VideoPreviewPanelProps extends WebPluginSlotProps {
  source?: VideoPreviewSource;
  activeTool?: AnnotationTool;
  displayedAnnotations?: readonly VideoAnnotation[];
  pendingCandidate?: boolean;
  onAnnotationCandidate?: (candidate: TimedAnnotationCandidate) => void;
  /** Author accepts timed candidates. */
  timedAnnotations?: true;
  seekRequest?: { timeSeconds: number; sequence: number };
  /** Author follows the file on disk; called only when the HTML itself changed, never for manifests, CSS or assets. */
  onSourceChanged?: () => void;
}

const IDLE_PLAYER: VideoPlayerState = { ready: false, currentTime: 0, isPlaying: false, muted: false };
const POLL_MS = 2000;
/** How long a ready context may wait for the player's `ready` before the panel offers Retry preview. */
const STALL_MS = 15_000;

function isRunning(job: VideoRenderJob | null): boolean {
  return job?.status === 'rendering' || job?.status === 'cancelling';
}

/** Wall-clock milliseconds, ticking each second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** HyperFrames runtime protocol v1 wants a rational frame rate. */
function rational(fps: number) {
  return Number.isInteger(fps)
    ? { numerator: fps, denominator: 1 }
    : { numerator: Math.round(fps * 1000), denominator: 1000 };
}

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Plays the composition in its real runtime, served cross-origin by this session's Studio.
 * Studio serves that page restricted for another site: playback controls and `state`
 * reports only. Stage marks are drawn here with Author's active tool and handed to Author,
 * with Studio's render of that frame as evidence.
 */
export function VideoPreviewPanel(props: VideoPreviewPanelProps) {
  const t = useT();
  const { sessionId, source, onAnnotationCandidate } = props;
  const path = source?.path ?? '';
  const frame = useRef<HTMLIFrameElement>(null);
  const captureAbort = useRef<AbortController | null>(null);
  const pendingSeek = useRef<{ timeSeconds: number; sequence: number } | undefined>(undefined);
  const lastAppliedSeek = useRef<number | undefined>(undefined);
  const [state, setState] = useState<VideoPreviewPanelState>({ status: path === '' ? 'empty' : 'loading' });
  const [player, setPlayer] = useState(IDLE_PLAYER);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [reload, setReload] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [loadingSince, setLoadingSince] = useState(Date.now);
  const [stalled, setStalled] = useState(false);
  const [drafted, setDrafted] = useState(false);
  const [focus, setFocus] = useState<{ target: 'render' | 'startPreview'; sequence: number }>();
  const markTime = useRef(0);
  const contextAbort = useRef<AbortController | null>(null);
  // Author's own save bumps `revision`; only a change made elsewhere asks Author to follow.
  const lastSource = useRef<{ sha: string; revision: number | undefined } | undefined>(undefined);
  const onSourceChanged = useRef(props.onSourceChanged);
  onSourceChanged.current = props.onSourceChanged;

  const requestFocus = (target: 'render' | 'startPreview') =>
    setFocus((previous) => ({ target, sequence: (previous?.sequence ?? 0) + 1 }));

  // Reset player, notice, and any in-flight capture when switching session or composition path.
  useEffect(() => {
    captureAbort.current?.abort();
    captureAbort.current = null;
    setCapturing(false);
    setNotice(undefined);
    setDrafted(false);
    setPlayer(IDLE_PLAYER);
    pendingSeek.current = undefined;
    lastSource.current = undefined;
    if (sessionId === null || path === '') {
      setState({ status: 'empty' });
    } else {
      setState({ status: 'loading' });
    }
  }, [sessionId, path]);

  const revision = source?.revision;
  useEffect(() => {
    if (sessionId === null || path === '') {
      setState({ status: 'empty' });
      return;
    }
    const lifetime = new AbortController();
    contextAbort.current = lifetime;
    setLoadingSince(Date.now());
    setState((previous) =>
      previous.status === 'ready' && previous.context.path === path ? previous : { status: 'loading' },
    );
    api
      .session(sessionId)
      .context({ query: { path }, signal: lifetime.signal })
      .then((result) => {
        // Checked first: an abort this tab caused is not a lost connection.
        if (lifetime.signal.aborted) return;
        if (!result.ok) {
          setState({ status: 'error', failure: videoFailure(result) });
          return;
        }
        if (!isLoopbackStudioPreviewUrl(result.data.previewUrl)) {
          setState({
            status: 'error',
            failure: videoFailure({
              status: 500,
              error: t('videoEditor.invalidPreviewUrl', 'Studio returned an unexpected preview URL.'),
            }),
          });
          return;
        }
        const previous = lastSource.current;
        lastSource.current = { sha: result.data.sourceSha256, revision };
        if (previous !== undefined && previous.revision === revision && previous.sha !== result.data.sourceSha256)
          onSourceChanged.current?.();
        setState({ status: 'ready', context: result.data });
      })
      .catch((reason: unknown) => {
        if (!lifetime.signal.aborted)
          setState({ status: 'error', failure: videoFailure({ status: 500, error: message(reason) }) });
      });
    return () => lifetime.abort();
  }, [sessionId, path, revision, reload, t]);

  const signature = state.status === 'ready' ? state.context.signature : '';
  const shown = useRef(signature);
  shown.current = signature;
  useEffect(() => {
    captureAbort.current?.abort();
    captureAbort.current = null;
    setCapturing(false);
    setPlayer(IDLE_PLAYER);
  }, [signature, attempt]);

  // A local frame that never says `ready` is kept, with a way to remount it.
  const ready = state.status === 'ready';
  useEffect(() => {
    setStalled(false);
    if (!ready || player.ready) return;
    const id = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(id);
  }, [ready, player.ready, signature, attempt]);

  const refresh = () => {
    setDrafted(false);
    setAttempt((count) => count + 1);
    setReload((count) => count + 1);
  };
  const stopWaiting = () => {
    contextAbort.current?.abort();
    setState({ status: 'stopped' });
    requestFocus('startPreview');
  };

  // The host owns the render; this tab only reads it, starts it and asks to cancel it.
  const [job, setJob] = useState<VideoRenderJob | null>(null);
  const [renderStarting, setRenderStarting] = useState(false);
  const [pollLost, setPollLost] = useState(false);
  const [statusLost, setStatusLost] = useState(false);
  const [startFailure, setStartFailure] = useState<VideoFailure>();
  const [dismissed, setDismissed] = useState<string>();
  const [receiptSignature, setReceiptSignature] = useState<{ jobId: string; signature: string }>();
  const renderLifetime = useRef(new AbortController());
  const sawRunning = useRef(false);
  const cancelAsked = useRef(false);

  const applyJob = useCallback((next: VideoRenderJob | null) => {
    if (next === null) {
      if (sawRunning.current) setStatusLost(true);
      sawRunning.current = false;
      setJob(null);
      return;
    }
    setStatusLost(false);
    const running = isRunning(next);
    if (!running && cancelAsked.current) {
      cancelAsked.current = false;
      setFocus((previous) => ({ target: 'render', sequence: (previous?.sequence ?? 0) + 1 }));
    }
    sawRunning.current = running;
    setJob(next);
  }, []);

  const readStatus = useCallback(async () => {
    if (sessionId === null || path === '') return;
    const { signal } = renderLifetime.current;
    const result = await api.session(sessionId).renderStatus({ query: { path }, signal });
    if (signal.aborted) return;
    // A failed read on mount shows nothing; /context or the next press owns that error.
    if (!result.ok) {
      if (sawRunning.current) setPollLost(true);
      return;
    }
    setPollLost(false);
    applyJob(result.data);
  }, [sessionId, path, applyJob]);

  useEffect(() => {
    const lifetime = new AbortController();
    renderLifetime.current = lifetime;
    sawRunning.current = false;
    cancelAsked.current = false;
    setJob(null);
    setRenderStarting(false);
    setPollLost(false);
    setStatusLost(false);
    setStartFailure(undefined);
    void readStatus();
    return () => lifetime.abort();
  }, [readStatus]);

  const running = isRunning(job);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => void readStatus(), POLL_MS);
    return () => clearInterval(id);
  }, [running, readStatus]);

  // Coming back to the tab: the render may have moved on, and Studio may have saved the file.
  const visible = useRef({ readStatus, ready });
  visible.current = { readStatus, ready };
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      void visible.current.readStatus();
      if (visible.current.ready) setReload((count) => count + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (job?.status === 'complete' && signature !== '' && receiptSignature?.jobId !== job.jobId)
      setReceiptSignature({ jobId: job.jobId, signature });
  }, [job, signature, receiptSignature]);

  const startRender = async () => {
    if (sessionId === null || path === '') return;
    const { signal } = renderLifetime.current;
    const body = { path, jobId: crypto.randomUUID() };
    setRenderStarting(true);
    setStartFailure(undefined);
    setStatusLost(false);
    setDrafted(false);
    try {
      let result = await api.session(sessionId).startRender({ body, signal });
      // The same jobId makes a retry after a lost reply return the job the first press started.
      if (!signal.aborted && !result.ok && (result.status === 0 || result.status === 502))
        result = await api.session(sessionId).startRender({ body, signal });
      if (signal.aborted) return;
      if (!result.ok) {
        setStartFailure(videoFailure(result));
        return;
      }
      setPollLost(false);
      applyJob(result.data);
    } catch (reason) {
      if (!signal.aborted) setStartFailure(videoFailure({ status: 500, error: message(reason) }));
    } finally {
      if (!signal.aborted) setRenderStarting(false);
    }
  };

  const cancelRender = async () => {
    if (sessionId === null || job === null) return;
    const { signal } = renderLifetime.current;
    cancelAsked.current = true;
    setJob({ ...job, status: 'cancelling' });
    const result = await api.session(sessionId).cancelRender({ body: { path, jobId: job.jobId }, signal });
    if (signal.aborted) return;
    if (result.ok && result.data !== null) applyJob(result.data);
    else {
      if (!result.ok && videoFailure(result).cause === 'lost_connection') setPollLost(true);
      void readStatus();
    }
  };

  const dismissRender = () => {
    if (statusLost) setStatusLost(false);
    else if (startFailure !== undefined) setStartFailure(undefined);
    else if (job !== null) setDismissed(job.jobId);
    requestFocus('render');
  };

  // Studio-independent assets listing and import flow (runs even when Studio is loading, stopped, or remote).
  const [assets, setAssets] = useState<VideoAssetItem[]>([]);
  const [assetsTruncated, setAssetsTruncated] = useState(false);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetsError, setAssetsError] = useState<string>();
  const [assetsSourceSha256, setAssetsSourceSha256] = useState<string>();
  const [assetsDrawerOpen, setAssetsDrawerOpen] = useState(false);
  const [assetsReload, setAssetsReload] = useState(0);
  const [importFlow, setImportFlow] = useState<VideoAssetImportFlowState>({ step: 'closed' });
  const [dropOverlay, setDropOverlay] = useState<'active' | 'foreign' | null>(null);
  const addArtifactRef = useRef<HTMLButtonElement | null>(null);
  const importAbort = useRef<AbortController | null>(null);
  const pickerWorkspaceAbort = useRef<AbortController | null>(null);
  const foreignTimer = useRef<number | null>(null);

  useEffect(() => {
    importAbort.current?.abort();
    pickerWorkspaceAbort.current?.abort();
    setAssets([]);
    setAssetsTruncated(false);
    setAssetsError(undefined);
    setAssetsSourceSha256(undefined);
    setAssetsDrawerOpen(false);
    setImportFlow({ step: 'closed' });
    setDropOverlay(null);
  }, [sessionId, path]);

  useEffect(() => {
    if (sessionId === null || path === '') {
      setAssetsLoading(false);
      return;
    }
    const lifetime = new AbortController();
    setAssetsLoading(true);
    setAssetsError(undefined);
    void listProjectAssets(sessionId, path, lifetime.signal)
      .then((result) => {
        if (lifetime.signal.aborted) return;
        if (!result.ok) {
          setAssetsError(result.error || t('videoEditor.assetsLoadError', 'Could not load project assets.'));
          return;
        }
        setAssets(result.data.assets);
        setAssetsTruncated(result.data.assetsTruncated);
        setAssetsSourceSha256(result.data.sourceSha256);
      })
      .catch((reason: unknown) => {
        if (!lifetime.signal.aborted) setAssetsError(message(reason));
      })
      .finally(() => {
        if (!lifetime.signal.aborted) setAssetsLoading(false);
      });
    return () => lifetime.abort();
  }, [sessionId, path, revision, assetsReload, t]);

  const openPicker = useCallback(() => {
    if (sessionId === null || path === '') return;
    importAbort.current?.abort();
    pickerWorkspaceAbort.current?.abort();
    const lifetime = new AbortController();
    importAbort.current = lifetime;
    setImportFlow({
      step: 'picker',
      query: '',
      artifactItems: [],
      workspaceItems: [],
      workspaceLoading: true,
    });
    void listSessionArtifactMedia(sessionId, lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      setImportFlow((current) =>
        current.step !== 'picker'
          ? current
          : result.ok
            ? { ...current, artifactItems: result.items, artifactError: undefined }
            : { ...current, artifactError: result.error },
      );
    });
    void searchWorkspaceMedia(sessionId, '', lifetime.signal).then((result) => {
      if (lifetime.signal.aborted) return;
      setImportFlow((current) =>
        current.step !== 'picker'
          ? current
          : result.ok
            ? { ...current, workspaceItems: result.items, workspaceError: undefined, workspaceLoading: false }
            : { ...current, workspaceError: result.error, workspaceLoading: false },
      );
    });
  }, [sessionId, path]);

  const handleImportQueryChange = useCallback(
    (query: string) => {
      if (sessionId === null) return;
      pickerWorkspaceAbort.current?.abort();
      const lifetime = new AbortController();
      pickerWorkspaceAbort.current = lifetime;
      setImportFlow((current) => (current.step === 'picker' ? { ...current, query, workspaceLoading: true } : current));
      void searchWorkspaceMedia(sessionId, query, lifetime.signal).then((result) => {
        if (lifetime.signal.aborted) return;
        setImportFlow((current) =>
          current.step !== 'picker'
            ? current
            : result.ok
              ? { ...current, workspaceItems: result.items, workspaceError: undefined, workspaceLoading: false }
              : { ...current, workspaceError: result.error, workspaceLoading: false },
        );
      });
    },
    [sessionId],
  );

  const handleSelectImportCandidate = useCallback((candidate: MediaCandidate) => {
    setImportFlow({
      step: 'confirm',
      source: candidate.source,
      targetName: candidate.name,
      size: candidate.size,
    });
  }, []);

  const handleConfirmImport = useCallback(
    async (sourcePath: string, targetName: string) => {
      if (sessionId === null || path === '') return;
      importAbort.current?.abort();
      const lifetime = new AbortController();
      importAbort.current = lifetime;
      setImportFlow({ step: 'copying', source: sourcePath, targetName });
      try {
        const result = await importProjectAsset(sessionId, { path, source: sourcePath, targetName }, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (!result.ok) {
          if (result.status === 0 || result.status === 502) {
            setImportFlow({ step: 'lost_response', source: sourcePath, targetName });
            return;
          }
          const body = result.data as { code?: unknown; suggestedName?: unknown } | undefined;
          if (result.status === 409 || body?.code === 'asset_conflict') {
            setImportFlow({
              step: 'conflict',
              source: sourcePath,
              targetName,
              suggestedName: typeof body?.suggestedName === 'string' ? body.suggestedName : undefined,
            });
            return;
          }
          setImportFlow({
            step: 'error',
            message: result.error || t('videoEditor.importFailed', 'Could not import asset.'),
            source: sourcePath,
          });
          return;
        }
        setAssetsReload((count) => count + 1);
        setImportFlow({ step: 'receipt', result: result.data });
      } catch {
        if (!lifetime.signal.aborted) {
          setImportFlow({ step: 'lost_response', source: sourcePath, targetName });
        }
      }
    },
    [sessionId, path, t],
  );

  const handleCloseImportFlow = useCallback(() => {
    importAbort.current?.abort();
    pickerWorkspaceAbort.current?.abort();
    setImportFlow({ step: 'closed' });
    addArtifactRef.current?.focus();
  }, []);

  const dropDisabled =
    sessionId === null ||
    path === '' ||
    state.status === 'empty' ||
    (state.status === 'error' && state.failure.cause === 'not_available');

  useEffect(() => {
    const clearDrop = () => setDropOverlay(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDropOverlay(null);
    };
    window.addEventListener('dragend', clearDrop);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('dragend', clearDrop);
      window.removeEventListener('keydown', onKeyDown);
      if (foreignTimer.current !== null) window.clearTimeout(foreignTimer.current);
    };
  }, []);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (dropDisabled) return;
    if (!event.dataTransfer.types.includes(PO_REFERENCE_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDropOverlay((current) => (current === 'foreign' ? current : 'active'));
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropOverlay(null);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (dropDisabled || sessionId === null) return;
    const raw = event.dataTransfer.getData(PO_REFERENCE_DRAG_TYPE);
    if (!raw) {
      setDropOverlay(null);
      return;
    }
    event.preventDefault();
    const parsed = parseArtifactDrop(raw, sessionId);
    if (parsed.kind === 'foreign') {
      setDropOverlay('foreign');
      if (foreignTimer.current !== null) window.clearTimeout(foreignTimer.current);
      foreignTimer.current = window.setTimeout(() => setDropOverlay(null), 3_000);
      return;
    }
    setDropOverlay(null);
    if (parsed.kind === 'accept') {
      setImportFlow({ step: 'confirm', source: parsed.source, targetName: parsed.targetName });
    }
  };

  const now = useNow(state.status === 'loading' || running);
  const currentSourceSha = state.status === 'ready' ? state.context.sourceSha256 : assetsSourceSha256;
  const render: VideoRenderStripState = statusLost
    ? { status: 'statusLost' }
    : startFailure !== undefined
      ? { status: 'failed', failure: startFailure }
      : job === null || job.jobId === dismissed
        ? { status: 'none' }
        : job.status === 'rendering' || job.status === 'cancelling'
          ? {
              status: job.status,
              elapsedSeconds: (now - Date.parse(job.startedAt)) / 1000,
              connectionLost: pollLost,
            }
          : job.status === 'cancelled'
            ? { status: 'cancelled' }
            : job.status === 'cancel_requested'
              ? { status: 'cancel_requested' }
              : job.status === 'complete' && job.result !== undefined
                ? {
                    status: 'complete',
                    result: job.result,
                    finishedAt: job.finishedAt ?? job.startedAt,
                    stale:
                      job.sourceSha256 !== undefined && currentSourceSha !== undefined
                        ? job.sourceSha256 !== currentSourceSha
                        : signature !== '' &&
                          receiptSignature?.jobId === job.jobId &&
                          receiptSignature.signature !== signature,
                  }
                : job.status === 'failed'
                  ? { status: 'failed', failure: renderJobFailure(job.error) }
                  : { status: 'none' };

  // Author opens the MP4 when installed; a repository file falls back to the host's file tab.
  // Call author.createTab only inside the click handler because it registers transient tab state in Author's store.
  const renderPath = render.status === 'complete' ? render.result.path : undefined;
  const author = sessionId === null ? undefined : props.slotData?.(authorSourceActionSlot)?.[0]?.data;
  const fallbackRenderTab =
    renderPath === undefined ||
    sessionId === null ||
    author !== undefined ||
    renderPath.startsWith(VIDEO_ARTIFACT_PREFIX)
      ? undefined
      : props.fileTabFor?.(renderPath);
  const openRender =
    renderPath === undefined || sessionId === null
      ? undefined
      : author !== undefined
        ? () => props.openTransientTab(author.createTab({ sessionId, path: renderPath }))
        : fallbackRenderTab === undefined
          ? undefined
          : () => props.openTransientTab(fallbackRenderTab);

  // Typed as required, but hosts without a composer leave it out.
  const appendDraft = props.appendComposerDraft as ((text: string) => void) | undefined;
  const askPo =
    appendDraft === undefined
      ? undefined
      : (failure: VideoFailure) => {
          appendDraft(
            t('videoEditor.askPoDraft', 'Please fix the video in {folder}: {reason}', {
              folder: compositionFolder(path),
              reason: failure.reason || failure.cause,
            }),
          );
          if (props.openConversation) props.openConversation();
          else props.openTab(null);
          setDrafted(true);
        };

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (frame.current === null || event.source !== frame.current.contentWindow) return;
      // sandbox="allow-scripts" gives the iframe an opaque origin ("null").
      if (event.origin !== 'null') return;
      const data = event.data as Record<string, unknown> | null;
      if (typeof data !== 'object' || data === null || data.source !== 'hf-preview') return;
      if (data.type === 'ready') setPlayer((previous) => ({ ...previous, ready: true }));
      if (data.type === 'state')
        setPlayer({
          ready: true,
          currentTime: typeof data.currentTime === 'number' && Number.isFinite(data.currentTime) ? data.currentTime : 0,
          isPlaying: data.isPlaying === true,
          muted: data.muted === true,
        });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);

  const fps = state.status === 'ready' ? state.context.timeline.fps : 30;
  const control = useCallback(
    (action: string, extra: Record<string, unknown> = {}) => {
      // Outbound messages to an opaque-origin sandboxed iframe must use "*"; only non-secret playback commands are sent.
      frame.current?.contentWindow?.postMessage(
        {
          source: 'hf-parent',
          type: 'control',
          action,
          protocolVersion: 1,
          fps: rational(fps),
          capabilities: [],
          ...extra,
        },
        '*',
      );
    },
    [fps],
  );
  const seek = useCallback(
    (seconds: number) => {
      setPlayer((previous) => ({ ...previous, currentTime: seconds }));
      control('seek', { timeSeconds: seconds, seekMode: 'commit' });
    },
    [control],
  );

  // Queue feedback seek requests until the current iframe player reports ready.
  const seekRequest = props.seekRequest;
  useEffect(() => {
    if (seekRequest === undefined) return;
    if (lastAppliedSeek.current === seekRequest.sequence) return;
    if (!player.ready) {
      pendingSeek.current = seekRequest;
      return;
    }
    lastAppliedSeek.current = seekRequest.sequence;
    pendingSeek.current = undefined;
    control('pause');
    seek(seekRequest.timeSeconds);
  }, [seekRequest, player.ready, control, seek]);

  useEffect(() => {
    if (!player.ready || pendingSeek.current === undefined) return;
    const queued = pendingSeek.current;
    if (lastAppliedSeek.current === queued.sequence) {
      pendingSeek.current = undefined;
      return;
    }
    lastAppliedSeek.current = queued.sequence;
    pendingSeek.current = undefined;
    control('pause');
    seek(queued.timeSeconds);
  }, [player.ready, control, seek]);

  const capture = async (mark: StageMark, viewport: { width: number; height: number }) => {
    if (sessionId === null || state.status !== 'ready' || onAnnotationCandidate === undefined) return;
    const { context } = state;
    const timeSeconds = markTime.current;
    captureAbort.current?.abort();
    const controller = new AbortController();
    captureAbort.current = controller;
    setCapturing(true);
    setNotice(undefined);
    let thumbnailUrl: string | undefined;
    try {
      const result = await api
        .session(sessionId)
        .frame({ query: { path: context.path, t: String(timeSeconds) }, signal: controller.signal });
      if (controller.signal.aborted || shown.current !== context.signature) return;
      if (!result.ok) throw new Error(result.error);
      const evidence = await result.response.blob();
      // A reloaded composition makes the mark stale; Author refuses stale revisions the same way.
      if (controller.signal.aborted || shown.current !== context.signature) return;
      thumbnailUrl = URL.createObjectURL(evidence);
      onAnnotationCandidate({
        ...mark,
        timeSeconds,
        frame: Math.round(timeSeconds * context.timeline.fps),
        intrinsicWidth: context.timeline.width ?? 1920,
        intrinsicHeight: context.timeline.height ?? 1080,
        viewport,
        evidence,
        thumbnailUrl,
      });
    } catch (reason) {
      if (thumbnailUrl !== undefined) URL.revokeObjectURL(thumbnailUrl);
      if (controller.signal.aborted) return;
      setNotice(
        t('videoEditor.captureFailed', 'The frame could not be captured: {reason}', {
          reason: message(reason),
        }),
      );
    } finally {
      if (captureAbort.current === controller) {
        captureAbort.current = null;
        setCapturing(false);
      }
    }
  };

  const askPoToPlace =
    appendDraft === undefined
      ? undefined
      : (asset: Pick<VideoAssetItem, 'href' | 'name'>) => {
          appendDraft(
            t('videoEditor.askPoToPlaceDraft', 'Please place `{href}` in `{path}`.', {
              href: asset.href,
              path,
            }),
          );
          if (props.openConversation) props.openConversation();
          else props.openTab(null);
        };

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <VideoPreviewPanelView
        state={state}
        player={player}
        frameRef={frame}
        unsaved={source?.hasUnsavedChanges === true}
        activeTool={props.activeTool}
        annotations={props.displayedAnnotations}
        annotation={
          props.timedAnnotations !== true || onAnnotationCandidate === undefined
            ? 'unsupported'
            : capturing
              ? 'capturing'
              : props.pendingCandidate
                ? 'pending'
                : 'ready'
        }
        timelineOpen={timelineOpen}
        notice={notice}
        startingSeconds={(now - loadingSince) / 1000}
        previewAttempt={attempt}
        previewStalled={stalled}
        render={render}
        renderStarting={renderStarting}
        drafted={drafted}
        focus={focus}
        compositionPath={path || undefined}
        assets={assets}
        assetsTruncated={assetsTruncated}
        assetsLoading={assetsLoading}
        assetsError={assetsError}
        assetsDrawerOpen={assetsDrawerOpen}
        addArtifactRef={addArtifactRef}
        importFlow={importFlow}
        dropOverlay={dropOverlay}
        onToggleAssetsDrawer={() => setAssetsDrawerOpen((open) => !open)}
        onOpenAddArtifact={openPicker}
        onImportQueryChange={handleImportQueryChange}
        onSelectImportCandidate={handleSelectImportCandidate}
        onConfirmImport={(src, targetName) => void handleConfirmImport(src, targetName)}
        onBackToImportPicker={openPicker}
        onCloseImportFlow={handleCloseImportFlow}
        onAskPoToPlace={askPoToPlace}
        onImportUnresolved={(uri) => setImportFlow({ step: 'confirm', source: uri, targetName: basenameOf(uri) })}
        onToggleTimeline={() => setTimelineOpen((open) => !open)}
        onTogglePlay={() => control(player.isPlaying ? 'pause' : 'play')}
        onToggleMute={() => control('set-muted', { muted: !player.muted })}
        onSeek={seek}
        onRefresh={refresh}
        onStopWaiting={stopWaiting}
        onRender={sessionId === null || path === '' ? undefined : () => void startRender()}
        onCancelRender={() => void cancelRender()}
        onCheckRender={() => void readStatus()}
        onDismissRender={dismissRender}
        onOpenRender={openRender}
        onAskPo={askPo}
        onMarkStart={() => {
          markTime.current = player.currentTime;
          if (player.isPlaying) control('pause');
        }}
        onMark={(mark, viewport) => void capture(mark, viewport)}
      />
    </div>
  );
}
