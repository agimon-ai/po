import { RealtimeTerminationError } from '../../dataTypes/RealtimeTerminationError';
import { REALTIME_LIMITS, type RealtimeProvider } from '../../types/realtime';
import { audioOnlySdp, OpenAiProtocol } from '../realtimeProtocol';

const calls = 'https://api.openai.com/v1/realtime/calls';
const validId = /^[A-Za-z0-9_-]{1,256}$/u;

export interface OpenAiOptions {
  apiKey: string;
  model: string;
  fetch: typeof globalThis.fetch;
  socket(url: string, headers: Record<string, string>): WebSocket;
  consent(): boolean;
}

async function answer(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > REALTIME_LIMITS.sdpBytes) return '';
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

/** A provider instance is pinned to one authorized account. Revocation cannot disable hangup. */
export function createOpenAiRealtimeProvider(options: OpenAiOptions): RealtimeProvider {
  const headers = { Authorization: 'Bearer ' + options.apiKey };
  const terminateCall = async (callId: string, _reason: string, signal?: AbortSignal) => {
    if (!validId.test(callId)) throw new Error('Invalid Live call identifier.');
    const deadline = AbortSignal.timeout(15000);
    const response = await options
      .fetch(calls + '/' + callId + '/hangup', {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      })
      .catch(() => undefined);
    void response?.body?.cancel().catch(() => undefined);
    if (!response?.ok) throw new RealtimeTerminationError({});
  };
  return {
    desktop: { provider: 'openai-realtime', model: options.model, billingSource: 'OpenAI API key' },
    terminationMode: 'server_hangup',
    protocol: 'openai-realtime',
    controlTransport: 'host-sideband',
    terminateCall,
    async createCall({ sdp, instructions }, signal) {
      signal.throwIfAborted();
      if (
        !options.consent() ||
        !options.apiKey ||
        !audioOnlySdp(sdp) ||
        instructions.length > REALTIME_LIMITS.instructionsCharacters
      )
        throw new Error('Live call unavailable.');
      const body = new FormData();
      body.set('sdp', sdp);
      body.set(
        'session',
        JSON.stringify({
          type: 'realtime',
          model: options.model,
          instructions,
          tools: [
            {
              type: 'function',
              name: 'propose_live',
              description:
                'Only with current screen context: propose an annotate, browse or computer action. Never approve or resume.',
              parameters: {
                type: 'object',
                properties: { grantId: { type: 'string' }, epoch: { type: 'integer' }, action: { type: 'object' } },
                required: ['grantId', 'epoch', 'action'],
                additionalProperties: false,
              },
            },
            {
              type: 'function',
              name: 'delegate',
              description: 'Send a request to the primary agent.',
              parameters: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
                additionalProperties: false,
              },
            },
          ],
        }),
      );
      // Even an aborted transport can return a late Location. Never publish its SDP.
      const creation = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      let response: Response;
      try {
        response = await options.fetch(calls, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: creation,
        });
      } catch (cause) {
        if (signal.aborted && cause === signal.reason) throw cause;
        // A lost or unusable response cannot prove that the remote call was never created.
        throw new RealtimeTerminationError({});
      }
      const callId = response.headers
        .get('location')
        ?.match(/^(?:https:\/\/api\.openai\.com)?\/v1\/realtime\/calls\/([A-Za-z0-9_-]{1,256})$/u)?.[1];
      if (!callId) {
        void response.body?.cancel().catch(() => undefined);
        throw new RealtimeTerminationError({});
      }
      if (creation.aborted || !response.ok) void response.body?.cancel().catch(() => undefined);
      else {
        try {
          const reply = await answer(response, creation);
          if (audioOnlySdp(reply) && !creation.aborted && options.consent()) return { sdp: reply, callId };
        } catch {
          // A failed read or revoked consent still requires hangup.
        }
      }
      try {
        await terminateCall(callId, 'rejected');
      } catch {
        throw new RealtimeTerminationError({ callId });
      }
      throw Object.assign(new Error('Invalid Live audio answer.'), { status: 502 });
    },
    sideband(callId, onEvent, signal) {
      signal.throwIfAborted();
      if (!validId.test(callId) || !options.consent()) throw new Error('Live sideband unavailable.');
      const socket = options.socket('wss://api.openai.com/v1/realtime?call_id=' + callId, headers);
      let closed = false;
      const fail = () => {
        if (!closed) onEvent({ type: 'error', code: 'sideband_disconnected' });
      };
      const adapter = new OpenAiProtocol(
        (raw) => {
          if (socket.readyState !== 1 || !options.consent()) throw new Error('Live sideband unavailable.');
          socket.send(raw);
        },
        () => {
          closed = true;
          socket.close();
        },
      );
      socket.addEventListener('message', (event) => {
        if (signal.aborted || closed) return;
        if (!options.consent() || typeof event.data !== 'string') return fail();
        for (const item of adapter.receive(event.data)) onEvent(item);
      });
      socket.addEventListener('close', fail);
      socket.addEventListener('error', fail);
      signal.addEventListener('abort', () => adapter.close(), { once: true });
      return adapter;
    },
  };
}
