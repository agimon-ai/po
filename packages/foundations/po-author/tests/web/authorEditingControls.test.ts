import { isValidElement, type ReactNode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorStructuredView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorStructuredView';
import {
  authorGrid,
  resolveAuthorGridCell,
  resolveAuthorGridNativeAnchor,
  updateAuthorGridGeometry,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorGrid';
import {
  authorMarkdownFormat,
  authorSourceLine,
  locateRenderedRuns,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownText';
import type { AuthorRegionDraft } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';
import { AuthorRegionDrafts } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorRegionDrafts';
import { AuthorToolPalette } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorToolPalette';

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  setters: [] as ReturnType<typeof vi.fn>[],
  cleanups: [] as (() => void)[],
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useCallback: (callback: unknown) => callback,
  useState: (initial: unknown) => {
    const setter = vi.fn();
    hooks.setters.push(setter);
    return [hooks.values.length ? hooks.values.shift() : initial, setter];
  },
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
}));
type Props = {
  children?: ReactNode;
  value?: unknown;
  'aria-label'?: string;
  disabled?: boolean;
  onClick?: (event: { currentTarget: { getBoundingClientRect: () => { width: number; height: number } } }) => void;
  onSelect?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children)];
}
const event = { currentTarget: { getBoundingClientRect: () => ({ width: 80, height: 30 }) } };
const region: AuthorRegionDraft = {
  id: 'r',
  documentPath: 'doc',
  revision: 0,
  sourceSha256: 'sha',
  comment: 'Edit',
  quote: 'abc',
  anchor: { kind: 'text-range', startOffset: 0, endOffset: 3, startLine: 1, endLine: 1 },
  viewport: { width: 80, height: 30 },
  createdAt: 1,
};
beforeEach(() => {
  workspace.putAuthorDocument('s', { path: 'doc', kind: 'markdown', content: 'abc\ndef', sourceSha256: 'sha' });
  workspace.focusAuthorDocument('s', 'doc');
});
afterEach(() => {
  hooks.cleanups.splice(0).forEach((cleanup) => cleanup());
  hooks.values = [];
  hooks.setters = [];
  workspace.authorWorkspace.reset();
  authorGrid.reset();
  vi.unstubAllGlobals();
});

