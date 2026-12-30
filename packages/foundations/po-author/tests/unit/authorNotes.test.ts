import { describe, expect, it } from 'vitest';

import {
  authorCanvasPath,
  authorNotePath,
  authorNotesContent,
  nativeAuthorVisibleNotes,
  nativeAuthorTextRange,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNotes';

describe('nativeAuthorTextRange', () => {
  it('uses UTF-16 offsets and canonical one-based source lines, including CRLF and emoji', () => {
    const source = 'a\r\n😀 value\r\nend';
    expect(nativeAuthorTextRange(source, { startOffset: 3, endOffset: 11 })).toEqual({
      kind: 'text-range',
      startOffset: 3,
      endOffset: 11,
      startLine: 2,
      endLine: 2,
    });
    expect(nativeAuthorTextRange(source, { startOffset: 3, endOffset: source.length })).toMatchObject({
      startLine: 2,
      endLine: 3,
    });
    expect(nativeAuthorTextRange(source, { startOffset: 0, endOffset: 0 })).toBeUndefined();
  });
  it('describes a source selection without inventing a document point', () => {
    const content = authorNotesContent('a.md', [
      { x: 0.5, y: 0.5, text: 'Clarify', textRange: { startOffset: 4, endOffset: 9 } },
    ]);
    expect(content).toContain('source offsets 4-9');
    expect(content).not.toContain('x 50%');
  });
});

describe('authorNotePath', () => {
  it('keeps repository-relative and artifact paths', () => {
    expect(authorNotePath('docs/plan.md')).toBe('docs/plan.md');
    expect(authorNotePath('artifact:shots/a.png')).toBe('artifact:shots/a.png');
  });

  it('refuses paths that leave the workspace', () => {
    for (const path of [
      '',
      '/etc/passwd',
      '\\etc\\passwd',
      'C:/x',
      'temporary:note.md',
      'space:a.md',
      'workspace:a.md',
      'http:a.md',
      'artifact:temporary:a.md',
      '../x',
      'a/../../x',
      'artifact:../x',
      'a\\..\\x',
      'a\u0000.txt',
    ])
      expect(authorNotePath(path)).toBeUndefined();
  });
});

describe('authorCanvasPath', () => {
  it.each(['docs/board.canvas.json', 'artifact:board.canvas.json', 'temporary:board.canvas.json'])(
    'accepts %s',
    (path) => expect(authorCanvasPath(path)).toBe(path),
  );

  it.each(['', '../board', 'a/../board', '/board', '\\board', 'C:/board', 'artifact:board', 'space:board', 'a\u0000b'])(
    'rejects a temporary remainder of %j',
    (path) => expect(authorCanvasPath(`temporary:${path}`)).toBeUndefined(),
  );
});

describe('authorNotesContent', () => {
  it('numbers notes, clamps positions and trims text', () => {
    expect(
      authorNotesContent('artifact:a.png', [
        { x: 0.256, y: 0.5, text: ' Make this bigger ' },
        { x: -1, y: 2, text: 'x'.repeat(1200) },
      ]).split('\n'),
    ).toEqual([
      'Author document: artifact:a.png',
      expect.stringContaining('Notes from the person'),
      '(1) Make this bigger [x 26%, y 50%]',
      `(2) ${'x'.repeat(1000)} [x 0%, y 100%]`,
    ]);
  });
  it('carries bounded freehand marks and native page/time anchors without non-finite coordinates', () => {
    const content = authorNotesContent('clip.mp4', [
      {
        x: Number.NaN,
        y: Number.POSITIVE_INFINITY,
        text: 'Change here',
        page: 2,
        timeSeconds: 3.5,
        points: [{ x: Number.NaN, y: 0 }, ...Array.from({ length: 200 }, () => ({ x: 0.25, y: 0.75 }))],
      },
    ]);
    expect(content).toContain('[page 2; time 3.5s; x 0%, y 0%]');
    expect(content).not.toMatch(/NaN|Infinity/);
    expect(content.match(/25%,75%/g)).toHaveLength(127);
  });
});

describe('nativeAuthorVisibleNotes', () => {
  it('keeps other-page notes out of one PDF screenshot', () => {
    const notes = [{ page: 1 }, { page: 2 }, {}];
    expect(nativeAuthorVisibleNotes(notes, 'pdf', 2)).toEqual([notes[1]]);
    expect(nativeAuthorVisibleNotes(notes, 'pdf')).toEqual([]);
    expect(nativeAuthorVisibleNotes(notes, 'text')).toEqual(notes);
  });
  it('requires a captured time and does not include adjacent video frames', () => {
    const notes = [{ timeSeconds: 3.5 }, { timeSeconds: 3.500001 }, { timeSeconds: 3.533 }, {}];
    expect(nativeAuthorVisibleNotes(notes, 'video', undefined, 3.5)).toEqual(notes.slice(0, 2));
    expect(nativeAuthorVisibleNotes(notes, 'video')).toEqual([]);
  });
  it('holds back text notes made on an earlier version of the file', () => {
    const notes = [{ sourceSha256: 'now' }, { sourceSha256: 'before' }, {}];
    expect(nativeAuthorVisibleNotes(notes, 'text', undefined, undefined, 'now')).toEqual([notes[0], notes[2]]);
    expect(nativeAuthorVisibleNotes(notes, 'image', undefined, undefined, 'now')).toEqual(notes);
  });
});
