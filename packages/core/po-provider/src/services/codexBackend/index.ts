import { Effect } from 'effect';

import { CodexBackendInvalidPathError, CodexBackendNetworkError } from '../../dataTypes/codexBackendErrors';
import { PoFeatureAuthError } from '../../dataTypes/PoFeatureAuthError';
import { CODEX_PROVIDER_ID, isPoFeatureAuthError } from '../../schemas/featureAuth';
import { CHATGPT_SIGN_IN_HINT, chatgptCredentials, readBoundedJson } from '../chatgptAuth';
import {
  type CodexBackendDependencies,
  type CodexBackendRequest,
  type CodexBackendResponse,
  type CodexBackendService,
} from './type';

const CODEX_BACKEND_BASE_URL = 'https://chatgpt.com/backend-api/codex/';
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ERROR_BYTES = 64 * 1024;
const DEFAULT_LOGIN_MESSAGE = `This feature needs a ChatGPT sign-in. ${CHATGPT_SIGN_IN_HINT}`;
const FORBIDDEN_HEADERS: readonly string[] = Object.freeze(['authorization', 'chatgpt-account-id', 'cookie', 'host']);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveCodexUrl(relativePath: string): string | undefined {
  if (!relativePath || relativePath.startsWith('/') || /[\\?#]/.test(relativePath) || relativePath.includes('://')) {
    return undefined;
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  const resolved = new URL(relativePath, CODEX_BACKEND_BASE_URL).href;
  return resolved.startsWith(CODEX_BACKEND_BASE_URL) ? resolved : undefined;
}

function sanitizeHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!headers) return safe;
  for (const [key, value] of Object.entries(headers)) {
    if (!FORBIDDEN_HEADERS.includes(key.toLowerCase())) safe[key] = value;
  }
  return safe;
}

function readHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** The backend's own reason for a rejected request, bounded and printable, never the credential. */
function redactErrorReason(body: unknown, token: string): string | undefined {
  const error = record(body) && record(body.error) ? body.error : undefined;
  const reason = error?.message ?? (record(body) ? body.detail : undefined);
  if (typeof reason !== 'string') return undefined;
  const text = reason
    .replaceAll(token, '[redacted]')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim()
    .slice(0, 300);
  return text || undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  const code = record(error) && record(error.cause) ? error.cause.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
}

/**
 * Host-only Effect transport locked to `https://chatgpt.com/backend-api/codex/`.
 * Injects OAuth `Authorization` and `chatgpt-account-id` host-side so credentials never cross package boundaries.
 */
export function createCodexBackendService(dependencies: CodexBackendDependencies): CodexBackendService {
  const providerId = dependencies.providerId ?? CODEX_PROVIDER_ID;

  return {
    available: Effect.sync(() => dependencies.available()),
    request: (request: CodexBackendRequest) =>
      Effect.gen(function* () {
        const url = resolveCodexUrl(request.path);
        if (!url) return yield* new CodexBackendInvalidPathError({ path: request.path });

        const loginMessage = request.loginMessage ?? DEFAULT_LOGIN_MESSAGE;
        const { token, accountId } = yield* Effect.tryPromise({
          try: (signal) => chatgptCredentials(dependencies, loginMessage, signal),
          catch: (cause) =>
            isPoFeatureAuthError(cause)
              ? cause
              : new PoFeatureAuthError({
                  message: loginMessage,
                  authFailure: { kind: 'sign_in_required', providerId },
                }),
        });

        const response = yield* Effect.tryPromise({
          try: async (signal) => {
            const fetch = dependencies.fetch ?? globalThis.fetch;
            const init: RequestInit = {
              method: request.method ?? 'POST',
              redirect: 'error',
              signal,
              headers: {
                ...sanitizeHeaders(request.headers),
                Authorization: `Bearer ${token}`,
                'chatgpt-account-id': accountId,
              },
              ...(request.body === undefined ? {} : { body: request.body }),
            };
            if (request.poBeforeSend) {
              const check = await request.poBeforeSend();
              signal.throwIfAborted();
              check();
            }
            return fetch(url, init);
          },
          catch: (cause) => new CodexBackendNetworkError({ code: errorCodeOf(cause), cause }),
        });

        const headers = readHeaders(response.headers);

        if (!response.ok) {
          if (response.status === 401) {
            yield* Effect.tryPromise({
              try: () => response.body?.cancel() ?? Promise.resolve(),
              catch: (cause) => new CodexBackendNetworkError({ code: errorCodeOf(cause), cause }),
            }).pipe(Effect.catch((cause) => Effect.logDebug('Codex backend 401 body cancel failed', cause)));
            return yield* Effect.fail(
              new PoFeatureAuthError({ message: loginMessage, authFailure: { kind: 'sign_in_required', providerId } }),
            );
          }
          const maxErrorBytes = request.maxErrorBytes ?? DEFAULT_MAX_ERROR_BYTES;
          const json = yield* Effect.tryPromise({
            try: (signal) => readBoundedJson(response, maxErrorBytes, signal),
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined));
          const errorReason = redactErrorReason(json, token);
          const result: CodexBackendResponse = {
            status: response.status,
            ok: false,
            headers,
            ...(json === undefined ? {} : { json }),
            ...(errorReason === undefined ? {} : { errorReason }),
          };
          return result;
        }

        const maxResponseBytes = request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        const json = yield* Effect.tryPromise({
          try: (signal) => readBoundedJson(response, maxResponseBytes, signal),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined));

        const result: CodexBackendResponse = {
          status: response.status,
          ok: true,
          headers,
          ...(json === undefined ? {} : { json }),
        };
        return result;
      }),
  };
}

export {
  type CodexBackendDependencies,
  type CodexBackendError,
  type CodexBackendRequest,
  type CodexBackendResponse,
  type CodexBackendService,
} from './type';