describe('Author editing controls', () => {
  it.each([
    ['bold', 0, 3, { from: 0, to: 3, insert: '**abc**', select: { from: 2, to: 5 } }],
    ['bold', 1, 1, { from: 1, to: 1, insert: '**bold text**', select: { from: 3, to: 12 } }],
    ['link', 0, 3, { from: 0, to: 3, insert: '[abc](https://)', select: { from: 6, to: 14 } }],
    ['heading', 1, 5, { from: 0, to: 7, insert: '## abc\n## def', select: { from: 0, to: 13 } }],
    ['list', 0, 4, { from: 0, to: 3, insert: '- abc', select: { from: 0, to: 5 } }],
  ] as const)('formats %s from %i to %i in the source', (format, from, to, expected) => {
    expect(authorMarkdownFormat('abc\ndef', from, to, format)).toEqual(expected);
  });
  it('finds rendered text in the source in reading order and skips what is not source', () => {
    const source = '# Plan\n\nSee **Plan** and `x`.\n- item\n  more';
    expect(locateRenderedRuns(source, ['Plan', '\n', 'See ', 'Plan', ' and ', 'x', 'Copy', 'item\nmore'])).toEqual([
      2,
      undefined,
      8,
      14,
      20,
      26,
      undefined,
      32,
    ]);
    expect(authorSourceLine(source, 32)).toBe(4);
  });
  it('keeps formatting out of the rail for Markdown', () => {
    const controls = nodes(AuthorToolPalette({ sessionId: 's', path: 'doc', kind: 'markdown', activeTool: 'select' }));
    expect(controls.some((node) => node.props['aria-label'] === 'Bold')).toBe(false);
    expect(controls.some((node) => node.props['aria-label'] === 'mark region')).toBe(true);
  });
  it('toggles region mode and exposes only supported tools for media', () => {
    for (const activeTool of ['select', 'mark'] as const) {
      const controls = nodes(AuthorToolPalette({ sessionId: 's', path: 'doc', kind: 'image', activeTool }));
      expect(controls.some((node) => node.props['aria-label'] === 'Bold')).toBe(false);
      controls.find((node) => node.props['aria-label'] === 'mark region')!.props.onClick!(event);
      expect(workspace.authorToolMode('s', 'doc')).toBe(activeTool === 'mark' ? 'select' : 'mark');
      controls.find((node) => node.props['aria-label'] === 'Comment')!.props.onClick!(event);
      expect(workspace.authorToolMode('s', 'doc')).toBe('comment');
    }
  });
  it('controls the candidate comment from workspace state, commits it, and removes its region', () => {
    workspace.setAuthorRegionCandidate('s', 'doc', region);
    let controls = nodes(
      AuthorRegionDrafts({ sessionId: 's', path: 'doc', drafts: workspace.authorDocumentAnnotations('s', 'doc') }),
    );
    const textarea = controls.find((node) => node.type === 'textarea')!;
    expect(textarea.props.value).toBe('');
    textarea.props.onChange!({ target: { value: 'Typed' } });
    controls = nodes(
      AuthorRegionDrafts({ sessionId: 's', path: 'doc', drafts: workspace.authorDocumentAnnotations('s', 'doc') }),
    );
    expect(controls.find((node) => node.type === 'textarea')!.props.value).toBe('Typed');
    controls.find((node) => node.props.children === 'Add annotation')!.props.onClick!(event);
    expect(workspace.authorDocumentAnnotations('s', 'doc').annotations[0]?.comment).toBe('Typed');
    controls = nodes(
      AuthorRegionDrafts({ sessionId: 's', path: 'doc', drafts: workspace.authorDocumentAnnotations('s', 'doc') }),
    );
    expect(controls.find((node) => node.props['aria-label'] === 'Annotation 1 actions')).toBeDefined();
    expect(controls.find((node) => node.props['aria-label'] === 'Edit annotation 1')?.props.onSelect).toBeTypeOf(
      'function',
    );
    controls.find((node) => node.props['aria-label'] === 'Remove annotation 1')!.props.onSelect!();
    expect(workspace.authorDocumentAnnotations('s', 'doc').annotations).toEqual([]);
    expect(
      AuthorRegionDrafts({ sessionId: 's', path: 'doc', drafts: workspace.authorDocumentAnnotations('s', 'doc') }),
    ).toBeNull();
  });
  it('disables blank region comments and reports a failed commit', () => {
    workspace.setAuthorRegionCandidate('s', 'doc', region);
    const controls = nodes(
      AuthorRegionDrafts({ sessionId: 's', path: 'doc', drafts: workspace.authorDocumentAnnotations('s', 'doc') }),
    );
    const add = controls.find((node) => node.props.children === 'Add annotation')!;
    expect(add.props.disabled).toBe(true);
    add.props.onClick!(event);
    expect(hooks.setters[0]).toHaveBeenCalledWith('Every Author annotation requires a comment.');
  });
  it.each(['csv', 'xlsx', 'slides', 'pptx'] as const)(
    'marks and edits native %s fragments with matching grid anchors',
    (kind) => {
      const location = kind === 'csv' ? 'row 1,column 1' : kind === 'xlsx' ? 'Sheet1!A1' : 'slide 1';
      const document = workspace.putAuthorDocument('s', {
        path: 'doc',
        kind,
        sourceSha256: 'sha',
        fragments: [
          { id: 'f', text: 'old', location, kind: 'text-run' },
          { id: 'g', text: 'other', location, kind: 'text-run', readOnly: true },
        ],
      });
      const geometry = updateAuthorGridGeometry('s', {
        documentPath: 'doc',
        revision: 0,
        sourceSha256: 'sha',
        viewport: { width: 80, height: 30 },
      });
      vi.stubGlobal('window', {
        document: { elementFromPoint: () => ({ closest: () => ({ dataset: { authorFragment: 'f' } }) }) },
      });
      const controls = nodes(
        AuthorStructuredView({
          sessionId: 's',
          document,
          displayedRegions: [
            { ordinal: 1, region: { ...region, anchor: { kind: 'cell', fragmentId: 'f', location } } },
            { ordinal: 2, region },
          ],
        }),
      );
      const resolved = resolveAuthorGridNativeAnchor('s', resolveAuthorGridCell('s', 'A1', geometry.geometryToken));
      expect(resolved).toMatchObject({
        quote: 'old',
        anchor: { fragmentId: 'f', kind: kind === 'csv' || kind === 'xlsx' ? 'cell' : 'slide-element' },
      });
      controls.find((node) => node.props.onClick)!.props.onClick!(event);
      expect(workspace.authorDocumentAnnotations('s', 'doc').candidate?.anchor).toEqual(resolved.anchor);
      controls.find((node) => node.type === 'textarea')!.props.onChange!({ target: { value: 'new' } });
      expect(workspace.authorDocument('s', 'doc')?.fragments?.[0]?.text).toBe('new');
    },
  );
  it('resolves a read-only fragment for marking but not missing or non-native slide locations', () => {
    const geometry = updateAuthorGridGeometry('s', {
      documentPath: 'doc',
      revision: 0,
      viewport: { width: 80, height: 30 },
    });
    for (const target of [undefined, 'readonly', 'unknown-slide']) {
      const document = workspace.putAuthorDocument('s', {
        path: 'doc',
        kind: 'slides',
        sourceSha256: 'sha',
        fragments: [
          { id: 'readonly', text: 'locked', location: 'slide 1', kind: 'text-run', readOnly: true },
          { id: 'unknown-slide', text: 'text', location: 'unknown', kind: 'text-run' },
        ],
      });
      vi.stubGlobal('window', {
        document: {
          elementFromPoint: () => (target ? { closest: () => ({ dataset: { authorFragment: target } }) } : null),
        },
      });
      const controls = nodes(AuthorStructuredView({ sessionId: 's', document, displayedRegions: [] }));
      const resolve = () =>
        resolveAuthorGridNativeAnchor('s', resolveAuthorGridCell('s', 'A1', geometry.geometryToken));
      if (target === 'readonly') {
        expect(resolve()).toMatchObject({ quote: 'locked', anchor: { kind: 'slide-element', slide: 1 } });
        expect(controls.find((node) => node.type === 'textarea')!.props).toMatchObject({ readOnly: true });
      } else expect(resolve).toThrow();
      if (target === 'unknown-slide') {
        controls.filter((node) => node.props.onClick)[1]!.props.onClick!(event);
        expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
      }
    }
    const empty = workspace.putAuthorDocument('s', { path: 'doc', kind: 'slides' });
    expect(
      nodes(AuthorStructuredView({ sessionId: 's', document: empty, displayedRegions: [] })).some(
        (node) => node.type === 'textarea',
      ),
    ).toBe(false);
  });
});
