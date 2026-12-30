import { describe, expect, it, vi } from 'vitest';

import { LIVE_CANDIDATE_MODEL, LIVE_DEFAULT_MODEL } from '../src/constants/voice';
import {
  BrowserRealtimeSession,
  REALTIME_RELAYED_EVENT_TYPES,
  type BrowserEnvironment,
} from '../src/exports/clientMedia';
import { createCodexRealtimeProvider } from '../src/services/codexRealtime';
import { parseRealtimeEvent } from '../src/services/realtimeProtocol';
import type { RealtimeAuth, RealtimeBrowserState } from '../src/types/realtime';

const offer = 'v=0\r\na=offer\r\n';
const answer = 'v=0\r\na=answer\r\n';

function auth(): RealtimeAuth {
  return {
    credentials: vi.fn(async () => ({ accessToken: 'initial-token', accountId: 'account-1' })),
    refresh: vi.fn(async () => ({ accessToken: 'refreshed-token', accountId: 'account-1' })),
  };
}

function response(status = 200, body = answer, location = '/backend-api/codex/realtime/calls/rtc_call-1'): Response {
  return new Response(body, { status, headers: location ? { location } : {} });
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function trackedResponse(status: number, canceled: (reason?: unknown) => unknown): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      cancel(reason) {
        canceled(reason);
      },
    }),
    { status },
  );
}

