import { AUTHOR_ARTIFACT_PREFIX } from '../../../../../constants/author';
import { authorSourceLine } from './authorMarkdownText';
import type { AuthorVoiceGridEvidence, AuthorTextRangeAnchor } from './authorViewportTypes';

/** One note pinned on the phone, at a fraction of the shown document from its top-left corner. */
export interface AuthorNoteInput {
  x: number;
  y: number;
  text: string;
  points?: readonly { x: number; y: number }[];
  /** Visual treatment only; the stroke remains feedback, never source-edit authority. */
  highlight?: boolean;
  page?: number;
  timeSeconds?: number;
  fragmentId?: string;
  sourceSha256?: string;
  voiceGrid?: AuthorVoiceGridEvidence;
  /** UTF-16 source offsets, never inferred from a point on the rendered document. */
  textRange?: { startOffset: number; endOffset: number };
}

const NOTE_MAX_CHARS = 1000;

/** Validate against canonical loaded source, using the same one-based line convention as web Author. */
export function nativeAuthorTextRange(
  source: string,
  range: NonNullable<AuthorNoteInput['textRange']>,
): AuthorTextRangeAnchor | undefined {
  const { startOffset, endOffset } = range;
  if (
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    endOffset > source.length
  )
    return undefined;
  return {
    kind: 'text-range',
    startOffset,
    endOffset,
    startLine: authorSourceLine(source, startOffset),
    endLine: authorSourceLine(source, endOffset),
  };
}

/**
 * One screenshot evidences only the displayed page or captured frame. Sub-millisecond clock noise is not another frame.
 * A text note made on an earlier version of the file no longer points at the shown text, so it is held back.
 */
export function nativeAuthorVisibleNotes<T extends Pick<AuthorNoteInput, 'page' | 'timeSeconds' | 'sourceSha256'>>(
  notes: readonly T[],
  kind: string,
  page?: number,
  timeSeconds?: number,
  sourceSha256?: string,
): T[] {
  return notes.filter((note) =>
    kind === 'pdf'
      ? note.page === page && page !== undefined
      : kind === 'video'
        ? timeSeconds !== undefined &&
          note.timeSeconds !== undefined &&
          Math.abs(note.timeSeconds - timeSeconds) < 0.001
        : kind !== 'text' ||
          sourceSha256 === undefined ||
          note.sourceSha256 === undefined ||
          note.sourceSha256 === sourceSha256,
  );
}

const percent = (value: number) => `${Math.round(Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)) * 100)}%`;

const TEMPORARY_PREFIX = 'temporary:';

function isAuthorRelativePath(path: string): boolean {
  const local = path.replaceAll('\\', '/');
  const start = local.trimStart();
  return (
    start !== '' &&
    !start.startsWith('/') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(start) &&
    // oxlint-disable-next-line no-control-regex -- Reject control characters in source paths.
    !/[\u0000-\u001f\u007f]/u.test(local) &&
    !local.split('/').includes('..')
  );
}

/** A repository-relative or `artifact:` path, or undefined when it could escape the session's folders. */
export function authorNotePath(path: string): string | undefined {
  const local = path.startsWith(AUTHOR_ARTIFACT_PREFIX) ? path.slice(AUTHOR_ARTIFACT_PREFIX.length) : path;
  return isAuthorRelativePath(local) ? path : undefined;
}

/** Plugin canvases can also use the session's temporary file root. */
export function authorCanvasPath(path: string): string | undefined {
  if (!path.startsWith(TEMPORARY_PREFIX)) return authorNotePath(path);
  return isAuthorRelativePath(path.slice(TEMPORARY_PREFIX.length)) ? path : undefined;
}

/** The model-facing text for the notes a person placed on one document. */
export function authorNotesContent(path: string, notes: readonly AuthorNoteInput[]): string {
  const heading = `Author document: ${path}`;
  if (notes.length === 0) return heading;
  return [
    heading,
    'Notes from the person: source selections use UTF-16 source offsets; point notes use fractions of the document shown on the phone.',
    ...notes.map((note, index) => {
      const anchors = [
        ...(note.page !== undefined ? [`page ${String(note.page)}`] : []),
        ...(note.timeSeconds !== undefined ? [`time ${String(note.timeSeconds)}s`] : []),
        ...(note.textRange === undefined
          ? [`x ${percent(note.x)}, y ${percent(note.y)}`]
          : [`source offsets ${String(note.textRange.startOffset)}-${String(note.textRange.endOffset)}`]),
      ];
      const stroke = note.points?.slice(0, 128).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
      return `(${String(index + 1)}) ${note.text.trim().slice(0, NOTE_MAX_CHARS)} [${anchors.join('; ')}]${stroke?.length ? ` stroke: ${stroke.map((point) => `${percent(point.x)},${percent(point.y)}`).join(' -> ')}` : ''}`;
    }),
  ].join('\n');
}
