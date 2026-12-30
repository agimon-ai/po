/** Where one annotation the person sent through an Author capture stands. */
export type AuthorAnnotationStatus = 'open' | 'addressed' | 'unclear' | 'impossible';
export type AuthorAnnotationResolutionStatus = Exclude<AuthorAnnotationStatus, 'open'>;

export const AUTHOR_LEDGER_NOTE_MAX_LENGTH = 2000;
export const AUTHOR_LEDGER_EVIDENCE_MAX_LENGTH = 4096;
const RESOLUTION_STATUSES: readonly AuthorAnnotationResolutionStatus[] = ['addressed', 'unclear', 'impossible'];

export interface AuthorLedgerAnnotation {
  regionId: string;
  ordinal: number;
  comment: string;
  status: AuthorAnnotationStatus;
  note?: string;
  evidenceRef?: string;
  resolvedAt?: number;
}

export interface AuthorLedgerCapture {
  /** Server-side digest of the document path and region ids; the browser's own capture id never reaches the model. */
  captureId: string;
  path: string;
  alias?: string;
  receivedAt: number;
  annotations: AuthorLedgerAnnotation[];
}

export interface AuthorAnnotationResolution {
  regionId: string;
  status: AuthorAnnotationResolutionStatus;
  note: string;
  evidenceRef?: string;
}

export interface ResolveAnnotationsInput {
  captureId: string;
  resolutions: AuthorAnnotationResolution[];
}

/** One capture as it arrived in a person's message, before the ledger assigns status. */
export interface ParsedAuthorCapture {
  path: string;
  alias?: string;
  annotations: { regionId: string; ordinal: number; comment: string }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
}

export function parseResolveAnnotationsInput(value: unknown): ResolveAnnotationsInput {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'captureId' && key !== 'resolutions'))
    throw new Error('resolveAnnotations accepts only captureId and resolutions.');
  if (!boundedString(value.captureId, 128)) throw new Error('A captureId from pendingAnnotations() is required.');
  if (!Array.isArray(value.resolutions) || value.resolutions.length === 0 || value.resolutions.length > 64)
    throw new Error('resolutions must list 1 to 64 annotations.');
  const seen = new Set<string>();
  const resolutions = value.resolutions.map((entry: unknown): AuthorAnnotationResolution => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some((key) => !['regionId', 'status', 'note', 'evidenceRef'].includes(key))
    )
      throw new Error('Each resolution accepts only regionId, status, note and evidenceRef.');
    if (!boundedString(entry.regionId, 256)) throw new Error('Each resolution needs a regionId.');
    if (seen.has(entry.regionId)) throw new Error(`Region ${entry.regionId} is listed twice.`);
    seen.add(entry.regionId);
    if (!RESOLUTION_STATUSES.includes(entry.status as AuthorAnnotationResolutionStatus))
      throw new Error("status must be 'addressed', 'unclear' or 'impossible'.");
    if (!boundedString(entry.note, AUTHOR_LEDGER_NOTE_MAX_LENGTH))
      throw new Error(`Each resolution needs a note of at most ${AUTHOR_LEDGER_NOTE_MAX_LENGTH} characters.`);
    if (entry.evidenceRef !== undefined && !boundedString(entry.evidenceRef, AUTHOR_LEDGER_EVIDENCE_MAX_LENGTH))
      throw new Error('evidenceRef must be a short non-empty string.');
    return {
      regionId: entry.regionId,
      status: entry.status as AuthorAnnotationResolutionStatus,
      note: entry.note.trim(),
      ...(entry.evidenceRef === undefined ? {} : { evidenceRef: entry.evidenceRef }),
    };
  });
  return { captureId: value.captureId, resolutions };
}

const DOCUMENT_LINE = /^Author document: (.+?)(?: \(canvas ([a-z][a-z0-9_-]{0,63})\))?$/gmu;
const ANNOTATION = /^\((\d+)\) ([\s\S]*?)\nregionId: ("(?:[^"\\\n]|\\.)*")/gmu;

/**
 * Reads the Author capture blocks the composer puts in a person's message: an `Author document:` line, then
 * `(n) comment [location]` entries each followed by a `regionId:` line. Text without regions yields nothing.
 */
export function parseAuthorCaptureText(text: string): ParsedAuthorCapture[] {
  const heads = [...text.matchAll(DOCUMENT_LINE)];
  const captures: ParsedAuthorCapture[] = [];
  heads.forEach((head, index) => {
    const start = (head.index ?? 0) + head[0].length;
    const end = heads[index + 1]?.index ?? text.length;
    const body = text.slice(start, end);
    const annotations: ParsedAuthorCapture['annotations'] = [];
    for (const match of body.matchAll(ANNOTATION)) {
      let regionId: unknown;
      try {
        regionId = JSON.parse(match[3]!);
      } catch {
        continue;
      }
      if (typeof regionId !== 'string' || regionId === '') continue;
      const raw = match[2]!;
      const location = raw.lastIndexOf(' [');
      annotations.push({
        regionId,
        ordinal: Number(match[1]),
        comment: (location > 0 && raw.endsWith(']') ? raw.slice(0, location) : raw).trim(),
      });
    }
    if (annotations.length)
      captures.push({ path: head[1]!, ...(head[2] === undefined ? {} : { alias: head[2] }), annotations });
  });
  return captures;
}
