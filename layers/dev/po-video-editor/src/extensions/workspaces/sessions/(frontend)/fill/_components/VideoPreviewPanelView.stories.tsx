import type { ReactNode } from 'react';

import type { VideoAssetItem, VideoEditorContext, VideoRenderResult } from '../../../../../../types/videoEditor';
import { videoFailure } from '../_lib/videoFailure';
import {
  type VideoAnnotation,
  VideoPreviewPanelView,
  type VideoPreviewPanelViewProps,
  type VideoPlayerState,
} from './VideoPreviewPanelView';
import type { VideoRenderStripState } from './VideoRenderStrip';

const meta = {
  title: 'VideoEditor/VideoPreviewPanel',
  component: VideoPreviewPanelView,
  tags: ['style-system'],
};
export default meta;

const portrait: VideoEditorContext = {
  path: 'videos/launch/launch.hyperframes.html',
  projectId: 'launch',
  studioUrl: 'http://127.0.0.1:4312/#project/launch?comp=launch.hyperframes.html',
  previewUrl: 'about:blank',
  signature: 'fixture-signature',
  sourceSha256: 'fixture-sha',
  selection: null,
  selectionUpdatedAt: null,
  timeline: {
    durationSeconds: 6,
    fps: 30,
    width: 1080,
    height: 1920,
    shots: [
      { id: 'hook', label: 'Hook', start: 0, duration: 2 },
      { id: 'proof', label: 'Proof', start: 2, duration: 2.5 },
      { id: 'cta', label: null, start: 4.5, duration: 1.5 },
    ],
  },
};
const landscape: VideoEditorContext = {
  ...portrait,
  path: 'videos/launch/launch-wide.hyperframes.html',
  timeline: { ...portrait.timeline, width: 1920, height: 1080 },
};
const square: VideoEditorContext = {
  ...portrait,
  path: 'videos/launch/launch-square.hyperframes.html',
  timeline: { ...portrait.timeline, width: 1080, height: 1080 },
};
const annotations: VideoAnnotation[] = [
  { ordinal: 1, mode: 'point', point: { x: 0.5, y: 0.2 }, timeSeconds: 0.8 },
  {
    ordinal: 2,
    mode: 'region',
    point: { x: 0.2, y: 0.4 },
    rect: { x: 0.2, y: 0.4, width: 0.6, height: 0.12 },
    timeSeconds: 2.4,
  },
];
const player: VideoPlayerState = { ready: true, currentTime: 2.4, isPlaying: false, muted: false };
const idle: VideoPlayerState = { ready: false, currentTime: 0, isPlaying: false, muted: false };
const frame = (children: ReactNode, size = 'h-[760px] w-[440px]') => (
  <div className={`${size} bg-po-panel`}>{children}</div>
);

export const Playground = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: portrait }}
        player={player}
        annotations={annotations}
        annotation="ready"
        timelineOpen
      />,
    ),
};
export const Landscape = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: landscape }}
        player={player}
        annotations={annotations}
        annotation="ready"
        activeTool="mark"
        timelineOpen
      />,
      'h-[560px] w-[900px]',
    ),
};
export const SquareTimelineHidden = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: square }}
        player={player}
        annotations={annotations}
        annotation="ready"
      />,
      'h-[600px] w-[600px]',
    ),
};
export const AnnotationPending = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: portrait }}
        player={player}
        annotations={annotations}
        annotation="pending"
        activeTool="mark"
        timelineOpen
      />,
    ),
};
export const OlderAuthorUnsaved = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: portrait }}
        player={player}
        annotation="unsupported"
        activeTool="comment"
        unsaved
      />,
    ),
};
export const CaptureFailed = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: portrait }}
        player={player}
        annotations={annotations}
        annotation="ready"
        notice="The frame could not be captured: Studio could not render the frame (500)."
        timelineOpen
      />,
    ),
};
export const Loading = {
  render: () => frame(<VideoPreviewPanelView state={{ status: 'loading' }} player={idle} />),
};
export const Failed = {
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{
          status: 'error',
          failure: videoFailure({ status: 500, error: 'Studio did not become ready within 45s.' }),
        }}
        player={idle}
        onRefresh={() => undefined}
      />,
    ),
};
export const NoComposition = {
  render: () => frame(<VideoPreviewPanelView state={{ status: 'empty' }} player={idle} />),
};

const noop = () => undefined;
const actions = { onRefresh: noop, onRender: noop, onAskPo: noop, onStopWaiting: noop } as const;
const panel = (props: Partial<VideoPreviewPanelViewProps>, size?: string) => ({
  render: () =>
    frame(
      <VideoPreviewPanelView
        state={{ status: 'ready', context: portrait }}
        player={player}
        annotation="ready"
        timelineOpen
        {...actions}
        {...props}
      />,
      size,
    ),
});
const failed = (code: string, error = '') =>
  panel({ state: { status: 'error', failure: videoFailure({ status: 400, error, data: { code } }) }, player: idle });
