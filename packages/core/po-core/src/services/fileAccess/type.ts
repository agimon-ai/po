import type { PoLocalFileReader } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

import type { FileSystem } from '../../exports/platform';

export interface ReadAccessibleFileInput {
  readonly hostPath: Pick<Path.Path, 'relative' | 'isAbsolute' | 'sep' | 'resolve' | 'extname'>;
  /** The open folders. A file is served only when it resolves to somewhere under one of them. */
  readonly roots: readonly string[];
  /** Resolves a relative `path`. */
  readonly cwd: string;
  readonly path: string | null;
  /** The request's `Range` header. */
  readonly range?: string;
  /** The request's `If-Match` header: the version the reader pinned. */
  readonly expectedVersion?: string;
  /**
   * The session's file system. A host with no local disk (the edge) reads only through it and refuses to
   * run without one. The Node form reads local disk and does not use it.
   */
  readonly filesystem?: FileSystem;
  /** The host's local disk. The Node form reads only through it and refuses to run without one. */
  readonly localFiles?: PoLocalFileReader;
  /** Ends a read in flight with the signal's reason. Only the edge form awaits calls that can be cancelled. */
  readonly signal?: AbortSignal;
}

/** What a read serves once the file is open: its slice, status and headers, or the response that refuses it. */
export type AccessibleReadPlan =
  | { readonly refusal: Response }
  | {
      readonly refusal?: undefined;
      readonly start: number;
      readonly length: number;
      readonly status: 200 | 206;
      readonly headers: Headers;
    };
