import { defineFill, type ToolMessageRenderProps, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import {
  AuthorDocumentPanel,
  authorFileTab,
  authorOpenSourceAction,
  authorPreviewRegionCandidate,
  displayedAuthorRegions,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentPanel';
import {
  canvasAliases,
  canvasFailures,
  canvasPaths,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCanvasState';
import { publishAuthorCanvasTypes } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCanvasTypes';
import {
  authorCaptureContext,
  authorDocumentContextContent,
  createAuthorCapturePacket,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture';
import type { AuthorRequestRecord } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';
import { AuthorRequestLog } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorRequestLog';
import { DescribeAuthorToolsToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/DescribeAuthorToolsToolCard';
import {
  OpenAuthoringFileToolCard,
  openAuthoringFileTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/OpenAuthoringFileToolCard';
import { UseAuthorToolsToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/UseAuthorToolsToolCard';
import { type AuthorCanvasTypeContribution, parseAuthorCanvasTypeContribution } from '../../src/types/authorCanvasType';
import type { AuthorPreviewPanelProps } from '../../src/types/authorPreview';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};

describe('the Author web plugin', () => {
  it('registers a dock face without registering a permanent workspace tab', () => {
    expect(webPlugin.tabs ?? []).toEqual([]);
    expect(webPlugin.dockFaces).toEqual([expect.objectContaining({ id: 'authoring', label: 'Author', order: 30 })]);
    expect(webPlugin.slots).toEqual([
      expect.objectContaining({ slot: 'author.canvas-type' }),
      expect.objectContaining({ slot: 'author.image-feedback' }),
      expect.objectContaining({ slot: 'author.media-review' }),
      expect.objectContaining({ slot: 'author.open-source' }),
      expect.objectContaining({ slot: 'author.preview-action' }),
      expect.objectContaining({ slot: 'author.preview-provider' }),
    ]);
  });
  it.each(['author.image-feedback', 'author.media-review'])(
    'declares the optional %s slot with a validated versioned component contract',
    (name) => {
      const slot = webPlugin.slots!.find((entry) => entry.slot === name)!;
      const panel = () => null;
      expect(slot.parse!({ version: 1, panel })).toEqual({ version: 1, panel });
      for (const input of [null, 'invalid', { version: 2, panel }, { version: 1, panel: 'invalid' }]) {
        expect(slot.parse!(input)).toBeNull();
      }
    },
  );
  it('fills its own media review slot for every Markdown host', () => {
    expect(webPlugin.fills).toContainEqual(
      expect.objectContaining({ slot: 'author.media-review', data: expect.objectContaining({ version: 1 }) }),
    );
  });
  it('shows Author only for focused Author documents and never selects itself', () => {
    const face = webPlugin.dockFaces![0]!;
    expect(face.requiredMode).toBeUndefined();
    const listener = vi.fn();
    const release = face.visibility!.subscribe(listener);
    expect(face.visibility!.isVisible(null)).toBe(false);
    expect(face.visibility!.isVisible('gating')).toBe(false);
    const generation = workspace.focusAuthorDocument('gating', 'doc.md');
    expect(face.visibility!.isVisible('gating')).toBe(true);
    workspace.releaseAuthorDocumentFocus('gating', generation);
    expect(face.visibility!.isVisible('gating')).toBe(false);
    expect(listener).toHaveBeenCalled();
    release();
  });
  it('hides Author while a canvas type with authorDock false is focused, and keeps it for other canvas types', () => {
    const face = webPlugin.dockFaces![0]!;
    const listener = vi.fn();
    const release = face.visibility!.subscribe(listener);
    const board = {
      version: 1,
      type: 'board',
      match: (path: string) => path.endsWith('.canvas.json'),
      tools: [],
      authorDock: false,
    };
    const sheet = { version: 1, type: 'sheet', match: (path: string) => path.endsWith('.xlsx'), tools: [] };
    publishAuthorCanvasTypes('dock-gating', [{ data: board }, { data: sheet }] as unknown as Parameters<
      typeof publishAuthorCanvasTypes
    >[1]);
    expect(listener).toHaveBeenCalled();
    const boardFocus = workspace.focusAuthorDocument('dock-gating', 'map.canvas.json');
    expect(face.visibility!.isVisible('dock-gating')).toBe(false);
    workspace.releaseAuthorDocumentFocus('dock-gating', boardFocus);
    const sheetFocus = workspace.focusAuthorDocument('dock-gating', 'book.xlsx');
    expect(face.visibility!.isVisible('dock-gating')).toBe(true);
    workspace.releaseAuthorDocumentFocus('dock-gating', sheetFocus);
    expect(parseAuthorCanvasTypeContribution({ ...board, authorDock: true })).toBeNull();
    release();
  });
  it.each([undefined, [], ['voice'], ['author']])(
    'keeps document editing available with mode selection %j',
    (activeModes) => {
      const props = {
        sessionId: 'gating',
        path: 'doc.md',
        activeModes,
      } as unknown as WebPluginSlotProps & {
        path: string;
      };
      const markup = renderToStaticMarkup(createElement(AuthorDocumentPanel, props));
      expect(markup).toContain('Loading document');
      expect(markup).not.toContain('author-mode-inactive');
    },
  );
  it('mounts a matching canvas-type panel when the built-in loader refuses the file', () => {
    const sessionId = 'refused-load';
    const key = workspace.authorDocumentKey(sessionId, 'book.xlsx');
    canvasFailures.setState((state) => ({ ...state, [key]: 'External links are not supported.' }));
    const panel = (props: { source: { path: string } }) => createElement('output', null, `grid:${props.source.path}`);
    const fill = { version: 1, type: 'sheet', match: (path: string) => path.endsWith('.xlsx'), tools: [], panel };
    const render = (slotData?: unknown) =>
      renderToStaticMarkup(
        createElement(AuthorDocumentPanel, {
          sessionId,
          path: 'book.xlsx',
          slotData,
        } as unknown as WebPluginSlotProps & { path: string }),
      );
    expect(render(() => [{ pluginId: 'sheets', id: 'sheet', order: 0, data: fill }])).toContain('grid:book.xlsx');
    expect(render()).toContain('External links are not supported.');
  });
  it('shows a failed load as an error card whose Retry comes from the file tab', () => {
    const sessionId = 'retry-load';
    const key = workspace.authorDocumentKey(sessionId, 'notes.md');
    canvasFailures.setState((state) => ({ ...state, [key]: 'The file is gone.' }));
    const props = { sessionId, path: 'notes.md' } as unknown as WebPluginSlotProps & { path: string };
    const bare = renderToStaticMarkup(createElement(AuthorDocumentPanel, props));
    expect(bare).toContain('role="alert"');
    expect(bare).toContain('Couldn&#x27;t open this file');
    expect(bare).toContain('The file is gone.');
    expect(bare).not.toContain('Retry');
    const panel = (authorFileTab('notes.md').panel as (input: typeof props) => ReturnType<typeof createElement>)(props);
    expect((panel.props as { onRetry?: unknown }).onRetry).toBeInstanceOf(Function);
    expect(renderToStaticMarkup(panel)).toContain('Retry');
    canvasFailures.setState(() => ({}));
  });
  it('hosts a story canvas-type fill as the default view with live HTML marks reaching the capture packet', () => {
    // Shaped like po-style-system's StyleSystem.author.canvas-type.web.tsx, which po-author tests must not import.
    const panels: AuthorPreviewPanelProps[] = [];
    const StoryPanel = (props: AuthorPreviewPanelProps) => {
      panels.push(props);
      return createElement('output', { 'data-testid': 'story-canvas' }, `story:${props.source.path}`);
    };
    const storyFill = defineFill({
      slot: 'author.canvas-type',
      id: 'style-system',
      data: {
        version: 1,
        type: 'story',
        match: (path: string) => /\.stories\.(?:js|jsx|ts|tsx)$/iu.test(path),
        tools: [],
        panel: StoryPanel,
      } satisfies AuthorCanvasTypeContribution,
    });
    const sessionId = 'story-canvas-host';
    const path = 'src/Button.stories.tsx';
    const render = (slotData?: unknown) =>
      renderToStaticMarkup(
        createElement(AuthorDocumentPanel, {
          sessionId,
          path,
          statuses: {},
          slotData,
        } as unknown as WebPluginSlotProps & {
          path: string;
        }),
      );
    try {
      workspace.putAuthorDocument(sessionId, {
        path,
        kind: 'story-preview',
        content: 'export const Primary = {};',
        sourceSha256: 'story-sha',
      });
      const hosted = render(() => [{ pluginId: 'style-system', id: storyFill.id, order: 0, data: storyFill.data }]);

      // Preview by default: the canvas owns the view and hides Save, and the toggle offers Source.
      expect(hosted).toContain('story:src/Button.stories.tsx');
      expect(hosted).toMatch(/data-testid="author-story-preview-toggle"[^>]*aria-pressed="true"/u);
      expect(hosted).toContain('aria-label="show story source"');
      expect(hosted).toMatch(/author-story-preview-toggle[^>]*>Source</u);
      expect(hosted).not.toContain('data-testid="author-save"');
      const props = panels.at(-1)!;
      expect(props.htmlAnnotations).toBe(true);
      expect(props.source).toMatchObject({ path, kind: 'story-preview', hasUnsavedChanges: false });

      // Without the fill the same file opens on its source with Save and no canvas toggle.
      const unhosted = render();
      expect(unhosted).not.toContain('story:');
      expect(unhosted).not.toContain('author-story-preview-toggle');
      expect(unhosted).toContain('data-testid="author-save"');

      const preview = {
        version: 1 as const,
        provider: 'style-system',
        projectPath: 'apps/web',
        storyPath: path,
        storyExport: 'Primary',
        buildRevision: 'story-sha',
        viewport: { width: 800, height: 600 },
        sources: [{ path, sha256: 'story-sha' }],
      };
      const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
      props.onAnnotationCandidate!({
        mode: 'region',
        point: rect,
        rect,
        preview,
        evidence: new Blob(['frame'], { type: 'image/png' }),
        thumbnailUrl: 'blob:story-live',
        element: { selector: 'main > button.primary', tag: 'button' },
        quote: 'Save changes',
        scroll: { x: 0, y: 120 },
      });
      const candidate = workspace.authorDocumentAnnotations(sessionId, path).candidate!;
      const document = workspace.authorDocument(sessionId, path)!;
      expect(document.storyPreview).toEqual(preview);
      const packet = createAuthorCapturePacket('capture-story', 1, document, [
        { ...candidate, id: 'live', comment: 'Make this label bolder' },
      ]);
      expect(packet.regions[0]).toMatchObject({
        quote: 'Save changes',
        anchor: { kind: 'story-preview-rect', element: { selector: 'main > button.primary', tag: 'button' } },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 120 },
      });
      const context = authorCaptureContext(packet).content;
      expect(context).toContain('(1) Make this label bolder [story preview main > button.primary, x 10%');
      expect(context).toContain('Quoted text: Save changes');
    } finally {
      workspace.dropAuthorSession(sessionId);
    }
  });
  it('contributes no Author mode or toggle binding', () => {
    expect(webPlugin.modes ?? []).toEqual([]);
    expect(webPlugin.leaderBindings ?? []).toEqual([]);
  });
  it('reports the focused source immediately and tracks only this session until released', () => {
    const sessionId = 'focused-source';
    const first = workspace.focusAuthorDocument(sessionId, 'artifact:one.md');
    const listener = vi.fn();
    const release = authorOpenSourceAction.watchFocusedPath!(sessionId, listener);
    try {
      expect(listener).toHaveBeenCalledExactlyOnceWith('artifact:one.md');
      workspace.focusAuthorDocument('another-focused-source', 'artifact:other.md');
      workspace.putAuthorDocument(sessionId, { path: 'unrelated.md', kind: 'markdown', content: '' });
      expect(listener).toHaveBeenCalledTimes(1);
      const second = workspace.focusAuthorDocument(sessionId, 'artifact:two.md');
      expect(listener).toHaveBeenLastCalledWith('artifact:two.md');
      workspace.releaseAuthorDocumentFocus(sessionId, second);
      expect(listener).toHaveBeenLastCalledWith('artifact:one.md');
      release();
      listener.mockClear();
      workspace.releaseAuthorDocumentFocus(sessionId, first);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      release();
      workspace.dropAuthorSession(sessionId);
      workspace.dropAuthorSession('another-focused-source');
    }
  });
  it('hands off directly to Author and updates variants before focusing an existing source tab', () => {
    const path = 'shared/Button.stories.tsx';
    const first = { appPath: 'apps/web', storyExport: 'Default' };
    const next = { appPath: 'apps/native', storyExport: 'Playground', snapshot: true };
    try {
      const tab = authorOpenSourceAction.createTab({ sessionId: 'handoff', path, preview: first });
      expect(tab).toMatchObject({
        retainComposer: true,
        composerAside: true,
        asideFace: 'authoring',
        label: 'Button.stories.tsx',
      });
      expect(workspace.authorSessionWorkspace('handoff').previewSelections?.[path]).toEqual(first);
      expect(authorOpenSourceAction.createTab({ sessionId: 'handoff', path, preview: next }).id).toBe(tab.id);
      expect(workspace.authorSessionWorkspace('handoff').previewSelections?.[path]).toEqual(next);
      expect(workspace.authorSessionWorkspace('other').previewSelections?.[path]).toBeUndefined();
      expect(webPlugin.fills).toEqual(
        expect.arrayContaining([expect.objectContaining({ slot: 'author.open-source', data: authorOpenSourceAction })]),
      );
    } finally {
      workspace.dropAuthorSession('handoff');
    }
  });
  it('confirms authorized editable Space document load, rejects load failure, and honors abort', async () => {
    const sessionId = 'space-confirm';
    const path = 'space:personal/Plan.md';
    const key = workspace.authorDocumentKey(sessionId, path);
    try {
      const pending = authorOpenSourceAction.confirmDocumentLoad?.({ sessionId, path });
      expect(pending).toBeDefined();
      workspace.putAuthorDocument(sessionId, { path, kind: 'markdown', content: '# Plan' });
      await expect(pending).resolves.toEqual({ ok: true });

      workspace.dropAuthorSession(sessionId);
      const pendingFail = authorOpenSourceAction.confirmDocumentLoad?.({ sessionId, path });
      canvasFailures.setState((state) => ({ ...state, [key]: 'Access denied.' }));
      await expect(pendingFail).resolves.toEqual({ ok: false, reason: 'Access denied.' });

      canvasFailures.setState(() => ({}));
      const controller = new AbortController();
      const pendingAbort = authorOpenSourceAction.confirmDocumentLoad?.({
        sessionId,
        path,
        signal: controller.signal,
      });
      controller.abort();
      await expect(pendingAbort).resolves.toEqual({
        ok: false,
        reason: 'Author timed out before confirming the editor.',
      });
    } finally {
      workspace.dropAuthorSession(sessionId);
      canvasFailures.setState(() => ({}));
    }
  });
  it('reuses the provisional tab when a canonical path is handed off with another variant', () => {
    const sessionId = 'canonical-handoff';
    const provisional = 'linked/Button.stories.tsx';
    const canonical = 'shared/Button.stories.tsx';
    const key = workspace.authorDocumentKey(sessionId, provisional);
    const next = { appPath: 'apps/native', storyExport: 'Playground', snapshot: true };
    try {
      const tab = authorOpenSourceAction.createTab({
        sessionId,
        path: provisional,
        preview: { appPath: 'apps/web', storyExport: 'Default' },
      });
      canvasPaths.setState((state) => ({ ...state, [key]: canonical }));
      canvasAliases.setState((state) => ({ ...state, [key]: 'button' }));
      const reused = authorOpenSourceAction.createTab({ sessionId, path: canonical, preview: next });
      expect(reused.id).toBe(tab.id);
      expect(reused.label).toBe('button · Button.stories.tsx');
      const selections = workspace.authorSessionWorkspace(sessionId).previewSelections;
      expect(selections?.[provisional]).toEqual(next);
      expect(selections?.[canonical]).toEqual(next);
    } finally {
      workspace.dropAuthorSession(sessionId);
      canvasPaths.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
      canvasAliases.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
    }
  });
  it.each(['', '/outside.stories.tsx', '../outside.stories.tsx', 'C:\\outside.stories.tsx'])(
    'rejects unsafe source handoffs: %s',
    (path) => {
      expect(() => authorOpenSourceAction.createTab({ sessionId: 'handoff', path })).toThrow();
    },
  );
  it('opens documents as closeable retained-Composer tabs', () => {
    expect(authorFileTab('docs/report.md')).toMatchObject({
      label: 'report.md',
      retainComposer: true,
      composerAside: true,
      // The Author dock face, so the dock groups the conversation beside it.
      asideFace: 'authoring',
    });
  });
  it('names the open document and its canonical canvas as composer context', () => {
    const tab = authorFileTab('docs/report.md');
    expect(tab.composerContext?.('s')).toEqual({
      kind: 'author-document',
      source: 'author',
      id: 'docs/report.md',
      label: 'report.md',
      content: 'Author document: docs/report.md',
    });
    canvasAliases.setState(() => ({ 's\ndocs/report.md': 'review' }));
    try {
      expect(tab.composerContext?.('s')).toMatchObject({
        label: 'review · report.md',
        content: 'Author document: docs/report.md (canvas review)',
      });
    } finally {
      canvasAliases.setState(() => ({}));
    }
  });
  it('includes only the named documents unsent drafts and bounds the complete UTF-8 context', () => {
    try {
      for (const path of ['a.png', 'b.png']) workspace.putAuthorDocument('context', { path, kind: 'image' });
      for (let index = 0; index < 16; index++)
        workspace.addAuthorRegion('context', {
          id: String(index),
          documentPath: 'a.png',
          revision: 0,
          comment: index === 0 ? 'Fix A' : '漢'.repeat(10000),
          anchor: {
            kind: 'image-rect',
            rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
            naturalWidth: 100,
            naturalHeight: 100,
          },
          viewport: { width: 100, height: 100 },
          createdAt: 1,
        });
      const content = authorFileTab('a.png').composerContext?.('context')?.content ?? '';
      expect(content).toContain('(1) Fix A [image x 10%');
      expect(content).toContain('Unsent annotations (not yet submitted):');
      expect(content.startsWith('Author document: a.png')).toBe(true);
      expect(new TextEncoder().encode(content).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(authorFileTab('b.png').composerContext?.('context')?.content).not.toContain('Fix A');
      const oversized = authorDocumentContextContent(
        'a.png',
        '漢'.repeat(100000),
        workspace.authorDocumentAnnotations('context', 'a.png').annotations,
      );
      expect(oversized.startsWith('Author document: a.png')).toBe(true);
      expect(new TextEncoder().encode(oversized).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(workspace.authorDocumentAnnotations('context', 'a.png').annotations).toHaveLength(16);
    } finally {
      workspace.dropAuthorSession('context');
    }
  });
  it.each([
    ['describe_author_tools', DescribeAuthorToolsToolCard],
    ['use_author_tools', UseAuthorToolsToolCard],
  ] as const)('renders %s results and execution states in the conversation', (toolName, Card) => {
    const props = {
      toolName,
      args: { name: 'author_list_regions' },
      result: { content: [{ type: 'text', text: Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') }] },
      running: false,
      isError: false,
    } as unknown as ToolMessageRenderProps;
    const result = renderToStaticMarkup(createElement(Card, props));
    expect(result).toContain(`tool-result-${toolName}`);
    expect(result).toContain('line 0');
    expect(result).toContain('more line(s)');
    expect(renderToStaticMarkup(createElement(Card, { ...props, result: null }))).not.toContain(
      `tool-result-${toolName}`,
    );
    const running = renderToStaticMarkup(createElement(Card, { ...props, result: null, running: true }));
    expect(running).toContain('Running');
    expect(running.match(/data-testid="tool-status"/gu)).toHaveLength(1);
    expect(running).not.toContain(`tool-result-${toolName}`);
    const failed = renderToStaticMarkup(createElement(Card, { ...props, result: null, isError: true }));
    expect(failed).toContain('Failed');
    expect(failed.match(/data-testid="tool-status"/gu)).toHaveLength(1);
    expect(failed).not.toContain(`tool-result-${toolName}`);
    const details = renderToStaticMarkup(
      createElement(Card, {
        ...props,
        result: { content: [{ type: 'text', text: 'No Author viewport is focused.' }], details: null },
        isError: true,
      }),
    );
    expect(details).toContain('No Author viewport is focused.');
    expect(details).not.toContain('data-slot="message-item-status"');
  });

  it('offers successful results as an explicit open action when rendering conversation history', () => {
    const props = {
      args: { path: 'docs/report.md' },
      result: { details: { path: 'docs/report.md' } },
      running: false,
      isError: false,
      openTransientTab: vi.fn(),
      openTab: vi.fn(),
    } as unknown as ToolMessageRenderProps;

    for (let mount = 0; mount < 2; mount += 1) {
      const markup = renderToStaticMarkup(createElement(OpenAuthoringFileToolCard, props));
      expect(markup).toContain('open in Author');
      expect(markup).not.toContain('opened in Author');
    }
    expect(props.openTransientTab).not.toHaveBeenCalled();
    expect(props.openTab).not.toHaveBeenCalled();
    for (const update of [{ running: true }, { isError: true }, { result: null }]) {
      const markup = renderToStaticMarkup(createElement(OpenAuthoringFileToolCard, { ...props, ...update }));
      expect(markup).not.toContain('open in Author');
    }

    const unavailable = renderToStaticMarkup(
      createElement(OpenAuthoringFileToolCard, { ...props, result: { content: [], details: null } }),
    );
    expect(unavailable).toContain('unavailable');
    expect(unavailable).not.toContain('waiting');

    const failed = renderToStaticMarkup(
      createElement(OpenAuthoringFileToolCard, {
        ...props,
        result: { content: [{ type: 'text', text: 'ENOENT: missing' }], details: null },
        output: 'ENOENT: missing',
        isError: true,
      }),
    );
    expect(failed).toContain('ENOENT: missing');
    expect(failed).toContain('Failed');
    expect(failed.match(/data-testid="tool-status"/gu)).toHaveLength(1);
    expect(failed).not.toContain('data-slot="message-item-status"');
    const emptyFailure = renderToStaticMarkup(
      createElement(OpenAuthoringFileToolCard, { ...props, result: null, output: '', isError: true }),
    );
    expect(emptyFailure).toContain('Failed');
    expect(emptyFailure).not.toContain('tool-result-open_authoring_file');
    const validating = renderToStaticMarkup(createElement(OpenAuthoringFileToolCard, { ...props, running: true }));
    expect(validating).toContain('validating');
  });

  it('creates and focuses the successful open tool transient tab exactly once per explicit action', () => {
    const openTransientTab = vi.fn();
    const openTab = vi.fn();
    openAuthoringFileTab('docs/report.md', openTransientTab, openTab);

    expect(openTransientTab).toHaveBeenCalledOnce();
    const tab = openTransientTab.mock.calls[0]![0];
    expect(tab).toMatchObject({
      label: 'report.md',
      retainComposer: true,
      composerAside: true,
      asideFace: 'authoring',
    });
    expect(openTab).toHaveBeenCalledOnce();
    expect(openTab).toHaveBeenCalledWith(tab.id);
    expect(webPlugin.toolRenderers).toEqual(
      expect.arrayContaining([expect.objectContaining({ tools: ['open_authoring_file'] })]),
    );
    const renderer = webPlugin.toolRenderers?.find(({ tools }) => tools.includes('open_authoring_file'));
    expect(
      renderer?.completionTab?.({
        sessionId: 'origin',
        toolCallId: 'call-1',
        args: { path: 'docs/report.md' },
        result: { content: [], details: { path: 'docs/report.md' } },
      }),
    ).toMatchObject({ label: 'report.md', retainComposer: true, composerAside: true, asideFace: 'authoring' });
    expect(
      renderer?.completionTab?.({
        sessionId: 'origin',
        toolCallId: 'call-2',
        args: { path: 'docs/report.md' },
        result: { content: [], details: null },
      }),
    ).toBeUndefined();
  });

  it('numbers only unsent document regions', () => {
    const first = {
      id: 'first',
      documentPath: 'docs/report.md',
      revision: 0,
      comment: 'First',
      quote: 'alpha',
      anchor: { kind: 'text-range' as const, startOffset: 0, endOffset: 5, startLine: 1, endLine: 1 },
      viewport: { width: 800, height: 600 },
      createdAt: 1,
    };
    const second = {
      ...first,
      id: 'second',
      comment: 'Second',
      quote: 'beta',
      anchor: { ...first.anchor, startOffset: 6, endOffset: 10 },
    };

    expect(
      displayedAuthorRegions({ annotations: [first, second] }).map(({ ordinal, region }) => [ordinal, region.id]),
    ).toEqual([
      [1, 'first'],
      [2, 'second'],
    ]);
    expect(displayedAuthorRegions({ annotations: [] })).toEqual([]);
    expect(displayedAuthorRegions(undefined)).toEqual([]);
  });
  it('keeps a timed plugin panel mark as a video-time anchor and a story mark as a story anchor', () => {
    const document = { path: 'cut/a.hyperframes.html', version: 3, sourceSha256: 'abc' };
    const evidence = new Blob(['frame'], { type: 'image/png' });
    const timed = {
      timeSeconds: 2.5,
      intrinsicWidth: 1080,
      intrinsicHeight: 1920,
      viewport: { width: 270, height: 480 },
      evidence,
      thumbnailUrl: 'blob:frame',
    };
    const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };

    expect(authorPreviewRegionCandidate(document, { ...timed, mode: 'region', point: rect, rect })).toMatchObject({
      documentPath: 'cut/a.hyperframes.html',
      revision: 3,
      sourceSha256: 'abc',
      mode: 'region',
      anchor: { kind: 'video-time-rect', rect, timeSeconds: 2.5, intrinsicWidth: 1080, intrinsicHeight: 1920 },
      viewport: { width: 270, height: 480 },
      evidence,
      thumbnailUrl: 'blob:frame',
    });
    expect(
      authorPreviewRegionCandidate(document, { ...timed, frame: 75, mode: 'point', point: { x: 0.5, y: 0.5 } }).anchor,
    ).toEqual({
      kind: 'video-time-point',
      point: { x: 0.5, y: 0.5 },
      timeSeconds: 2.5,
      frame: 75,
      intrinsicWidth: 1080,
      intrinsicHeight: 1920,
    });

    const preview = {
      version: 1 as const,
      provider: 'storybook',
      projectPath: 'apps/web',
      storyPath: 'Button.stories.tsx',
      storyExport: 'Primary',
      buildRevision: 'r1',
      viewport: { width: 800, height: 600 },
      sources: [],
    };
    const story = authorPreviewRegionCandidate(document, {
      mode: 'region',
      point: rect,
      rect,
      preview,
      evidence,
      thumbnailUrl: 'blob:story',
    });
    expect(story.anchor).toEqual({ kind: 'story-preview-rect', rect, preview });
    expect(story.viewport).toEqual({ width: 800, height: 600 });
  });
  it('keeps live story element, quote, and scroll evidence on the story anchor and viewport', () => {
    const document = { path: 'src/Button.stories.tsx', version: 4, sourceSha256: 'abc' };
    const evidence = new Blob(['frame'], { type: 'image/png' });
    const preview = {
      version: 1 as const,
      provider: 'style-system',
      projectPath: 'apps/web',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Primary',
      buildRevision: 'r2',
      viewport: { width: 800, height: 600 },
      sources: [],
    };
    const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
    const live = {
      preview,
      evidence,
      thumbnailUrl: 'blob:live',
      element: { selector: 'main > button.primary', tag: 'button' },
      quote: 'Save changes',
      scroll: { x: 0, y: 120 },
    };

    const region = authorPreviewRegionCandidate(document, { ...live, mode: 'region', point: rect, rect });
    expect(region.anchor).toEqual({
      kind: 'story-preview-rect',
      rect,
      preview,
      element: { selector: 'main > button.primary', tag: 'button' },
    });
    expect(region.quote).toBe('Save changes');
    expect(region.viewport).toEqual({ width: 800, height: 600, scrollX: 0, scrollY: 120 });

    const point = authorPreviewRegionCandidate(document, { ...live, mode: 'point', point: { x: 0.5, y: 0.5 } });
    expect(point.anchor).toEqual({
      kind: 'story-preview-point',
      point: { x: 0.5, y: 0.5 },
      preview,
      element: { selector: 'main > button.primary', tag: 'button' },
    });

    const plain = authorPreviewRegionCandidate(document, {
      preview,
      evidence,
      thumbnailUrl: 'blob:plain',
      mode: 'point',
      point: { x: 0.5, y: 0.5 },
    });
    expect(plain.anchor).toEqual({ kind: 'story-preview-point', point: { x: 0.5, y: 0.5 }, preview });
    expect(plain).not.toHaveProperty('quote');
    expect(plain.viewport).toEqual({ width: 800, height: 600 });
  });
  it('keeps a grid plugin panel mark as a sheet-qualified cell anchor', () => {
    const candidate = authorPreviewRegionCandidate(
      { path: 'budget.xlsx', version: 2, sourceSha256: 'def' },
      {
        mode: 'region',
        cell: { sheet: 'Budget', range: 'B5:D5' },
        quote: '2,100',
        viewport: { width: 900, height: 480 },
      },
    );
    expect(candidate).toMatchObject({
      documentPath: 'budget.xlsx',
      revision: 2,
      sourceSha256: 'def',
      mode: 'region',
      quote: '2,100',
      anchor: { kind: 'cell', fragmentId: 'Budget!B5:D5', location: 'B5:D5', sheet: 'Budget' },
      viewport: { width: 900, height: 480 },
    });
  });
  it('presents the latest Author lifecycle with clean instruction and retained earlier history', () => {
    const region = {
      id: 'region-1',
      documentPath: 'docs/report.md',
      revision: 4,
      comment: 'Tighten the opening',
      quote: 'A long introduction',
      anchor: { kind: 'text-range' as const, startOffset: 0, endOffset: 19, startLine: 2, endLine: 3 },
      viewport: { width: 800, height: 600 },
      createdAt: 1,
    };
    const earlier: AuthorRequestRecord = {
      id: 'earlier',
      documentPath: 'docs/old.md',
      requestText: 'Earlier instruction',
      regions: [{ ...region, id: 'old-region', documentPath: 'docs/old.md' }],
      status: 'COMPLETE',
      createdAt: 1,
      updatedAt: 2,
      revision: 3,
    };
    const latest: AuthorRequestRecord = {
      id: 'latest',
      documentPath: 'docs/report.md',
      requestText: 'Make the opening direct. Referenced context "Author selection":\n\n{"private":"capture"}',
      regions: [region],
      pendingRegions: [region],
      status: 'CHANGING',
      currentOperation: 'Replacing selected introduction',
      createdAt: 3,
      updatedAt: 4,
      revision: 4,
    };

    const markup = renderToStaticMarkup(createElement(AuthorRequestLog, { requests: [earlier, latest] }));

    expect(markup).toContain('author-active-request');
    expect(markup).not.toContain('Document context');
    expect(markup).toContain('Request · how to change');
    expect(markup).toContain('report.md');
    expect(markup).toContain('Lines 2–3');
    expect(markup).toContain('A long introduction');
    expect(markup).not.toContain('●');
    expect(markup).toContain('Replacing selected introduction');
    expect(markup).toContain('Make the opening direct.');
    expect(markup).toContain('0 of 1 annotations applied');
    expect(markup).not.toContain('Referenced context');
    expect(markup).not.toContain('&quot;private&quot;');
    expect(markup).toContain('Earlier requests (1)');
    expect(markup.indexOf('report.md')).toBeLessThan(markup.indexOf('old.md'));
  });
});
