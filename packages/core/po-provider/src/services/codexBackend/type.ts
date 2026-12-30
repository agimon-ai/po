import type { Effect } from 'effect';

import type {
  CodexBackendInvalidPathError,
  CodexBackendNetworkError,
  CodexBackendNotReadyError,
} from '../../dataTypes/codexBackendErrors';
import type { PoFeatureAuthError } from '../../dataTypes/PoFeatureAuthError';
import type { ChatgptAuthSource } from '../chatgptAuth';

export interface CodexBackendDependencies extends ChatgptAuthSource {
  readonly fetch?: typeof globalThis.fetch;
}

export interface CodexBackendRequest {
  /** Relative path under `https://chatgpt.com/backend-api/codex/`, e.g. `images/generations` or `alpha/search`. */
  readonly path: string;
  readonly method?: 'POST';
  /** Caller-supplied headers; `authorization`, `chatgpt-account-id`, `cookie`, and `host` are stripped. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Internal only. Obtain a fresh synchronous dispatch check for each attempt. */
  readonly poBeforeSend?: () => Promise<() => void>;
  /** Maximum response bytes to buffer for OK JSON responses; defaults to 4 MiB. */
  readonly maxResponseBytes?: number;
  /** Maximum response bytes to buffer for non-OK JSON responses; defaults to 64 KiB. */
  readonly maxErrorBytes?: number;
  /** Sign-in message used when credentials are missing or the backend returns HTTP 401. */
  readonly loginMessage?: string;
}

export interface CodexBackendResponse {
  readonly status: number;
  readonly ok: boolean;
  /** Lower-cased response headers. */
  readonly headers: Readonly<Record<string, string>>;
  /** Bounded parsed JSON body, or undefined when the body was absent, malformed, or oversized. */
  readonly json?: unknown;
  /** Printable, bounded error reason from a non-OK JSON body, with credentials redacted. */
  readonly errorReason?: string;
}

export type CodexBackendError =
  | PoFeatureAuthError
  | CodexBackendNetworkError
  | CodexBackendNotReadyError
  | CodexBackendInvalidPathError;

export interface CodexBackendService {
  readonly available: Effect.Effect<boolean>;
  readonly request: (request: CodexBackendRequest) => Effect.Effect<CodexBackendResponse, CodexBackendError>;
}
