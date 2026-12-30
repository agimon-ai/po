import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  ExternalLinkIcon,
  ListIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Spinner,
  VolumeIcon,
  cn,
} from '@agimon-ai/po-web-components';
import { type PointerEvent, type RefObject, useEffect, useRef, useState } from 'react';

import type { VideoAssetItem, VideoEditorContext, VideoShot, VideoTimeline } from '../../../../../../types/videoEditor';
import { shotAt } from '../_lib/shotAt';
import { mapTransportKey } from '../_lib/transportKeys';
import { formatElapsed, sameStudioOrigin, type VideoFailure } from '../_lib/videoFailure';
import { type MediaCandidate, type VideoAssetImportFlowState, VideoImportFlow, VideoProjectBar } from './VideoAssets';
import { FailureActions, useFailureCopy, VideoRenderStrip, type VideoRenderStripState } from './VideoRenderStrip';

export interface VideoPlayerState {
  ready: boolean;
  currentTime: number;
  isPlaying: boolean;
  muted: boolean;
}

export type VideoPreviewPanelState =
  | { status: 'empty' }
  | { status: 'loading' }
  /** The person pressed Stop waiting; Studio may still be starting on the host. */
  | { status: 'stopped' }
  | { status: 'error'; failure: VideoFailure }
  | { status: 'ready'; context: VideoEditorContext };

interface Point {
  x: number;
  y: number;
}

/** A mark on the stage, normalized to the composition frame. */
export interface StageMark {
  mode: 'region' | 'point';
  point: Point;
  rect?: { x: number; y: number; width: number; height: number };
  stroke?: readonly Point[];
}

/** An unsent Author annotation, numbered as the Feedback rail numbers it. */
export interface VideoAnnotation extends StageMark {
  ordinal: number;
  timeSeconds?: number;
}

export type AnnotationTool = 'select' | 'mark' | 'comment' | 'draw' | 'pan';
export type AnnotationState = 'ready' | 'capturing' | 'pending' | 'unsupported';

export interface VideoPreviewPanelViewProps {
  state: VideoPreviewPanelState;
  player: VideoPlayerState;
  frameRef?: RefObject<HTMLIFrameElement | null>;
  unsaved?: boolean;
  activeTool?: AnnotationTool;
  annotations?: readonly VideoAnnotation[];
  annotation?: AnnotationState;
  timelineOpen?: boolean;
  notice?: string;
  /** Seconds since Studio started loading; the container ticks it. */
  startingSeconds?: number;
  /** Bumped by Retry preview so the frame remounts on an unchanged file. */
  previewAttempt?: number;
  /** The frame sent no `ready` in time. */
  previewStalled?: boolean;
  render?: VideoRenderStripState;
  /** Render MP4 was pressed and the host has not answered yet. */
  renderStarting?: boolean;
  /** Ask Po to fix put its instruction in the composer. */
  drafted?: boolean;
  /** Moves focus to a control that took over from one that disappeared. */
  focus?: { target: 'render' | 'startPreview'; sequence: number };
  /** Scoped path of the open composition for the Studio-independent Project bar. */
  compositionPath?: string;
  assets?: readonly VideoAssetItem[];
  assetsTruncated?: boolean;
  assetsLoading?: boolean;
  assetsError?: string;
  assetsDrawerOpen?: boolean;
  addArtifactRef?: RefObject<HTMLButtonElement | null>;
  importFlow?: VideoAssetImportFlowState;
  dropOverlay?: 'active' | 'foreign' | null;
  onToggleAssetsDrawer?: () => void;
  onOpenAddArtifact?: () => void;
  onImportQueryChange?: (query: string) => void;
  onSelectImportCandidate?: (candidate: MediaCandidate) => void;
  onConfirmImport?: (source: string, targetName: string) => void;
  onBackToImportPicker?: () => void;
  onCloseImportFlow?: () => void;
  onAskPoToPlace?: (asset: Pick<VideoAssetItem, 'href' | 'name'>) => void;
  onImportUnresolved?: (uri: string) => void;
  onToggleTimeline?: () => void;
  onTogglePlay?: () => void;
  onToggleMute?: () => void;
  onSeek?: (seconds: number) => void;
  onRefresh?: () => void;
  onStopWaiting?: () => void;
  onRender?: () => void;
  onCancelRender?: () => void;
  onCheckRender?: () => void;
  onDismissRender?: () => void;
  /** Absent when no tab can show the MP4. */
  onOpenRender?: () => void;
  /** Absent in hosts without a composer. */
  onAskPo?: (failure: VideoFailure) => void;
  /** The person started marking; the container pauses and pins the time. */
  onMarkStart?: () => void;
  onMark?: (mark: StageMark, viewport: { width: number; height: number }) => void;
}

