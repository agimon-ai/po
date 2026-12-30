import { describe, expect, it, vi } from 'vitest';

import {
  AUTHOR_PACKET_MAX_BYTES,
  attachAuthorCapture,
  authorCaptureContext,
  createAuthorCapturePacket,
  type AuthorCaptureProvider,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture';
import {
  authorCaptureContext as nativeAuthorCaptureContext,
  authorDocumentContextContent,
  createAuthorCapturePacket as nativeCreateAuthorCapturePacket,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapturePacket';
import type { AuthorRegionDraft } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import type { AuthorWorkspaceDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';

const document: AuthorWorkspaceDocument = {
  path: 'notes.md',
  kind: 'markdown',
  content: 'hello',
  sourceSha256: 'abc',
  annotations: [],
  revisions: [],
  saveRequest: 0,
  version: 2,
  savedVersion: 2,
};

const region = (id: string, comment = 'change this', quote = 'hello'): AuthorRegionDraft => ({
  id,
  documentPath: document.path,
  revision: document.version,
  sourceSha256: document.sourceSha256,
  comment,
  quote,
  anchor: { kind: 'text-range', startOffset: 0, endOffset: 5, startLine: 1, endLine: 1 },
  viewport: { width: 800, height: 600, scrollY: 10 },
  createdAt: 1,
});

describe('Author multi-region capture packet', () => {
  it('shares the web API and runs without DOM, structuredClone, or TextEncoder globals', () => {
    expect(nativeCreateAuthorCapturePacket).toBe(createAuthorCapturePacket);
    expect(nativeAuthorCaptureContext).toBe(authorCaptureContext);
    for (const name of ['document', 'Image', 'structuredClone', 'TextEncoder']) vi.stubGlobal(name, undefined);
    try {
      const draft = region('native', '😀'.repeat(512));
      const packet = nativeCreateAuthorCapturePacket('native', 1, document, [draft]);
      expect(nativeAuthorCaptureContext(packet).content).toContain(draft.comment);
      expect(authorDocumentContextContent(document.path, undefined, [draft])).toContain('Unsent annotations');
      expect(() => nativeCreateAuthorCapturePacket('native', 1, document, [region('large', '😀'.repeat(513))])).toThrow(
        '2 KiB',
      );
      expect(() =>
        nativeCreateAuthorCapturePacket('native', 1, document, [{ ...draft, sourceSha256: 'stale' }]),
      ).toThrow('stale');
      expect(() =>
        nativeCreateAuthorCapturePacket('native', 1, document, [region('large', '\ud800'.repeat(683))]),
      ).toThrow('2 KiB');
      expect(() =>
        nativeCreateAuthorCapturePacket(
          'native',
          1,
          document,
          Array.from({ length: 16 }, (_, index) => region(String(index), 'comment', 'é'.repeat(2048))),
        ),
      ).toThrow('64 KiB');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('names the source file and diagram text of a picture reviewed from Markdown', () => {
    const media: AuthorWorkspaceDocument = {
      ...document,
      path: 'markdown-media/abc.png',
      kind: 'image',
      markdownMedia: {
        kind: 'mermaid',
        documentPath: 'artifact:plan/01.md',
        mermaidSource: 'graph TD; A-->B',
      },
    };
    const mark = { ...region('m1'), documentPath: media.path };
    const content = authorCaptureContext(createAuthorCapturePacket('capture-m', 1, media, [mark])).content;
    expect(content).toContain('Embedded in document: artifact:plan/01.md (relative to the session artifact folder)');
    expect(content).toContain('graph TD; A-->B');
    const chat = { ...media, markdownMedia: { kind: 'image' as const, sourcePath: 'out/chart.png' } };
    const chatContent = authorCaptureContext(createAuthorCapturePacket('capture-c', 1, chat, [mark])).content;
    expect(chatContent).toContain('Source image: out/chart.png');
  });
  it('serializes ordered native regions as valid bounded JSON', () => {
    const packet = createAuthorCapturePacket('capture-1', 10, document, [
      region('r1'),
      region('r2', 'second', 'é'.repeat(5_000)),
    ]);
    const context = authorCaptureContext(packet);
    const decoded = JSON.parse(context.metadata!) as typeof packet;

    expect(context).toMatchObject({
      source: 'author',
      kind: 'author-capture',
      id: 'capture-1',
      content: expect.stringContaining('(1) change this [line 1]'),
    });
    expect(context.content).toContain('(2) second');
    expect(context.content).toContain('Mutation fences: {"expectedRevision":2,"expectedSourceSha256":"abc"}');
    expect(context.content).toContain('regionId: "r1"');
    expect(context.content).toContain('regionId: "r2"');
    expect(context.content).not.toContain('captureId');
    expect(decoded.regions.map(({ id, ordinal }) => [id, ordinal])).toEqual([
      ['r1', 1],
      ['r2', 2],
    ]);
    expect(decoded.regions.map(({ ordinal, comment }) => ({ ordinal, comment }))).toEqual([
      { ordinal: 1, comment: 'change this' },
      { ordinal: 2, comment: 'second' },
    ]);
    expect(decoded.regions[0]!.quote).toBe('hello');
    expect(new TextEncoder().encode(decoded.regions[1]!.quote).byteLength).toBeLessThanOrEqual(4 * 1024);
    expect(new TextEncoder().encode(context.metadata!).byteLength).toBeLessThanOrEqual(AUTHOR_PACKET_MAX_BYTES);
    expect(new TextEncoder().encode(context.content).byteLength).toBeLessThanOrEqual(AUTHOR_PACKET_MAX_BYTES);
  });

  it('copies bounded freehand feedback geometry into immutable capture metadata without crop authority', () => {
    const stroke = [
      { x: 0.1, y: 0.2 },
      { x: 0.9, y: 0.2 },
    ];
    const draft: AuthorRegionDraft = {
      ...region('mark', 'Move this here'),
      mode: 'region',
      anchor: {
        kind: 'image-rect',
        rect: { x: 0.1, y: 0.2, width: 0.8, height: 0.001 },
        naturalWidth: 500,
        naturalHeight: 300,
      },
      stroke,
    };
    const packet = createAuthorCapturePacket('freehand', 10, document, [draft]);
    stroke[0]!.x = 0.5;
    expect(packet.regions[0]!.stroke).toEqual([
      { x: 0.1, y: 0.2 },
      { x: 0.9, y: 0.2 },
    ]);
    expect(authorCaptureContext(packet).content).toContain('Author document: notes.md');
    expect(() =>
      createAuthorCapturePacket('bad', 10, document, [
        {
          ...draft,
          stroke: [
            { x: 0, y: 0 },
            { x: Infinity, y: 1 },
          ],
        },
      ]),
    ).toThrow('invalid feedback stroke');
  });

  it('puts story source provenance and edit guidance in model-visible content', () => {
    const storyPreview = {
      version: 1 as const,
      provider: 'style-system',
      projectPath: 'apps/site',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Primary',
      buildRevision: 'build-7',
      viewport: { width: 1024, height: 768 },
      sources: [
        { path: 'apps/site/src/Button.stories.tsx', sha256: 'story-sha' },
        { path: 'apps/site/src/Button.tsx', sha256: 'component-sha' },
      ],
    };
    const previewDocument: AuthorWorkspaceDocument = {
      ...document,
      path: 'author-preview/style-system/button-primary',
      kind: 'story-preview',
      storyPreview,
    };
    const previewRegion: AuthorRegionDraft = {
      ...region('preview'),
      documentPath: previewDocument.path,
      anchor: {
        kind: 'story-preview-rect',
        rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
        preview: storyPreview,
      },
    };

    const packet = createAuthorCapturePacket('capture-preview', 10, previewDocument, [previewRegion]);
    storyPreview.sources[0]!.sha256 = 'changed';
    storyPreview.viewport.width = 1;
    if ('rect' in previewRegion.anchor) previewRegion.anchor.rect.x = 0.9;
    expect(packet.document.storyPreview!.sources[0]!.sha256).toBe('story-sha');
    expect(packet.document.storyPreview!.viewport.width).toBe(1024);
    expect(packet.regions[0]!.anchor).toMatchObject({ rect: { x: 0.1 } });
    const context = authorCaptureContext(packet);

    expect(context.content).toContain('Story: src/Button.stories.tsx#Primary');
    expect(context.content).toContain('apps/site/src/Button.tsx (sha256 component-sha)');
    expect(context.content).toContain('edit these sources, never the generated preview artifact');
    expect(context.content).toContain('rebuild the preview');
    expect(context.content).toContain('[story preview x 10%, y 20%, w 30%, h 40%]');
  });

  it('names the live story element and quoted text beside story source provenance', () => {
    const storyPreview = {
      version: 1 as const,
      provider: 'style-system',
      projectPath: 'apps/site',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Primary',
      buildRevision: 'build-8',
      viewport: { width: 1024, height: 768 },
      sources: [{ path: 'apps/site/src/Button.tsx', sha256: 'component-sha' }],
    };
    const previewDocument: AuthorWorkspaceDocument = {
      ...document,
      path: 'src/Button.stories.tsx',
      kind: 'story-preview',
      storyPreview,
    };
    const rectRegion: AuthorRegionDraft = {
      ...region('live', 'Make this label bolder', 'Save changes'),
      documentPath: previewDocument.path,
      viewport: { width: 1024, height: 768, scrollX: 0, scrollY: 120 },
      anchor: {
        kind: 'story-preview-rect',
        rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
        preview: storyPreview,
        element: { selector: 'main > button.primary', tag: 'button' },
      },
    };
    const pointRegion: AuthorRegionDraft = {
      ...region('live-point', 'Slow this animation', ''),
      documentPath: previewDocument.path,
      mode: 'point',
      anchor: {
        kind: 'story-preview-point',
        point: { x: 0.5, y: 0.25 },
        preview: storyPreview,
        element: { selector: 'div.spinner', tag: 'div' },
      },
    };

    const packet = createAuthorCapturePacket('capture-live', 10, previewDocument, [rectRegion, pointRegion]);
    const context = authorCaptureContext(packet);

    expect(packet.regions[0]!.anchor).toMatchObject({ element: { selector: 'main > button.primary', tag: 'button' } });
    expect(packet.regions[0]!.viewport).toEqual({ width: 1024, height: 768, scrollX: 0, scrollY: 120 });
    expect(context.content).toContain(
      '(1) Make this label bolder [story preview main > button.primary, x 10%, y 20%, w 30%, h 40%]',
    );
    expect(context.content).toContain('Quoted text: Save changes');
    expect(context.content).toContain('(2) Slow this animation [story preview div.spinner, point x 50%, y 25%]');
    expect(context.content).toContain(
      'Story preview source (edit these sources, never the generated preview artifact):',
    );
    expect(new TextEncoder().encode(context.metadata!).byteLength).toBeLessThanOrEqual(AUTHOR_PACKET_MAX_BYTES);
  });

  it('requires provenance for story-preview captures', () => {
    expect(() =>
      createAuthorCapturePacket('capture-preview', 10, { ...document, kind: 'story-preview' }, [region('preview')]),
    ).toThrow('requires source provenance');
  });

  it('describes mixed region and point anchors in model-visible text', () => {
    const video = {
      ...region('video'),
      anchor: {
        kind: 'video-time-rect' as const,
        timeSeconds: 12.3456,
        frame: 370,
        rect: { x: 0.25, y: 0.5, width: 0.125, height: 0.2 },
      },
    };
    const point = {
      ...region('point', 'Move this control'),
      mode: 'point' as const,
      version: 3,
      anchor: {
        kind: 'image-point' as const,
        point: { x: 0.2, y: 0.75 },
        naturalWidth: 800,
        naturalHeight: 600,
      },
    };
    const context = authorCaptureContext(createAuthorCapturePacket('capture-video', 10, document, [video, point]));
    const packet = JSON.parse(context.metadata!) as ReturnType<typeof createAuthorCapturePacket>;

    expect(context.content).toContain('(1) change this [time 12.346s, frame 370, x 25%, y 50%, w 12.5%, h 20%]');
    expect(context.content).toContain('(2) Move this control [image point x 20%, y 75%]');
    expect(context.label).toBe('2 annotations · notes.md');
    expect(packet.regions[1]).toMatchObject({ mode: 'point', version: 3 });
    expect(context.content).not.toContain('"timeSeconds"');
  });
  it('rejects stale, missing, excess, and oversized comments without mutating drafts', () => {
    const drafts = [region('r1')];
    expect(() => createAuthorCapturePacket('capture', 1, document, [])).toThrow('between 1 and 16');
    expect(() =>
      createAuthorCapturePacket(
        'capture',
        1,
        document,
        Array.from({ length: 17 }, (_, index) => region(String(index))),
      ),
    ).toThrow('between 1 and 16');
    expect(() => createAuthorCapturePacket('capture', 1, document, [{ ...region('r1'), revision: 1 }])).toThrow(
      'stale',
    );
    expect(() => createAuthorCapturePacket('capture', 1, document, [region('r1', 'é'.repeat(1_025))])).toThrow('2 KiB');
    expect(drafts[0]!.comment).toBe('change this');
  });

  it('attaches exactly one image with the packet context', async () => {
    const provider: AuthorCaptureProvider = {
      capture: async () => ({ data: 'encoded', mimeType: 'image/png' }),
    };
    const attached: unknown[] = [];
    const context = authorCaptureContext(createAuthorCapturePacket('capture', 1, document, [region('r1')]));

    await attachAuthorCapture(provider, context, (capture) => attached.push(capture));

    expect(attached).toEqual([{ data: 'encoded', mimeType: 'image/png', context }]);
  });
});
