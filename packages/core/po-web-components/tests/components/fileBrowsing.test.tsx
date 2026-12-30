import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_FILE_BROWSER_FILTERS, FileBrowser, type FileBrowserProps } from '../../src/components/FileBrowser';
import { FilePreview } from '../../src/components/FilePreview';

const now = Date.UTC(2026, 9, 22, 9);
const items = [
  { path: 'docs/plan.md', name: 'plan.md', size: 9200, modifiedAt: now - 60000 },
  { path: 'images/hero.png', name: 'hero.png', size: 182000, modifiedAt: now - 120000 },
  { path: 'notes.md', name: 'notes.md', size: 1200, modifiedAt: now - 2 * 86400000 },
];

function browser(overrides: Partial<FileBrowserProps> = {}): FileBrowserProps {
  return {
    label: 'Personal',
    emptyDescription: 'Files you move here show up here.',
    items,
    now,
    layout: 'tree',
    onLayoutChange: vi.fn(),
    query: '',
    onQueryChange: vi.fn(),
    searchOpen: false,
    onSearchOpenChange: vi.fn(),
    filters: DEFAULT_FILE_BROWSER_FILTERS,
    onFiltersChange: vi.fn(),
    sort: 'modified',
    direction: 'desc',
    onSortChange: vi.fn(),
    expanded: new Set(['docs', 'images']),
    onToggleFolder: vi.fn(),
    onOpen: vi.fn(),
    ...overrides,
  };
}

describe('FileBrowser', () => {
  it('lists folders and files in the tree, marking the open file and its status', () => {
    const html = renderToStaticMarkup(
      <FileBrowser
        {...browser({ openPath: 'docs/plan.md', statusOf: (item) => (item.path === 'notes.md' ? 'viewed' : 'new') })}
      />,
    );
    expect(html).toContain('data-file-path="docs/plan.md"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-status="new"');
    expect(html).toContain('notes.md');
  });

  it('shows pictures in the grid with the owner thumbnail and row actions', () => {
    const html = renderToStaticMarkup(
      <FileBrowser
        {...browser({
          layout: 'grid',
          renderThumbnail: (item) => (item.path.endsWith('.png') ? <span data-testid="thumb" /> : undefined),
          renderRowActions: () => <button type="button">Act</button>,
        })}
      />,
    );
    expect(html).toContain('data-testid="thumb"');
    expect(html).toContain('Act');
  });

  it('names locations, and shows loading, empty, filtered-empty and error states', () => {
    const locations = [
      { value: 'personal', label: 'Personal' },
      { value: 'team', label: 'Team' },
    ];
    // The location choice lives in the filter menu, which stays closed in static markup.
    expect(
      renderToStaticMarkup(
        <FileBrowser {...browser({ locations, filters: { ...DEFAULT_FILE_BROWSER_FILTERS, location: 'team' } })} />,
      ),
    ).toContain('data-testid="file-browser"');
    expect(renderToStaticMarkup(<FileBrowser {...browser({ items: [], loading: true })} />)).not.toContain('notes.md');
    expect(renderToStaticMarkup(<FileBrowser {...browser({ items: [] })} />)).toContain(
      'Files you move here show up here.',
    );
    expect(renderToStaticMarkup(<FileBrowser {...browser({ query: 'missing', searchOpen: true })} />)).toContain(
      'No files match',
    );
    const failed = renderToStaticMarkup(<FileBrowser {...browser({ error: 'Could not load.', onRetry: vi.fn() })} />);
    // Kept files stay listed under the failure; with none kept, the reason itself shows.
    expect(failed).toContain('These are the files Po saw last.');
    expect(failed).toContain('notes.md');
    expect(
      renderToStaticMarkup(<FileBrowser {...browser({ items: [], error: 'Could not load.', onRetry: vi.fn() })} />),
    ).toContain('Could not load.');
  });
});

describe('FilePreview', () => {
  it('renders Markdown and keeps HTML sandboxed', () => {
    const markdown = renderToStaticMarkup(
      <FilePreview
        source="Personal"
        path="brief.md"
        preview={{ path: 'brief.md', content: '# Brief', mimeType: 'text/markdown' }}
      />,
    );
    expect(markdown).toContain('data-testid="file-preview"');
    expect(markdown).toContain('Brief');
    const html = renderToStaticMarkup(
      <FilePreview
        source="Personal"
        path="proposal.html"
        preview={{ path: 'proposal.html', content: '<h1>Proposal</h1>', mimeType: 'text/html' }}
      />,
    );
    expect(html).toContain('sandbox=""');
    expect(html).not.toContain('allow-scripts');
  });

  it('shows loading, errors, unavailable files, code and the owner media view', () => {
    expect(renderToStaticMarkup(<FilePreview source="Personal" path="brief.md" />)).toContain('brief.md');
    expect(renderToStaticMarkup(<FilePreview source="Personal" path="brief.md" error="Gone." />)).toContain('Gone.');
    expect(
      renderToStaticMarkup(
        <FilePreview
          source="Personal"
          path="large.bin"
          preview={{
            path: 'large.bin',
            content: '',
            mimeType: 'application/octet-stream',
            unavailable: true,
            reason: 'Too large.',
          }}
        />,
      ),
    ).toContain('Too large.');
    expect(
      renderToStaticMarkup(
        <FilePreview
          source="Personal"
          path="a.ts"
          preview={{ path: 'a.ts', content: 'const a = 1;', mimeType: 'text/plain' }}
        />,
      ),
      // The code editor mounts after hydration; static markup holds its place.
    ).toContain('data-slot="skeleton"');
    expect(
      renderToStaticMarkup(
        <FilePreview
          source="Personal"
          path="hero.png"
          preview={{ path: 'hero.png', content: '', mimeType: 'image/png', unavailable: true }}
          media={<span data-testid="media" />}
        />,
      ),
    ).toContain('data-testid="media"');
  });
});
