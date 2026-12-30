import { useStore } from '@tanstack/react-store';

import {
  addAuthorRegion,
  authorDocumentAnnotations,
  authorWorkspace,
  focusAuthorDocument,
  putAuthorDocument,
  setAuthorToolMode,
} from '../_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from '../dock/_components/AuthorFeedbackControls';
import { AuthorToolPalette } from '../dock/_components/AuthorToolPalette';
import { AuthorMediaView } from './AuthorMediaView';

const IMAGE_WIDTH = 640;
const IMAGE_HEIGHT = 420;
const SOURCE =
  'data:image/svg+xml,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" viewBox="0 0 ${IMAGE_WIDTH} ${IMAGE_HEIGHT}"><rect width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" fill="#17212b"/><circle cx="320" cy="190" r="120" fill="#6ec5b8"/><path d="M0 360L180 230L330 360L460 260L640 360V420H0Z" fill="#47737e"/></svg>`,
  );
const SESSION_ID = 'image-feedback-story';
const document = putAuthorDocument(SESSION_ID, {
  path: 'generated-image.png',
  kind: 'image',
  mediaUrl: SOURCE,
  sourceSha256: 'image-feedback-fixture',
});
focusAuthorDocument(SESSION_ID, document.path);
setAuthorToolMode(SESSION_ID, document.path, 'pan');
addAuthorRegion(SESSION_ID, {
  id: 'foreground-note',
  documentPath: document.path,
  revision: document.version,
  sourceSha256: document.sourceSha256,
  mode: 'point',
  anchor: {
    kind: 'image-point',
    point: { x: 0.5, y: 0.8 },
    naturalWidth: IMAGE_WIDTH,
    naturalHeight: IMAGE_HEIGHT,
  },
  comment: 'Make the foreground warmer.',
  viewport: { width: IMAGE_WIDTH, height: IMAGE_HEIGHT },
  createdAt: 1_717_000_000_000,
});

function Target({ touch = false }: { touch?: boolean }) {
  const drafts = useStore(authorWorkspace.store, (state) =>
    authorDocumentAnnotations(SESSION_ID, document.path, state),
  );
  const activeTool = useStore(
    authorWorkspace.store,
    (state) => state.sessions[SESSION_ID]?.toolsByDocument[document.path] ?? 'pan',
  );
  return (
    <section
      className={`flex h-full min-h-0 flex-col gap-3 bg-po-bg p-4 text-po-text ${touch ? '[&_footer]:sr-only [&_footer:focus-within]:not-sr-only' : ''}`}
    >
      <header className="space-y-1">
        <h2 className="text-base font-semibold">Generated image</h2>
        <p className="text-sm text-po-dim">Original preserved. Move and zoom, then choose a marking tool.</p>
      </header>
      <div className={touch && activeTool === 'pan' ? '[&_p]:hidden' : 'contents'}>
        <AuthorToolPalette sessionId={SESSION_ID} path={document.path} kind="image" activeTool={activeTool} />
      </div>
      {touch && activeTool === 'pan' ? (
        <p className="text-base text-po-dim">Pinch to zoom. Drag to move. Double-tap to reset.</p>
      ) : null}
      <AuthorMediaView
        sessionId={SESSION_ID}
        document={document}
        activeTool={activeTool}
        displayedRegions={drafts.annotations.map((region, index) => ({ ordinal: index + 1, region }))}
        pendingCandidate={drafts.candidate !== undefined}
      />
      <div className="max-h-64 shrink-0 overflow-y-auto">
        <AuthorFeedbackControls
          sessionId={SESSION_ID}
          document={document}
          drafts={drafts}
          submitCapture={async () => {
            throw new Error('Preview only. Sending feedback needs a connected session.');
          }}
        />
      </div>
      <p className="text-sm text-po-dim">Interactive preview. Feedback is not sent to a live session.</p>
    </section>
  );
}

const meta = { title: 'Author/ImageFeedback', component: Target, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = {
  render: () => (
    <div className="h-[844px] w-[720px]">
      <Target />
    </div>
  ),
};
export const Narrow = {
  render: () => (
    <div className="h-[844px] w-[390px]">
      <Target />
    </div>
  ),
};
export const TouchGestures = {
  render: () => (
    <div className="h-[844px] w-[390px]">
      <Target touch />
    </div>
  ),
};