describe('Codex V3 realtime call provider', () => {
  it('creates the source-backed JSON call with truthful identity and extracts SDP and Location', async () => {
    let capturedUrl: string | URL | Request | undefined;
    let capturedInit: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = vi.fn(async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return response();
    });
    const provider = createCodexRealtimeProvider({ auth: auth(), fetch });

    await expect(
      provider.createCall({ sdp: offer, instructions: 'Help the user.' }, new AbortController().signal),
    ).resolves.toEqual({ sdp: answer, callId: 'rtc_call-1' });

    expect(fetch).toHaveBeenCalledOnce();
    expect(capturedUrl).toBe(
      'https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas',
    );
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.redirect).toBe('error');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer initial-token');
    expect(headers.get('chatgpt-account-id')).toBe('account-1');
    expect(headers.get('openai-alpha')).toBe('quicksilver=v2');
    expect(headers.get('originator')).toBe('codex_cli_rs');
    expect(headers.get('user-agent')).toBe('codex_cli_rs/0.180.0 (Mac OS; arm64)');
    expect(typeof capturedInit?.body).toBe('string');
    expect(JSON.parse(capturedInit?.body as string)).toEqual({
      sdp: offer,
      session: {
        instructions: 'Help the user.',
        audio: { output: { voice: 'cove' } },
        delegation: { type: 'client' },
        model: 'gpt-live-1-codex',
      },
    });
  });

  it('sends the configured live voice and model, read on every call', async () => {
    const bodies: unknown[] = [];
    const fetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init?.body as string));
      return response();
    });
    let settings: { voice?: string; model?: string } = { voice: 'sol', model: 'gpt-live-2' };
    const provider = createCodexRealtimeProvider({ auth: auth(), fetch, session: () => settings });

    await provider.createCall({ sdp: offer, instructions: 'Hi.' }, new AbortController().signal);
    settings = { voice: 'viola' };
    await provider.createCall({ sdp: offer, instructions: 'Hi.' }, new AbortController().signal);

    expect(bodies).toMatchObject([
      { session: { audio: { output: { voice: 'sol' } }, model: 'gpt-live-2' } },
      { session: { audio: { output: { voice: 'viola' } }, model: 'gpt-live-1-codex' } },
    ]);
  });
  it('refreshes once after an explicit 401, cancels the retry body and uses only subscription credentials', async () => {
    const realtimeAuth = auth();
    const canceled = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce(trackedResponse(401, canceled)).mockResolvedValueOnce(response());
    const provider = createCodexRealtimeProvider({ auth: realtimeAuth, fetch });

    await expect(provider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal)).resolves.toEqual({
      sdp: answer,
      callId: 'rtc_call-1',
    });
    expect(canceled).toHaveBeenCalledOnce();
    expect(realtimeAuth.refresh).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('authorization')).toBe('Bearer refreshed-token');
  });

  it('does not retry ambiguous transport failures or malformed successful responses', async () => {
    const failedFetch = vi.fn(async () => {
      throw new Error(`network failure ${offer} initial-token`);
    });
    const failedProvider = createCodexRealtimeProvider({ auth: auth(), fetch: failedFetch });
    await expect(
      failedProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('Realtime call request failed.');
    expect(failedFetch).toHaveBeenCalledOnce();

    const malformedFetch = vi.fn(async () => response(200, answer, ''));
    const malformedProvider = createCodexRealtimeProvider({ auth: auth(), fetch: malformedFetch });
    await expect(
      malformedProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('missing its call ID');
    expect(malformedFetch).toHaveBeenCalledOnce();
  });

  it('rejects redirects, oversized requests and oversized response bodies', async () => {
    const redirectProvider = createCodexRealtimeProvider({ auth: auth(), fetch: vi.fn(async () => response(302)) });
    await expect(
      redirectProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('redirect was rejected');

    const unusedFetch = vi.fn(async () => response());
    const boundedProvider = createCodexRealtimeProvider({ auth: auth(), fetch: unusedFetch });
    await expect(
      boundedProvider.createCall({ sdp: 'x'.repeat(65_537), instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('configured limit');
    expect(unusedFetch).not.toHaveBeenCalled();

    const largeProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch: vi.fn(async () => response(200, 'x'.repeat(65_537))),
    });
    await expect(
      largeProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('response exceeds');
  });

  it('accepts UUID call IDs and rejects unsupported deadlines before auth access', async () => {
    const uuid = '019eb97d-8e9a-7ff3-94b0-ea019babd5d7';
    const realtimeAuth = auth();
    const provider = createCodexRealtimeProvider({
      auth: realtimeAuth,
      fetch: vi.fn(async () => response(200, answer, `/realtime/calls/${uuid}?ignored=true`)),
    });
    await expect(provider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal)).resolves.toEqual({
      sdp: answer,
      callId: uuid,
    });

    const invalid = createCodexRealtimeProvider({ auth: realtimeAuth, fetch: vi.fn(), deadlineMs: 30_001 });
    await expect(invalid.createCall({ sdp: offer, instructions: '' }, new AbortController().signal)).rejects.toThrow(
      'deadline',
    );
  });

  it('bounds instructions, validates credentials and sanitizes auth failures', async () => {
    const unusedFetch = vi.fn(async () => response());
    const provider = createCodexRealtimeProvider({ auth: auth(), fetch: unusedFetch });
    await expect(provider.createCall({ sdp: '', instructions: '' }, new AbortController().signal)).rejects.toThrow(
      'SDP',
    );
    await expect(
      provider.createCall({ sdp: offer, instructions: 'x'.repeat(16_385) }, new AbortController().signal),
    ).rejects.toThrow('instructions');

    const invalidAuth: RealtimeAuth = {
      credentials: async () => ({ accessToken: ' bad', accountId: 'account-1' }),
      refresh: async () => ({ accessToken: 'unused', accountId: 'unused' }),
    };
    await expect(
      createCodexRealtimeProvider({ auth: invalidAuth, fetch: unusedFetch }).createCall(
        { sdp: offer, instructions: '' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('request failed');

    const secretAuth: RealtimeAuth = {
      credentials: async () => {
        throw new Error('secret credential detail');
      },
      refresh: async () => ({ accessToken: 'unused', accountId: 'unused' }),
    };
    await expect(
      createCodexRealtimeProvider({ auth: secretAuth, fetch: unusedFetch }).createCall(
        { sdp: offer, instructions: '' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('authorization is unavailable');
    expect(unusedFetch).not.toHaveBeenCalled();
  });

  it('sanitizes aborts and response stream failures', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const realtimeAuth = auth();
    const abortProvider = createCodexRealtimeProvider({
      auth: realtimeAuth,
      fetch: vi.fn(async () => {
        throw new Error('secret transport detail');
      }),
    });
    await expect(abortProvider.createCall({ sdp: offer, instructions: '' }, aborted.signal)).rejects.toThrow('aborted');
    expect(realtimeAuth.credentials).not.toHaveBeenCalled();

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('secret stream detail'));
      },
    });
    const streamProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch: vi.fn(
        async () => new Response(stream, { headers: { location: '/backend-api/codex/realtime/calls/rtc_stream' } }),
      ),
    });
    await expect(
      streamProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('could not be read');
  });

  it('settles bounded deadlines for non-cooperative credentials, refresh, fetch and response reads', async () => {
    const hangingCredentials: RealtimeAuth = {
      credentials: vi.fn(() => new Promise<never>(() => undefined)),
      refresh: vi.fn(() => new Promise<never>(() => undefined)),
    };
    const credentialsFetch = vi.fn();
    await expect(
      createCodexRealtimeProvider({ auth: hangingCredentials, fetch: credentialsFetch, deadlineMs: 10 }).createCall(
        { sdp: offer, instructions: '' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('aborted');
    expect(credentialsFetch).not.toHaveBeenCalled();

    const hangingRefresh: RealtimeAuth = {
      credentials: vi.fn(async () => ({ accessToken: 'initial-token', accountId: 'account-1' })),
      refresh: vi.fn(() => new Promise<never>(() => undefined)),
    };
    const refreshCanceled = vi.fn();
    await expect(
      createCodexRealtimeProvider({
        auth: hangingRefresh,
        fetch: vi.fn(async () => trackedResponse(401, refreshCanceled)),
        deadlineMs: 10,
      }).createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('aborted');
    expect(refreshCanceled).toHaveBeenCalledOnce();

    await expect(
      createCodexRealtimeProvider({
        auth: auth(),
        fetch: vi.fn(() => new Promise<never>(() => undefined)),
        deadlineMs: 10,
      }).createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('aborted');

    const readCanceled = vi.fn();
    await expect(
      createCodexRealtimeProvider({
        auth: auth(),
        fetch: vi.fn(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                cancel(reason) {
                  readCanceled(reason);
                },
              }),
              { headers: { location: '/realtime/calls/rtc_hanging' } },
            ),
        ),
        deadlineMs: 10,
      }).createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('aborted');
    expect(readCanceled).toHaveBeenCalledOnce();
  });

  it('includes stalled session settings in the shared deadline before auth', async () => {
    const realtimeAuth = auth();
    const fetch = vi.fn();
    const settings = deferred<{ voice: string }>();
    const provider = createCodexRealtimeProvider({
      auth: realtimeAuth,
      fetch,
      session: () => settings.promise,
      deadlineMs: 10,
    });
    await expect(provider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal)).rejects.toThrow(
      'aborted',
    );
    settings.resolve({ voice: 'sol' });
    await Promise.resolve();
    expect(realtimeAuth.credentials).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects cumulative oversize without waiting for a stalled stream cancellation', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65_536));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    const fetch = vi.fn(async () => new Response(stream));
    await expect(
      createCodexRealtimeProvider({ auth: auth(), fetch }).createCall(
        { sdp: offer, instructions: '' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('exceeds');
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not continue after cancellation and cancels a late fetch response', async () => {
    const credentials = deferred<{ accessToken: string; accountId: string }>();
    const fetch = vi.fn();
    const controller = new AbortController();
    const provider = createCodexRealtimeProvider({
      auth: { credentials: vi.fn(() => credentials.promise), refresh: vi.fn(() => credentials.promise) },
      fetch,
    });
    const call = provider.createCall({ sdp: offer, instructions: '' }, controller.signal);
    controller.abort();
    await expect(call).rejects.toThrow('aborted');
    credentials.resolve({ accessToken: 'late-token', accountId: 'late-account' });
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();

    const lateResponse = deferred<Response>();
    const lateCanceled = vi.fn();
    const fetchController = new AbortController();
    const lateFetch = vi.fn(() => lateResponse.promise);
    const lateProvider = createCodexRealtimeProvider({ auth: auth(), fetch: lateFetch });
    expect(lateProvider.terminationMode).toBe('client_peer_close');
    const lateCall = lateProvider.createCall({ sdp: offer, instructions: '' }, fetchController.signal);
    await vi.waitFor(() => expect(lateFetch).toHaveBeenCalledOnce());
    fetchController.abort();
    await expect(lateCall).rejects.toThrow('aborted');
    lateResponse.resolve(trackedResponse(200, lateCanceled));
    await vi.waitFor(() => expect(lateCanceled).toHaveBeenCalledOnce());
  });

  it('rejects invalid successful responses, untrusted endpoints and HTTP failures', async () => {
    const cases = [
      new Response(null, { headers: { location: '/realtime/calls/rtc_empty' } }),
      new Response(new Uint8Array([0xff]), { headers: { location: '/realtime/calls/rtc_utf8' } }),
      response(200, answer, '/realtime/calls/not-an-id'),
      new Response(answer, {
        headers: { 'content-length': '-1', location: '/realtime/calls/rtc_length' },
      }),
    ];
    for (const invalidResponse of cases) {
      const provider = createCodexRealtimeProvider({ auth: auth(), fetch: vi.fn(async () => invalidResponse) });
      await expect(
        provider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
      ).rejects.toThrow();
    }

    const endpointAuth = auth();
    expect(() =>
      createCodexRealtimeProvider({
        auth: endpointAuth,
        fetch: vi.fn(),
        endpoint: 'https://example.com/call',
      } as Parameters<typeof createCodexRealtimeProvider>[0]),
    ).toThrow('cannot be overridden');
    expect(endpointAuth.credentials).not.toHaveBeenCalled();

    const failedCanceled = vi.fn();
    const failed = createCodexRealtimeProvider({
      auth: auth(),
      fetch: vi.fn(async () => trackedResponse(500, failedCanceled)),
    });
    await expect(failed.createCall({ sdp: offer, instructions: '' }, new AbortController().signal)).rejects.toThrow(
      'HTTP 500',
    );
    expect(failedCanceled).toHaveBeenCalledOnce();
  });
  it('keeps gpt-live-1-codex as default and gates gpt-live-1.1-codex behind explicit qualification', async () => {
    expect(LIVE_DEFAULT_MODEL).toBe('gpt-live-1-codex');
    expect(LIVE_CANDIDATE_MODEL).toBe('gpt-live-1.1-codex');

    const unusedFetch = vi.fn(async () => response());
    const gatedSettingsProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch: unusedFetch,
      session: () => ({ model: LIVE_CANDIDATE_MODEL }),
    });
    await expect(
      gatedSettingsProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('explicit qualification gating');
    expect(unusedFetch).not.toHaveBeenCalled();

    const gatedOverrideProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch: unusedFetch,
      qualification: { model: LIVE_CANDIDATE_MODEL },
    });
    await expect(
      gatedOverrideProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('explicit qualification gating');
    expect(unusedFetch).not.toHaveBeenCalled();

    const invalidModelProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch: unusedFetch,
      qualification: { model: ' gpt-live-1-codex\n' },
    });
    await expect(
      invalidModelProvider.createCall({ sdp: offer, instructions: '' }, new AbortController().signal),
    ).rejects.toThrow('model is invalid');
    expect(unusedFetch).not.toHaveBeenCalled();

    const bodies: Array<{ session: { model: string; instructions: string } }> = [];
    const fetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init?.body as string));
      return response();
    });
    const qualifiedProvider = createCodexRealtimeProvider({
      auth: auth(),
      fetch,
      qualification: { allowCandidateModel: true, model: LIVE_CANDIDATE_MODEL },
    });
    const instructions = 'Assistant guidance\nUnicode: Tiếng Việt / 中文';
    await expect(
      qualifiedProvider.createCall({ sdp: offer, instructions }, new AbortController().signal),
    ).resolves.toEqual({ sdp: answer, callId: 'rtc_call-1' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.session.model).toBe('gpt-live-1.1-codex');
    expect(bodies[0]?.session.instructions).toBe(instructions);
    expect(LIVE_DEFAULT_MODEL).toBe('gpt-live-1-codex');
  });
});