/** Author shows a timed mark only on its own frame; the same tolerance keeps both views in step. */
const FRAME_TOLERANCE = 0.1;
const MIN_REGION = 0.01;
const TICK_STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
const MARK_FRAME = 'pointer-events-none absolute border-2 border-po-magenta bg-po-magenta/10';
const PIN =
  'flex h-6 min-w-6 items-center justify-center rounded-full border-2 border-po-panel bg-po-magenta px-1 text-sm font-semibold text-po-rail';

export function formatTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${(safe - minutes * 60).toFixed(1).padStart(4, '0')}`;
}

function percent(value: number, total: number): string {
  return `${total > 0 ? Math.min(100, Math.max(0, (value / total) * 100)) : 0}%`;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

function relative(event: PointerEvent<HTMLElement>): Point {
  const box = event.currentTarget.getBoundingClientRect();
  return { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height) };
}

function bounds(points: readonly Point[]) {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Scales and centres the composition's native canvas to fit, as Studio's player does. */
function useFit(width: number, height: number) {
  const box = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ scale: 0, x: 0, y: 0 });
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const measure = () => {
      const scale = Math.min(element.clientWidth / width, element.clientHeight / height);
      setFit({ scale, x: (element.clientWidth - width * scale) / 2, y: (element.clientHeight - height * scale) / 2 });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width, height]);
  return { box, fit };
}

function MarkShape({ mark, ordinal }: { mark: StageMark; ordinal?: number }) {
  if (mark.mode === 'point')
    return (
      <span
        className={cn(PIN, 'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2')}
        style={{ left: `${mark.point.x * 100}%`, top: `${mark.point.y * 100}%` }}
      >
        {ordinal ?? '•'}
      </span>
    );
  const rect = mark.rect ?? { ...mark.point, width: 0, height: 0 };
  return (
    <>
      {mark.stroke === undefined ? (
        <div
          className={cn(MARK_FRAME, ordinal === undefined && 'border-dashed')}
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.width * 100}%`,
            height: `${rect.height * 100}%`,
          }}
        />
      ) : (
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full overflow-visible text-po-magenta"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
        >
          <polyline
            points={mark.stroke.map((point) => `${point.x * 1000},${point.y * 1000}`).join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth="5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {ordinal === undefined ? null : (
        <span
          className={cn(PIN, 'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2')}
          style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%` }}
        >
          {ordinal}
        </span>
      )}
    </>
  );
}

function Stage(
  props: VideoPreviewPanelViewProps & {
    context: VideoEditorContext;
    onFocusWrapper?: () => void;
  },
) {
  const t = useT();
  const { context, player, activeTool = 'select', annotation = 'unsupported' } = props;
  const width = context.timeline.width ?? 1920;
  const height = context.timeline.height ?? 1080;
  const { box, fit } = useFit(width, height);
  const [drag, setDrag] = useState<{ tool: AnnotationTool; points: Point[] }>();
  const marking =
    (activeTool === 'mark' || activeTool === 'comment' || activeTool === 'draw') && annotation === 'ready';
  useEffect(() => {
    if (!marking) setDrag(undefined);
  }, [marking]);
  const visible = (props.annotations ?? []).filter(
    (item) => item.timeSeconds !== undefined && Math.abs(item.timeSeconds - player.currentTime) <= FRAME_TOLERANCE,
  );

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return;
    setDrag(undefined);
    const end = relative(event);
    const { width: shownWidth, height: shownHeight } = event.currentTarget.getBoundingClientRect();
    const viewport = { width: shownWidth, height: shownHeight };
    if (drag.tool === 'comment') return props.onMark?.({ mode: 'point', point: end }, viewport);
    const points = drag.tool === 'draw' ? [...drag.points, end] : [drag.points[0], end];
    const rect = bounds(points);
    if (rect.width < MIN_REGION || rect.height < MIN_REGION) return;
    props.onMark?.(
      { mode: 'region', point: { x: rect.x, y: rect.y }, rect, ...(drag.tool === 'draw' ? { stroke: points } : {}) },
      viewport,
    );
  };

  const live: StageMark | undefined =
    drag === undefined || drag.tool === 'comment'
      ? undefined
      : drag.tool === 'draw'
        ? { mode: 'region', point: drag.points[0], stroke: drag.points }
        : { mode: 'region', point: drag.points[0], rect: bounds(drag.points) };

  return (
    <div ref={box} className="relative min-h-40 flex-1 overflow-hidden rounded border border-po-border bg-po-bg">
      <iframe
        ref={props.frameRef}
        key={`${context.signature}:${props.previewAttempt ?? 0}`}
        title={t('videoEditor.previewTitle', '{path} preview', { path: context.path })}
        src={context.previewUrl}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="absolute top-0 left-0 origin-top-left border-0"
        style={{ width, height, transform: `translate(${fit.x}px, ${fit.y}px) scale(${fit.scale})` }}
      />
      <div
        data-testid="video-stage-marks"
        aria-label={
          marking
            ? t('videoEditor.annotateFrame', 'Annotate the frame at {time}', { time: formatTime(player.currentTime) })
            : undefined
        }
        className={cn('absolute', marking ? 'cursor-crosshair touch-none' : 'cursor-default')}
        style={{ left: fit.x, top: fit.y, width: width * fit.scale, height: height * fit.scale }}
        onPointerDown={(event) => {
          if (!marking) {
            props.onFocusWrapper?.();
            return;
          }
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          props.onMarkStart?.();
          setDrag({ tool: activeTool, points: [relative(event)] });
        }}
        onPointerMove={(event) => {
          if (drag === undefined || drag.tool === 'comment') return;
          const point = relative(event);
          setDrag({ ...drag, points: drag.tool === 'draw' ? [...drag.points, point] : [drag.points[0], point] });
        }}
        onPointerUp={finish}
        onPointerCancel={() => setDrag(undefined)}
      >
        {visible.map((item) => (
          <MarkShape key={item.ordinal} mark={item} ordinal={item.ordinal} />
        ))}
        {live === undefined ? null : <MarkShape mark={live} />}
      </div>
    </div>
  );
}

function Pins({
  annotations,
  duration,
  disabled,
  onSeek,
}: {
  annotations: readonly VideoAnnotation[];
  duration: number;
  disabled?: boolean;
  onSeek?: (seconds: number) => void;
}) {
  const t = useT();
  return annotations.flatMap(({ ordinal, timeSeconds }) =>
    timeSeconds === undefined
      ? []
      : [
          <button
            key={ordinal}
            type="button"
            disabled={disabled}
            aria-label={t('videoEditor.goToAnnotation', 'Go to annotation {ordinal} at {time}', {
              ordinal,
              time: formatTime(timeSeconds),
            })}
            className={cn(
              PIN,
              'absolute top-1/2 -translate-x-1/2 -translate-y-1/2 hover:ring-2 hover:ring-po-magenta/40 disabled:opacity-50',
            )}
            style={{ left: percent(timeSeconds, duration) }}
            onClick={() => onSeek?.(timeSeconds)}
          >
            {ordinal}
          </button>,
        ],
  );
}

function Timeline({
  timeline,
  currentTime,
  annotations,
  ready,
  onSeek,
}: {
  timeline: VideoTimeline;
  currentTime: number;
  annotations: readonly VideoAnnotation[];
  ready: boolean;
  onSeek?: (seconds: number) => void;
}) {
  const t = useT();
  const duration = timeline.durationSeconds;
  const step = TICK_STEPS.find((candidate) => duration / candidate <= 8) ?? TICK_STEPS.at(-1)!;
  const ticks = Array.from({ length: Math.floor(duration / step) + 1 }, (_, index) => index * step);
  const current = shotAt(timeline, currentTime);
  const shotName = (shot: VideoShot, index: number) =>
    shot.label ?? shot.id ?? t('videoEditor.shotLabel', 'Shot {number}', { number: index + 1 });
  return (
    <div
      aria-label={t('videoEditor.timeline', 'Timeline')}
      role="group"
      className="flex shrink-0 flex-col gap-1 rounded border border-po-border p-2"
    >
      <div className="relative mx-3 h-6">
        <Pins annotations={annotations} duration={duration} disabled={!ready} onSeek={onSeek} />
      </div>
      <div className="@container relative mx-3 h-5 border-b border-po-border-soft">
        {ticks.map((tick, index) => (
          <span
            key={tick}
            className={`absolute -translate-x-1/2 font-mono text-sm text-po-dim tabular-nums ${index % 2 ? 'hidden @sm:inline' : ''}`}
            style={{ left: percent(tick, duration) }}
          >
            {formatTime(tick)}
          </span>
        ))}
      </div>
      <div className="relative mx-3 h-9">
        {timeline.shots.length === 0 ? (
          <p className="text-sm text-po-dim">
            {t(
              'videoEditor.noShots',
              'No timed shots found. Give each shot one element with data-start and data-duration.',
            )}
          </p>
        ) : (
          timeline.shots.map((shot, index) => (
            <button
              key={`${shot.id ?? index}-${shot.start}`}
              type="button"
              disabled={!ready}
              aria-current={shot === current ? 'step' : undefined}
              title={`${shotName(shot, index)} · ${formatTime(shot.start)}`}
              className={cn(
                'absolute inset-y-0 truncate rounded border px-2 text-sm disabled:opacity-50',
                shot === current
                  ? 'border-po-blue bg-po-blue/15 font-medium text-po-hi'
                  : 'border-po-border bg-po-panel text-po-text hover:bg-po-bg',
              )}
              style={{ left: percent(shot.start, duration), width: percent(shot.duration, duration) }}
              onClick={() => onSeek?.(shot.start)}
            >
              {shotName(shot, index)}
            </button>
          ))
        )}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-y-6 w-0.5 -translate-x-1/2 bg-po-red"
          style={{ left: percent(currentTime, duration) }}
        />
      </div>
    </div>
  );
}

function renderBlockedReason(props: VideoPreviewPanelViewProps, t: ReturnType<typeof useT>): string | undefined {
  const status = props.render?.status;
  return props.unsaved
    ? t('videoEditor.saveToRender', 'Save changes to render this version')
    : status === 'rendering'
      ? t('videoEditor.renderBusy', 'Rendering')
      : status === 'cancelling'
        ? t('videoEditor.renderStopping', 'Stopping the last render')
        : undefined;
}

/** Render MP4 button; status text lives in the dedicated status line when `inlineReason` is false. */
function RenderControl({
  props,
  buttonRef,
  inlineReason = true,
}: {
  props: VideoPreviewPanelViewProps;
  buttonRef: RefObject<HTMLButtonElement | null>;
  inlineReason?: boolean;
}) {
  const t = useT();
  if (props.onRender === undefined) return null;
  const blocked = renderBlockedReason(props, t);
  return (
    <span className="flex flex-wrap items-center gap-2">
      {inlineReason && blocked !== undefined ? <span className="text-sm text-po-dim">{blocked}</span> : null}
      <Button
        ref={buttonRef}
        variant="primary"
        size="sm"
        loading={props.renderStarting}
        disabled={blocked !== undefined || props.renderStarting === true}
        onClick={props.onRender}
      >
        {t('videoEditor.renderMp4', 'Render MP4')}
      </Button>
    </span>
  );
}

/** Visibly labelled More menu containing Reload and Edit in Studio (strictly named, disabled when unsaved). */
function PreviewMoreMenu({
  context,
  unsaved,
  onRefresh,
}: {
  context: VideoEditorContext;
  unsaved?: boolean;
  onRefresh?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const canOpenStudio = sameStudioOrigin(context.studioUrl, context.previewUrl);

  return (
    <div className="relative">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {t('videoEditor.more', 'More')}
      </Button>
      {open ? (
        <div
          role="menu"
          aria-label={t('videoEditor.moreActions', 'More preview actions')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
          }}
          className="absolute right-0 bottom-full z-20 mb-1 min-w-44 rounded border border-po-border bg-po-panel p-1 shadow-md"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm text-po-hi hover:bg-po-hover"
            onClick={() => {
              setOpen(false);
              onRefresh?.();
            }}
          >
            <RefreshIcon className="size-3.5 shrink-0 text-po-dim" aria-hidden="true" />
            <span>{t('videoEditor.reload', 'Reload')}</span>
          </button>
          {canOpenStudio ? (
            unsaved ? (
              <button
                type="button"
                role="menuitem"
                disabled
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm text-po-dim opacity-50"
              >
                <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t('videoEditor.editInStudio', 'Edit in Studio')}</span>
              </button>
            ) : (
              <a
                role="menuitem"
                href={context.studioUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpen(false)}
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm text-po-hi hover:bg-po-hover"
              >
                <ExternalLinkIcon className="size-3.5 shrink-0 text-po-dim" aria-hidden="true" />
                <span>{t('videoEditor.editInStudio', 'Edit in Studio')}</span>
              </a>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Studio's own editor, offered only when it is the loopback page on the validated preview's origin. */
function EditInStudio({ context, unsaved }: { context: VideoEditorContext; unsaved?: boolean }) {
  const t = useT();
  if (!sameStudioOrigin(context.studioUrl, context.previewUrl)) return null;
  const label = (
    <>
      <ExternalLinkIcon aria-hidden="true" /> {t('videoEditor.editInStudio', 'Edit in Studio')}
    </>
  );
  return (
    <span className="flex flex-wrap items-center gap-2">
      {/* Button drops `disabled` under asChild, so the blocked state is a real button. */}
      {unsaved ? (
        <Button variant="outline" size="sm" disabled>
          {label}
        </Button>
      ) : (
        <Button asChild variant="outline" size="sm">
          <a href={context.studioUrl} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        </Button>
      )}
    </span>
  );
}

/** Presentation only. The container owns the session API, the runtime bridge and Author's annotations. */
export function VideoPreviewPanelView(props: VideoPreviewPanelViewProps) {
  const t = useT();
  const renderRef = useRef<HTMLButtonElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const { focus, render, state } = props;
  useEffect(() => {
    if (focus !== undefined) (focus.target === 'render' ? renderRef : startRef).current?.focus();
  }, [focus]);

  const unavailable = state.status === 'empty' || (state.status === 'error' && state.failure.cause === 'not_available');
  const activeCompositionPath = props.compositionPath ?? (state.status === 'ready' ? state.context.path : undefined);
  const showProjectBar = !unavailable && activeCompositionPath !== undefined;
  const blockedReason = renderBlockedReason(props, t);

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-col">
      {render === undefined || render.status === 'none' ? null : (
        <div className="shrink-0 px-2 pt-2">
          <VideoRenderStrip
            state={render}
            remote={state.status === 'error' && state.failure.cause === 'remote_browser'}
            onCancel={props.onCancelRender}
            onCheckAgain={props.onCheckRender}
            onDismiss={props.onDismissRender}
            onOpen={props.onOpenRender}
            onRender={props.onRender}
            renderDisabled={blockedReason !== undefined || props.renderStarting === true}
            renderDisabledReason={blockedReason}
            onAskPo={props.onAskPo}
            drafted={props.drafted}
          />
        </div>
      )}
      {showProjectBar ? (
        <VideoProjectBar
          compositionPath={activeCompositionPath}
          assets={props.assets ?? []}
          assetsTruncated={props.assetsTruncated}
          assetsLoading={props.assetsLoading}
          assetsError={props.assetsError}
          drawerOpen={props.assetsDrawerOpen === true}
          addButtonRef={props.addArtifactRef}
          onToggleDrawer={props.onToggleAssetsDrawer}
          onOpenAddArtifact={props.onOpenAddArtifact}
          onAskPoToPlace={props.onAskPoToPlace}
        />
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelBody {...props} renderRef={renderRef} startRef={startRef} />
      </div>
      {!unavailable && props.dropOverlay ? (
        <div
          role="status"
          data-testid="video-drop-overlay"
          className={cn(
            'pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-md border-2 border-dashed p-4 text-center text-sm font-medium',
            props.dropOverlay === 'foreign'
              ? 'border-po-red bg-po-panel/90 text-po-red'
              : 'border-po-blue bg-po-panel/90 text-po-hi',
          )}
        >
          {props.dropOverlay === 'foreign'
            ? t('videoEditor.dropForeignRejected', 'Files from another session cannot be dropped into this project.')
            : t('videoEditor.dropToCopyAsset', 'Drop to copy media into this project’s assets/ folder')}
        </div>
      ) : null}
      {showProjectBar && props.importFlow ? (
        <VideoImportFlow
          compositionPath={activeCompositionPath}
          flow={props.importFlow}
          onQueryChange={props.onImportQueryChange}
          onSelectCandidate={props.onSelectImportCandidate}
          onConfirmImport={props.onConfirmImport}
          onBackToPicker={props.onBackToImportPicker}
          onClose={props.onCloseImportFlow}
          onAskPoToPlace={props.onAskPoToPlace}
        />
      ) : null}
    </div>
  );
}

function PanelBody(
  props: VideoPreviewPanelViewProps & {
    renderRef: RefObject<HTMLButtonElement | null>;
    startRef: RefObject<HTMLButtonElement | null>;
  },
) {
  const t = useT();
  const failureCopy = useFailureCopy();
  const wrapperRef = useRef<HTMLElement>(null);
  const { state, player } = props;
  if (state.status === 'empty')
    return (
      <EmptyState
        title={t('videoEditor.noComposition', 'No composition')}
        description={t('videoEditor.openToPreview', 'Open a .hyperframes.html file in Author to preview it here.')}
      />
    );
  if (state.status === 'loading') {
    const seconds = props.startingSeconds ?? 0;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-po-dim">
        <p role="status" className="flex items-center gap-2">
          <Spinner /> {t('videoEditor.startingStudio', 'Starting HyperFrames Studio...')}
        </p>
        {seconds >= 5 ? (
          <span aria-hidden className="font-mono tabular-nums">
            {formatElapsed(seconds)}
          </span>
        ) : null}
        {seconds >= 10 ? <p>{t('videoEditor.firstStartHint', 'The first start can take up to 45 seconds.')}</p> : null}
        {props.onStopWaiting ? (
          <Button variant="outline" size="sm" onClick={props.onStopWaiting}>
            {t('videoEditor.stopWaiting', 'Stop waiting')}
          </Button>
        ) : null}
      </div>
    );
  }
  if (state.status === 'stopped')
    return (
      <EmptyState
        title={t('videoEditor.previewStopped', 'Preview stopped')}
        description={t('videoEditor.previewStoppedHint', 'Studio may still be starting on the host.')}
      >
        <Button ref={props.startRef} variant="primary" size="sm" onClick={props.onRefresh}>
          {t('videoEditor.startPreview', 'Start preview')}
        </Button>
      </EmptyState>
    );
  if (state.status === 'error') {
    const copy = failureCopy(state.failure, t('videoEditor.previewUnavailable', 'Preview unavailable'));
    return (
      <EmptyState title={copy.title} description={copy.description}>
        <FailureActions
          failure={state.failure}
          onTryAgain={props.onRefresh}
          onCheckAgain={props.onRefresh}
          onAskPo={props.onAskPo}
          render={<RenderControl props={props} buttonRef={props.renderRef} />}
          drafted={props.drafted}
        />
      </EmptyState>
    );
  }
  const { context } = state;
  const { timeline } = context;
  const annotations = props.annotations ?? [];
  const tool = props.activeTool ?? 'select';
  const wantsMark = tool === 'mark' || tool === 'comment' || tool === 'draw';
  const renderBlocked = renderBlockedReason(props, t);
  const canOpenStudio = sameStudioOrigin(context.studioUrl, context.previewUrl);
  const toolbarStatusText =
    renderBlocked ??
    (canOpenStudio
      ? props.unsaved
        ? t('videoEditor.saveBeforeStudio', 'Save changes before opening Studio.')
        : t('videoEditor.studioHint', 'Saves to this project folder.')
      : undefined);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!player.ready) return;
    const action = mapTransportKey(event, timeline.durationSeconds);
    if (action === null) return;
    event.preventDefault();
    if (action.type === 'togglePlay') props.onTogglePlay?.();
    else if (action.type === 'toggleMute') props.onToggleMute?.();
    else if (action.type === 'seekTo') props.onSeek?.(action.time);
    else if (action.type === 'seekBy') {
      const next = Math.max(0, Math.min(timeline.durationSeconds, player.currentTime + action.delta));
      props.onSeek?.(next);
    }
  };

  const status: { text: string; tone: 'dim' | 'red' } | undefined = props.notice
    ? { text: props.notice, tone: 'red' }
    : props.annotation === 'capturing'
      ? { text: t('videoEditor.capturingFrame', 'Capturing the frame…'), tone: 'dim' }
      : wantsMark && props.annotation === 'pending'
        ? {
            text: t('videoEditor.pendingAnnotation', 'Finish or discard the open annotation in Feedback first.'),
            tone: 'dim',
          }
        : wantsMark && props.annotation === 'unsupported'
          ? {
              text: t(
                'videoEditor.unsupportedAnnotations',
                'This Author version cannot keep timed annotations. Update Po to annotate the stage.',
              ),
              tone: 'dim',
            }
          : props.unsaved
            ? { text: t('videoEditor.unsavedNotice', 'Preview uses the saved file. Save to refresh it.'), tone: 'dim' }
            : undefined;
  // Author's header already names the file; the playback bar carries everything else.
  return (
    <section
      ref={wrapperRef}
      role="group"
      tabIndex={0}
      aria-label={t('videoEditor.videoPreview', 'Video preview')}
      onKeyDown={handleKeyDown}
      className="flex h-full min-h-0 w-full min-w-0 flex-col gap-2 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-blue"
    >
      {status === undefined ? null : (
        <p role="status" className={cn('text-sm', status.tone === 'red' ? 'text-po-red' : 'text-po-dim')}>
          {status.text}
        </p>
      )}
      {context.unresolvedMedia && context.unresolvedMedia.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded border border-po-yellow/40 bg-po-yellow/10 px-3 py-2 text-xs text-po-hi"
        >
          <span className="min-w-0 flex-1">
            {t(
              'videoEditor.unresolvedMediaNotice',
              'Studio cannot load artifact: links directly ({first}). Copy the file into assets/ and update the HTML path.',
              { first: context.unresolvedMedia[0]! },
            )}
          </span>
          {props.onImportUnresolved ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => props.onImportUnresolved?.(context.unresolvedMedia![0]!)}
            >
              {t('videoEditor.copyIntoAssets', 'Copy into assets/')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {props.previewStalled ? (
        <div className="flex flex-wrap items-center gap-2 rounded border border-po-border px-3 py-2 text-sm">
          <span role="status" className="min-w-0 flex-1">
            {t('videoEditor.previewStalled', "The preview didn't respond.")}
          </span>
          <Button variant="outline" size="sm" onClick={props.onRefresh}>
            <RefreshIcon aria-hidden="true" /> {t('videoEditor.retryPreview', 'Retry preview')}
          </Button>
          <EditInStudio context={context} unsaved={props.unsaved} />
        </div>
      ) : null}
      <Stage {...props} context={context} onFocusWrapper={() => wrapperRef.current?.focus()} />
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="secondary"
          size="icon"
          aria-label={player.isPlaying ? t('videoEditor.pause', 'Pause') : t('videoEditor.play', 'Play')}
          disabled={!player.ready}
          onClick={props.onTogglePlay}
        >
          {player.isPlaying ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
        </Button>
        <div className="relative min-w-0 flex-1">
          <input
            type="range"
            aria-label={t('videoEditor.playhead', 'Playhead')}
            min={0}
            max={timeline.durationSeconds}
            step={1 / timeline.fps}
            value={Math.min(player.currentTime, timeline.durationSeconds)}
            disabled={!player.ready}
            onChange={(event) => props.onSeek?.(Number(event.currentTarget.value))}
            className="block w-full accent-po-blue"
          />
          {player.ready ? (
            <Pins annotations={annotations} duration={timeline.durationSeconds} onSeek={props.onSeek} />
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-sm text-po-dim tabular-nums">
          {formatTime(player.currentTime)} / {formatTime(timeline.durationSeconds)}
        </span>
        <Button
          variant="ghost"
          size="icon"
          aria-label={player.muted ? t('videoEditor.unmute', 'Unmute') : t('videoEditor.mute', 'Mute')}
          aria-pressed={player.muted}
          disabled={!player.ready}
          onClick={props.onToggleMute}
          className={cn(player.muted && 'text-po-faint')}
        >
          <VolumeIcon aria-hidden="true" />
        </Button>
      </div>
      {/* Row 2: 3 controls at 320 px (icon-only Timeline, filled Render MP4, visibly labelled More menu). */}
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('videoEditor.toggleTimeline', 'Toggle timeline')}
          aria-pressed={props.timelineOpen === true}
          onClick={props.onToggleTimeline}
          className={cn(props.timelineOpen ? 'bg-po-blue/15 text-po-hi' : 'text-po-dim')}
        >
          <ListIcon aria-hidden="true" />
        </Button>
        <span className="ml-auto flex items-center gap-2">
          <RenderControl props={props} buttonRef={props.renderRef} inlineReason={false} />
          <PreviewMoreMenu context={context} unsaved={props.unsaved} onRefresh={props.onRefresh} />
        </span>
      </div>
      {toolbarStatusText ? <p className="text-right text-xs text-po-dim">{toolbarStatusText}</p> : null}
      {props.timelineOpen ? (
        <Timeline
          timeline={timeline}
          currentTime={player.currentTime}
          annotations={annotations}
          ready={player.ready}
          onSeek={props.onSeek}
        />
      ) : null}
    </section>
  );
}
