import type { DocumentFragment } from '../../../../../types/structuredDocuments';
import { createAuthorCapturePacket, type AuthorCaptureDocument } from './authorCapturePacket';
import { parseNativeAuthorDraft } from './authorNativeDrafts';
import { nativeAuthorTextRange, type AuthorNoteInput } from './authorNotes';
import { authorStrokeBounds } from './authorRegions';
import type { AuthorNativeAnchor, AuthorRegionDraft, AuthorViewportSnapshot } from './authorViewportTypes';

/** Snapshot layout-unit geometry before asynchronous raster capture and reject any intervening transform change. */
export async function captureNativeAuthorViewport<T>(
  capture: () => Promise<T>,
  getViewport: () => AuthorViewportSnapshot | undefined,
): Promise<{ capture: T; viewport: AuthorViewportSnapshot }> {
  const viewport = getViewport();
  if (!viewport || ![viewport.width, viewport.height].every((value) => Number.isFinite(value) && value > 0))
    throw new Error('The document geometry is not ready to capture.');
  const snapshot = { ...viewport };
  const result = await capture();
  // Callers retain the same immutable object only while geometry is unchanged.
  // Identity also rejects a gesture that moves away and then back during capture.
  if (getViewport() !== viewport) throw new Error('The document moved during capture. Keep it still and try again.');
  return { capture: result, viewport: snapshot };
}

/** A native mark is feedback on what was displayed, never source-edit authority. */
export function nativeAuthorCapture(
  captureId: string,
  capturedAt: number,
  document: AuthorCaptureDocument & {
    naturalWidth?: number;
    naturalHeight?: number;
    fragments?: readonly DocumentFragment[];
    sourceText?: string;
  },
  notes: readonly (AuthorNoteInput & { id: string })[],
  viewport: AuthorViewportSnapshot,
  alias?: string,
) {
  const regions: AuthorRegionDraft[] = notes.map((note) => {
    if (![note.x, note.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1))
      throw new Error('A note has invalid native coordinates.');
    if (note.sourceSha256 !== undefined && note.sourceSha256 !== document.sourceSha256)
      throw new Error(
        'These notes refer to an earlier file version. Keep them and reopen the original before sending.',
      );
    const voiceGrid =
      note.voiceGrid === undefined
        ? undefined
        : parseNativeAuthorDraft({ version: 1, notes: [note] }).notes[0]!.voiceGrid;
    const point = { x: note.x, y: note.y };
    const rect = note.points === undefined ? undefined : authorStrokeBounds(note.points);
    if (rect === null) throw new Error('A note has invalid freehand geometry.');
    let anchor: AuthorNativeAnchor;
    let comment = note.text;
    let quote: string | undefined;
    if (note.textRange !== undefined) {
      if (
        document.kind !== 'text' ||
        document.sourceText === undefined ||
        note.sourceSha256 === undefined ||
        !/^[a-f0-9]{64}$/u.test(note.sourceSha256)
      )
        throw new Error('A source selection requires loaded text and its source digest.');
      const range = nativeAuthorTextRange(document.sourceText, note.textRange);
      if (range === undefined) throw new Error('A source selection is outside the loaded text.');
      anchor = range;
      quote = document.sourceText.slice(range.startOffset, range.endOffset);
    } else if (document.kind === 'pdf') {
      if (!Number.isSafeInteger(note.page) || note.page! < 1) throw new Error('A PDF note has no page.');
      comment = `[Native PDF page viewport coordinates, not intrinsic PDF coordinates] ${comment}`;
      anchor = rect
        ? { kind: 'pdf-page-rect', page: note.page!, rect }
        : { kind: 'pdf-page-point', page: note.page!, point };
    } else if (document.kind === 'video') {
      if (!Number.isFinite(note.timeSeconds) || note.timeSeconds! < 0)
        throw new Error('A video note has no frame time.');
      anchor = rect
        ? { kind: 'video-time-rect', timeSeconds: note.timeSeconds!, rect }
        : { kind: 'video-time-point', timeSeconds: note.timeSeconds!, point };
    } else if (document.kind === 'html') {
      comment = `[Native semantic HTML viewport, not browser layout] ${comment}`;
      anchor = rect ? { kind: 'html-rect', rect } : { kind: 'html-point', point };
    } else if (note.fragmentId !== undefined && !rect) {
      const fragment = document.fragments?.find((entry) => entry.id === note.fragmentId);
      if (!fragment) throw new Error('This note refers to a fragment that is no longer displayed.');
      if (document.kind === 'pptx') {
        const slide = /slide(\d+)\.xml$/u.exec(fragment.location)?.[1];
        if (slide === undefined) throw new Error('This slide note has no source slide.');
        anchor = { kind: 'slide-element', fragmentId: fragment.id, location: fragment.location, slide: Number(slide) };
      } else anchor = { kind: 'cell', fragmentId: fragment.id, location: fragment.location };
    } else {
      const naturalWidth = document.naturalWidth ?? viewport.width;
      const naturalHeight = document.naturalHeight ?? viewport.height;
      if (document.kind !== 'image') comment = `[Native viewport feedback, not a source selection] ${comment}`;
      anchor = rect
        ? { kind: 'image-rect', rect, naturalWidth, naturalHeight }
        : { kind: 'image-point', point, naturalWidth, naturalHeight };
    }
    return {
      id: note.id,
      documentPath: document.path,
      revision: document.version,
      version: 1,
      sourceSha256: document.sourceSha256,
      mode: rect || note.textRange ? 'region' : 'point',
      comment,
      quote,
      anchor,
      stroke: note.points,
      voiceGrid,
      viewport: { ...viewport, page: note.page, timeSeconds: note.timeSeconds },
      createdAt: capturedAt,
    };
  });
  return { packet: createAuthorCapturePacket(captureId, capturedAt, document, regions, alias), regions };
}