interface RelayFixtureHarness {
  order: string[];
  sent: string[];
  emitChannel(data: unknown): void;
  closeChannel(): void;
  setConnectionState(state: string): void;
  openChannel(): void;
  browser: BrowserEnvironment;
}

function createRelayFixtureHarness(options?: { deferOpen?: boolean }): RelayFixtureHarness {
  const order: string[] = [];
  const sent: string[] = [];
  const peerTarget = new EventTarget();
  const channelTarget = new EventTarget();

  const channel = Object.assign(channelTarget, {
    readyState: options?.deferOpen ? 'connecting' : 'open',
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
    send(payload: string) {
      sent.push(payload);
    },
    close() {
      channel.readyState = 'closed';
    },
  });

  const peer = Object.assign(peerTarget, {
    connectionState: options?.deferOpen ? 'connecting' : 'connected',
    iceGatheringState: 'complete',
    localDescription: { sdp: offer } as { sdp?: string } | null,
    onconnectionstatechange: null as (() => void) | null,
    ontrack: null as ((event: unknown) => void) | null,
    createDataChannel(label: string) {
      order.push(`createDataChannel:${label}`);
      return channel;
    },
    addTrack() {
      order.push('addTrack');
    },
    async createOffer() {
      order.push(`createOffer:hasOnMessage=${typeof channel.onmessage === 'function'}`);
      return { sdp: offer };
    },
    async setLocalDescription(description: { sdp?: string }) {
      order.push('setLocalDescription');
      peer.localDescription = description;
    },
    async setRemoteDescription() {
      order.push(`setRemoteDescription:hasOnMessage=${typeof channel.onmessage === 'function'}`);
    },
    close() {
      peer.connectionState = 'closed';
    },
  });

  const track = {
    kind: 'audio',
    enabled: true,
    onended: null as (() => void) | null,
    stop: vi.fn(),
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  };

  const browser = {
    navigator: {
      mediaDevices: {
        getUserMedia: async () => stream,
      },
    },
    RTCPeerConnection: function () {
      return peer;
    },
    MediaStream: function () {
      return stream;
    },
    document: {
      createElement: () => ({
        autoplay: false,
        muted: false,
        srcObject: null,
        onplaying: null,
        onpause: null,
        onended: null,
        onwaiting: null,
        play: async () => undefined,
        pause: () => undefined,
      }),
    },
  } as unknown as BrowserEnvironment;

  return {
    order,
    sent,
    browser,
    emitChannel(data: unknown) {
      channel.onmessage?.({ data });
    },
    closeChannel() {
      channel.readyState = 'closed';
      channelTarget.dispatchEvent(new Event('close'));
      channel.onclose?.();
    },
    setConnectionState(state: string) {
      peer.connectionState = state;
      peerTarget.dispatchEvent(new Event('connectionstatechange'));
      peer.onconnectionstatechange?.();
    },
    openChannel() {
      channel.readyState = 'open';
      channelTarget.dispatchEvent(new Event('open'));
    },
  };
}

