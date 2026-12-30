import { describe, expect, it } from 'vitest';

import { parseNativeAuthorDraft } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeDrafts';

const sourceSha256 = 'a'.repeat(64);
const original = () => ({
  version: 1,
  notes: [
    {
      id: 'n1',
      x: 0.25,
      y: 0.75,
      text: 'Keep this',
      page: 2,
      sourceSha256,
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.7, y: 0.8 },
      ],
    },
  ],
});

describe('native Author restored drafts', () => {
  it('detaches notes, strokes, note form and text edits', () => {
    const input = {
      ...original(),
      draft: { x: 0.5, y: 0.5, text: 'Still typing', timeSeconds: 3.5 },
      edit: { kind: 'text', text: 'Draft text', sourceSha256 },
    };
    const result = parseNativeAuthorDraft(input);
    expect(result).toEqual(input);
    input.notes[0]!.points[0]!.x = 1;
    expect(result.notes[0]!.points![0]!.x).toBe(0.1);
  });
  it('restores only fragment replacement data, never stored read-only authority', () => {
    const input = {
      ...original(),
      edit: { kind: 'structured', sourceSha256, fragments: [{ id: 'cell1', text: 'New text', readOnly: false }] },
    };
    expect(parseNativeAuthorDraft(input).edit).toEqual({
      kind: 'structured',
      sourceSha256,
      fragments: [{ id: 'cell1', text: 'New text' }],
    });
  });
  it('restores and detaches source offsets without trusting stored line numbers', () => {
    const textRange = { startOffset: 4, endOffset: 9, startLine: 99, endLine: 100 };
    const input = {
      version: 1,
      notes: [{ id: 'range', x: 0.5, y: 0.5, text: 'Clarify this', sourceSha256, textRange }],
      draft: { x: 0.5, y: 0.5, text: 'Typing', sourceSha256, textRange },
    };
    const result = parseNativeAuthorDraft(input);
    expect(result.notes[0]?.textRange).toEqual({ startOffset: 4, endOffset: 9 });
    expect(result.draft?.textRange).toEqual({ startOffset: 4, endOffset: 9 });
    textRange.startOffset = 0;
    expect(result.notes[0]?.textRange?.startOffset).toBe(4);
  });
  it('round-trips unexplained batch marks and visual highlights without changing version 1', () => {
    const notes = [
      { id: 'pin', x: 0.5, y: 0.5, text: '' },
      { ...original().notes[0], text: '', highlight: true },
    ];
    expect(parseNativeAuthorDraft({ version: 1, notes }).notes).toEqual(notes);
    expect(() => parseNativeAuthorDraft({ version: 1, notes: [{ ...notes[1], highlight: 'true' }] })).toThrow(
      'highlight',
    );
  });
  it.each([
    null,
    { version: 2, notes: [] },
    { version: 1, notes: [{ ...original().notes[0], x: Number.NaN }] },
    { version: 1, notes: [{ ...original().notes[0], y: 2 }] },
    { version: 1, notes: [{ ...original().notes[0], page: 0 }] },
    { version: 1, notes: [{ ...original().notes[0], timeSeconds: -1 }] },
    { version: 1, notes: [{ ...original().notes[0], sourceSha256: 'bad' }] },
    { version: 1, notes: [original().notes[0], original().notes[0]] },
    { version: 1, notes: [{ ...original().notes[0], points: Array.from({ length: 129 }, () => ({ x: 0, y: 0 })) }] },
    { version: 1, notes: [], edit: { kind: 'image', sourceSha256 } },
    ...[
      { startOffset: -1, endOffset: 3 },
      { startOffset: 1, endOffset: 1 },
      { startOffset: 2, endOffset: 1 },
      { startOffset: 0.5, endOffset: 2 },
      { startOffset: 0, endOffset: 5 * 1024 * 1024 + 1 },
      { startOffset: Number.NaN, endOffset: 2 },
      { startOffset: 0, endOffset: Number.POSITIVE_INFINITY },
    ].map((textRange) => ({ version: 1, notes: [{ ...original().notes[0], textRange }] })),
    {
      version: 1,
      notes: [{ id: 'range', x: 0.5, y: 0.5, text: 'No digest', textRange: { startOffset: 0, endOffset: 2 } }],
    },
  ])('rejects malformed records without silently discarding evidence: %j', (value) => {
    expect(() => parseNativeAuthorDraft(value)).toThrow();
  });
});
