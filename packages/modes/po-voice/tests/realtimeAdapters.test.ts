import { describe, expect, it, vi } from 'vitest';

import { RealtimeMediaBroker } from '../src/services/realtimeMediaBroker';
import {
  audioOnlySdp,
  buildDelegationResultMessages,
  buildSessionContextMessages,
  OpenAiProtocol,
} from '../src/services/realtimeProtocol';
import { createOpenAiRealtimeProvider } from '../src/services/realtimeRuntime/openai';
import { describeFrame } from '../src/services/realtimeRuntime/vision';
import { RealtimeSession } from '../src/services/realtimeSession';
import type { RealtimeProvider } from '../src/types/realtime';

const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 0\r\n';
const request = { sdp, instructions: 'hello' };
const identity = { sessionId: 's', activationId: 'a', mediaLeaseId: 'm', connectionId: 'c' };
const jpeg = Uint8Array.of(255, 216, 1, 255, 217);
const location = '/v1/realtime/calls/rtc_example';
const signal = new AbortController().signal;
function fixture(provider: RealtimeProvider) {
  const onEvent = vi.fn();
  const stopMedia = vi.fn();
  const session = new RealtimeSession({
    identity,
    provider,
    ownsMedia: () => true,
    stopMedia,
    onEvent,
    clock: { now: Date.now, setTimeout, setInterval, clear: (timer) => clearTimeout(timer) },
  });
  return { session, onEvent, stopMedia };
}
function openai(reply = sdp, path = location) {
  const ws = Object.assign(new EventTarget(), { send: vi.fn(), close: vi.fn(), readyState: 1 });
  const socket = vi.fn(() => ws as unknown as WebSocket);
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
    typeof url === 'string' && url.endsWith('/hangup')
      ? new Response(null, { status: 204 })
      : new Response(reply, { headers: { location: path } }),
  );
  const consent = vi.fn(() => true);
  const provider = createOpenAiRealtimeProvider({
    apiKey: 'secret',
    fetch,
    model: 'gpt-realtime-2.1',
    socket,
    consent,
  });
  return { provider, socket, fetch, consent, ws, ...fixture(provider) };
}