describe('Quicksilver V3 browser relay compatibility fixtures (offline)', () => {
  it('subscribes on oai-events before offer/remote answer and delivers early events', async () => {
    const harness = createRelayFixtureHarness({ deferOpen: true });
    const received: string[] = [];
    const states: RealtimeBrowserState[] = [];
    const session = new BrowserRealtimeSession(
      {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        negotiate: async () => {
          harness.order.push('negotiate');
          return answer;
        },
        onEvent: (event) => received.push(event),
        onState: (state) => states.push(state),
      },
      undefined,
      harness.browser,
    );

    const starting = session.start();
    await vi.waitFor(() => expect(harness.order).toContain('setRemoteDescription:hasOnMessage=true'));

    const startedEvent = JSON.stringify({ type: 'session.started', session: { id: 'sess_v3_1' } });
    harness.emitChannel(startedEvent);
    harness.setConnectionState('connected');
    harness.openChannel();
    await starting;

    expect(harness.order.indexOf('createDataChannel:oai-events')).toBeLessThan(
      harness.order.indexOf('createOffer:hasOnMessage=true'),
    );
    expect(harness.order.indexOf('createOffer:hasOnMessage=true')).toBeLessThan(harness.order.indexOf('negotiate'));
    expect(received).toEqual([startedEvent]);
    expect(parseRealtimeEvent(received[0]!)).toEqual({ type: 'ready' });
    expect(states.at(-1)?.connection).toBe('connected');
    await session.close();
  });

  it('relays valid, reordered, and bidirectional context events matching parseRealtimeEvent', async () => {
    expect(Array.from(REALTIME_RELAYED_EVENT_TYPES).sort()).toEqual([
      'delegation.created',
      'input_transcript.added',
      'output_transcript.added',
      'session.started',
      'session.updated',
      'turn.done',
    ]);

    const harness = createRelayFixtureHarness();
    const received: string[] = [];
    const states: RealtimeBrowserState[] = [];
    const session = new BrowserRealtimeSession(
      {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        negotiate: async () => answer,
        onEvent: (event) => received.push(event),
        onState: (state) => states.push(state),
      },
      undefined,
      harness.browser,
    );
    await session.start();

    const delegation = JSON.stringify({
      type: 'delegation.created',
      item: {
        id: 'del_1',
        type: 'delegation',
        target: 'client',
        content: [{ type: 'input_text', text: 'check status' }],
      },
    });
    const turnDone = JSON.stringify({
      type: 'turn.done',
      turn: { role: 'user', transcript: 'Where were we?' },
    });
    const inputDelta = JSON.stringify({
      type: 'input_transcript.added',
      item: { text: 'Where ' },
    });
    const outputDelta = JSON.stringify({
      type: 'output_transcript.added',
      item: { text: 'Checking now.' },
    });
    const updated = JSON.stringify({
      type: 'session.updated',
      session: { id: 'sess_v3_1' },
    });
    const echoedDelegationContext = JSON.stringify({
      type: 'delegation.context.append',
      delegation_id: 'del_1',
      content: [{ type: 'input_text', text: 'Working' }],
    });
    const echoedSessionContext = JSON.stringify({
      type: 'session.context.append',
      content: [{ type: 'input_text', text: 'Typed note' }],
    });

    // Reordered arrival: turn.done arrives before delegation.created.
    for (const event of [
      updated,
      inputDelta,
      outputDelta,
      turnDone,
      delegation,
      echoedDelegationContext,
      echoedSessionContext,
    ]) {
      harness.emitChannel(event);
    }

    expect(received.map((raw) => parseRealtimeEvent(raw))).toEqual([
      { type: 'ready' },
      { type: 'transcript', role: 'user', text: 'Where ', complete: false },
      { type: 'transcript', role: 'assistant', text: 'Checking now.', complete: false },
      { type: 'transcript', role: 'user', text: 'Where were we?', complete: true },
      { type: 'request', requestId: 'del_1', text: 'check status' },
    ]);
    expect(states.at(-1)?.connection).toBe('connected');

    const outboundDelegationContext = JSON.stringify({
      type: 'delegation.context.append',
      delegation_id: 'del_1',
      content: [{ type: 'input_text', text: 'Running tests' }],
    });
    const outboundSessionContext = JSON.stringify({
      type: 'session.context.append',
      content: [{ type: 'input_text', text: 'User typed follow-up' }],
    });
    session.send(outboundDelegationContext);
    session.send(outboundSessionContext);
    expect(harness.sent).toEqual([outboundDelegationContext, outboundSessionContext]);
    await session.close();
  });

  it('fails closed on malformed events and sanitized provider errors without forwarding', async () => {
    const cases: Array<{ payload: unknown; expectedError: string }> = [
      { payload: '{not-json', expectedError: 'malformed JSON' },
      { payload: JSON.stringify({ item: { text: 'no type' } }), expectedError: 'without a type' },
      { payload: JSON.stringify({ type: 'delegation.created', pad: 'x'.repeat(65_537) }), expectedError: 'oversized' },
      { payload: 12345, expectedError: 'invalid or oversized' },
      {
        payload: JSON.stringify({ type: 'error', error: { message: 'secret transcript leaked here' } }),
        expectedError: 'provider reported an error',
      },
    ];

    for (const fixture of cases) {
      const harness = createRelayFixtureHarness();
      const onEvent = vi.fn();
      const states: RealtimeBrowserState[] = [];
      const session = new BrowserRealtimeSession(
        {
          protocol: 'quicksilver',
          controlTransport: 'client-relay',
          negotiate: async () => answer,
          onEvent,
          onState: (state) => states.push(state),
        },
        undefined,
        harness.browser,
      );
      await session.start();
      harness.emitChannel(fixture.payload);

      expect(onEvent).not.toHaveBeenCalled();
      const terminal = states.at(-1);
      expect(terminal?.connection).toBe('failed');
      expect(terminal?.error).toContain(fixture.expectedError);
      expect(terminal?.error).not.toContain('secret transcript');
    }
  });

  it('fails promptly when oai-events closes while the peer is still connecting', async () => {
    const harness = createRelayFixtureHarness({ deferOpen: true });
    const session = new BrowserRealtimeSession(
      {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        negotiate: async () => answer,
        onEvent: vi.fn(),
        onState: vi.fn(),
      },
      undefined,
      harness.browser,
    );

    const starting = session.start();
    await vi.waitFor(() => expect(harness.order).toContain('setRemoteDescription:hasOnMessage=true'));
    harness.closeChannel();
    await expect(starting).rejects.toThrow();
  });
});
