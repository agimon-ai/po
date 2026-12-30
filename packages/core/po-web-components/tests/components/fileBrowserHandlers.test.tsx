import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// The element tree is inspected without mounting, so effects and refs are inert.
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (current: unknown) => ({ current }),
  useEffect: () => undefined,
  // useT reads the i18n store; without a catalog it returns the English fallback.
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useCallback: (callback: unknown) => callback,
}));

import { DEFAULT_FILE_BROWSER_FILTERS, FileBrowser, type FileBrowserProps } from '../../src/components/FileBrowser';

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (node: ReactNode): ReactElement<Props>[] => {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children)];
};
const text = (node: ReactNode): string =>
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : Array.isArray(node)
      ? node.map(text).join('')
      : isValidElement<Props>(node)
        ? text(node.props.children)
        : '';
const now = Date.UTC(2026, 9, 22, 9);
const items = [
  { path: 'docs/plan.md', name: 'plan.md', size: 1, modifiedAt: now },
  { path: 'docs/old.md', name: 'old.md', size: 1, modifiedAt: now - 86400000 },
  { path: 'notes.md', name: 'notes.md', size: 1, modifiedAt: now },
];

function view(overrides: Partial<FileBrowserProps> = {}) {
  const props: FileBrowserProps = {
    label: 'Personal',
    emptyDescription: 'Nothing yet.',
    items,
    now,
    statusOf: (item) => (item.path === 'notes.md' ? 'edited' : item.path === 'docs/plan.md' ? 'new' : 'viewed'),
    layout: 'tree',
    onLayoutChange: vi.fn(),
    query: 'o',
    onQueryChange: vi.fn(),
    searchOpen: true,
    onSearchOpenChange: vi.fn(),
    filters: { ...DEFAULT_FILE_BROWSER_FILTERS, location: 'personal', status: 'new' },
    locations: [
      { value: 'personal', label: 'Personal' },
      { value: 'team', label: 'Team' },
    ],
    onFiltersChange: vi.fn(),
    sort: 'modified',
    direction: 'desc',
    onSortChange: vi.fn(),
    expanded: new Set(['docs']),
    onToggleFolder: vi.fn(),
    onOpen: vi.fn(),
    onMarkAllViewed: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  return { props, tree: nodes(FileBrowser(props)) };
}

const key = (name: string) => ({ key: name, preventDefault: vi.fn(), currentTarget: { closest: () => null } });

describe('FileBrowser handlers', () => {
  it('routes every control to the owner callbacks', () => {
    const { props, tree } = view({ filters: { ...DEFAULT_FILE_BROWSER_FILTERS, location: 'personal' }, query: '' });
    for (const node of tree) {
      const { onValueChange, onSelect, onClick, onChange, onKeyDown } = node.props as Record<string, unknown>;
      if (typeof onValueChange === 'function')
        onValueChange(
          node.props.value === 'modified:desc'
            ? 'name:asc'
            : typeof node.props.value === 'string'
              ? node.props.value
              : 'team',
        );
      if (typeof onSelect === 'function') onSelect();
      if (typeof onClick === 'function') onClick();
      if (typeof onChange === 'function') onChange({ target: { value: 'plan' } });
      if (typeof onKeyDown === 'function')
        for (const name of ['Escape', 'ArrowRight', 'ArrowLeft', 'ArrowDown', 'Tab']) onKeyDown(key(name));
    }
    expect(props.onLayoutChange).toHaveBeenCalledWith('tree');
    expect(props.onLayoutChange).toHaveBeenCalledWith('grid');
    expect(props.onSearchOpenChange).toHaveBeenCalledWith(false);
    expect(props.onQueryChange).toHaveBeenCalledWith('plan');
    expect(props.onQueryChange).toHaveBeenCalledWith('');
    expect(props.onSortChange).toHaveBeenCalled();
    expect(props.onFiltersChange).toHaveBeenCalled();
    expect(props.onToggleFolder).toHaveBeenCalledWith('docs');
    expect(props.onOpen).toHaveBeenCalled();
    expect(props.onMarkAllViewed).toHaveBeenCalled();
  });

  it('toggles the new and edited quick filters and resets filters back to the current location', () => {
    const { props, tree } = view();
    for (const node of tree) {
      if (typeof node.props.onClick === 'function' && /new|edited|Clear filters/u.test(text(node.props.children)))
        (node.props.onClick as () => void)();
      if (typeof node.props.onSelect === 'function') (node.props.onSelect as () => void)();
    }
    expect(props.onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'all' }));
    expect(props.onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'edited' }));
    expect(props.onFiltersChange).toHaveBeenCalledWith({ ...DEFAULT_FILE_BROWSER_FILTERS, location: 'personal' });
  });

  it('counts what remains after filtering and shows grid rows with thumbnails and row actions', () => {
    const { tree } = view({
      layout: 'grid',
      renderThumbnail: () => <span />,
      renderRowActions: () => <span />,
      error: 'Could not load.',
    });
    const footer = tree.find((node) => node.props['data-testid'] === 'file-browser-count');
    expect(text(footer?.props.children)).toContain('of 3');
    expect(tree.some((node) => node.props.tone === 'error')).toBe(true);
  });

  it('makes a file row draggable only when itemDrag gives data, and writes every type', () => {
    const rows = (tree: ReactElement<Props>[]) =>
      tree.filter((node) => typeof node.props['data-file-path'] === 'string');
    expect(rows(view().tree).every((node) => node.props.draggable === undefined)).toBe(true);
    const { tree } = view({
      itemDrag: (item) => (item.path === 'docs/plan.md' ? { 'text/plain': item.path } : undefined),
    });
    const notes = rows(tree).find((node) => node.props['data-file-path'] === 'docs/plan.md')!;
    expect(rows(tree).filter((node) => node.props.draggable === true)).toEqual([notes]);
    const setData = vi.fn();
    const dataTransfer = { setData, effectAllowed: 'none' };
    (notes.props.onDragStart as (event: unknown) => void)({ dataTransfer });
    expect(setData).toHaveBeenCalledWith('text/plain', 'docs/plan.md');
    expect(dataTransfer.effectAllowed).toBe('copy');
  });
});
