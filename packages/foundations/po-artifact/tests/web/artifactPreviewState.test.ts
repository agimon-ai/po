import { describe, expect, it } from 'vitest';

import { ArtifactReadError } from '../../src/dataTypes/artifactPreviewErrors';
import {
  artifactPreviewState,
  artifactReadError,
  artifactRequestPath,
  artifactStateCopy,
  artifactListCopy,
  folderItems,
  moveFailureCopy,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactPreviewState';

const t = (_key: string, fallback: string, values: Record<string, string> = {}) =>
  fallback.replace(/\{(\w+)\}/gu, (_match, name: string) => values[name] ?? '');
const item = (path: string) => ({ path, name: path.split('/').at(-1)!, size: 1, modifiedAt: 1 });

describe('artifact preview state', () => {
  it('reads the status and code the route answered, never the words', () => {
    const folder = artifactReadError({ status: 404, error: 'This is a folder.', data: { code: 'folder' } }, 'x');
    expect(artifactPreviewState(folder)).toBe('folder');
    expect(artifactPreviewState(new ArtifactReadError({ message: 'This is a folder.', status: 404 }))).toBe('missing');
    expect(artifactPreviewState(new ArtifactReadError({ message: '', status: 403 }))).toBe('denied');
    for (const status of [0, 502, 503])
      expect(artifactPreviewState(new ArtifactReadError({ message: '', status: status }))).toBe('offline');
    expect(artifactPreviewState(new ArtifactReadError({ message: '', status: 500 }))).toBe('failed');
    expect(artifactPreviewState(new Error('The artifact no longer exists.'))).toBe('failed');
    expect(artifactReadError({ status: 0, error: '', data: undefined }, 'Could not read.').message).toBe(
      'Could not read.',
    );
  });

  it('asks the server for a folder link without its trailing slash and counts only files inside it', () => {
    expect(artifactRequestPath('canvas/approved/')).toBe('canvas/approved');
    expect(artifactRequestPath('brief.md')).toBe('brief.md');
    const items = [item('canvas/approved/a.png'), item('canvas/approved/sub/b.md'), item('canvas/approved-old/c.png')];
    expect(folderItems(items, 'canvas/approved/').map((entry) => entry.path)).toEqual([
      'canvas/approved/a.png',
      'canvas/approved/sub/b.md',
    ]);
  });

  it('says folder and missing calmly, and never claims a file was deleted', () => {
    expect(artifactStateCopy('folder', 'canvas/approved/', 2, t)).toEqual({
      title: 'This is a folder',
      description: 'approved holds 2 files.',
    });
    expect(artifactStateCopy('folder', 'canvas/approved/', 1, t).description).toBe('approved holds 1 file.');
    expect(artifactStateCopy('folder', 'tmp/out', undefined, t).description).toBe('Open a file inside out to see it.');
    for (const state of ['folder', 'missing', 'denied', 'offline', 'failed'] as const) {
      const copy = artifactStateCopy(state, 'brief.md', 0, t);
      expect(`${copy.title} ${copy.description}`).not.toMatch(/no longer exists|deleted/iu);
    }
  });

  it('words a failed list and a refused move from the status alone', () => {
    expect(artifactListCopy('offline', t)).toBe("This session's computer is offline");
    expect(artifactListCopy('denied', t)).toBe("You can't see these files here");
    expect(artifactListCopy('failed', t)).toBe("Couldn't load files. Your files are safe.");
    const clash = moveFailureCopy(
      new ArtifactReadError({ message: '/Users/x/a.md exists', status: 409 }),
      'a.md',
      'Personal',
      t,
    );
    expect(clash).toBe('A file named a.md is already in Personal. Nothing was moved.');
    expect(clash).not.toMatch(/rename|\/Users/iu);
    expect(moveFailureCopy(new ArtifactReadError({ message: '', status: 0 }), 'a.md', 'Personal', t)).toBe(
      "This session's computer is offline",
    );
    expect(moveFailureCopy(new ArtifactReadError({ message: '', status: 403 }), 'a.md', 'Personal', t)).toBe(
      "Po couldn't move this file. Try again.",
    );
    expect(moveFailureCopy(new Error('/Users/x/secret'), 'a.md', 'Personal', t)).toBe(
      "Po couldn't move this file. Try again.",
    );
  });
});
