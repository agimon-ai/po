import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorConflictError } from '../../src/dataTypes/AuthorConflictError';
import {
  authorReloadNeedsConfirm,
  followAuthorDocument,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles';
import {
  isReadOnlyAuthorPath,
  saveAuthorFileBytes,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFileSave';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';
import { guardAuthorUnsavedEdits } from '../../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/authorBrowserLifecycle';

vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: vi.fn() } }));

const SHA = 'a'.repeat(64);

describe('Author reload and conflict recovery', () => {
  beforeEach(() => bindSessionApiWorkspace(() => 'test-workspace'));
  afterEach(() => workspace.dropAuthorSession('s'));

  it('reuses the same preview only for the same source digest', async () => {
    const before = workspace.putAuthorDocument('s', {
      path: 'a.md',
      kind: 'markdown',
      content: 'old',
      sourceSha256: 'a',
    });
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(new Response('old', { headers: { 'X-File-SHA256': 'a' } }));
    await followAuthorDocument('s', 'a.md');
    expect(workspace.authorDocument('s', 'a.md')).toBe(before);
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(new Response('new', { headers: { 'X-File-SHA256': 'b' } }));
    await followAuthorDocument('s', 'a.md');
    expect(workspace.authorDocument('s', 'a.md')?.content).toBe('new');
  });

  it('follows a file changed elsewhere, but never over an edit made while it loads', async () => {
    const disk = (content: string) =>
      new Response(content, { headers: { 'X-File-SHA256': content === 'v2' ? 'b' : 'c' } });
    workspace.putAuthorDocument('s', { path: 'a.md', kind: 'markdown', content: 'v1', sourceSha256: 'a' });
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(disk('v2'));
    await expect(followAuthorDocument('s', 'a.md')).resolves.toBe(true);
    expect(workspace.authorDocument('s', 'a.md')?.sourceSha256).toBe('b');

    vi.mocked(browserTransport.fetch).mockImplementationOnce(async () => {
      workspace.reviseAuthorDocument('s', 'a.md', 'typed during load');
      return disk('v3');
    });
    await expect(followAuthorDocument('s', 'a.md')).resolves.toBe(false);
    expect(workspace.authorDocument('s', 'a.md')?.sourceSha256).toBe('b');
    expect(workspace.authorDocument('s', 'a.md')?.revisions).toHaveLength(1);
  });

  it('throws a typed conflict on 409 and refuses artifacts before any request', async () => {
    const transport = vi.fn(async () => new Response(null, { status: 409 }));
    await expect(saveAuthorFileBytes(transport, '/w', 'a.md', 'x', SHA)).rejects.toBeInstanceOf(AuthorConflictError);
    await expect(saveAuthorFileBytes(transport, '/w', 'artifact:a.md', 'x', SHA)).rejects.toThrow('read-only');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(isReadOnlyAuthorPath('artifact:out/a.md')).toBe(true);
    expect(isReadOnlyAuthorPath('docs/a.md')).toBe(false);
  });

  it('asks before a reload that drops edits or notes, and carries text notes into the disk source', () => {
    workspace.putAuthorDocument('s', { path: 'a.md', kind: 'markdown', content: 'say hello', sourceSha256: 'a' });
    expect(authorReloadNeedsConfirm('s', 'a.md')).toBe(false);
    workspace.reviseAuthorDocument('s', 'a.md', 'say hello now');
    workspace.addAuthorRegion('s', {
      id: 'r1',
      documentPath: 'a.md',
      revision: 1,
      sourceSha256: 'a',
      comment: 'rewrite',
      quote: 'hello',
      anchor: { kind: 'text-range', startOffset: 4, endOffset: 9, startLine: 1, endLine: 1 },
      viewport: { width: 1, height: 1 },
      createdAt: 1,
    });
    expect(authorReloadNeedsConfirm('s', 'a.md')).toBe(true);
    const reloaded = workspace.putAuthorDocument(
      's',
      { path: 'a.md', kind: 'markdown', content: '# T\nsay hello now', sourceSha256: 'b' },
      { discardEdits: true },
    );
    expect(reloaded.revisions).toEqual([]);
    expect(workspace.authorDocumentAnnotations('s', 'a.md').annotations[0]).toMatchObject({
      quote: 'hello',
      anchor: { startOffset: 8, endOffset: 13, startLine: 2 },
    });
  });

  it('guards page unload only while a document has unsaved edits', () => {
    const event = { preventDefault: vi.fn(), returnValue: undefined } as unknown as BeforeUnloadEvent;
    workspace.putAuthorDocument('s', { path: 'a.md', kind: 'markdown', content: 'x', sourceSha256: 'a' });
    guardAuthorUnsavedEdits(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    workspace.reviseAuthorDocument('s', 'a.md', 'y');
    guardAuthorUnsavedEdits(event);
    expect(event.preventDefault).toHaveBeenCalled();
  });
});
