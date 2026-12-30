import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type {
  BuildStoryPreviewView,
  DisposeStoryPreviewView,
  StoryPreviewMetadataView,
} from '../../../../../types/previewApi';
import { storyPreviewTab } from './StoryPreviewLauncher';
import { StoryPreviewPanel } from './StoryPreviewPanel';

const LIVE_STORY_PATH = 'packages/core/po-web-components/src/components/Spinner.stories.tsx';
const LIVE_STORY_SHA = 'live-story-sha';

/** A built story with a running CSS animation, so a reviewer sees marks land on live, moving content. */
const LIVE_STORY_HTML = `<!doctype html><html><head><style>
body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #111827; }
main { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 48px 24px; }
.spinner { width: 48px; height: 48px; border: 6px solid #e5e7eb; border-top-color: #2563eb; border-radius: 50%; animation: spin 1.2s linear infinite; }
.pulse { padding: 8px 16px; border-radius: 6px; background: #2563eb; color: #ffffff; animation: pulse 2s ease-in-out infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 50% { opacity: 0.6; } }
@media (prefers-reduced-motion: reduce) { .spinner, .pulse { animation: none; } }
</style></head><body><main><div class="spinner" role="status" aria-label="Loading"></div><button class="pulse" type="button">Save changes</button><p>Uploading 3 of 5 files</p></main></body></html>`;

const LIVE_METADATA: StoryPreviewMetadataView = {
  storyPath: LIVE_STORY_PATH,
  appPath: 'packages/core/po-web-components',
  projectResolution: 'package',
  exports: [{ exportName: 'Playground' }],
};

const LIVE_BUILD: BuildStoryPreviewView = {
  handle: 'live-story-handle',
  html: LIVE_STORY_HTML,
  storyPath: LIVE_STORY_PATH,
  storyExport: 'Playground',
  sourceSha256: LIVE_STORY_SHA,
};

const LIVE_DISPOSED: DisposeStoryPreviewView = { disposed: true };

/**
 * The preview service, answered in the page. `browserTransport.fetch` is a pass-through off a
 * tunnel, so replacing the global is the one seam that covers every route the panel reaches;
 * anything else falls through to the real one so the renderer's own requests still work.
 */
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  const answer = url.includes('/plugins/style-system-preview/metadata')
    ? LIVE_METADATA
    : url.includes('/plugins/style-system-preview/build')
      ? LIVE_BUILD
      : url.includes('/plugins/style-system-preview/artifact')
        ? LIVE_DISPOSED
        : undefined;
  return answer === undefined
    ? realFetch(input, init)
    : Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
};

// Each preview runs in an isolated document without the cockpit's workspace registry.
bindSessionApiWorkspace(() => 'story-workspace');

const meta = {
  title: 'StyleSystem/StoryPreviewPanel',
  component: StoryPreviewPanel,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="h-screen bg-po-bg">
      <StoryPreviewPanel {...slotPropsFixture({ sessionId: null }).props} />
    </div>
  ),
};

export const UnsavedSource = {
  render: () => (
    <div className="h-screen bg-po-bg">
      <StoryPreviewPanel
        {...slotPropsFixture({ sessionId: null }).props}
        source={{
          path: 'packages/core/po-web-components/src/components/Button.stories.tsx',
          hasUnsavedChanges: true,
        }}
      />
    </div>
  ),
};

export const DrawToolPendingBuild = {
  render: () => (
    <div className="h-screen bg-po-bg">
      <StoryPreviewPanel
        {...slotPropsFixture({ sessionId: null }).props}
        source={{
          path: 'packages/core/po-web-components/src/components/Button.stories.tsx',
          hasUnsavedChanges: false,
        }}
        activeTool="draw"
        onAnnotationCandidate={() => undefined}
      />
    </div>
  ),
};

export const LaunchedPreview = {
  render: () => {
    const Panel = storyPreviewTab().panel;
    return (
      <div className="h-screen bg-po-bg">
        <Panel {...slotPropsFixture({ sessionId: null }).props} />
      </div>
    );
  },
};

/** Live marking on a running story: Author's htmlAnnotations host, the Mark tool, and one placed mark over the animation. */
export const LiveMarkAnimatedStory = {
  render: () => (
    <div className="h-screen bg-po-bg">
      <StoryPreviewPanel
        {...slotPropsFixture({ sessionId: 'live-story-session' }).props}
        source={{ path: LIVE_STORY_PATH, hasUnsavedChanges: false, revision: 1, sourceSha256: LIVE_STORY_SHA }}
        activeTool="mark"
        htmlAnnotations
        onAnnotationCandidate={() => undefined}
        displayedAnnotations={[
          {
            ordinal: 1,
            mode: 'region',
            point: { x: 0.35, y: 0.08 },
            rect: { x: 0.35, y: 0.08, width: 0.3, height: 0.22 },
          },
        ]}
      />
    </div>
  ),
};
