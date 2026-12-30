import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The panel reads the focused document out of
 * the workspace store, so each variant seeds its own session through the
 * store's public mutations rather than faking the state shape.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { updateAuthorGridGeometry } from '../../_lib/authorGrid';
import type { AuthorDocumentInput, AuthorRegionDraft } from '../../_lib/authorViewportTypes';
import {
  addAuthorRegion,
  authorDocumentAnnotations,
  focusAuthorDocument,
  putAuthorDocument,
  putAuthorRequest,
  setAuthorRegionCandidate,
  setAuthorToolMode,
} from '../../_lib/authorWorkspaceStore';
import { AuthorPanel } from './AuthorPanel';

const SPEC: AuthorDocumentInput = {
  path: 'docs/spec.md',
  kind: 'markdown',
  content: '# Gateway retries\n\nThe gateway retries three times before giving up.',
  sourceSha256: 'abc123',
};

function seed(sessionId: string, input: AuthorDocumentInput, comments: readonly string[] = []): void {
  const stored = putAuthorDocument(sessionId, input);
  focusAuthorDocument(sessionId, stored.path);
  comments.forEach((comment, index) => {
    addAuthorRegion(sessionId, {
      id: `${sessionId}-r${index + 1}`,
      documentPath: stored.path,
      revision: stored.version,
      sourceSha256: stored.sourceSha256,
      comment,
      quote: 'The gateway retries three times before giving up.',
      anchor: { kind: 'text-range', startOffset: 20, endOffset: 69, startLine: 3, endLine: 3 },
      viewport: { width: 720, height: 480 },
      createdAt: 1_717_000_000_000,
    });
  });
}

const PICTURE: AuthorDocumentInput = { path: 'assets/review.png', kind: 'image', sourceSha256: 'image123' };

function seedImage(sessionId: string): void {
  const stored = putAuthorDocument(sessionId, PICTURE);
  focusAuthorDocument(sessionId, stored.path);
  const base = {
    documentPath: stored.path,
    revision: stored.version,
    sourceSha256: stored.sourceSha256,
    viewport: { width: 1600, height: 1000 },
    createdAt: 1_717_000_000_000,
  };
  addAuthorRegion(sessionId, {
    ...base,
    id: `${sessionId}-r1`,
    mode: 'region',
    comment: 'Make the sky warmer at sunset',
    anchor: {
      kind: 'image-rect',
      rect: { x: 0.14, y: 0.08, width: 0.37, height: 0.2 },
      naturalWidth: 1600,
      naturalHeight: 1000,
    },
  });
  addAuthorRegion(sessionId, {
    ...base,
    id: `${sessionId}-r2`,
    mode: 'point',
    comment: 'Add a small boat here',
    anchor: { kind: 'image-point', point: { x: 0.45, y: 0.76 }, naturalWidth: 1600, naturalHeight: 1000 },
  });
  setAuthorToolMode(sessionId, stored.path, 'mark');
}

function request(
  sessionId: string,
  id: string,
  status: 'CHANGED' | 'CHANGING',
  region: AuthorRegionDraft,
  requestText: string,
  currentOperation?: string,
): void {
  putAuthorRequest(sessionId, {
    id,
    documentPath: region.documentPath,
    requestText,
    regions: [region],
    status,
    ...(currentOperation === undefined ? {} : { currentOperation }),
    createdAt: 1_717_000_000_000,
    updatedAt: 1_717_000_060_000,
    revision: region.revision,
  });
}

seedImage('panel-changed');
request(
  'panel-changed',
  'panel-changed-q1',
  'CHANGED',
  {
    ...authorDocumentAnnotations('panel-changed', PICTURE.path).annotations[0]!,
    id: 'panel-changed-sent',
    comment: 'Brighten the trees',
  },
  'Brighten the trees',
  'Brightened the tree line',
);
seed('panel-changing', SPEC, ['Say how long the backoff is.']);
request(
  'panel-changing',
  'panel-changing-q1',
  'CHANGING',
  {
    ...authorDocumentAnnotations('panel-changing', SPEC.path).annotations[0]!,
    id: 'panel-changing-sent',
    comment: 'Tighten the intro',
  },
  'Tighten the intro',
  'Agent is working on this request',
);
seedImage('panel-candidate');
setAuthorRegionCandidate('panel-candidate', PICTURE.path, {
  documentPath: PICTURE.path,
  revision: 0,
  sourceSha256: PICTURE.sourceSha256,
  mode: 'region',
  anchor: {
    kind: 'image-rect',
    rect: { x: 0.6, y: 0.3, width: 0.2, height: 0.2 },
    naturalWidth: 1600,
    naturalHeight: 1000,
  },
  viewport: { width: 1600, height: 1000 },
  createdAt: 1_717_000_000_000,
});
seed('panel-idle', SPEC);
seed('panel-drafts', SPEC, ['Say how long the backoff waits.', 'Name the failure mode.']);
seed('panel-video', { path: 'clips/intro.mp4', kind: 'video', sourceSha256: 'def456' });
seed('panel-locked', SPEC, ['Say how long the backoff waits.']);
seed('panel-grid', SPEC);
updateAuthorGridGeometry('panel-grid', {
  documentPath: SPEC.path,
  revision: 1,
  sourceSha256: SPEC.sourceSha256,
  viewport: { width: 720, height: 480, originX: 0, originY: 0 },
});

function props(sessionId: string, statuses: Readonly<Record<string, string>> = {}): WebPluginSlotProps {
  return {
    ...slotPropsFixture({ sessionId, statuses }).props,
    activeModes: ['author'],
    submitCapture: async () => undefined,
    renderSessionActivity: () => (
      <div className="space-y-2">
        <p className="text-2xs uppercase tracking-widest text-po-dim">session activity · working</p>
        <p className="text-sm text-po-text">Updating the focused source and rebuilding the preview.</p>
      </div>
    ),
  };
}

const meta = {
  title: 'Author/AuthorPanel',
  component: AuthorPanel,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-wrap gap-6 bg-po-bg p-6">
      <div className="flex h-[760px] w-[360px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          image · region active, two annotations, change ready
        </span>
        <AuthorPanel {...props('panel-changed')} />
      </div>

      <div className="flex h-[760px] w-[360px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          markdown · one annotation, Po changing, activity
        </span>
        <AuthorPanel {...props('panel-changing')} />
      </div>

      <div className="flex h-[760px] w-[360px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">image · region drawn, feedback pending</span>
        <AuthorPanel {...props('panel-candidate')} />
      </div>

      <div className="flex h-[600px] w-[300px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">markdown · no drafts yet</span>
        <AuthorPanel {...props('panel-idle')} />
      </div>

      <div className="flex h-[600px] w-[300px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">two drafts ready to submit</span>
        <AuthorPanel {...props('panel-drafts')} />
      </div>

      <div className="flex h-[600px] w-[300px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">video · frame reference notice</span>
        <AuthorPanel {...props('panel-video')} />
      </div>

      <div className="flex h-[600px] w-[300px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">submission unavailable</span>
        <AuthorPanel {...{ ...props('panel-locked'), submitCapture: undefined }} />
      </div>

      <div className="flex h-[600px] w-[300px] flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">autonomous voice grid active</span>
        <AuthorPanel {...props('panel-grid', { 'po-voice': 'voice auto: listening' })} />
      </div>
    </div>
  ),
};
