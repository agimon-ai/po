/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The view has exactly two shapes: the
 * markdown preview and the editor, which is where marked ranges show up.
 */
import { Button } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import type { AuthorDisplayedRegion } from '../_lib/authorViewportTypes';
import {
  authorDocumentKey,
  authorWorkspace,
  putAuthorDocument,
  type AuthorWorkspaceDocument,
} from '../_lib/authorWorkspaceStore';
import { AuthorFormattingSheet } from './AuthorFormattingSheet';
import { AuthorTextView } from './AuthorTextView';

const CONTENT = [
  '# Gateway retries',
  '',
  'The gateway retries three times before giving up.',
  '',
  '- first attempt is immediate',
  '- the rest back off',
].join('\n');

const spec: AuthorWorkspaceDocument = {
  path: 'docs/spec.md',
  kind: 'markdown',
  content: CONTENT,
  annotations: [],
  revisions: [],
  saveRequest: 0,
  version: 1,
  savedVersion: 1,
};

const marked: readonly AuthorDisplayedRegion[] = [
  {
    ordinal: 1,
    region: {
      id: 'r1',
      documentPath: spec.path,
      revision: 1,
      comment: 'Say how long the backoff waits.',
      anchor: { kind: 'text-range', startOffset: 22, endOffset: 71, startLine: 3, endLine: 3 },
      viewport: { width: 720, height: 480 },
      createdAt: 1_717_000_000_000,
    },
  },
];

const meta = {
  title: 'Author/AuthorTextView',
  component: AuthorTextView,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex h-64 flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">markdown preview</span>
        <AuthorTextView sessionId="s1" document={spec} preview displayedRegions={[]} />
      </div>

      <div className="flex h-64 flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">editor · one marked range</span>
        <AuthorTextView sessionId="s1" document={spec} preview={false} displayedRegions={marked} />
      </div>

      <div className="flex h-40 flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">empty document</span>
        <AuthorTextView
          sessionId="s1"
          document={{ ...spec, path: 'docs/empty.md', content: '' }}
          preview={false}
          displayedRegions={[]}
        />
      </div>
    </div>
  ),
};

function MobileFormattingTarget() {
  const [open, setOpen] = useState(true);
  return (
    <div className="flex h-[844px] w-[390px] flex-col bg-po-bg text-po-text">
      <header className="space-y-2 border-b border-po-border p-4">
        <h2 className="font-mono text-base font-semibold">docs/spec.md</h2>
        <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)}>
          Formatting
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col [&_[data-testid=author-format-toolbar]]:hidden">
        <AuthorTextView sessionId="s1" document={spec} preview={false} displayedRegions={marked} />
      </div>
      <p className="p-4 text-sm text-po-dim">Layout preview. Try formatting in the live editor.</p>
      <AuthorFormattingSheet open={open} onOpenChange={setOpen} onFormat={() => setOpen(false)} />
    </div>
  );
}
export const MobileFormatting = {
  tags: ['style-system', 'mockup'],
  render: () => <MobileFormattingTarget />,
};

const LIVE_SESSION = 'formatting-editor-story';
const LIVE_DOCUMENT = putAuthorDocument(LIVE_SESSION, {
  path: spec.path,
  kind: 'markdown',
  content: CONTENT,
  sourceSha256: 'formatting-fixture',
});
function LiveMobileEditor() {
  const document = useStore(
    authorWorkspace.store,
    (state) => state.documents[authorDocumentKey(LIVE_SESSION, LIVE_DOCUMENT.path)] ?? LIVE_DOCUMENT,
  );
  return (
    <div className="flex h-[844px] w-[390px] flex-col bg-po-bg">
      <AuthorTextView sessionId={LIVE_SESSION} document={document} preview={false} displayedRegions={[]} />
    </div>
  );
}
export const MobileEditor = { tags: ['style-system', 'mockup'], render: () => <LiveMobileEditor /> };
