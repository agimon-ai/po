import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { DeleteFileDialog } from '../../src/extensions/workspaces/sessions/(frontend)/_components/DeleteFileDialog';
import { FilePanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FilePanel';
import {
  addComment,
  files,
  storeDetail,
  storeError,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/filesStore';
import type { FileEditsDetailView, FileEditsDiffHunk } from '../../src/types/fileEditsApi';

/**
 * Every surface this plugin puts on the page, rendered once.
 *
 * The host catches a component that throws and swaps in a fallback, so a
 * broken panel is invisible until someone opens it. Static markup is enough to
 * catch that, and to pin what each surface says for a given store.
 */

const SESSION = 's1';

const HUNKS: FileEditsDiffHunk[] = [
  {
    start: 1,
    rows: [
      { marker: ' ', line: 1, content: 'unchanged' },
      { marker: '-', line: 2, content: 'gone' },
      { marker: '+', line: 2, content: 'added' },
    ],
  },
  { start: 40, rows: [{ marker: '+', line: 40, content: 'later' }] },
];

function detailOf(overrides: Partial<FileEditsDetailView> = {}): FileEditsDetailView {
  return {
    path: '/repo/app.ts',
    relPath: 'app.ts',
    versions: [],
    cumulative: { additions: 0, removals: 0 },
    working: { content: 'body', hash: 'h', unavailable: false },
    ...overrides,
  };
}

beforeEach(() => {
  files.reset();
});

describe('DeleteFileDialog', () => {
  // Radix puts dialog content in a portal, which static markup cannot render,
  // so what this level proves is that the confirmation mounts in either state
  // without throwing. Its wording is read by the Playwright suite.
  it.each([
    ['open', true],
    ['closed', false],
  ])('mounts %s without throwing', (_name, open) => {
    const rendered = renderPlugin(DeleteFileDialog, {
      relPath: 'src/app.ts',
      open,
      onConfirm: () => undefined,
      onCancel: () => undefined,
    });
    expect(rendered.error).toBeUndefined();
  });
});

describe('FilePanel body', () => {
  it('opens a file with a full history on its preview, and offers the diff beside it', () => {
    // The tab opens on the preview, so the diff pane and the version list under
    // it are behind a click and out of reach of static markup. What this can
    // still hold is that a panel carrying a whole history mounts, says what the
    // session did to the file, and offers the way through to it. The rows
    // themselves are the shared DiffView's, covered in po-web-components.
    storeDetail(
      SESSION,
      detailOf({
        cumulative: { additions: 1, removals: 1, hunks: HUNKS },
        versions: [
          { index: 1, tool: 'edit', at: 0, origin: 'tool', additions: 1, removals: 1, hunks: HUNKS },
          { index: 2, tool: 'bash', at: 0, origin: 'scan', additions: 0, removals: 0, note: 'no baseline' },
        ],
      }),
    );
    const fixture = slotPropsFixture({ sessionId: SESSION });
    const rendered = renderPlugin(FilePanel, { ...fixture.props, filePath: '/repo/app.ts', relPath: 'app.ts' });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('files-view-diff');
    expect(rendered.includes('+1')).toBe(true);
    expect(rendered.includes('-1')).toBe(true);
    expect(rendered.html).toContain('data-mode="code"');
  });

  it('reports a failed read rather than an empty panel', () => {
    storeError(SESSION, '/repo/app.ts', 'The session is unreachable.');
    const fixture = slotPropsFixture({ sessionId: SESSION });
    const rendered = renderPlugin(FilePanel, { ...fixture.props, filePath: '/repo/app.ts', relPath: 'app.ts' });
    expect(rendered.includes('The session is unreachable.')).toBe(true);
  });

  it('shows the queued review and its send control once a comment exists', () => {
    storeDetail(SESSION, detailOf());
    addComment(SESSION, {
      id: 'c1',
      path: '/repo/app.ts',
      relPath: 'app.ts',
      startLine: 12,
      snippet: 'x',
      body: 'this retry is unbounded',
    });
    const fixture = slotPropsFixture({ sessionId: SESSION });
    const rendered = renderPlugin(FilePanel, { ...fixture.props, filePath: '/repo/app.ts', relPath: 'app.ts' });
    expect(rendered.includes('1 comment')).toBe(true);
    expect(rendered.includes('app.ts:12')).toBe(true);
    expect(rendered.html).toContain('files-send-review');
    expect(rendered.html).not.toContain('files-review-error');
  });

  it('names a comment on a removed line by the old file', () => {
    storeDetail(SESSION, detailOf());
    addComment(SESSION, {
      id: 'c1',
      path: '/repo/app.ts',
      relPath: 'app.ts',
      side: 'old',
      startLine: 2,
      endLine: 2,
      snippet: 'gone',
      body: 'why remove this?',
    });
    const fixture = slotPropsFixture({ sessionId: SESSION });
    const rendered = renderPlugin(FilePanel, { ...fixture.props, filePath: '/repo/app.ts', relPath: 'app.ts' });
    expect(rendered.includes('app.ts (removed line 2)')).toBe(true);
  });

  it('survives a session it was handed nothing for', () => {
    const fixture = slotPropsFixture({ sessionId: null });
    const rendered = renderPlugin(FilePanel, { ...fixture.props, filePath: '/repo/app.ts', relPath: 'app.ts' });
    expect(rendered.error).toBeUndefined();
  });
});