const result: VideoRenderResult = {
  path: 'artifact:videos/launch/renders/launch_2026-12-06_14-32-05.mp4',
  jobId: 'launch_2026-12-06_14-32-05',
  fps: 30,
  seconds: 52,
  bytes: 18 * 1024 * 1024,
  audioLoweredDb: null,
};
const FINISHED = '2026-12-06T03:32:05.000Z';
const rendering: VideoRenderStripState = { status: 'rendering', elapsedSeconds: 41 };
const complete: VideoRenderStripState = { status: 'complete', result, finishedAt: FINISHED, stale: false };

export const LoadingSlow = panel({ state: { status: 'loading' }, player: idle, startingSeconds: 12 });
export const PreviewStopped = panel({ state: { status: 'stopped' }, player: idle });
export const MissingIndexHtml = failed('missing_index_html');
export const NotFound = failed('not_found');
export const NotAvailable = failed('not_available');
export const HostUnreachable = panel({
  state: { status: 'error', failure: videoFailure({ status: 0, error: 'Failed to fetch' }) },
  player: idle,
});
export const RemoteBrowser = failed('remote_browser');
export const PreviewNotResponding = panel({ player: idle, previewStalled: true });
export const RenderStarting = panel({ renderStarting: true });
export const Rendering = panel({ render: rendering });
export const Cancelling = panel({ render: { status: 'cancelling', elapsedSeconds: 44 } });
export const RenderConnectionLost = panel({ render: { ...rendering, connectionLost: true } });
export const RenderStatusLost = panel({ render: { status: 'statusLost' }, onDismissRender: noop });
export const RenderComplete = panel({ render: complete, onOpenRender: noop, onDismissRender: noop });
export const RenderCompleteNarrowLongName = panel(
  {
    render: {
      ...complete,
      result: {
        ...result,
        path: 'artifact:videos/quarterly-product-launch-teaser/renders/quarterly-product-launch-teaser_2026-12-06_14-32-05.mp4',
        audioLoweredDb: 2.5,
      },
    },
    onOpenRender: noop,
    onDismissRender: noop,
  },
  'h-[760px] w-[320px]',
);
export const RenderStale = panel({ render: { ...complete, stale: true }, onOpenRender: noop, onDismissRender: noop });
export const RenderTooLarge = panel({
  render: { ...complete, result: { ...result, bytes: 300 * 1024 * 1024 } },
  onDismissRender: noop,
});
export const RenderFailed = panel({
  render: {
    status: 'failed',
    failure: videoFailure({ status: 500, error: 'ffmpeg exited with code 1', data: { code: 'render_failed' } }),
  },
  onDismissRender: noop,
});
export const UnsavedDisabled = panel({ unsaved: true });

const sampleAssets: VideoAssetItem[] = [
  {
    name: 'hero-frame.png',
    href: 'assets/hero-frame.png',
    path: 'artifact:videos/launch/assets/hero-frame.png',
    kind: 'image',
    size: 2 * 1024 * 1024,
    updatedAt: FINISHED,
  },
  {
    name: 'voiceover.mp3',
    href: 'assets/voiceover.mp3',
    path: 'artifact:videos/launch/assets/voiceover.mp3',
    kind: 'audio',
    size: 4 * 1024 * 1024,
    updatedAt: FINISHED,
  },
];

