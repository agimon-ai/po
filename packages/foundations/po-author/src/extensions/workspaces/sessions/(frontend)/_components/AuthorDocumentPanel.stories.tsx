import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The panel loads the document over HTTP when
 * the store has none, so each variant seeds the store first.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { AuthorDocumentInput } from '../_lib/authorViewportTypes';
import {
  addAuthorRegion,
  focusAuthorDocument,
  putAuthorDocument,
  reviseAuthorDocument,
  setAuthorCrop,
  setAuthorToolMode,
} from '../_lib/authorWorkspaceStore';
import { AuthorDocumentPanel } from './AuthorDocumentPanel';

const SPEC: AuthorDocumentInput = {
  path: 'docs/spec.md',
  kind: 'markdown',
  content:
    '# Gateway retries\n\nThe gateway retries three times before giving up.\nEach retry is attempted after a short delay.\n\n- immediate\n- backed off',
  sourceSha256: 'abc123',
};

const NOTES: AuthorDocumentInput = {
  path: 'docs/notes.txt',
  kind: 'text',
  content: 'retry budget: 3\nbackoff: 2s\n',
  sourceSha256: 'def456',
};

// A flat, deterministic landscape so the artboard reads like a picture without a binary fixture.
const LANDSCAPE = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">',
  '<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0" stop-color="#8f8fb4"/><stop offset="0.55" stop-color="#f2b38f"/><stop offset="1" stop-color="#f7d9a8"/>',
  '</linearGradient><linearGradient id="lake" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0" stop-color="#9a8fa8"/><stop offset="1" stop-color="#3f5763"/></linearGradient></defs>',
  '<rect width="1600" height="620" fill="url(#sky)"/>',
  '<circle cx="380" cy="560" r="60" fill="#fbe3b4"/>',
  '<polygon points="0,620 260,420 420,520 700,300 920,470 1120,340 1380,500 1600,380 1600,620" fill="#6d6a80"/>',
  '<polygon points="640,360 700,300 760,350 730,345 700,330 670,350" fill="#f4efe9"/>',
  '<polygon points="0,640 200,560 480,600 800,540 1100,590 1400,550 1600,600 1600,660 0,660" fill="#2f4a3c"/>',
  '<rect y="640" width="1600" height="360" fill="url(#lake)"/>',
  '<polygon points="0,1000 0,860 180,820 360,880 520,1000" fill="#3a4a3a"/>',
  '<polygon points="1600,1000 1600,840 1420,880 1260,1000" fill="#3a4a3a"/>',
  '</svg>',
].join('');

const PICTURE: AuthorDocumentInput = {
  path: 'assets/review.png',
  kind: 'image',
  mediaUrl: `data:image/svg+xml,${encodeURIComponent(LANDSCAPE)}`,
  sourceSha256: 'image123',
};

const PICTURE_REGION = {
  documentPath: PICTURE.path,
  revision: 1,
  sourceSha256: PICTURE.sourceSha256,
  viewport: { width: 1600, height: 1000 },
  createdAt: 1_717_000_000_000,
};

putAuthorDocument('doc-image', PICTURE);
focusAuthorDocument('doc-image', PICTURE.path);
// An unsaved image edit, so the bar shows the unsaved mark and an enabled Save. Annotations follow it,
// because only annotations made on the current revision are shown.
setAuthorCrop('doc-image', PICTURE.path, undefined);
addAuthorRegion('doc-image', {
  ...PICTURE_REGION,
  id: 'doc-image-r1',
  mode: 'region',
  comment: 'Make the sky warmer at sunset',
  anchor: {
    kind: 'image-rect',
    rect: { x: 0.14, y: 0.08, width: 0.37, height: 0.2 },
    naturalWidth: 1600,
    naturalHeight: 1000,
  },
});
addAuthorRegion('doc-image', {
  ...PICTURE_REGION,
  id: 'doc-image-r2',
  mode: 'point',
  comment: 'Add a small boat here',
  anchor: { kind: 'image-point', point: { x: 0.45, y: 0.76 }, naturalWidth: 1600, naturalHeight: 1000 },
});
setAuthorToolMode('doc-image', PICTURE.path, 'mark');

putAuthorDocument('doc-preview', SPEC);
addAuthorRegion('doc-preview', {
  id: 'doc-preview-r1',
  documentPath: SPEC.path,
  revision: 0,
  sourceSha256: SPEC.sourceSha256,
  comment: 'Say how long the backoff is',
  quote: 'Each retry is attempted after a short delay.',
  anchor: { kind: 'text-range', startOffset: 70, endOffset: 114, startLine: 4, endLine: 4 },
  viewport: { width: 720, height: 480 },
  createdAt: 1_717_000_000_000,
});

putAuthorDocument('doc-dirty', NOTES);
reviseAuthorDocument('doc-dirty', NOTES.path, 'retry budget: 5\nbackoff: 2s\n');

function props(sessionId: string, activeModes: readonly string[]): WebPluginSlotProps {
  return { ...slotPropsFixture({ sessionId }).props, activeModes, submitCapture: async () => undefined };
}

const meta = {
  title: 'Author/AuthorDocumentPanel',
  component: AuthorDocumentPanel,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex h-[800px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          image · two annotations, unsaved, mobile controls and feedback
        </span>
        <AuthorDocumentPanel {...props('doc-image', ['author'])} path={PICTURE.path} />
      </div>

      <div className="flex h-[560px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">markdown · preview, one annotation</span>
        <AuthorDocumentPanel {...props('doc-preview', ['author'])} path={SPEC.path} />
      </div>

      <div className="flex h-64 w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">text · unsaved revision, save enabled</span>
        <AuthorDocumentPanel {...props('doc-dirty', ['author'])} path={NOTES.path} />
      </div>
    </div>
  ),
};
