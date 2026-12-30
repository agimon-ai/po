import {
  MAX_SESSION_FILE_BYTES,
  SESSION_FILE_CONTENT_TYPES,
  SESSION_FILE_DEFAULT_CONTENT_TYPE,
} from '@agimon-ai/po-contract/sessionFiles';
import type { Path } from 'effect';

import type { AccessibleReadPlan } from './type';

export const INVALID_PATH = 'Invalid session file path.';
export const NOT_FOUND = 'Session file not found.';
export const OUTSIDE_ROOTS = 'Session file is outside the folders this session may open.';
const TOO_LARGE = 'Session file is too large.';

export function refusal(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/** Whether `filePath` is `root` or below it, in the path flavour that resolved both. */
export function isInside(root: string, filePath: string, flavour: Pick<Path.Path, 'relative' | 'isAbsolute' | 'sep'>) {
  const contained = flavour.relative(root, filePath);
  return contained !== '..' && !contained.startsWith(`..${flavour.sep}`) && !flavour.isAbsolute(contained);
}

/**
 * Everything a read decides from an open file's size and version, shared by the Node and edge readers so a
 * client sees the same limit, headers, ranges and refusals on every host. The caller reads `length` bytes at
 * `start`, then answers with `served`.
 */
export function planAccessibleRead(input: {
  readonly path: Pick<Path.Path, 'extname'>;
  readonly filePath: string;
  readonly size: number;
  readonly version: string;
  readonly range?: string;
  readonly expectedVersion?: string;
}): AccessibleReadPlan {
  const { path, size, version, range, expectedVersion } = input;
  if (size > MAX_SESSION_FILE_BYTES) return { refusal: refusal(413, TOO_LARGE) };
  const headers = new Headers({
    'content-type':
      SESSION_FILE_CONTENT_TYPES[path.extname(input.filePath).toLowerCase()] ?? SESSION_FILE_DEFAULT_CONTENT_TYPE,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    etag: version,
  });
  if (expectedVersion !== undefined && expectedVersion !== version)
    return { refusal: new Response(null, { status: 412, headers }) };
  let start = 0;
  let end = size - 1;
  if (range !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
    if (
      !match ||
      (!match[1] && !match[2]) ||
      [match[1], match[2]].some((value) => value !== '' && !Number.isSafeInteger(Number(value))) ||
      size === 0
    ) {
      headers.set('content-range', `bytes */${size}`);
      return { refusal: new Response(null, { status: 416, headers }) };
    }
    if (!match[1]) start = Math.max(0, size - Number(match[2]));
    else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), end);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end) {
      headers.set('content-range', `bytes */${size}`);
      return { refusal: new Response(null, { status: 416, headers }) };
    }
    headers.set('content-range', `bytes ${start}-${end}/${size}`);
  }
  return { start, length: Math.max(0, end - start + 1), status: range === undefined ? 200 : 206, headers };
}

/** The response for bytes read under a plan that was not refused. */
export function served(plan: Exclude<AccessibleReadPlan, { refusal: Response }>, bytes: Uint8Array): Response {
  plan.headers.set('content-length', String(bytes.length));
  return new Response(bytes as Uint8Array<ArrayBuffer>, { status: plan.status, headers: plan.headers });
}
