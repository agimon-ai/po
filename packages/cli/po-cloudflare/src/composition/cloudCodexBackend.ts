import {
  accountIdOf,
  CODEX_PROVIDER_ID,
  createCodexBackendService,
  PO_CODEX_CONNECTOR_SCOPES,
  PoFeatureAuthError,
  type CodexBackendService,
  type ProviderCapabilities,
} from '@agimon-ai/po-core/sharedModels';
import type { CredentialStore } from '@earendil-works/pi-ai';
import { Effect } from 'effect';

type Failure = PoFeatureAuthError['authFailure']['kind'];
type Reply = Failure | { output: string };
const unavailable = 'capability_unavailable';
const maxBody = 384 * 1024;
const error = (kind: Failure) =>
  new PoFeatureAuthError({
    message: {
      capability_unavailable: 'Web search is unavailable.',
      missing_scope: 'Reconnect OpenAI Codex to authorize web search.',
      sign_in_required: 'Sign in to OpenAI Codex to search the web.',
    }[kind],
    authFailure: { kind, providerId: CODEX_PROVIDER_ID },
  });

function hasConnectors(capabilities: ProviderCapabilities, pluginId: string) {
  return capabilities
    .requestsFor(CODEX_PROVIDER_ID)
    .some(
      (request) =>
        request.pluginId === pluginId &&
        request.capability === 'connectors' &&
        PO_CODEX_CONNECTOR_SCOPES.every((scope) => request.scopes.includes(scope)),
    );
}

/** Only the search payload crosses the binding. No arbitrary paths, headers or response budgets. */
export function cloudCodexBackend(
  capabilities: ProviderCapabilities,
  search: (body: string, signal: AbortSignal) => Promise<Reply>,
): CodexBackendService {
  const registered = () => hasConnectors(capabilities, '@agimon-ai/po-web-search');
  return {
    available: Effect.sync(registered),
    request: ({ path, body, poBeforeSend }) =>
      Effect.gen(function* () {
        if (!registered() || path !== 'alpha/search' || !body || body.length > maxBody)
          return yield* Effect.fail(error(unavailable));
        const result = yield* Effect.tryPromise({
          try: async (signal) => {
            const check = await poBeforeSend?.();
            signal.throwIfAborted();
            if (!registered()) throw error(unavailable);
            check?.();
            return search(body, signal);
          },
          catch: () => error(unavailable),
        });
        if (typeof result === 'string') return yield* Effect.fail(error(result));
        return { ok: true, status: 200, headers: {}, json: result };
      }),
  };
}

/** Owner-local only. No default fetch or admission until profile enforcement and consent are approved. */
export interface CloudSearchAuthority {
  admitted(): Promise<boolean>;
  fetch: typeof globalThis.fetch;
}