describe('audio-only host sideband', () => {
  it.each([
    'm=video 9 RTP/SAVPF 96',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'm=audio 9 RTP/SAVPF 0',
    'a=ScTp-port:5000',
    ' m=application 9',
    'a=foo\rm=video 9',
    'a=dcmap:1',
  ])('rejects %s before POST and terminates unsafe answers', async (line) => {
    const unsafe = sdp + line + '\r\n';
    const first = openai();
    await expect(first.session.negotiate(identity, { ...request, sdp: unsafe })).rejects.toMatchObject({ status: 400 });
    expect(first.fetch).not.toHaveBeenCalled();
    const second = openai(unsafe);
    await expect(second.session.negotiate(identity, request)).rejects.toMatchObject({ status: 502 });
    await second.session.closeAsync();
    expect(second.socket).not.toHaveBeenCalled();
    expect(second.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.openai.com/v1/realtime/calls',
      'https://api.openai.com' + location + '/hangup',
    ]);
  });
  it('rejects missing media, oversized SDP and foreign Location without opening a socket', async () => {
    expect(audioOnlySdp('v=0\n')).toBe(false);
    expect(audioOnlySdp(sdp + 'a=' + 'x'.repeat(65536))).toBe(false);
    const h = openai(sdp, 'https://invalid.example' + location);
    await expect(h.session.negotiate(identity, request)).rejects.toMatchObject({ status: 502 });
    expect(h.socket).not.toHaveBeenCalled();
    await expect(h.session.closeAsync()).rejects.toThrow('termination');
  });
  it('checks the answer again at the session boundary before attaching provider controls', async () => {
    const terminateCall = vi.fn(async () => undefined);
    const sideband = vi.fn();
    const h = fixture({
      protocol: 'openai-realtime',
      controlTransport: 'host-sideband',
      terminateCall,
      sideband,
      createCall: async () => ({ sdp: sdp + 'm=video 9 RTP/SAVPF 96', callId: 'rtc_invalid' }),
    });
    await expect(h.session.negotiate(identity, request)).rejects.toMatchObject({ status: 502 });
    await h.session.closeAsync();
    expect(terminateCall).toHaveBeenCalledExactlyOnceWith('rtc_invalid', 'FAIL');
    expect(sideband).not.toHaveBeenCalled();
  });
  it('surfaces failure to terminate a rejected provider answer', async () => {
    const h = openai();
    h.fetch
      .mockResolvedValueOnce(new Response('invalid', { headers: { location } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(h.session.negotiate(identity, request)).rejects.toMatchObject({ status: 502 });
    await expect(h.session.closeAsync()).rejects.toThrow('termination');
    await Promise.all([h.session.closeAsync(), h.session.closeAsync()]);
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.openai.com/v1/realtime/calls',
      'https://api.openai.com' + location + '/hangup',
      'https://api.openai.com' + location + '/hangup',
    ]);
  });
  it('shares a hangup attempt and retries the pinned call after failure', async () => {
    const h = openai();
    await h.session.negotiate(identity, request);
    expect(h.session.requiresPeerClose).toBe(false);
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const attempts = await Promise.allSettled([h.session.closeAsync(), h.session.closeAsync()]);
    expect(attempts.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.consent.mockReturnValue(false);
    await h.session.closeAsync();
    await h.session.closeAsync();
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(h.fetch.mock.calls.at(-1)?.[0]).toBe('https://api.openai.com' + location + '/hangup');
  });
  it('aborts before Location without requiring peer proof', async () => {
    const h = openai();
    h.fetch.mockImplementationOnce(
      (_, init) =>
        new Promise((_, reject) => {
          const signal = init!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const rejected = expect(h.session.negotiate(identity, request)).rejects.toThrow();
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledOnce());
    await h.session.closeAsync();
    await rejected;
    expect(h.session.requiresPeerClose).toBe(false);
    expect(h.fetch).toHaveBeenCalledOnce();
  });
  it('cancels late bodies and retries an unconfirmed hangup without opening the sideband', async () => {
    const h = openai();
    let finish!: (response: Response) => void;
    h.fetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const rejected = expect(h.session.negotiate(identity, request)).rejects.toThrow();
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledOnce());
    const closed = h.session.closeAsync();
    const cancel = vi.fn();
    finish(new Response(new ReadableStream({ cancel }), { headers: { location } }));
    await rejected;
    await expect(closed).rejects.toThrow('termination');
    expect(cancel).toHaveBeenCalledOnce();
    expect(h.socket).not.toHaveBeenCalled();
    await h.session.closeAsync();
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });
  it('keeps events and image bytes on the sideband and evicts all images before closing', async () => {
    const { session, ws, onEvent, socket, fetch } = openai();
    await session.negotiate(identity, request);
    expect(socket).toHaveBeenCalledWith('wss://api.openai.com/v1/realtime?call_id=rtc_example', {
      Authorization: 'Bearer secret',
    });
    const form = fetch.mock.calls[0]![1]!.body as FormData;
    expect(form.get('sdp')).toBe(sdp);
    expect(JSON.parse(form.get('session') as string)).toMatchObject({
      model: 'gpt-realtime-2.1',
      instructions: 'hello',
    });
    const emit = (value: unknown) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
    session.mediaConnected(identity);
    expect(session.receive(identity, '{"type":"session.started","session":{"id":"fake"}}')).toBeUndefined();
    expect(session.state).toBe('connecting');
    emit({ type: 'session.created', session: { id: 'real' } });
    expect(session.state).toBe('active');
    expect(onEvent).toHaveBeenCalledWith({ type: 'ready', origin: 'host-sideband' });
    expect(() => session.sendImage(new Uint8Array(150 * 1024 + 1))).toThrow();
    for (let i = 0; i < 7; i++) session.sendImage(jpeg);
    const messages = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
    const deleted = () =>
      messages()
        .filter((value) => value.type === 'conversation.item.delete')
        .map((value) => value.item_id);
    expect(deleted()).toEqual([messages()[0].item.id]);
    emit(messages()[0]);
    expect(onEvent).toHaveBeenCalledTimes(1);
    session.interrupt('item', 123);
    expect(
      messages()
        .slice(-3)
        .map((value) => value.type),
    ).toEqual(['response.cancel', 'output_audio_buffer.clear', 'conversation.item.truncate']);
    session.seal();
    expect(new Set(deleted()).size).toBe(7);
    expect(() => session.sendImage(jpeg)).toThrow();
    await session.closeAsync();
    await session.closeAsync();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('awaits an uncooperative late creation independently of negotiation cancellation', async () => {
    let finish!: (value: { sdp: string; callId: string }) => void;
    const createCall = vi.fn(
      () =>
        new Promise<{ sdp: string; callId: string }>((resolve) => {
          finish = resolve;
        }),
    );
    const terminateCall = vi.fn(async () => {
      throw new Error('hangup failed');
    });
    const { session, stopMedia } = fixture({ createCall, terminateCall, controlTransport: 'host-sideband' });
    const rejection = expect(session.negotiate(identity, request)).rejects.toThrow();
    await vi.waitFor(() => expect(createCall).toHaveBeenCalledOnce());
    const closed = session.closeAsync();
    expect(stopMedia).toHaveBeenCalledOnce();
    await rejection;
    finish({ sdp, callId: 'rtc_late' });
    await expect(closed).rejects.toThrow('hangup failed');
    expect(terminateCall).toHaveBeenCalledExactlyOnceWith('rtc_late', 'CLOSE');
  });
  it('stops on socket loss, even after consent is revoked', async () => {
    const { session, ws, consent, fetch } = openai();
    await session.negotiate(identity, request);
    consent.mockReturnValue(false);
    ws.dispatchEvent(new Event('close'));
    expect(session.state).toBe('failed');
    await session.closeAsync();
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/hangup$/u);
  });
});

describe('host-only OpenAI events', () => {
  it('retains correlated function calls only until successful completion', () => {
    const write = vi.fn();
    const protocol = new OpenAiProtocol(write, vi.fn());
    const receive = (value: unknown) => protocol.receive(JSON.stringify(value));
    const args = {
      type: 'response.function_call_arguments.done',
      response_id: 'r',
      name: 'delegate',
      call_id: 'c',
      arguments: JSON.stringify({ text: 'check' }),
    };
    const done = (status: string) => receive({ type: 'response.done', response: { id: 'r', status } });
    expect(receive(args)).toEqual([]);
    expect(done('cancelled')).toEqual([]);
    expect(done('completed')).toEqual([]);
    receive(args);
    protocol.interrupt();
    expect(done('completed')).toEqual([]);
    receive(args);
    receive(args);
    expect(done('completed')).toEqual([{ type: 'request', requestId: 'c', text: 'check' }]);
    expect(done('completed')).toEqual([]);
    protocol.send(buildDelegationResultMessages('c', 'x'.repeat(600)));
    expect(JSON.parse(write.mock.calls.at(-2)?.[0])).toMatchObject({
      item: { type: 'function_call_output', call_id: 'c', output: 'x'.repeat(600) },
    });
    protocol.send(buildSessionContextMessages('context'));
    expect(JSON.parse(write.mock.calls.at(-1)?.[0])).toMatchObject({
      item: { content: [{ type: 'input_text', text: 'context' }] },
    });
    expect(() => protocol.send(['{"type":"session.update"}'])).toThrow();
    expect(receive({ type: 'response.output_audio_transcript.done', transcript: 'hi' })).toEqual([
      { type: 'transcript', text: 'hi', role: 'assistant', complete: true },
    ]);
  });
});

describe('Codex vision', () => {
  const auth = { credentials: vi.fn(async () => ({ accessToken: 'oauth', accountId: 'account' })), refresh: vi.fn() };
  it.each(['gpt-6.1-terra', 'gpt-6-luna'] as const)(
    'uses subscription credentials and low effort for %s',
    async (model) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
          ),
      );
      await expect(describeFrame(auth, fetch, model, jpeg, signal, () => true)).resolves.toBe('ok');
      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
      expect(init?.headers).toMatchObject({ authorization: 'Bearer oauth', 'chatgpt-account-id': 'account' });
      expect(JSON.parse(init?.body as string)).toMatchObject({
        model,
        reasoning: { effort: 'low' },
        store: false,
        stream: true,
      });
    },
  );
  it('rejects oversized, aborted and incomplete frames', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n'),
    );
    const run = (frame: Uint8Array, abort = signal) =>
      describeFrame(auth, fetch, 'gpt-6-luna', frame, abort, () => true);
    await expect(run(new Uint8Array(150 * 1024 + 1))).rejects.toThrow();
    await expect(run(jpeg, AbortSignal.abort())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expect(run(jpeg)).rejects.toThrow('unavailable');
  });
});