// Step 2A Core target stories
export const LoadingAssets = panel({
  state: { status: 'loading' },
  player: idle,
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
});
export const PreviewStoppedAssets = panel({
  state: { status: 'stopped' },
  player: idle,
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
});
export const RemoteBrowserAssets = panel({
  state: { status: 'error', failure: videoFailure({ status: 409, error: 'Remote', data: { code: 'remote_browser' } }) },
  player: idle,
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
});
export const AssetsOpen = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
  assetsDrawerOpen: true,
  onAskPoToPlace: noop,
});
export const AddArtifactPicker = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
  importFlow: {
    step: 'picker',
    query: '',
    artifactItems: [
      { source: 'artifact:hero.png', path: 'hero.png', name: 'hero.png', scope: 'artifact' },
      { source: 'artifact:b-roll.mp4', path: 'b-roll.mp4', name: 'b-roll.mp4', scope: 'artifact' },
    ],
    workspaceItems: [{ source: 'public/logo.png', path: 'public/logo.png', name: 'logo.png', scope: 'workspace' }],
  },
});
export const PickerSourceError = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  assets: sampleAssets,
  importFlow: {
    step: 'picker',
    query: '',
    artifactItems: [{ source: 'artifact:hero.png', path: 'hero.png', name: 'hero.png', scope: 'artifact' }],
    workspaceItems: [],
    workspaceError: 'Repository search is temporarily unavailable.',
  },
});
export const ImportConfirm = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  importFlow: { step: 'confirm', source: 'artifact:hero.png', targetName: 'hero.png' },
});
export const ImportCrossScopeWarning = panel({
  compositionPath: 'videos/launch/launch.hyperframes.html',
  importFlow: { step: 'confirm', source: 'artifact:hero.png', targetName: 'hero.png' },
});
export const ImportCopying = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  importFlow: { step: 'copying', source: 'artifact:hero.png', targetName: 'hero.png' },
});
export const ImportConflict = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  importFlow: { step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png', suggestedName: 'hero-2.png' },
});
export const ImportConflictExhausted = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  importFlow: { step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png' },
});
export const ImportLostResponse = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  importFlow: { step: 'lost_response', source: 'artifact:hero.png', targetName: 'hero.png' },
});
export const ImportAlreadyPresent = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  onAskPoToPlace: noop,
  importFlow: {
    step: 'receipt',
    result: {
      status: 'already_present',
      name: 'hero.png',
      href: 'assets/hero.png',
      path: 'artifact:videos/launch/assets/hero.png',
      source: 'artifact:hero.png',
      kind: 'image',
      size: 1024 * 1024,
    },
  },
});
export const ImportAlreadyInProject = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  onAskPoToPlace: noop,
  importFlow: {
    step: 'receipt',
    result: {
      status: 'already_in_project',
      name: 'hero.png',
      href: 'assets/hero.png',
      path: 'artifact:videos/launch/assets/hero.png',
      source: 'artifact:videos/launch/assets/hero.png',
      kind: 'image',
      size: 1024 * 1024,
    },
  },
});
export const AssetCopied = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  onAskPoToPlace: noop,
  importFlow: {
    step: 'receipt',
    result: {
      status: 'copied',
      name: 'hero.png',
      href: 'assets/hero.png',
      path: 'artifact:videos/launch/assets/hero.png',
      source: 'artifact:hero.png',
      kind: 'image',
      size: 1024 * 1024,
    },
  },
});
export const DropTargetActive = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  dropOverlay: 'active',
});
export const DropRejectedForeign = panel({
  compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
  dropOverlay: 'foreign',
});
export const UnresolvedMedia = panel({
  state: { status: 'ready', context: { ...portrait, unresolvedMedia: ['artifact:hero.png'] } },
  onImportUnresolved: noop,
});

// Step 3 Extended target stories
export const PreviewRetryNotReady = panel({ player: idle, timelineOpen: true, annotations });
export const Narrow320 = panel(
  { compositionPath: 'artifact:videos/launch/launch.hyperframes.html', assets: sampleAssets, timelineOpen: true },
  'h-[760px] w-[320px]',
);
export const Narrow320Unsaved = panel(
  {
    compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
    assets: sampleAssets,
    unsaved: true,
    timelineOpen: true,
  },
  'h-[760px] w-[320px]',
);
export const RenderCancelled = panel({ render: { status: 'cancelled' }, onDismissRender: noop });
export const RenderCancelUnconfirmed = panel({
  render: { status: 'cancel_requested' },
  onCheckRender: noop,
  onDismissRender: noop,
});
export const RenderFailedUnsaved = panel({
  unsaved: true,
  render: {
    status: 'failed',
    failure: videoFailure({ status: 500, error: 'ffmpeg exited with code 1', data: { code: 'render_failed' } }),
  },
  onDismissRender: noop,
});
export const CancellingConnectionLost = panel({
  render: { status: 'cancelling', elapsedSeconds: 44, connectionLost: true },
  onCheckRender: noop,
});
export const StudioUnavailable = panel({
  state: {
    status: 'error',
    failure: videoFailure({
      status: 503,
      error: 'Studio did not become ready within 45s.',
      data: { code: 'studio_unavailable' },
    }),
  },
  player: idle,
});
export const RenderLargeVideosRow = panel({
  render: {
    ...complete,
    result: {
      ...result,
      path: 'artifact:videos/launch/renders/launch_2026-12-06_14-32-05.mp4',
      bytes: 300 * 1024 * 1024,
    },
  },
  onDismissRender: noop,
});
export const RenderLargeRepoPath = panel({
  render: {
    ...complete,
    result: {
      ...result,
      path: 'videos/launch/renders/master.mp4',
      bytes: 300 * 1024 * 1024,
    },
  },
  onDismissRender: noop,
});