export async function ownerWebSearch(
  sessionId: string,
  body: string,
  store: Pick<CredentialStore, 'read'>,
  authority?: CloudSearchAuthority,
  signal?: AbortSignal,
): Promise<Reply> {
  try {
    if (
      !authority ||
      typeof authority.fetch !== 'function' ||
      signal?.aborted ||
      typeof body !== 'string' ||
      body.length > maxBody ||
      new TextEncoder().encode(body).length > maxBody
    )
      return unavailable;
    const request = JSON.parse(body);
    if (request?.id !== sessionId || !request.commands || !(await authority.admitted())) return unavailable;
    return runAuthorized<{ output: string }>(store, authority, signal, async (backend, secrets) => {
      const response = await Effect.runPromise(
        backend.request({
          path: 'alpha/search',
          body,
          headers: {
            originator: 'po_web_search',
            'User-Agent': '@agimon-ai/po-web-search',
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
        }),
        { signal },
      );
      if (!response.ok) return unavailable;
      // Never forward upstream headers, error bodies or arbitrary result metadata.
      const json = response.json;
      if (!json || typeof json !== 'object' || !('output' in json) || typeof json.output !== 'string')
        return unavailable;
      const output = json.output;
      if (secrets.some((secret) => output.includes(secret))) return unavailable;
      return { output };
    });
  } catch {
    return unavailable;
  }
}

async function runAuthorized<T>(
  store: Pick<CredentialStore, 'read'>,
  authority: CloudSearchAuthority,
  signal: AbortSignal | undefined,
  run: (backend: CodexBackendService, secrets: string[]) => Promise<T | Failure>,
): Promise<T | Failure> {
  try {
    if (signal?.aborted) return unavailable;
    const grant = await store.read(CODEX_PROVIDER_ID);
    if (grant?.type !== 'oauth' || !Number.isFinite(grant.expires) || grant.expires <= Date.now())
      return 'sign_in_required';
    const account = accountIdOf(grant.access);
    if (!account) return 'sign_in_required';
    const covers = (scopes: unknown) =>
      Array.isArray(scopes) && PO_CODEX_CONNECTOR_SCOPES.every((scope) => scopes.includes(scope));
    if (!covers(grant.poScopes) || (grant.poReportedScopes !== undefined && !covers(grant.poReportedScopes)))
      return 'missing_scope';
    const backend = createCodexBackendService({
      available: () => true,
      getAuth: async () => ({ auth: { apiKey: grant.access } }),
      fetch: async (input, init) => {
        // The session guard stays on the caller side of the binding.
        if (!(await authority.admitted())) throw error(unavailable);
        signal?.throwIfAborted();
        init?.signal?.throwIfAborted();
        return authority.fetch(input, init);
      },
    });
    if (signal?.aborted) return unavailable;
    const result = await run(backend, [grant.access, grant.refresh, account].filter(Boolean));
    if (signal?.aborted || !(await authority.admitted())) return unavailable;
    const current = await store.read(CODEX_PROVIDER_ID);
    if (
      current?.type !== 'oauth' ||
      !Number.isFinite(current.expires) ||
      current.expires <= Date.now() ||
      current.access !== grant.access
    )
      return 'sign_in_required';
    if (!covers(current.poScopes) || (current.poReportedScopes !== undefined && !covers(current.poReportedScopes)))
      return 'missing_scope';
    return signal?.aborted ? unavailable : result;
  } catch (cause) {
    return cause instanceof PoFeatureAuthError ? cause.authFailure.kind : unavailable;
  }
}

export interface CloudImageRequest {
  readonly prompt: string;
  readonly correlationId: string;
  readonly transparentBackground?: boolean;
  readonly images?: readonly { readonly mimeType: string; readonly data: string }[];
}
export type CloudImageReply = Failure | { png: Uint8Array };
export interface CloudImageAuthority extends CloudSearchAuthority {
  createClient(backend: CodexBackendService): {
    generatePng(request: CloudImageRequest, maxBytes: number): Effect.Effect<Uint8Array, Error>;
  };
}
function validBudget(maxBytes: number) {
  return Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 32 * 1024 * 1024;
}

/** Admission must be bound to the initiating session and its current image profile by the owner. */
export async function ownerGenerateImage(
  request: CloudImageRequest,
  maxBytes: number,
  store: Pick<CredentialStore, 'read'>,
  authority?: CloudImageAuthority,
  signal?: AbortSignal,
): Promise<CloudImageReply> {
  try {
    if (
      !authority ||
      typeof authority.fetch !== 'function' ||
      !validBudget(maxBytes) ||
      typeof authority.createClient !== 'function' ||
      signal?.aborted
    )
      return unavailable;
    const { prompt, correlationId, transparentBackground, images } = request;
    if (
      typeof prompt !== 'string' ||
      prompt.length > maxBody ||
      new TextEncoder().encode(prompt).length > maxBody ||
      (images !== undefined && (!Array.isArray(images) || images.length > 5)) ||
      !(await authority.admitted())
    )
      return unavailable;
    // The portable client validates the PNGs, dimensions, aggregate reference budget and output count.
    const input = {
      prompt,
      correlationId,
      transparentBackground,
      images: images?.map(({ mimeType, data }) => ({ mimeType, data })),
    };
    return runAuthorized<{ png: Uint8Array }>(store, authority, signal, async (backend, secrets) => {
      const png = await Effect.runPromise(authority.createClient(backend).generatePng(input, maxBytes), { signal });
      if (!(png instanceof Uint8Array) || !png.length || png.length > maxBytes) return unavailable;
      for (const secret of secrets) {
        const bytes = new TextEncoder().encode(secret);
        for (let i = png.indexOf(bytes[0]!); i !== -1; i = png.indexOf(bytes[0]!, i + 1)) {
          if (bytes.every((byte, j) => png[i + j] === byte)) return unavailable;
        }
      }
      return { png };
    });
  } catch {
    return unavailable;
  }
}

export function cloudImageClient(
  capabilities: ProviderCapabilities,
  generate: (request: CloudImageRequest, maxBytes: number, signal: AbortSignal) => Promise<CloudImageReply>,
) {
  const registered = () => hasConnectors(capabilities, '@agimon-ai/po-image-gen');
  let generating = false;
  const failure = (kind: Failure) =>
    new PoFeatureAuthError({
      message: {
        capability_unavailable: 'Image generation is unavailable.',
        missing_scope: 'Reconnect OpenAI Codex to authorize image generation.',
        sign_in_required: 'Sign in to OpenAI Codex to generate images.',
      }[kind],
      authFailure: { kind, providerId: CODEX_PROVIDER_ID },
    });
  return {
    available: Effect.sync(registered),
    generatePng: (request: CloudImageRequest, maxBytes: number) =>
      Effect.gen(function* () {
        if (!validBudget(maxBytes) || generating || !registered()) return yield* Effect.fail(failure(unavailable));
        generating = true;
        const result = yield* Effect.tryPromise({
          try: (signal) => generate(request, maxBytes, signal),
          catch: () => failure(unavailable),
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              generating = false;
            }),
          ),
        );
        if (!registered()) return yield* Effect.fail(failure(unavailable));
        if (typeof result === 'string') return yield* Effect.fail(failure(result));
        if (!(result.png instanceof Uint8Array) || !result.png.length || result.png.length > maxBytes)
          return yield* Effect.fail(failure(unavailable));
        return result.png;
      }),
  };
}

/** One owner object per tenant. Register before awaiting provider initialization. */
export class OwnerCodexRequests {
  readonly #active = new Map<string, AbortController>();

  async run<T>(
    workspaceId: string,
    sessionId: string,
    requestId: string | undefined,
    dispatch: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | typeof unavailable> {
    const id = requestId === undefined ? crypto.randomUUID() : requestId;
    if (typeof id !== 'string' || !id || id.length > 128) return unavailable;
    const key = JSON.stringify([workspaceId, sessionId, id]);
    if (this.#active.has(key)) return unavailable;
    const controller = new AbortController();
    this.#active.set(key, controller);
    try {
      const result = await dispatch(controller.signal);
      return controller.signal.aborted ? unavailable : result;
    } finally {
      this.#active.delete(key);
    }
  }

  cancel(workspaceId: string, sessionId: string, requestId: string) {
    this.#active.get(JSON.stringify([workspaceId, sessionId, requestId]))?.abort();
  }
}