it('releases typed Live proposals once on completed sideband responses, never via delegate', () => {
  const protocol = new OpenAiProtocol(vi.fn(), vi.fn());
  const receive = (input: unknown) => protocol.receive(JSON.stringify(input));
  const done = (status: string) => receive({ type: 'response.done', response: { id: 'response', status } });
  const proposal = { grantId: 'grant', epoch: 3, action: { kind: 'annotate' } };
  const call = (args: unknown) =>
    receive({
      type: 'response.function_call_arguments.done',
      response_id: 'response',
      call_id: 'request',
      name: 'propose_live',
      arguments: JSON.stringify(args),
    });
  for (const input of [
    { ...proposal, epoch: -1 },
    { ...proposal, epoch: '3' },
    { ...proposal, action: null },
    { ...proposal, grantId: '' },
  ]) {
    expect(call(input)).toEqual([]);
    expect(done('completed')).toEqual([]);
  }
  expect(call(proposal)).toEqual([]);
  expect(done('cancelled')).toEqual([]);
  call(proposal);
  call(proposal);
  expect(done('completed')).toEqual([{ ...proposal, type: 'live-proposal', requestId: 'request' }]);
  expect(done('completed')).toEqual([]);
  call(proposal);
  protocol.seal();
  expect(done('completed')).toEqual([]);
});

