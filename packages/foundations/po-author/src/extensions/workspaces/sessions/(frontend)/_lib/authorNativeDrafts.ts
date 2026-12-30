import type { AuthorNoteInput } from './authorNotes';

export type NativeSavedNote = AuthorNoteInput & { id: string };
export type NativeSavedEdit =
  | { kind: 'text'; sourceSha256: string; text: string }
  | { kind: 'structured'; sourceSha256: string; fragments: { id: string; text: string }[] };
export interface NativeAuthorDraft {
  version: 1;
  notes: NativeSavedNote[];
  draft?: AuthorNoteInput;
  edit?: NativeSavedEdit;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid stored Author draft.');
  return value as Record<string, unknown>;
}
function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid stored Author draft text.');
  return value;
}
function fraction(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
    throw new Error('Invalid stored Author mark.');
  return value;
}
function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))
    throw new Error('Invalid stored Author source digest.');
  return value;
}
function note(value: unknown): AuthorNoteInput {
  const record = object(value);
  const result: AuthorNoteInput = { x: fraction(record.x), y: fraction(record.y), text: text(record.text, 2048) };
  if (record.points !== undefined) {
    if (!Array.isArray(record.points) || record.points.length < 2 || record.points.length > 128)
      throw new Error('Invalid stored Author stroke.');
    result.points = record.points.map((value: unknown) => {
      const point = object(value);
      return { x: fraction(point.x), y: fraction(point.y) };
    });
  }
  if (record.highlight !== undefined) {
    if (typeof record.highlight !== 'boolean') throw new Error('Invalid stored Author highlight.');
    result.highlight = record.highlight;
  }
  if (record.page !== undefined) {
    if (typeof record.page !== 'number' || !Number.isSafeInteger(record.page) || record.page < 1)
      throw new Error('Invalid stored Author page.');
    result.page = record.page;
  }
  if (record.timeSeconds !== undefined) {
    if (typeof record.timeSeconds !== 'number' || !Number.isFinite(record.timeSeconds) || record.timeSeconds < 0)
      throw new Error('Invalid stored Author frame.');
    result.timeSeconds = record.timeSeconds;
  }
  if (record.fragmentId !== undefined) result.fragmentId = text(record.fragmentId, 4096);
  if (record.sourceSha256 !== undefined) result.sourceSha256 = digest(record.sourceSha256);
  if (record.voiceGrid !== undefined) {
    const evidence = object(record.voiceGrid);
    if (
      Object.keys(evidence).some((key) => !['cell', 'geometryToken', 'snapshotId'].includes(key)) ||
      typeof evidence.cell !== 'string' ||
      !/^[A-H][1-8]$/u.test(evidence.cell) ||
      result.sourceSha256 === undefined
    )
      throw new Error('Invalid stored Author grid evidence.');
    const geometryToken = text(evidence.geometryToken, 256);
    const snapshotId = text(evidence.snapshotId, 256);
    if (!geometryToken.trim() || !snapshotId.trim()) throw new Error('Invalid stored Author grid identity.');
    result.voiceGrid = { cell: evidence.cell, geometryToken, snapshotId };
  }
  if (record.textRange !== undefined) {
    const range = object(record.textRange);
    const { startOffset, endOffset } = range;
    if (
      typeof startOffset !== 'number' ||
      typeof endOffset !== 'number' ||
      !Number.isSafeInteger(startOffset) ||
      !Number.isSafeInteger(endOffset) ||
      startOffset < 0 ||
      endOffset <= startOffset ||
      endOffset > 5 * 1024 * 1024 ||
      result.sourceSha256 === undefined
    )
      throw new Error('Invalid stored Author source selection.');
    result.textRange = { startOffset, endOffset };
  }
  return result;
}

/** Validate and detach restored local data before it can become marks or a file edit. */
export function parseNativeAuthorDraft(value: unknown): NativeAuthorDraft {
  const record = object(value);
  if (record.version !== 1 || !Array.isArray(record.notes) || record.notes.length > 100)
    throw new Error('Unsupported stored Author draft.');
  const ids = new Set<string>();
  const notes = record.notes.map((value: unknown) => {
    const id = text(object(value).id, 512);
    if (!id || ids.has(id)) throw new Error('Duplicate or empty stored Author note.');
    ids.add(id);
    return { id, ...note(value) };
  });
  const result: NativeAuthorDraft = { version: 1, notes };
  if (record.draft !== undefined) result.draft = note(record.draft);
  if (record.edit !== undefined) {
    const edit = object(record.edit);
    const sourceSha256 = digest(edit.sourceSha256);
    if (edit.kind === 'text') result.edit = { kind: 'text', sourceSha256, text: text(edit.text, 65536) };
    else if (edit.kind === 'structured' && Array.isArray(edit.fragments) && edit.fragments.length <= 100_000) {
      const seen = new Set<string>();
      result.edit = {
        kind: 'structured',
        sourceSha256,
        fragments: edit.fragments.map((value: unknown) => {
          const fragment = object(value);
          const id = text(fragment.id, 4096);
          if (!id || seen.has(id)) throw new Error('Duplicate or empty stored Author fragment.');
          seen.add(id);
          return { id, text: text(fragment.text, 65536) };
        }),
      };
    } else throw new Error('Unsupported stored Author edit.');
  }
  return result;
}
