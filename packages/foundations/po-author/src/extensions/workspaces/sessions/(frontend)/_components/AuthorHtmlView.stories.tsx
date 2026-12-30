/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The page is self-contained (inline CSS, no
 * relative assets), so the view renders it without the session file route.
 */
import type { AuthorDisplayedRegion } from '../_lib/authorViewportTypes';
import type { AuthorWorkspaceDocument } from '../_lib/authorWorkspaceStore';
import { AuthorHtmlView } from './AuthorHtmlView';

const page: AuthorWorkspaceDocument = {
  path: 'deck/index.html',
  kind: 'html',
  content: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Deck</title>
<style>
  body { margin: 0; font: 18px/1.4 system-ui, sans-serif; color: #1d2433; background: #f4f6f9; }
  section { height: 100vh; padding: 32px 48px; background: #fff; border-bottom: 1px solid #dde2ea; }
  h1 { font-size: 36px; margin: 0 0 12px; }
  .card { border: 2px solid #2f6fdb; border-radius: 12px; padding: 16px; background: #e8f1ff; }
</style></head>
<body>
  <section><p>Document automation</p><h1>Domains, models, schemas</h1>
    <div class="card"><h3>Platform</h3><p>Shared rendering and storage.</p></div></section>
  <section><h1>Second slide</h1></section>
</body></html>`,
  sourceSha256: 'abc123',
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
      documentPath: page.path,
      revision: 1,
      sourceSha256: 'abc123',
      mode: 'region',
      comment: 'Make the title larger.',
      anchor: {
        kind: 'html-rect',
        rect: { x: 0.07, y: 0.25, width: 0.72, height: 0.12 },
        element: { selector: 'section:nth-of-type(1) > h1', tag: 'h1' },
      },
      viewport: { width: 640, height: 384, scrollX: 0, scrollY: 0 },
      createdAt: 1_717_000_000_000,
    },
  },
  {
    ordinal: 2,
    region: {
      id: 'r2',
      documentPath: page.path,
      revision: 1,
      sourceSha256: 'abc123',
      mode: 'point',
      comment: 'Use the brand blue here.',
      anchor: { kind: 'html-point', point: { x: 0.3, y: 0.58 }, element: { selector: 'div.card', tag: 'div' } },
      viewport: { width: 640, height: 384, scrollX: 0, scrollY: 0 },
      createdAt: 1_717_000_000_000,
    },
  },
];

const meta = {
  title: 'Author/AuthorHtmlView',
  component: AuthorHtmlView,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex h-96 w-160 flex-col bg-po-bg">
      <AuthorHtmlView sessionId="s1" document={page} activeTool="select" displayedRegions={[]} />
    </div>
  ),
};

export const Annotated = {
  render: () => (
    <div className="flex h-96 w-160 flex-col bg-po-bg">
      <AuthorHtmlView sessionId="s1" document={page} activeTool="mark" displayedRegions={marked} />
    </div>
  ),
};

const withAssets: AuthorWorkspaceDocument = {
  ...page,
  content: `<!doctype html>
<html lang="en"><head><link rel="stylesheet" href="deck.css"></head>
<body><section><h1>Schema</h1><img src="c24-db-schema.png" alt="schema"><img src="missing.png" alt="missing"></section></body></html>`,
};

/** Relative assets resolve from the document folder through the session file route; a missing one is named below the page. */
export const RelativeAssets = {
  render: () => (
    <div className="flex h-96 w-160 flex-col bg-po-bg">
      <AuthorHtmlView sessionId="s1" document={withAssets} activeTool="select" displayedRegions={[]} />
    </div>
  ),
};