it.each([502, 503])('does not confirm closure after an ambiguous POST status %i', async (status) => {
  const h = openai();
  h.fetch.mockResolvedValueOnce(new Response(null, { status }));
  await expect(h.session.negotiate(identity, request)).rejects.toMatchObject({ status: 502 });
  await expect(h.session.closeAsync()).rejects.toThrow('termination');
  expect(h.socket).not.toHaveBeenCalled();
});

it('blocks replacement when the remote accepts the POST but its response is lost during handoff', async () => {
  const h = openai();
  let loseResponse!: (error: Error) => void;
  h.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((_, reject) => {
        loseResponse = reject;
      }),
  );
  const broker = new RealtimeMediaBroker({
    identity,
    instructions: request.instructions,
    provider: h.provider,
    clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
    ownsMedia: () => true,
    publish: vi.fn(),
  });
  const first = expect(broker.negotiate(sdp)).rejects.toThrow();
  await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledOnce());
  broker.handoff({ ...identity, connectionId: 'replacement' }, () => true);
  const replacement = broker.negotiate(sdp);
  loseResponse(new Error('response lost'));
  await first;
  await expect(replacement).rejects.toThrow('termination');
  await expect(broker.closeAsync()).rejects.toThrow('termination');
  expect(h.fetch).toHaveBeenCalledOnce();
  expect(h.socket).not.toHaveBeenCalled();
});
