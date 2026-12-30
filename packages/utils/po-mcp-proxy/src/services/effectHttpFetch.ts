import { Effect, Layer, Option } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

function toHttpClientMethod(method: string): Parameters<typeof HttpClientRequest.make>[0] {
  return method.toUpperCase() as Parameters<typeof HttpClientRequest.make>[0];
}

function withBody(
  request: HttpClientRequest.HttpClientRequest,
  body: RequestInit['body'],
): HttpClientRequest.HttpClientRequest {
  if (body === undefined || body === null) return request;
  if (typeof body === 'string') {
    return HttpClientRequest.bodyText(request, body, request.headers['content-type']);
  }
  if (body instanceof URLSearchParams) {
    return HttpClientRequest.bodyText(
      request,
      body.toString(),
      request.headers['content-type'] ?? 'application/x-www-form-urlencoded;charset=UTF-8',
    );
  }
  if (body instanceof FormData) {
    return HttpClientRequest.bodyFormData(request, body);
  }
  if (body instanceof Uint8Array) {
    return HttpClientRequest.bodyUint8Array(request, body, request.headers['content-type']);
  }
  if (body instanceof ArrayBuffer) {
    return HttpClientRequest.bodyUint8Array(request, new Uint8Array(body), request.headers['content-type']);
  }
  if (ArrayBuffer.isView(body)) {
    return HttpClientRequest.bodyUint8Array(
      request,
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      request.headers['content-type'],
    );
  }
  throw new Error('Unsupported request body type for Effect HttpClient.');
}

function unwrapHttpError(error: unknown): unknown {
  if (
    error &&
    typeof error === 'object' &&
    'reason' in error &&
    error.reason &&
    typeof error.reason === 'object' &&
    'cause' in error.reason &&
    error.reason.cause !== undefined
  ) {
    return error.reason.cause;
  }
  return error;
}

export async function executeWebFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const source = input instanceof Request ? input : undefined;
  const method = toHttpClientMethod(init?.method ?? source?.method ?? 'GET');
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  let request = HttpClientRequest.make(method)(url);
  if (source) request = HttpClientRequest.setHeaders(request, source.headers);
  if (init?.headers) request = HttpClientRequest.setHeaders(request, new Headers(init.headers));
  request = withBody(request, init?.body);

  const signal = init?.signal ?? source?.signal ?? undefined;
  const requestInit: RequestInit = {
    ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
    ...(init?.credentials !== undefined ? { credentials: init.credentials } : {}),
    ...(init?.cache !== undefined ? { cache: init.cache } : {}),
    ...(init?.mode !== undefined ? { mode: init.mode } : {}),
    ...(init?.referrer !== undefined ? { referrer: init.referrer } : {}),
    ...(init?.referrerPolicy !== undefined ? { referrerPolicy: init.referrerPolicy } : {}),
    ...(init?.integrity !== undefined ? { integrity: init.integrity } : {}),
    ...(init?.keepalive !== undefined ? { keepalive: init.keepalive } : {}),
  };

  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(request);
        const webResponse = HttpClientResponse.toWeb(response);
        if (Option.isNone(webResponse)) {
          throw new Error('Effect HttpClient did not return a Web Response.');
        }
        return webResponse.value;
      }).pipe(
        Effect.provide(Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.RequestInit, requestInit))),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      ),
      signal ? { signal } : undefined,
    );
  } catch (error) {
    throw unwrapHttpError(error);
  }
}
