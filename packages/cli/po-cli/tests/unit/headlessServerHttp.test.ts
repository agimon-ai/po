import { describe, expect, it, vi } from 'vitest';

import type { CliHeadlessHttpService, CliIncomingRequest, CliServerResponse } from '../../src/bin/hostBootstrap';
import {
  callerSignal,
  isCallerDisconnect,
  parseJson,
  readBody,
  tokenDigest,
  tokenMatches,
  webRequest,
  writeResponse,
} from '../../src/builders/server/headlessServerHttp';
import { RequestBodyTooLargeError } from '../../src/dataTypes/headlessServerErrors';

function makeRequest(
  overrides: Partial<CliIncomingRequest> = {},
  chunks: readonly Uint8Array[] = [],
): CliIncomingRequest {
  return {
    method: 'POST',
    url: '/api/test',
    aborted: false,
    headers: { 'content-type': 'text/plain' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
    ...overrides,
  };
}

function makeResponse(overrides: Partial<CliServerResponse> = {}) {
  const listeners = new Map<string, Array<() => void>>();
  const state = {
    destroyed: false,
    writableEnded: false,
    errored: null as Error | null,
    headersSent: false,
    statusCode: 200,
    writeHead: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
    setHeader: vi.fn(),
    once(event: 'close' | 'finish', listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    ...overrides,
  };
  return {
    response: state as CliServerResponse,
    emit(event: 'close' | 'finish') {
      const list = listeners.get(event) ?? [];
      listeners.delete(event);
      for (const listener of list) listener();
    },
    setDestroyed(value: boolean) {
      state.destroyed = value;
    },
    setWritableEnded(value: boolean) {
      state.writableEnded = value;
    },
  };
}

describe('headlessServerHttp with injected CliHeadlessHttpService', () => {
  it('delegates request body streaming to requestBodyToWeb only for methods with bodies', async () => {
    const requestBodyToWeb = vi.fn(() => {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello'));
          controller.close();
        },
      });
    });
    const service: CliHeadlessHttpService = {
      createServer: vi.fn() as CliHeadlessHttpService['createServer'],
      requestBodyToWeb,
      writeWebBody: vi.fn(),
      createWebSocketServer: vi.fn(),
      handleUpgrade: vi.fn(),
    };

    const getReq = webRequest(makeRequest({ method: 'GET' }), new URL('http://po.local/a'), undefined, service);
    expect(getReq.body).toBeNull();
    expect(requestBodyToWeb).not.toHaveBeenCalled();

    const postReq = webRequest(makeRequest({ method: 'POST' }), new URL('http://po.local/b'), undefined, service);
    expect(requestBodyToWeb).toHaveBeenCalledTimes(1);
    expect(await postReq.text()).toBe('hello');
  });

  it('delegates response body streaming and onChunk tracking to writeWebBody', async () => {
    const writeWebBody = vi.fn(
      async (body: ReadableStream<Uint8Array>, _res: CliServerResponse, onChunk?: (n: number) => void) => {
        const reader = body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          onChunk?.(value.byteLength);
        }
      },
    );
    const service: CliHeadlessHttpService = {
      createServer: vi.fn() as CliHeadlessHttpService['createServer'],
      requestBodyToWeb: vi.fn(),
      writeWebBody,
      createWebSocketServer: vi.fn(),
      handleUpgrade: vi.fn(),
    };
    const { response } = makeResponse();
    const seen: number[] = [];
    const result = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.enqueue(new Uint8Array([4, 5]));
          controller.close();
        },
      }),
      { status: 200, headers: { 'x-test': '1' } },
    );

    await writeResponse(response, result, (bytes) => seen.push(bytes), service);

    expect(response.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'x-test': '1' }));
    expect(writeWebBody).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([3, 2]);
  });

  it('cancels unconsumed web body when destination is already destroyed or ended', async () => {
    const cancel = vi.fn(async () => {});
    const service: CliHeadlessHttpService = {
      createServer: vi.fn() as CliHeadlessHttpService['createServer'],
      requestBodyToWeb: vi.fn(),
      writeWebBody: vi.fn(),
      createWebSocketServer: vi.fn(),
      handleUpgrade: vi.fn(),
    };
    const { response } = makeResponse({ destroyed: true });
    const body = new ReadableStream<Uint8Array>({ cancel });

    await writeResponse(response, new Response(body), undefined, service);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(service.writeWebBody).not.toHaveBeenCalled();
  });

  it('aborts callerSignal on premature close and reports caller disconnect', () => {
    const { response, emit, setDestroyed } = makeResponse();
    const signal = callerSignal(response);
    expect(signal.aborted).toBe(false);

    setDestroyed(true);
    emit('close');

    expect(signal.aborted).toBe(true);
    expect(isCallerDisconnect(response, signal.reason)).toBe(true);
    expect(isCallerDisconnect(response, new Error('upstream failure'))).toBe(false);

    const finished = makeResponse();
    const finishedSignal = callerSignal(finished.response);
    finished.setWritableEnded(true);
    finished.emit('close');
    expect(finishedSignal.aborted).toBe(false);
  });

  it('reads streamed request body chunks and rejects bodies exceeding limit', async () => {
    const enc = new TextEncoder();
    const ok = await readBody(makeRequest({}, [enc.encode('ab'), enc.encode('cd')]), 4);
    expect(new TextDecoder().decode(ok)).toBe('abcd');

    await expect(readBody(makeRequest({}, [enc.encode('abc'), enc.encode('de')]), 4)).rejects.toBeInstanceOf(
      RequestBodyTooLargeError,
    );
  });

  it('reads string, ArrayBuffer, and sliced Uint8Array body chunks and decodes UTF-8 JSON', async () => {
    const enc = new TextEncoder();
    const backed = enc.encode('xx{"name":"界"}yy');
    const sliced = backed.subarray(2, backed.byteLength - 2);
    const req = makeRequest({}, [sliced.subarray(0, 6), sliced.subarray(6)]);
    const body = await readBody(req);
    expect(body).toBeInstanceOf(Uint8Array);
    expect(parseJson(body)).toEqual({ name: '界' });
    expect(parseJson(new Uint8Array(0))).toEqual({});

    const mixed = await readBody({
      ...makeRequest(),
      async *[Symbol.asyncIterator]() {
        yield 'he';
        yield enc.encode('llo').buffer;
      },
    });
    expect(new TextDecoder().decode(mixed)).toBe('hello');
  });

  it('computes 32-byte Uint8Array token digests and matches tokens consistently', () => {
    const digest = tokenDigest('secret-token');
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest.byteLength).toBe(32);
    expect(tokenMatches('secret-token', 'secret-token')).toBe(true);
    expect(tokenMatches('other-token', 'secret-token')).toBe(false);
    expect(tokenMatches(undefined, 'secret-token')).toBe(false);
  });
});
