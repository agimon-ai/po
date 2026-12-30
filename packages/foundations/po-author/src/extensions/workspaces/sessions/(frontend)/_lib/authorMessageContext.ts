import type { AuthorCaptureView } from '../../../../../types/authorApi';

/** One sent annotation as the context body states it. */
export interface AuthorMessageContextAnnotation {
  regionId: string;
  ordinal: number;
  comment: string;
}

/** One Author capture read back from a sent context body, with its live ledger entry when one matches. */
export interface AuthorMessageContextItem {
  path: string;
  alias?: string;
  annotations: AuthorMessageContextAnnotation[];
  /** The ledger capture with the same document path and exactly the same region ids. */
  capture?: AuthorCaptureView;
}

// Mirrors the server ledger parser (schemas/captureLedger.ts), which browser code may not import.
const DOCUMENT_LINE = /^Author document: (.+?)(?: \(canvas ([a-z][a-z0-9_-]{0,63})\))?$/gmu;
const ANNOTATION = /^\((\d+)\) ([\s\S]*?)\nregionId: ("(?:[^"\\\n]|\\.)*")/gmu;

/** Captures in a context body: each `Author document:` line with the `regionId:` lines that follow it. */
export function parseAuthorMessageContext(body: string): Omit<AuthorMessageContextItem, 'capture'>[] {
  const heads = [...body.matchAll(DOCUMENT_LINE)];
  const items: Omit<AuthorMessageContextItem, 'capture'>[] = [];
  heads.forEach((head, index) => {
    const start = (head.index ?? 0) + head[0].length;
    const end = heads[index + 1]?.index ?? body.length;
    const annotations: AuthorMessageContextAnnotation[] = [];
    for (const match of body.slice(start, end).matchAll(ANNOTATION)) {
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
      items.push({ path: head[1]!, ...(head[2] === undefined ? {} : { alias: head[2] }), annotations });
  });
  return items;
}

export function claimsAuthorMessageContext(body: string): boolean {
  return body.includes('Author document: ') && parseAuthorMessageContext(body).length > 0;
}

/**
 * Delivery request ids are random per send, so a capture is matched by its document path and its exact set of
 * region ids, the same facts the server digests into its capture id.
 */
export function matchAuthorCapture(
  parsed: Pick<AuthorMessageContextItem, 'path' | 'annotations'>,
  captures: readonly AuthorCaptureView[],
): AuthorCaptureView | undefined {
  const wanted = new Set(parsed.annotations.map((entry) => entry.regionId));
  return captures.find(
    (capture) =>
      capture.path === parsed.path &&
      capture.annotations.length === wanted.size &&
      capture.annotations.every((entry) => wanted.has(entry.regionId)),
  );
}

export function authorMessageContextItems(
  body: string,
  captures: readonly AuthorCaptureView[],
): AuthorMessageContextItem[] {
  return parseAuthorMessageContext(body).map((parsed) => {
    const capture = matchAuthorCapture(parsed, captures);
    return { ...parsed, ...(capture === undefined ? {} : { capture }) };
  });
}

/** The first document a context names, which opening the card shows. */
export function authorMessageContextPath(body: string): string | undefined {
  return parseAuthorMessageContext(body)[0]?.path;
}
